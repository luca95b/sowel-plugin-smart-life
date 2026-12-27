import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlugin, type MqttConnect } from "./index.js";
import { sign } from "./developer-client.js";
import { readLocalDevices } from "./local/config.js";
import type { Dps } from "./local/profiles/profile.js";
import type { TransportOptions, TuyaTransport } from "./local/transport.js";
import { DeviceMap, stepFrom } from "./mapping.js";
import { decodeSession, decrypt, encodeSession, encrypt, requestKeys } from "./tuya-client.js";

const spec = (code: string, type: string, values: object = {}) => ({ code, type, values: JSON.stringify(values) });

const PLUG = {
  functions: [spec("switch_1", "Boolean")],
  status: [
    spec("switch_1", "Boolean"),
    spec("cur_power", "Integer", { unit: "W", scale: 1 }),
    spec("cur_current", "Integer", { unit: "mA", scale: 0 }),
    spec("fault", "Bitmap"),
    spec("voltage_coe", "Integer"),
  ],
};
const TEMP = { unit: "℃", min: 50, max: 350, scale: 1, step: 5 };
const thermostat = (range: string[]) => ({
  functions: [spec("switch", "Boolean"), spec("temp_set", "Integer", TEMP), spec("mode", "Enum", { range })],
  status: [
    spec("switch", "Boolean"),
    spec("temp_set", "Integer", TEMP),
    spec("temp_current", "Integer", TEMP),
    spec("mode", "Enum", { range }),
  ],
});
const relation = (dpId: number, code: string, valueConvert = "default", enumMappingMap = {}) => ({
  dpId, statusFormat: JSON.stringify({ [code]: "$" }), valueConvert, enumMappingMap, supportLocal: true,
});

describe("DeviceMap", () => {
  it("maps a metering plug", () => {
    const map = new DeviceMap("cz", PLUG, null);
    expect(map.data.map((d) => [d.key, d.category, d.unit])).toEqual([
      ["switch_1", "light_state", undefined],
      ["power", "power", "W"],
      ["current", "current", "A"],
    ]);
    expect(map.orders).toEqual([
      { key: "switch_1", type: "boolean", category: "toggle_power", valueOn: true, valueOff: false },
    ]);
    expect(
      map.decode([{ code: "switch_1", value: true }, { code: "cur_power", value: 1234 }, { code: "cur_current", value: 540 }]),
    ).toEqual({ switch_1: true, power: 123.4, current: 0.54 });
    expect(map.encode("switch_1", "OFF")).toEqual({ code: "switch_1", value: false });
  });

  it("maps a thermostat, its presets apart from its modes", () => {
    const map = new DeviceMap("wk", thermostat(["auto", "manual"]), null);
    expect(map.data.map((d) => [d.key, d.category])).toEqual([
      ["switch", "power"], ["temp_set", "setpoint"], ["temp_current", "temperature"], ["mode", "generic"],
    ]);
    expect(map.orders[1]).toEqual({
      key: "temp_set", type: "number", category: "set_setpoint", unit: "°C", min: 5, max: 35, step: 0.5,
    });
    expect(map.encode("temp_set", 20.5)).toEqual({ code: "temp_set", value: 205 });
    expect(map.encode("mode", "manual")).toEqual({ code: "mode", value: "manual" });
    for (const bad of [40, "", null, "warm"]) expect(() => map.encode("temp_set", bad)).toThrow("Invalid value");
  });

  it("finds the step that explains a setpoint the device changed", () => {
    expect(stepFrom(15.4, 15)).toBe(0.5); // cut
    expect(stepFrom(15.4, 15.5)).toBe(0.5); // rounded
    expect(stepFrom(15.5, 15)).toBe(1);
    expect(stepFrom(15.4, 15.4)).toBeNull();
    expect(stepFrom(15.4, 21)).toBeNull(); // someone else's change
  });

  it("translates real operating modes both ways", () => {
    const map = new DeviceMap("wk", thermostat(["cold", "hot", "wind"]), null);
    expect(map.data[3]).toMatchObject({ category: "operation_mode", enumValues: ["cool", "heat", "fan"] });
    expect(map.decode([{ code: "mode", value: "hot" }])).toEqual({ mode: "heat" });
    expect(map.encode("mode", "cool")).toEqual({ code: "mode", value: "cold" });
  });

  it("reads numbered live data points", () => {
    const map = new DeviceMap("wk", thermostat(["auto", "manual"]), [
      relation(2, "temp_set"), relation(4, "mode", "enum", { "1": { value: "manual" } }),
    ]);
    expect(map.decodeLive([{ dpId: 2, value: 215 }, { dpId: 4, value: 1 }, { dpId: 99, value: 1 }])).toEqual({
      temp_set: 21.5, mode: "manual",
    });
  });
});

