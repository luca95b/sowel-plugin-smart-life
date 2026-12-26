/**
 * One Tuya device over the local network: connection, reconnection, reads, orders checked against what
 * the device then holds. Adapted from mchacher/sowel-plugin-tuya (AGPL-3.0).
 *
 * Nothing here throws out of a timer or an event handler; only `executeOrder` rejects.
 */

import { Backoff } from "./backoff.js";
import { PROFILES } from "./profiles/index.js";
import type { Dps, ProductProfile } from "./profiles/profile.js";
import { withTimeout } from "./timeout.js";
import { classifyError, describeError, type TransportErrorKind, type TuyaTransport } from "./transport.js";

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

export interface SessionOptions {
  /** For the logs. */
  device: string;
  transport: TuyaTransport;
  logger: Logger;
  /** The local key, stripped from any error text. */
  secret: string;
  /** Called once, before the first data. */
  onRecognised(profile: ProductProfile, dps: Dps): void;
  /** `sourceTimestamp`: start of the time an energy increment covers, in epoch seconds. */
  onData(data: Record<string, unknown>, sourceTimestamp?: number): void;
  /** The device went online or offline, or `problem` changed. */
  onChange(): void;
}

const POLL_EVERY_MS = 30_000;
const OFFLINE_AFTER_MS = 60_000;
const FAILED_POLLS_OFFLINE = 2;
const VERIFY_ATTEMPTS = 8;
const VERIFY_DELAY_MS = 1_000;
/** A transport that never settles must not wedge the queue. */
const OPERATION_TIMEOUT_MS = 20_000;
/** Full reads that must agree before a device is refused: one can omit data points. */
const MISMATCH_READS = 2;
/** After a read, an energy increment is the device repeating its last one. */
const READ_ECHO_MS = 5_000;
/** The longest time one energy increment is taken to cover. */
const ENERGY_WINDOW_MS = 30 * 60_000;

