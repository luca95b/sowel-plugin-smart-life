/**
 * Everything product-specific about a device reached over the local network, where data points only
 * have numbers. Pure: no I/O, no timers. The keys are those the cloud gives for the same product, so
 * that a device is the same one in Sowel either way.
 */

import type { DiscoveredData, DiscoveredOrder } from "../../mapping.js";

/** Data point number → raw value. */
export type Dps = Record<string, unknown>;

export type EncodeResult = { ok: true; write: Dps } | { ok: false; reason: string };

export interface ProductProfile {
  readonly id: string;
  readonly model: string;
  /** For the log line of a device nothing matches. */
  readonly requiredDps: readonly string[];
  match(dps: Dps): boolean;
  /**
   * The device reports every change by itself and is read only on connection: asking a metering plug
   * makes it report its last energy increment again, to Tuya's cloud too. While connected, what it
   * last said is what it holds.
   */
  readonly pushesChanges?: boolean;
  /** DPs to ask for by number, for a device that refuses the general query. */
  readonly namedDps?: readonly string[];
  /** Published at each read even when unchanged: Sowel takes them for stale otherwise. */
  readonly liveKeys: readonly string[];
  readonly data: DiscoveredData[];
  /** Ranges may come from the device. */
  orders(dps: Dps): DiscoveredOrder[];
  decode(dps: Dps): Record<string, unknown>;
  encode(orderKey: string, value: unknown, dps: Dps): EncodeResult;
  /** Energy in Wh carried by one spontaneous message, for a device that sends increments. */
  energyIncrement?(pushed: Dps): number | null;
}
