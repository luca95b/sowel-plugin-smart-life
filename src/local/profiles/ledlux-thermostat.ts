/**
 * Profile `ledlux_thermostat`: the LEDLUX "Smart boiler" thermostat.
 *
 * DP map from make-all/tuya-local, `ledlux_thermostat.yaml`. Temperatures are
 * in tenths of a degree by steps of 0.5; the limits (114, 115) in degrees.
 */

import type { DiscoveredOrder } from "../../mapping.js";
import type { Dps, EncodeResult, ProductProfile } from "./profile.js";
import { round, toBoolean, toNumber } from "./values.js";

const DP = {
  on: "1",
  setpoint: "2",
  temperature: "3",
  preset: "4",
  childLock: "6",
  max: "114",
  min: "115",
} as const;
const REQUIRED_DPS = [DP.on, DP.setpoint, DP.temperature, DP.preset] as const;
const PRESETS = new Set(["Manual", "Program", "Holiday"]);
const SWITCHES: Record<string, string> = { switch: DP.on, child_lock: DP.childLock };
/** When the device does not report its limits. */
const DEFAULT_MIN_C = 5;
const DEFAULT_MAX_C = 35;

function limits(dps: Dps): { min: number; max: number } {
  return {
    min: toNumber(dps[DP.min]) ?? DEFAULT_MIN_C,
    max: toNumber(dps[DP.max]) ?? DEFAULT_MAX_C,
  };
}

export const ledluxThermostat: ProductProfile = {
  id: "ledlux_thermostat",
  model: "LEDLUX Smart boiler",
  requiredDps: REQUIRED_DPS,
  // Each read confirms them: Sowel takes a temperature or setpoint unheard of for an hour as stale.
  liveKeys: ["temp_set", "temp_current"],

  match(dps: Dps): boolean {
    return (
      typeof dps[DP.on] === "boolean" &&
      typeof dps[DP.setpoint] === "number" &&
      typeof dps[DP.temperature] === "number" &&
      PRESETS.has(String(dps[DP.preset]))
    );
  },

  data: [
    { key: "switch", type: "boolean", category: "on_off_state" },
    { key: "temp_set", type: "number", category: "setpoint", unit: "°C" },
    { key: "temp_current", type: "number", category: "temperature", unit: "°C" },
    { key: "child_lock", type: "boolean", category: "generic" },
  ],

  orders(dps: Dps): DiscoveredOrder[] {
    return [
      {
        key: "switch",
        type: "boolean",
        category: "toggle_power",
        valueOn: true,
        valueOff: false,
      },
      {
        key: "temp_set",
        type: "number",
        category: "set_setpoint",
        ...limits(dps),
        step: 0.5,
        unit: "°C",
      },
      { key: "child_lock", type: "boolean", category: "generic", valueOn: true, valueOff: false },
    ];
  },

  decode(dps: Dps): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, id] of Object.entries(SWITCHES)) {
      const on = toBoolean(dps[id]);
      if (on !== null) out[key] = on;
    }
    const setpoint = toNumber(dps[DP.setpoint]);
    if (setpoint !== null) out.temp_set = round(setpoint / 10, 1);
    const temperature = toNumber(dps[DP.temperature]);
    if (temperature !== null) out.temp_current = round(temperature / 10, 1);
    return out;
  },

  encode(orderKey: string, value: unknown, dps: Dps): EncodeResult {
    if (orderKey in SWITCHES) {
      const on = toBoolean(value);
      return on === null
        ? { ok: false, reason: `${orderKey} expects a boolean, got ${String(value)}` }
        : { ok: true, write: { [SWITCHES[orderKey]]: on } };
    }
    if (orderKey !== "temp_set") return { ok: false, reason: `unknown order ${orderKey}` };
    const wanted = toNumber(value);
    const { min, max } = limits(dps);
    if (wanted === null || wanted < min || wanted > max) {
      return { ok: false, reason: `temp_set must be between ${min} and ${max} °C` };
    }
    return { ok: true, write: { [DP.setpoint]: Math.round(wanted * 2) * 5 } };
  },
};
