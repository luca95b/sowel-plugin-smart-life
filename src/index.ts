/**
 * Sowel plugin: Smart Life / Tuya devices. Through the Tuya cloud, with two ways to sign in: a QR code, the
 * way Home Assistant does it, or the user's own Tuya developer project. Or over the local network, alone or
 * along with the cloud: a device reached locally then takes its values and orders there, and falls back.
 *
 * QR code: all devices are read at start, at each reconnection and every ten minutes; changes come over MQTT.
 * Developer project: all devices are read every three minutes and after each order.
 */

import { connect, type IClientOptions, type MqttClient } from "mqtt";
import { readLocalDevices, type LocalDevice } from "./local/config.js";
import { NAMED_QUERY } from "./local/profiles/index.js";
import type { Dps, ProductProfile } from "./local/profiles/profile.js";
import { LocalSession } from "./local/session.js";
import type { TransportOptions, TuyaTransport } from "./local/transport.js";
import { TuyapiTransport } from "./local/tuyapi-transport.js";
import { DeviceMap, stepFrom, type DiscoveredData, type DiscoveredOrder } from "./mapping.js";
import type { PlugReadings } from "./plug.js";
import { DeveloperClient, hostOf } from "./developer-client.js";
import {
  TuyaClient,
  decodeSession,
  encodeSession,
  type Cloud,
  type LiveConfig,
  type LiveMessage,
  type TuyaDevice,
} from "./tuya-client.js";

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

interface PluginDeps {
  logger: Logger;
  eventBus: { emit(event: { type: string; integrationId?: string }): void };
  settingsManager: { get(key: string): string | undefined; set(key: string, value: string): void };
  deviceManager: {
    upsertFromDiscovery(
      integrationId: string,
      source: string,
      device: {
        friendlyName: string;
        manufacturer?: string;
        model?: string;
        data: DiscoveredData[];
        orders: DiscoveredOrder[];
      },
    ): void;
    updateDeviceData(
      integrationId: string,
      sourceId: string,
      data: Record<string, unknown>,
      sourceTimestamp?: number,
    ): void;
    updateDeviceStatus(integrationId: string, sourceId: string, status: "online" | "offline"): void;
  };
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  defaultValue?: string;
}

const INTEGRATION_ID = "smart_life";
const PREFIX = `integration.${INTEGRATION_ID}.`;
const RESYNC_EVERY_MS = 10 * 60_000;
/** Tuya's free trial allows about 26,000 requests a month: this takes 15,000. */
const POLL_EVERY_MS = 3 * 60_000;
/** Sowel waits 30 s for an order's confirmation; the second read is for a device slow to settle. */
const READ_AFTER_ORDER_MS = [1_000, 9_000];
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Failed connections in a row before the devices are shown offline (about 35 s). */
const OFFLINE_AFTER = 3;
/** A live connection that lasts less counts as one more failure: the next wait gets longer. */
const STABLE_MS = 60_000;
/** Longest wait before a device Tuya refused to describe is asked for again: each try costs up to three requests. */
const REFUSED_MAX_MS = 6 * 60 * 60_000;
/** A device may echo an order before it settles on the value it really applies. */
const SETTLE_MS = 10_000;

/**
 * Mirrored in manifest.json. The Access ID and Secret win over the session code.
 * Sowel's audit log hides a value only when its key says "token" or "secret".
 */
const SETTINGS: IntegrationSettingDef[] = [
  { key: "session_token", label: "Session code", type: "password", required: false },
  { key: "access_id", label: "Access ID", type: "text", required: false },
  { key: "access_secret", label: "Access Secret", type: "password", required: false },
  { key: "region", label: "Data center", type: "text", required: false, defaultValue: "eu" },
  { key: "local_devices", label: "Local devices", type: "text", required: false },
  { key: "local_secrets", label: "Local keys", type: "password", required: false },
];

interface Known {
  /** Sowel's source id: the first name seen, kept when the device is renamed in the app. */
  sourceId: string;
  map: DeviceMap;
  plug: PlugReadings;
  model: string;
  online: boolean;
  /** Last value of each setpoint, and the orders waiting for theirs. */
  reported: Map<string, unknown>;
  settling: Map<string, NodeJS.Timeout>;
}