const T0 = Date.parse("2026-12-24T10:00:00Z");
const session = (over = {}) => ({ endpoint: "https://tuya.test", accessToken: "at", refreshToken: "rt", expiresAt: T0 + 7_200_000, ...over });

class FakeMqtt extends EventEmitter {
  topics: string[] = [];
  subscribe(topics: string[], done: (err: Error | null) => void) { this.topics = topics; done(null); }
  end() {}
}

/** A device on the local network. */
class FakeTransport implements TuyaTransport {
  reads = 0;
  writes: Dps[] = [];
  down = false;
  private dpsCb: (dps: Dps) => void = () => undefined;
  private lostCb: () => void = () => undefined;
  constructor(public state: Dps) {}
  async connect() { if (this.down) throw new Error("connect EHOSTUNREACH"); }
  disconnect() {}
  async getAll() { this.reads++; return { ...this.state }; }
  async set(dps: Dps) { this.writes.push(dps); this.state = { ...this.state, ...dps }; }
  onDps(cb: (dps: Dps) => void) { this.dpsCb = cb; }
  onDisconnected(cb: () => void) { this.lostCb = cb; }
  onError() {}
  push(dps: Dps) { this.state = { ...this.state, ...dps }; this.dpsCb(dps); }
  lose() { this.down = true; this.lostCb(); }
}
const LOCAL_KEY = ["TEST", "ONLY", "KEY", "01"].join("_");
const LOCAL_PLUG: Dps = { "1": true, "17": 9, "18": 80, "19": 173, "20": 2351 };

