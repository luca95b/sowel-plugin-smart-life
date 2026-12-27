/**
 * Profile `metering_plug`: Tuya's common one-socket plug with metering.
 *
 * Scales checked on a real "Smart socket", protocol 3.3. DP 17 is not a total:
 * each value is the energy used since the previous one.
 */

import type { DiscoveredOrder } from "../../mapping.js";
import type { Dps, EncodeResult, ProductProfile } from "./profile.js";
import { round, toBoolean, toNumber } from "./values.js";

const DP = { on: "1", energy: "17", current: "18", power: "19", voltage: "20" } as const;
const REQUIRED_DPS = [DP.on, DP.current, DP.power, DP.voltage] as const;

export const meteringPlug: ProductProfile = {
  id: "metering_plug",
  model: "Metering plug",
  requiredDps: REQUIRED_DPS,
  namedDps: Object.values(DP),
  pushesChanges: true,
  liveKeys: ["power", "current", "voltage"],

  match(dps: Dps): boolean {
    return (
      typeof dps[DP.on] === "boolean" &&
      [DP.current, DP.power, DP.voltage].every((id) => typeof dps[id] === "number")
    );
  },

  data: [
    { key: "switch_1", type: "boolean", category: "on_off_state" },
    { key: "power", type: "number", category: "power", unit: "W" },
    { key: "current", type: "number", category: "current", unit: "A" },
    { key: "voltage", type: "number", category: "voltage", unit: "V" },
    { key: "energy", type: "number", category: "energy", unit: "Wh" },
  ],

  orders(): DiscoveredOrder[] {
    return [
      {
        key: "switch_1",
        type: "boolean",
        category: "toggle_power",
        valueOn: true,
        valueOff: false,
      },
    ];
  },

  decode(dps: Dps): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const on = toBoolean(dps[DP.on]);
    if (on !== null) out.switch_1 = on;
    const power = toNumber(dps[DP.power]);
    if (power !== null) out.power = on === false ? 0 : round(power / 10, 1);
    const current = toNumber(dps[DP.current]);
    if (current !== null) out.current = on === false ? 0 : round(current / 1000, 3);
    const voltage = toNumber(dps[DP.voltage]);
    if (voltage !== null) out.voltage = round(voltage / 10, 1);
    return out;
  },

  energyIncrement(pushed: Dps): number | null {
    return toNumber(pushed[DP.energy]);
  },

  encode(orderKey: string, value: unknown): EncodeResult {
    if (orderKey !== "switch_1") return { ok: false, reason: `unknown order ${orderKey}` };
    const on = toBoolean(value);
    return on === null
      ? { ok: false, reason: `switch_1 expects a boolean, got ${String(value)}` }
      : { ok: true, write: { [DP.on]: on } };
  },
};