const HINTS: Record<TransportErrorKind, string> = {
  refused: "Connection refused: another program holds the device's local connection",
  unreachable: "Device unreachable: check that it is powered and that its address has not changed",
  undecryptable: "Cannot read the device's replies: wrong local key, or the device was paired again",
  timeout: "The device does not answer: check its local key and protocol version",
  other: "Local communication failed",
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class LocalSession {
  online = false;
  /** What the user must correct, if anything. */
  problem: string | null = null;

  private readonly backoff = new Backoff();
  private cache: Dps = {};
  private published: Record<string, unknown> = {};
  private profile: ProductProfile | null = null;
  private reading = false;
  private readEndedAt = 0;
  private energyAt = 0;
  private connected = false;
  private stopped = false;
  private refused = false;
  /** Failure kinds already logged since the last successful read: one line each. */
  private readonly loggedFailures = new Set<TransportErrorKind>();
  private mismatchReads = 0;
  private failedPolls = 0;

  private chain: Promise<unknown> = Promise.resolve();
  private reconnectTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private offlineTimer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: SessionOptions) {
    opts.transport.onDps((dps) => this.onPush(dps));
    opts.transport.onDisconnected(() => this.onDisconnected());
    opts.transport.onError((err) => !this.stopped && this.noteFailure(err));
  }

  start(): void {
    this.armOfflineTimer();
    void this.attempt();
  }

  stop(): void {
    this.stopped = true;
    this.connected = false;
    this.online = false;
    this.release();
  }

  /** Whether the local network gives this data key. */
  gives(key: string): boolean {
    return this.profile?.data.some((d) => d.key === key) ?? false;
  }

  takes(orderKey: string): boolean {
    return this.profile?.orders(this.cache).some((o) => o.key === orderKey) ?? false;
  }

  /** Resolves once the device holds the value: it acknowledges a write before it applies it. */
  async executeOrder(orderKey: string, value: unknown): Promise<void> {
    const { profile } = this;
    if (!this.online || !profile) throw new Error(`Tuya device ${this.opts.device} is offline`);
    const encoded = profile.encode(orderKey, value, this.cache);
    if (!encoded.ok) throw new Error(encoded.reason);
    try {
      await this.enqueue(() => this.opts.transport.set(encoded.write));
    } catch (err) {
      throw new Error(`Write failed: ${this.describe(err)}`);
    }
    const reflected = (): boolean => Object.entries(encoded.write).every(([dp, v]) => this.cache[dp] === v);
    for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
      // The device usually reports the new value by itself.
      await sleep(VERIFY_DELAY_MS);
      if (this.stopped) throw new Error(`Order ${orderKey} interrupted: plugin stopped`);
      if (reflected()) return;
      await this.enqueue(() => this.readAll()).catch((err: unknown) =>
        this.log("debug", { attempt, error: this.describe(err) }, "Read after an order failed"),
      );
      if (reflected()) return;
    }
    throw new Error(`Order ${orderKey} not applied by the device`);
  }

  private async attempt(): Promise<void> {
    this.reconnectTimer = undefined;
    if (this.stopped || this.refused) return;
    try {
      await withTimeout(this.opts.transport.connect(), OPERATION_TIMEOUT_MS, "Timeout: connection did not settle");
      if (this.stopped) return;
      this.connected = true;
      do await this.enqueue(() => this.readAll());
      while (!this.profile && !this.refused && !this.stopped);
      if (this.stopped || this.refused) return;
      this.backoff.reset();
      this.failedPolls = 0;
      this.schedulePoll();
    } catch (err) {
      if (this.stopped) return;
      this.connected = false;
      this.noteFailure(err);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.refused || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => void this.attempt(), this.backoff.next());
  }

  private onDisconnected(): void {
    if (this.stopped || !this.connected) return;
    this.connected = false;
    clearTimeout(this.pollTimer);
    this.armOfflineTimer();
    this.scheduleReconnect();
  }

  private noteFailure(err: unknown): void {
    const kind = classifyError(err);
    if (kind === "undecryptable") this.setProblem(HINTS.undecryptable);
    if (this.loggedFailures.has(kind)) return;
    this.loggedFailures.add(kind);
    this.log("warn", { kind, error: this.describe(err) }, HINTS[kind]);
  }

  private schedulePoll(): void {
    clearTimeout(this.pollTimer);
    if (this.stopped || this.refused) return;
    this.pollTimer = setTimeout(() => void this.poll(), POLL_EVERY_MS);
  }

  private async poll(): Promise<void> {
    if (this.stopped || !this.connected) return;
    try {
      // The transport's heartbeat tells a dead connection from a silent device.
      if (this.profile?.pushesChanges) this.handle({});
      else await this.enqueue(() => this.readAll());
      this.failedPolls = 0;
    } catch (err) {
      if (this.stopped) return;
      this.failedPolls++;
      this.noteFailure(err);
      if (this.failedPolls >= FAILED_POLLS_OFFLINE) {
        this.setOnline(false);
        this.connected = false;
        this.opts.transport.disconnect();
        this.scheduleReconnect();
        return;
      }
    }
    // Lost meanwhile: the reconnection starts the polls again.
    if (this.connected) this.schedulePoll();
  }

  private async readAll(): Promise<void> {
    this.reading = true;
    try {
      const dps = await this.opts.transport.getAll();
      if (!this.stopped) this.handle(dps);
    } finally {
      this.reading = false;
      this.readEndedAt = Date.now();
    }
  }

  private onPush(dps: Dps): void {
    if (this.stopped || !this.profile) return;
    try {
      this.handle(dps);
      this.publishIncrement(this.profile.energyIncrement?.(dps) ?? 0);
    } catch (err) {
      this.log("error", { error: this.describe(err) }, "Could not handle a local update");
    }
  }

  private publishIncrement(wh: number): void {
    const now = Date.now();
    if (wh <= 0 || this.reading || now - this.readEndedAt < READ_ECHO_MS) return;
    const from = Math.max(this.energyAt, now - ENERGY_WINDOW_MS);
    this.energyAt = now;
    this.opts.onData({ energy: wh }, Math.floor(from / 1000));
  }

  private handle(dps: Dps): void {
    this.cache = { ...this.cache, ...dps };
    const profile = this.profile ?? PROFILES.find((p) => p.match(this.cache));
    if (!profile) return this.noteMismatch();
    if (!this.profile) {
      this.profile = profile;
      this.opts.onRecognised(profile, this.cache);
    }
    this.loggedFailures.clear();
    this.setProblem(null);
    this.setOnline(true);

    const decoded = profile.decode(this.cache);
    const changed = Object.entries(decoded).filter(
      ([key, value]) => this.published[key] !== value || profile.liveKeys.includes(key),
    );
    this.published = decoded;
    if (changed.length > 0) this.opts.onData(Object.fromEntries(changed));
  }

  private noteMismatch(): void {
    if (++this.mismatchReads < MISMATCH_READS) return;
    this.refused = true;
    this.release();
    this.log(
      "error",
      {
        expected: Object.fromEntries(PROFILES.map((p) => [p.id, p.requiredDps])),
        reported: Object.entries(this.cache).map(([id, v]) => `${id}:${typeof v}`),
      },
      "This Tuya product is not supported over the local network yet",
    );
    this.setProblem("This product is not supported over the local network yet");
  }

  private setOnline(online: boolean): void {
    clearTimeout(this.offlineTimer);
    this.offlineTimer = undefined;
    if (this.online === online) return;
    this.online = online;
    // Whatever another source said meanwhile, everything is published again on return.
    if (!online) this.published = {};
    this.log("info", {}, online ? "Tuya device online locally" : "Tuya device lost locally");
    this.opts.onChange();
  }

  private setProblem(problem: string | null): void {
    if (this.problem === problem) return;
    this.problem = problem;
    this.opts.onChange();
  }

  private armOfflineTimer(): void {
    this.offlineTimer ??= setTimeout(() => this.setOnline(false), OFFLINE_AFTER_MS);
  }

  /** One operation at a time on the device's single connection. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const guarded = (): Promise<T> =>
      this.stopped
        ? Promise.reject(new Error("Session stopped"))
        : withTimeout(fn(), OPERATION_TIMEOUT_MS, "Timeout: operation did not settle");
    const run = this.chain.then(guarded, guarded);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private release(): void {
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.pollTimer);
    clearTimeout(this.offlineTimer);
    this.opts.transport.disconnect();
  }

  private describe(err: unknown): string {
    return describeError(err, this.opts.secret);
  }

  private log(level: keyof Logger, context: Record<string, unknown>, message: string): void {
    this.opts.logger[level]({ device: this.opts.device, ...context }, message);
  }
}