function setup(over = {}) {
  const local = new FakeTransport(LOCAL_PLUG);
  const opened: TransportOptions[] = [];
  const settings = new Map([["integration.smart_life.session_token", encodeSession(session(over))]]);
  const state = {
    refreshToken: "rt", refreshes: 0, down: false, specs: PLUG as object, reportTypes: [] as object[], commands: [] as unknown[],
    /** Another device, listed first, that Tuya refuses to describe or describes badly. */
    bad: null as null | { id: string; answer: "refused" | "unreadable" | "good" }, asked: 0,
    device: { id: "dev1", name: "Plug", category: "cz", online: true, status: [{ code: "switch_1", value: false }] },
  };
  // Decrypts and encrypts as Tuya does, with the refresh token it holds.
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (state.down) throw new Error("network down");
    const { pathname } = new URL(String(input));
    if (state.bad && pathname.includes(`/${state.bad.id}/`) && state.bad.answer !== "good") {
      if (pathname.endsWith("/specifications")) state.asked++;
      if (state.bad.answer === "refused") return new Response(JSON.stringify({ success: false, code: 2009, msg: "not supported" }));
      return new Response(JSON.stringify({ success: true, t: Date.now(), result: {} }));
    }
    const { secret } = requestKeys(new Headers(init?.headers).get("X-requestId")!, state.refreshToken);
    let result: unknown = true;
    if (pathname.startsWith("/v1.0/m/token/")) {
      state.refreshes++;
      state.refreshToken = "rt2";
      result = { accessToken: "at2", refreshToken: "rt2", expireTime: 7200 };
    } else if (pathname.endsWith("/homes")) result = [{ ownerId: 7, name: "Home" }];
    else if (pathname.endsWith("/home/devices")) result = [...(state.bad ? [{ ...state.device, id: state.bad.id, name: "Bad" }] : []), state.device];
    else if (pathname.endsWith("/specifications")) result = state.specs;
    else if (pathname.endsWith("/status")) result = { dpStatusRelationDTOS: [relation(1, "switch_1")] };
    else if (pathname.endsWith("/custom-type")) result = false;
    else if (pathname.endsWith("/dp-report-types")) result = state.reportTypes;
    else if (pathname.endsWith("/access/config"))
      result = { url: "ssl://mq.test:8883", clientId: "c", username: "u", password: "p", expireTime: 7200,
        topic: { ownerId: { sub: "own/{ownerId}" }, devId: { sub: "dev/{devId}" } } };
    else if (pathname.endsWith("/commands"))
      state.commands.push(JSON.parse(decrypt((JSON.parse(String(init?.body)) as { encdata: string }).encdata, secret)));
    return new Response(JSON.stringify({ success: true, t: Date.now(), result: encrypt(JSON.stringify(result), secret) }));
  }) as typeof fetch;
  const clients: FakeMqtt[] = [];
  const urls: string[] = [];
  const connectFn = ((url: string) => {
    const mqtt = new FakeMqtt();
    clients.push(mqtt);
    urls.push(url);
    setTimeout(() => mqtt.emit("connect"), 1);
    return mqtt;
  }) as unknown as MqttConnect;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const deviceManager = { upsertFromDiscovery: vi.fn(), updateDeviceData: vi.fn(), updateDeviceStatus: vi.fn() };
  const plugin = createPlugin(
    { logger, eventBus: { emit: vi.fn() }, deviceManager, pluginDir: "/tmp",
      settingsManager: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) } },
    fetchFn, connectFn, (options) => { opened.push(options); return local; },
  );
  const live = (message: unknown) => clients.at(-1)!.emit("message", "t", Buffer.from(JSON.stringify(message)));
  return { local, opened, plugin, settings, state, clients, urls, logger, deviceManager, live };
}