/** A device reached over the local network. */
interface Local {
  sourceId: string;
  key: string;
  session: LocalSession;
  /** What it gives, once recognised. */
  profile: ProductProfile | null;
  dps: Dps;
}

export type OpenTransport = (options: TransportOptions) => TuyaTransport;

export type MqttConnect = (url: string, options: IClientOptions) => MqttClient;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

class SmartLifePlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "Smart Life / Tuya";
  readonly description = "Smart Life and Tuya devices, through the cloud or over the local network";
  readonly icon = "Plug";

  private readonly devices = new Map<string, Known>();
  /** Both by Tuya device id. */
  private readonly locals = new Map<string, Local>();
  private localDevices: LocalDevice[] = [];
  private readonly unknownRefs = new Set<string>();
  /** The devices that could not be described, by Tuya device id. */
  private readonly refused = new Map<string, { failures: number; retryAt: number }>();
  private client: Cloud | null = null;
  private stopper: AbortController | null = null;
  private status: IntegrationStatus = "disconnected";
  private detail: string | null = null;
  private hint = "";
  private rereads: NodeJS.Timeout[] = [];

  constructor(
    private readonly deps: PluginDeps,
    private readonly fetchFn?: typeof fetch,
    private readonly connectFn: MqttConnect = connect,
    private readonly openTransport: OpenTransport = (options) => new TuyapiTransport(options),
  ) {}

  getStatus(): IntegrationStatus {
    return this.isConfigured() ? this.status : "not_configured";
  }

  getStatusDetail(): string | null {
    return this.detail;
  }

  isConfigured(): boolean {
    return this.hasSignIn() || Boolean(this.get("local_devices")?.trim());
  }

  private hasSignIn(): boolean {
    return Boolean(this.get("session_token")) || this.hasProject();
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return SETTINGS;
  }

  async start(): Promise<void> {
    if (this.stopper) await this.stop();
    if (!this.isConfigured()) return;
    try {
      this.localDevices = readLocalDevices(this.get("local_devices") ?? "", this.get("local_secrets") ?? "");
      if (!this.hasSignIn() && this.localDevices.some((d) => d.key === null)) {
        throw new Error("Without a sign-in, the local devices need their local keys");
      }
    } catch (err) {
      this.setStatus("error", err instanceof Error ? err.message : String(err));
      return;
    }
    if (!this.hasSignIn()) {
      for (const device of this.localDevices) this.openLocal(device.ref, this.sourceIdOf({ id: device.ref, name: "" }), device);
      this.onLocalStatus();
      this.deps.logger.info({ devices: this.locals.size }, "Smart Life plugin started, local network only");
      return;
    }
    const stopper = new AbortController();
    const client = this.hasProject() ? this.projectClient() : this.sessionClient(stopper);
    if (!client) return;
    this.stopper = stopper;
    this.client = client;
    void this.run(client, stopper.signal);
    this.deps.logger.info({}, "Smart Life plugin started");
  }

  private hasProject(): boolean {
    return Boolean(this.get("access_id")?.trim() && this.get("access_secret")?.trim());
  }

  private projectClient(): Cloud | null {
    const host = hostOf(this.get("region") || "eu");
    if (!host) {
      this.setStatus("error", "Unknown data center: eu, eu-w, us, us-e, in, sg or cn");
      return null;
    }
    this.hint = "check the Tuya developer project: its trial, services and data center";
    const accessId = this.get("access_id")?.trim() ?? "";
    const accessSecret = this.get("access_secret")?.trim() ?? "";
    return new DeveloperClient({ accessId, accessSecret, host }, this.fetchFn);
  }

  private sessionClient(stopper: AbortController): Cloud | null {
    const session = decodeSession(this.get("session_token") ?? "");
    if (!session) {
      this.setStatus("error", "The session code is not valid. Run the login command again");
      return null;
    }
    this.hint = "run the login command again";
    return new TuyaClient(
      session,
      // A client replaced meanwhile must not overwrite a newer session.
      (next) => {
        if (this.stopper === stopper) this.deps.settingsManager.set(`${PREFIX}session_token`, encodeSession(next));
      },
      this.fetchFn,
    );
  }

  async stop(): Promise<void> {
    this.stopper?.abort();
    this.rereads.forEach((timer) => clearTimeout(timer));
    this.stopper = null;
    this.client = null;
    for (const local of this.locals.values()) local.session.stop();
    this.locals.clear();
    this.unknownRefs.clear();
    this.refused.clear();
    for (const known of this.devices.values()) known.settling.forEach((timer) => clearTimeout(timer));
    this.devices.clear();
    this.setStatus("disconnected", null);
    this.deps.logger.info({}, "Smart Life plugin stopped");
  }

  async refresh(): Promise<void> {
    if (this.client && this.stopper) await this.readAll(this.client, this.stopper.signal);
  }

  async executeOrder(device: { sourceDeviceId: string }, orderKey: string, value: unknown): Promise<void> {
    const local = this.localOf(device.sourceDeviceId);
    if (local?.session.online && local.session.takes(orderKey)) return local.session.executeOrder(orderKey, value);
    const entry = [...this.devices].find(([, known]) => known.sourceId === device.sourceDeviceId);
    if (!entry || !this.client) throw new Error(`Tuya device ${device.sourceDeviceId} is not available`);
    const [id, known] = entry;
    if (!known.online) throw new Error(`Tuya device ${known.sourceId} is offline`);
    const command = known.map.encode(orderKey, value);
    await this.client.sendCommand(id, command);
    if (!this.client.getLiveConfig) this.rereadSoon();
    if (known.map.isSetpoint(orderKey)) {
      this.watchSetpoint(id, known, orderKey, known.map.decode([command])[orderKey]);
    }
  }

  /** Opens the local connection of the devices listed, with the key the cloud gives when the user gave none. */
  private openLocals(devices: TuyaDevice[]): void {
    for (const wanted of this.localDevices) {
      const ref = wanted.ref.toLowerCase();
      const device = devices.find((d) =>
        [d.id, d.name.trim(), this.devices.get(d.id)?.sourceId].some((name) => name?.toLowerCase() === ref),
      );
      const key = wanted.key ?? device?.local_key;
      if (!device || !key) {
        if (this.unknownRefs.has(ref)) continue;
        this.unknownRefs.add(ref);
        this.deps.logger.warn(
          { device: wanted.ref },
          device ? "Tuya gives no local key for this device" : "No device of this name in the Tuya account",
        );
        continue;
      }
      this.openLocal(device.id, this.sourceIdOf(device), { ...wanted, key });
    }
  }

  private openLocal(id: string, sourceId: string, { host, version, key }: LocalDevice): void {
    const current = this.locals.get(id);
    // A device paired again has a new key.
    if (!key || current?.key === key) return;
    current?.session.stop();
    const session = new LocalSession({
      device: sourceId,
      transport: this.openTransport({ host, deviceId: id, localKey: key, protocolVersion: version, ...NAMED_QUERY }),
      logger: this.deps.logger,
      secret: key,
      onRecognised: (profile, dps) => {
        local.profile = profile;
        local.dps = dps;
        this.declareLocal(id, local);
      },
      onData: (data, sourceTimestamp) => this.send(sourceId, data, sourceTimestamp),
      onChange: () => this.onLocalChange(id, local),
    });
    const local: Local = { sourceId, key, session, profile: null, dps: {} };
    this.locals.set(id, local);
    session.start();
  }

  private declareLocal(id: string, { sourceId, profile, dps }: Local): void {
    const known = this.devices.get(id);
    if (known) return this.declare(known);
    if (!profile) return;
    this.deps.deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, {
      friendlyName: sourceId,
      manufacturer: "Tuya",
      model: profile.model,
      data: profile.data,
      orders: profile.orders(dps),
    });
  }

  private onLocalChange(id: string, { sourceId, session }: Local): void {
    const known = this.devices.get(id);
    if (session.online || !known) {
      this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, sourceId, session.online ? "online" : "offline");
    } else {
      // Back to the cloud.
      this.setOnline(known, known.online);
      this.refresh().catch((err: unknown) => this.deps.logger.warn({ err }, "Could not read the Tuya devices"));
    }
    if (!this.client) this.onLocalStatus();
  }

  /** The integration's status when there is no cloud. */
  private onLocalStatus(): void {
    const sessions = [...this.locals.values()];
    const problem = sessions.find((l) => l.session.problem);
    if (problem) this.setStatus("error", `${problem.sourceId}: ${problem.session.problem}`);
    else if (sessions.some((l) => l.session.online)) this.setStatus("connected", null);
    else this.setStatus("disconnected", "No local device answers yet: check their address, key and power");
  }

  private rereadSoon(): void {
    this.rereads.forEach((timer) => clearTimeout(timer));
    this.rereads = READ_AFTER_ORDER_MS.map((delay) =>
      setTimeout(() => {
        this.refresh().catch((err: unknown) => this.deps.logger.warn({ err }, "Could not read the Tuya devices"));
      }, delay),
    );
  }

  /** Compares what a setpoint settles on with what was sent, to learn the device's real step. */
  private watchSetpoint(id: string, known: Known, key: string, sent: unknown): void {
    clearTimeout(known.settling.get(key));
    const settle = (): void => {
      known.settling.delete(key);
      // A device says nothing when the value it cuts to is the one it had: its last value counts.
      const settled = known.reported.get(key);
      if (this.status !== "connected" || !known.online) return;
      if (typeof sent !== "number" || typeof settled !== "number") return;
      const step = stepFrom(sent, settled);
      if (step !== null) this.setStep(id, known, key, step);
    };
    known.settling.set(key, setTimeout(settle, SETTLE_MS));
  }

  private setStep(id: string, known: Known, key: string, step: number | null): void {
    try {
      known.map.learnStep(key, step);
      this.deps.settingsManager.set(`${PREFIX}step.${id}.${key}`, step === null ? "" : String(step));
      this.declare(known);
      this.deps.logger.info({ device: known.sourceId, key, step }, "Tuya setpoint step learned from the device");
    } catch (err) {
      this.deps.logger.error({ err }, "Could not update the step of a Tuya setpoint");
    }
  }

  private async run(client: Cloud, signal: AbortSignal): Promise<void> {
    let failures = 0;
    let readyAt = Infinity;
    const onReady = (): void => {
      readyAt = Date.now();
      const none = this.devices.size === 0 ? "No device in this Tuya account" : null;
      this.setStatus("connected", this.refused.size > 0 ? `Devices Tuya could not describe: ${this.refused.size}, see the logs` : none);
    };
    while (!signal.aborted) {
      let read = false;
      try {
        await this.readAll(client, signal);
        read = true;
        if (!client.getLiveConfig) {
          if (signal.aborted) return;
          onReady();
          await sleep(POLL_EVERY_MS, signal);
          continue;
        }
        const config = await client.getLiveConfig(
          new Map([...this.devices].map(([id, known]) => [id, known.map.reportsByNumber])),
        );
        if (signal.aborted) return;
        await this.listen(client, config, signal, onReady);
      } catch (err) {
        if (signal.aborted) return;
        if (Date.now() - readyAt >= STABLE_MS) failures = 0;
        readyAt = Infinity;
        failures++;
        // It may come from the same loss: ask again with the next read.
        this.refused.clear();
        const reason = err instanceof Error ? err.message : String(err);
        this.deps.logger.warn({ err, failures }, "Tuya connection lost, retrying");
        this.setStatus("disconnected", `${reason}. If it lasts, ${this.hint}`);
        if (!read && failures >= OFFLINE_AFTER) this.setAllOffline();
        await sleep(Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS), signal);
      }
    }
  }

  /** Resolves when the credentials are about to expire, rejects when the connection is lost. */
  private listen(
    client: Cloud,
    config: LiveConfig,
    signal: AbortSignal,
    onReady: () => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const mqtt = this.connectFn(config.url.replace(/^ssl:/, "mqtts:"), {
        clientId: config.clientId,
        username: config.username,
        password: config.password,
        // The credentials are for one connection: a new one asks for others.
        reconnectPeriod: 0,
      });
      let ended = false;
      const end = (err?: Error): void => {
        ended = true;
        clearTimeout(expiry);
        clearInterval(resync);
        signal.removeEventListener("abort", onAbort);
        mqtt.end(true);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => end();
      const expiry = setTimeout(end, Math.max(60, config.expireTime - 60) * 1000);
      const resync = setInterval(() => {
        const before = this.devices.size;
        this.readAll(client, signal).then(
          // A new device needs its topic: connect again.
          () => this.devices.size > before && end(),
          (err: unknown) => this.deps.logger.warn({ err }, "Could not read the Tuya devices"),
        );
      }, RESYNC_EVERY_MS);
      signal.addEventListener("abort", onAbort);

      mqtt.on("connect", () => {
        mqtt.subscribe(config.topics, (err) => {
          if (err) end(err);
          else if (!ended) onReady();
        });
      });
      mqtt.on("message", (_topic, payload) => this.onMessage(payload));
      mqtt.on("error", (err) => end(err));
      mqtt.on("close", () => end(new Error("Tuya closed the live connection")));
    });
  }

  private onMessage(payload: Buffer): void {
    try {
      const { protocol, data } = JSON.parse(payload.toString("utf8")) as LiveMessage;
      if (protocol === 4) {
        const known = this.devices.get(data?.devId ?? "");
        if (known) this.onLive(data?.devId ?? "", known, data?.status ?? []);
      } else if (protocol === 20 && (data?.bizCode === "online" || data?.bizCode === "offline")) {
        const known = this.devices.get(data.bizData?.devId ?? "");
        if (known) this.setOnline(known, data.bizCode === "online");
      }
    } catch (err) {
      this.deps.logger.error({ err }, "Unreadable Tuya message");
    }
  }

  private onLive(id: string, known: Known, items: Record<string, unknown>[]): void {
    const { energy, ...data } = known.map.decodeLive(items);
    const repeated = known.plug.repeatsEnergy(data, energy);
    this.onReport(id, known, known.plug.live(data));
    if (typeof energy !== "number" || repeated) return;
    const sent = Math.max(0, ...items.map((item) => Number(item.t) || 0));
    const start = known.plug.energyWindow(sent > 0 && sent <= Date.now() ? sent : Date.now());
    if (start !== null) this.publish(known, { energy }, start);
  }

  private onReport(id: string, known: Known, data: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(data)) {
      if (!known.map.isSetpoint(key)) continue;
      known.reported.set(key, value);
      if (!known.settling.has(key) && known.map.contradictsStep(key, value)) this.setStep(id, known, key, null);
    }
    this.publish(known, data);
  }

  private async readAll(client: Cloud, signal: AbortSignal): Promise<void> {
    const seen = new Set<string>();
    const devices = await client.getDevices();
    for (const device of devices) {
      seen.add(device.id);
      const known = this.devices.get(device.id) ?? (await this.tryDiscover(client, device, signal));
      if (signal.aborted) return;
      if (!known) continue;
      this.devices.set(device.id, known);
      // Sowel marks a device online when it receives data: none for one that is offline.
      if (device.online) {
        // The last energy increment is there too, already counted.
        const { energy, ...data } = known.map.decode(device.status);
        known.plug.counted(energy);
        this.onReport(device.id, known, known.plug.reread(data));
      }
      this.setOnline(known, device.online);
    }
    for (const id of this.refused.keys()) if (!seen.has(id)) this.refused.delete(id);
    for (const [id, known] of this.devices) {
      if (seen.has(id)) continue;
      this.locals.get(id)?.session.stop();
      this.locals.delete(id);
      this.setOnline(known, false);
      this.devices.delete(id);
    }
    this.openLocals(devices);
  }

  /** Null when Tuya does not describe the device: the others must not wait for it. */
  private async tryDiscover(client: Cloud, device: TuyaDevice, signal: AbortSignal): Promise<Known | null> {
    const before = this.refused.get(device.id);
    if (before && Date.now() < before.retryAt) return null;
    try {
      const known = await this.discover(client, device);
      this.refused.delete(device.id);
      return known;
    } catch (err) {
      if (signal.aborted) return null;
      const failures = (before?.failures ?? 0) + 1;
      const wait = Math.min(POLL_EVERY_MS * 2 ** (failures - 1), REFUSED_MAX_MS);
      this.refused.set(device.id, { failures, retryAt: Date.now() + wait });
      const sourceId = this.sourceIdOf(device);
      this.deps.logger.warn({ err, device: sourceId, failures }, "Could not describe a Tuya device, skipped");
      // Sowel may know it from an earlier run.
      if (!this.locals.get(device.id)?.session.online) {
        this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, sourceId, "offline");
      }
      return null;
    }
  }

  private async discover(client: Cloud, device: TuyaDevice): Promise<Known> {
    const specs = await client.getSpecifications(device.id);
    const relations = await client.getDpRelations(device.id);
    const types = await client.getReportTypes(device.id);
    const increments = new Set(types.filter((r) => r.report_type === "sum").map((r) => r.dp_code));
    const map = new DeviceMap(device.category, specs, relations, increments);
    for (const { key } of map.orders) {
      const step = Number(this.get(`step.${device.id}.${key}`));
      if (step > 0) map.learnStep(key, step);
    }
    const known: Known = {
      sourceId: this.sourceIdOf(device),
      map,
      plug: map.plugReadings(),
      model: device.product_name || device.category,
      online: device.online,
      reported: new Map(),
      settling: new Map(),
    };
    this.declare(known);
    return known;
  }

  private declare({ sourceId, model, map }: Known): void {
    // The local network can give more than the cloud, the energy of a developer project for one.
    const local = this.localOf(sourceId)?.profile?.data ?? [];
    this.deps.deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, {
      friendlyName: sourceId,
      manufacturer: "Tuya",
      model,
      data: [...map.data, ...local.filter((d) => map.data.every(({ key }) => key !== d.key))],
      orders: map.orders,
    });
  }

  private localOf(sourceId: string): Local | undefined {
    return [...this.locals.values()].find((local) => local.sourceId === sourceId);
  }

  private sourceIdOf(device: Pick<TuyaDevice, "id" | "name">): string {
    const key = `name.${device.id}`;
    const stored = this.get(key);
    if (stored) return stored;
    const name = device.name.trim() || device.id;
    const owner = this.get(`owner.${name}`);
    const sourceId = owner && owner !== device.id ? `${name} ${device.id.slice(-4)}` : name;
    this.deps.settingsManager.set(`${PREFIX}${key}`, sourceId);
    this.deps.settingsManager.set(`${PREFIX}owner.${sourceId}`, device.id);
    return sourceId;
  }

  /** What the cloud says. What the local network gives is left to it, or the energy would count twice. */
  private publish(known: Known, data: Record<string, unknown>, sourceTimestamp?: number): void {
    if (Object.keys(data).length === 0) return;
    known.online = true;
    const local = this.localOf(known.sourceId)?.session;
    const rest = local?.online
      ? Object.fromEntries(Object.entries(data).filter(([key]) => !local.gives(key)))
      : data;
    if (Object.keys(rest).length > 0) this.send(known.sourceId, rest, sourceTimestamp);
  }

  private send(sourceId: string, data: Record<string, unknown>, sourceTimestamp?: number): void {
    this.deps.deviceManager.updateDeviceData(
      INTEGRATION_ID,
      sourceId,
      data,
      ...(sourceTimestamp === undefined ? [] : [sourceTimestamp]),
    );
  }

  private setOnline(known: Known, online: boolean): void {
    known.online = online;
    if (this.localOf(known.sourceId)?.session.online) return;
    this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, known.sourceId, online ? "online" : "offline");
  }

  private setAllOffline(): void {
    for (const known of this.devices.values()) this.setOnline(known, false);
  }

  private setStatus(status: IntegrationStatus, detail: string | null): void {
    const was = this.status;
    this.status = status;
    this.detail = detail;
    if ((was === "connected") === (status === "connected")) return;
    this.deps.eventBus.emit({
      type: `system.integration.${status === "connected" ? "connected" : "disconnected"}`,
      integrationId: INTEGRATION_ID,
    });
  }

  private get(key: string): string | undefined {
    return this.deps.settingsManager.get(`${PREFIX}${key}`);
  }
}

export function createPlugin(
  deps: PluginDeps,
  fetchFn?: typeof fetch,
  connectFn?: MqttConnect,
  openTransport?: OpenTransport,
): SmartLifePlugin {
  return new SmartLifePlugin(deps, fetchFn, connectFn, openTransport);
}