describe("Smart Life plugin", () => {
  let t: ReturnType<typeof setup>;
  const begin = async (over = {}, before?: () => void) => {
    t = setup(over);
    before?.();
    await t.plugin.start();
    await vi.advanceTimersByTimeAsync(20);
  };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
  afterEach(async () => { await t.plugin.stop(); vi.useRealTimers(); });

  it("discovers the devices, then follows the live messages", async () => {
    await begin();
    expect(t.plugin.getStatus()).toBe("connected");
    expect(t.urls[0]).toBe("mqtts://mq.test:8883");
    expect(t.clients[0].topics).toEqual(["own/7", "dev/dev1/pen"]);
    expect(t.deviceManager.updateDeviceData).toHaveBeenLastCalledWith("smart_life", "Plug", { switch_1: false, power: 0, current: 0 });
    t.live({ protocol: 4, data: { devId: "dev1", status: [{ dpId: 1, value: true }] } });
    expect(t.deviceManager.updateDeviceData).toHaveBeenLastCalledWith("smart_life", "Plug", { switch_1: true, power: null, current: null });
    t.live({ protocol: 20, data: { bizCode: "offline", bizData: { devId: "dev1" } } });
    expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "Plug", "offline");
    await expect(t.plugin.executeOrder({ sourceDeviceId: "Plug" }, "switch_1", true)).rejects.toThrow("offline");
    t.clients[0].emit("message", "t", Buffer.from("not json"));
    expect(t.logger.error).toHaveBeenCalled();
  });

  it("sends an order", async () => {
    await begin();
    await t.plugin.executeOrder({ sourceDeviceId: "Plug" }, "switch_1", "ON");
    expect(t.state.commands).toEqual([{ commands: [{ code: "switch_1", value: true }] }]);
  });

  it("refreshes an expired session once and stores it", async () => {
    await begin({ expiresAt: 0 });
    expect(t.state.refreshes).toBe(1);
    expect(decodeSession(t.settings.get("integration.smart_life.session_token")!)).toMatchObject({ accessToken: "at2", refreshToken: "rt2" });
    expect(t.plugin.getStatus()).toBe("connected");
  });

  it("reconnects after a loss, and shows the devices offline when it lasts", async () => {
    await begin();
    t.state.down = true;
    t.clients[0].emit("close");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(t.plugin.getStatus()).toBe("disconnected");
    expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "Plug", "offline");
    t.state.down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.plugin.getStatus()).toBe("connected");
  });

  it("waits longer and longer when Tuya closes each connection at once", async () => {
    await begin();
    const closeAll = () => t.clients.forEach((c) => c.emit("close"));
    for (let s = 0; s < 1_800; s++) {
      closeAll();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // 5 s, 10 s, 20 s... up to 5 minutes, not every 5 seconds.
    expect(t.clients.length).toBeLessThan(15);
    // The reads still work: the devices stay online.
    expect(t.deviceManager.updateDeviceStatus).not.toHaveBeenCalledWith("smart_life", "Plug", "offline");
    // A connection that lasts brings the short wait back.
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const before = t.clients.length;
    closeAll();
    await vi.advanceTimersByTimeAsync(5_100);
    expect(t.clients.length).toBe(before + 1);
  });

  it.each(["refused", "unreadable"] as const)("goes on without a device whose description is %s", async (answer) => {
    await begin({}, () => { t.state.bad = { id: "dev0", answer }; });
    expect(t.plugin.getStatus()).toBe("connected");
    expect(t.plugin.getStatusDetail()).toContain("could not describe: 1");
    expect(t.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ device: "Bad" }), expect.stringContaining("skipped"));
    expect(t.deviceManager.updateDeviceStatus).toHaveBeenCalledWith("smart_life", "Bad", "offline");
    await t.plugin.executeOrder({ sourceDeviceId: "Plug" }, "switch_1", true);
    expect(t.state.commands).toHaveLength(1);
    // Asked for again less and less often, then taken when Tuya answers.
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(t.state.asked).toBeGreaterThan(3);
    expect(t.state.asked).toBeLessThan(30);
    t.state.bad!.answer = "good";
    await vi.advanceTimersByTimeAsync(7 * 3_600_000);
    expect(t.clients.at(-1)!.topics).toContain("dev/dev0/pen");
    expect(t.plugin.getStatusDetail()).toBeNull();
  });

  it("keeps a renamed device, and never shows an offline one online", async () => {
    await begin();
    await t.plugin.stop();
    t.state.device = { ...t.state.device, name: "Renamed", online: false };
    t.deviceManager.updateDeviceData.mockClear();
    await t.plugin.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "Plug", "offline");
    expect(t.deviceManager.updateDeviceData).not.toHaveBeenCalled();
  });

  describe("a metering plug", () => {
    const METERED = { ...PLUG, status: [...PLUG.status, spec("add_ele", "Integer", { unit: "", scale: 3 })] };
    const beginPlug = (type = "sum") =>
      begin({}, () => {
        t.state.specs = METERED;
        t.state.reportTypes = [{ dp_code: "add_ele", report_type: type }];
        t.state.device.status = [
          { code: "switch_1", value: true }, { code: "cur_power", value: 1000 }, { code: "add_ele", value: 50 },
        ] as never;
      });
    const calls = () => t.deviceManager.updateDeviceData.mock.calls.map(([, , ...rest]) => rest);
    const report = (code: string, value: unknown, at?: number) =>
      t.live({ protocol: 4, data: { devId: "dev1", status: [{ code, value, t: at }] } });

    it("publishes each energy increment once, over the half hour it covers", async () => {
      await beginPlug();
      expect(calls()).toEqual([[{ switch_1: true, power: 100 }]]);
      const at = Date.now();
      report("add_ele", 50, at);
      report("add_ele", 50, at);
      expect(calls().slice(1)).toEqual([[{ energy: 50 }, Math.floor(at / 1000) - 1800]]);
      await vi.advanceTimersByTimeAsync(600_000);
      report("add_ele", 40, at + 600_000);
      expect(calls().at(-1)).toEqual([{ energy: 40 }, Math.floor(at / 1000)]);
    });

    it("does not count an increment again when the plug reports everything", async () => {
      await beginPlug();
      const energies = () => calls().filter(([data]) => "energy" in (data as object)).length;
      const full = (energy: number) =>
        t.live({ protocol: 4, data: { devId: "dev1", status: [{ code: "switch_1", value: true }, { code: "add_ele", value: energy }] } });
      full(50); // the one the cloud held at start
      expect(energies()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      report("add_ele", 50); // a new one, of the same value
      expect(energies()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      report("switch_1", true); // the same full report, in two messages
      report("add_ele", 50);
      expect(energies()).toBe(1);
      full(60);
      expect(energies()).toBe(2);
    });

    it("does not add up a counter that holds a total", async () => {
      await beginPlug("minux");
      expect(t.deviceManager.upsertFromDiscovery.mock.lastCall![2].data.at(-1)).toMatchObject({ key: "add_ele", category: "generic" });
    });

    it("does not publish an old measurement again, but lets a missed one through", async () => {
      await beginPlug();
      await t.plugin.refresh();
      expect(calls().at(-1)).toEqual([{ switch_1: true }]);
      t.state.device.status[1].value = 200 as never;
      await t.plugin.refresh();
      expect(calls().at(-1)).toEqual([{ switch_1: true, power: 20 }]);
    });

    it("does not take the zero of a plug that was off for its power now that it is on", async () => {
      await beginPlug();
      await t.plugin.stop();
      t.state.device.status[1].value = 0 as never;
      await t.plugin.start();
      await vi.advanceTimersByTimeAsync(20);
      expect(calls().at(-1)).toEqual([{ switch_1: true, power: null }]);
      report("cur_power", 0);
      expect(calls().at(-1)).toEqual([{ power: 0 }]);
    });

    it("draws nothing when off, and an unknown power when back on", async () => {
      await beginPlug();
      report("switch_1", false);
      expect(calls().at(-1)).toEqual([{ switch_1: false, power: 0, current: 0 }]);
      report("switch_1", true);
      expect(calls().at(-1)).toEqual([{ switch_1: true, power: null, current: null }]);
      await t.plugin.refresh();
      expect(calls().at(-1)).toEqual([{ switch_1: true }]);
      report("cur_power", 900);
      expect(calls().at(-1)).toEqual([{ power: 90 }]);
    });
  });

  describe("a thermostat that declares 0.1 °C", () => {
    const FINE = { ...TEMP, step: 1 };
    const beginThermostat = () =>
      begin({}, () => {
        t.state.specs = { functions: [spec("temp_set", "Integer", FINE)], status: [spec("temp_set", "Integer", FINE)] };
        t.state.device = { ...t.state.device, category: "wk", status: [{ code: "temp_set", value: 150 }] };
      });
    const step = () => (t.deviceManager.upsertFromDiscovery.mock.lastCall![2] as { orders: { step: number }[] }).orders[0].step;
    const report = (value: number) => t.live({ protocol: 4, data: { devId: "dev1", status: [{ code: "temp_set", value }] } });
    const order = (value: number) => t.plugin.executeOrder({ sourceDeviceId: "Plug" }, "temp_set", value);

    it("keeps 0.1 when the device applies it, even if an older report comes in between", async () => {
      await beginThermostat();
      await order(15.4);
      report(150);
      report(154);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(step()).toBe(0.1);
    });

    it("learns from a device that stays silent because its value did not change", async () => {
      await beginThermostat();
      await order(15.4);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(step()).toBe(0.5);
    });

    it("learns nothing from a device that went offline", async () => {
      await beginThermostat();
      await order(15.4);
      t.live({ protocol: 20, data: { bizCode: "offline", bizData: { devId: "dev1" } } });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(step()).toBe(0.1);
    });

    it("learns 0.5 from a device that cuts, keeps it across restarts, and forgets it when proven wrong", async () => {
      await beginThermostat();
      await order(15.4);
      report(150);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(step()).toBe(0.5);
      await order(20.3);
      expect(t.state.commands.at(-1)).toEqual({ commands: [{ code: "temp_set", value: 205 }] });
      await t.plugin.stop();
      await t.plugin.start();
      await vi.advanceTimersByTimeAsync(20);
      expect(step()).toBe(0.5);
      report(153);
      expect(step()).toBe(0.1);
    });
  });

  describe("over the local network too", () => {
    const calls = () => t.deviceManager.updateDeviceData.mock.calls.map(([, , ...rest]) => rest);
    const energies = () => calls().filter(([data]) => "energy" in (data as object));
    const beginBoth = () =>
      begin({}, () => {
        t.settings.set("integration.smart_life.local_devices", "plug = plug-1.local");
        t.state.device = { ...t.state.device, local_key: LOCAL_KEY } as never;
      });

    it("takes the key from the account, and the values from the device", async () => {
      await beginBoth();
      expect(t.opened).toMatchObject([{ host: "plug-1.local", deviceId: "dev1", localKey: LOCAL_KEY, protocolVersion: "3.3" }]);
      expect(calls().at(-1)).toEqual([{ switch_1: true, power: 17.3, current: 0.08, voltage: 235.1 }]);
      expect(t.deviceManager.upsertFromDiscovery.mock.lastCall![1]).toBe("smart_life");
      const declared = t.deviceManager.upsertFromDiscovery.mock.lastCall![2] as { data: { key: string }[] };
      expect(declared.data.map((d) => d.key)).toEqual(["switch_1", "power", "current", "voltage", "energy"]);
      const before = calls().length;
      t.live({ protocol: 4, data: { devId: "dev1", status: [{ code: "switch_1", value: false }] } });
      expect(calls()).toHaveLength(before);
    });

    it("counts a pushed increment once, equal ones too, but not the one a read repeats", async () => {
      await beginBoth();
      t.local.push({ "17": 9 });
      expect(energies()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(10_000);
      t.local.push({ "17": 9 });
      const first = Math.floor(Date.now() / 1000);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      t.local.push({ "17": 9 });
      expect(energies()).toEqual([[{ energy: 9 }, first - 1800], [{ energy: 9 }, first]]);
      expect(t.local.reads).toBe(1);
    });

    it("sends the orders there, and through the cloud when it is lost", async () => {
      await beginBoth();
      const order = t.plugin.executeOrder({ sourceDeviceId: "Plug" }, "switch_1", "OFF");
      await vi.advanceTimersByTimeAsync(1_000);
      await order;
      expect(t.local.writes).toEqual([{ "1": false }]);
      expect(t.state.commands).toEqual([]);
      t.local.lose();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "Plug", "online");
      await t.plugin.executeOrder({ sourceDeviceId: "Plug" }, "switch_1", "ON");
      expect(t.state.commands).toEqual([{ commands: [{ code: "switch_1", value: true }] }]);
      t.live({ protocol: 4, data: { devId: "dev1", status: [{ code: "switch_1", value: true }] } });
      expect(calls().at(-1)![0]).toMatchObject({ switch_1: true });
      t.local.down = false;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls().at(-1)![0]).toMatchObject({ power: 0, voltage: 235.1 });
    });

    it("reaches a device locally even when Tuya refuses to describe it", async () => {
      await begin({}, () => {
        t.state.bad = { id: "dev0", answer: "refused" };
        t.state.device = { ...t.state.device, local_key: LOCAL_KEY } as typeof t.state.device;
        t.settings.set("integration.smart_life.local_devices", "Bad = 127.0.0.1");
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.opened).toMatchObject([{ deviceId: "dev0" }]);
      expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "Bad", "online");
    });

    it("keeps a device online when only the cloud is lost", async () => {
      await beginBoth();
      t.state.down = true;
      t.clients[0].emit("close");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.plugin.getStatus()).toBe("disconnected");
      expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "Plug", "online");
    });
  });

  describe("over the local network alone", () => {
    const beginLocal = (settings: Record<string, string>, device: Dps = LOCAL_PLUG) =>
      begin({}, () => {
        t.settings.clear();
        for (const [k, v] of Object.entries(settings)) t.settings.set(`integration.smart_life.${k}`, v);
        t.local.state = device;
        t.state.down = true;
      });
    const alone = { local_devices: "dev1 = plug-1.local 3.4", local_secrets: LOCAL_KEY };

    it("needs no cloud", async () => {
      await beginLocal(alone);
      expect(t.plugin.getStatus()).toBe("connected");
      expect(t.opened).toMatchObject([{ deviceId: "dev1", protocolVersion: "3.4" }]);
      expect(t.deviceManager.updateDeviceData).toHaveBeenLastCalledWith("smart_life", "dev1", { switch_1: true, power: 17.3, current: 0.08, voltage: 235.1 });
      t.local.lose();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(t.plugin.getStatus()).toBe("disconnected");
      expect(t.deviceManager.updateDeviceStatus).toHaveBeenLastCalledWith("smart_life", "dev1", "offline");
    });

    it("keeps a steady thermostat fresh, and sets it by half degrees within its limits", async () => {
      await beginLocal(alone, { "1": true, "2": 200, "3": 195, "4": "Manual", "6": false, "114": 30, "115": 5 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.deviceManager.updateDeviceData).toHaveBeenLastCalledWith("smart_life", "dev1", { temp_set: 20, temp_current: 19.5 });
      const order = t.plugin.executeOrder({ sourceDeviceId: "dev1" }, "temp_set", 21.3);
      await vi.advanceTimersByTimeAsync(1_000);
      await order;
      expect(t.local.writes).toEqual([{ "2": 215 }]);
      await expect(t.plugin.executeOrder({ sourceDeviceId: "dev1" }, "temp_set", 31)).rejects.toThrow("between 5 and 30");
    });

    it("says what to correct, without the key", async () => {
      await beginLocal({ local_devices: "dev1 = plug-1.local" });
      expect(t.plugin.getStatusDetail()).toMatch(/need their local keys/);
      await beginLocal(alone, { "1": true, "99": 1 });
      expect(t.plugin.getStatus()).toBe("error");
      expect(t.plugin.getStatusDetail()).toMatch(/not supported over the local network/);
      expect(JSON.stringify(t.logger.error.mock.calls)).not.toContain(LOCAL_KEY);
    });
  });

  it("reads the local devices", () => {
    expect(readLocalDevices("Living room = a.local, id2=b.local 3.5", "")).toEqual([
      { ref: "Living room", host: "a.local", version: "3.3", key: null },
      { ref: "id2", host: "b.local", version: "3.5", key: null },
    ]);
    expect(readLocalDevices("", "")).toEqual([]);
    for (const bad of ["a.local", "x =", "x = a.local 9", "x = a, X = b"]) expect(() => readLocalDevices(bad, "")).toThrow();
    expect(() => readLocalDevices("x = a", "short")).toThrow("must be 16 characters, not 5");
    expect(() => readLocalDevices("x = a", `${LOCAL_KEY} ${LOCAL_KEY}`)).toThrow("2 for 1");
  });

  it("declares in the manifest the settings it reads", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { id: string; settings: unknown };
    expect([manifest.id, manifest.settings]).toEqual([setup().plugin.id, setup().plugin.getSettingsSchema()]);
  });

  it("says when the session code is not valid", async () => {
    await begin({}, () => t.settings.set("integration.smart_life.session_token", "nonsense"));
    expect(t.plugin.getStatus()).toBe("error");
  });
});

describe("with the user's own developer project", () => {
  const PROJECT = { access_id: "id", access_secret: "secret" };
  let plugin: ReturnType<typeof createPlugin> | undefined;

  const begin = async (over: Record<string, string> = PROJECT) => {
    const seen = { urls: [] as string[], bodies: [] as unknown[], on: false, logins: 0, voided: false };
    const settings = new Map(Object.entries(over).map(([k, v]) => [`integration.smart_life.${k}`, v]));
    const device = (id: string) => ({
      id, name: id, category: "cz", online: true, status: [{ code: "switch_1", value: seen.on }],
    });
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? "");
      const token = headers.get("access_token") ?? "";
      const path = url.pathname + decodeURIComponent(url.search);
      seen.urls.push(url.host + path);
      const answer = (reply: object) => new Response(JSON.stringify(reply));
      if (headers.get("sign") !== sign({ accessId: "id", accessSecret: "secret", host: "" }, token, headers.get("t")!, init!.method!, path, body))
        return answer({ success: false, code: 1004, msg: "sign invalid" });
      if (url.pathname === "/v1.0/token") {
        seen.voided = false;
        return answer({ success: true, result: { access_token: `tok${++seen.logins}`, expire_time: 7200 } });
      }
      if (seen.voided) return answer({ success: false, code: 1010, msg: "token invalid" });
      if (body) seen.bodies.push(JSON.parse(body));
      let result: unknown = true;
      if (url.pathname.endsWith("/associated-users/devices"))
        result = url.searchParams.has("last_row_key")
          ? { devices: [device("dev2")], has_more: false }
          : { devices: [device("dev1")], has_more: true, last_row_key: "a=/b" };
      else if (url.pathname.endsWith("/specification")) result = PLUG;
      return answer({ success: true, result });
    }) as typeof fetch;
    const connectFn = vi.fn();
    const deviceManager = { upsertFromDiscovery: vi.fn(), updateDeviceData: vi.fn(), updateDeviceStatus: vi.fn() };
    plugin = createPlugin(
      { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, eventBus: { emit: vi.fn() }, deviceManager, pluginDir: "/tmp",
        settingsManager: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) } },
      fetchFn, connectFn,
    );
    await plugin.start();
    await vi.advanceTimersByTimeAsync(20);
    return { seen, connectFn, deviceManager };
  };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
  afterEach(async () => { await plugin?.stop(); vi.useRealTimers(); });

  it("signs as Tuya's own SDK does", () => {
    const project = { accessId: "id", accessSecret: "secret", host: "" };
    expect(sign(project, "tok", "1700000000000", "GET", "/v1.0/x?last_row_key=a=/b&size=50")).toBe(
      "5EC40F56114B34A69EF64BB92F398C3DDDE4BDAE16342C15C5D72AB4FD2ED40F",
    );
  });

  it("reads every page of devices, without a live connection", async () => {
    const t = await begin();
    expect(plugin!.getStatus()).toBe("connected");
    expect(t.seen.urls[0]).toBe("openapi.tuyaeu.com/v1.0/token?grant_type=1");
    expect(t.connectFn).not.toHaveBeenCalled();
    expect(t.deviceManager.updateDeviceStatus.mock.calls.map(([, name]) => name)).toEqual(["dev1", "dev2"]);
  });

  it("sends an order, with a new token when the old one was voided", async () => {
    const t = await begin();
    t.seen.voided = true;
    await plugin!.executeOrder({ sourceDeviceId: "dev1" }, "switch_1", true);
    expect(t.seen.logins).toBe(2);
    expect(t.seen.bodies.at(-1)).toEqual({ commands: [{ code: "switch_1", value: true }] });
  });

  it("confirms an order, and sees a change made elsewhere", async () => {
    const t = await begin();
    const last = () => t.deviceManager.updateDeviceData.mock.lastCall![2] as { switch_1: boolean };
    await plugin!.executeOrder({ sourceDeviceId: "dev1" }, "switch_1", true);
    t.seen.on = true;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(last().switch_1).toBe(true);
    t.seen.on = false;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(last().switch_1).toBe(false);
  });

  it("wins over a session code, and says what to check when Tuya refuses it", async () => {
    await begin({ session_token: encodeSession(session()), access_id: "id", access_secret: "wrong" });
    expect(plugin!.getStatusDetail()).toMatch(/sign invalid.*developer project/);
  });

  it("refuses an unknown data center", async () => {
    await begin({ ...PROJECT, region: "mars" });
    expect(plugin!.getStatus()).toBe("error");
  });
});
