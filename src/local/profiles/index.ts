/** The products supported over the local network. */

import type { TransportOptions } from "../transport.js";
import { ledluxThermostat } from "./ledlux-thermostat.js";
import { meteringPlug } from "./metering-plug.js";
import type { ProductProfile } from "./profile.js";

export const PROFILES: readonly ProductProfile[] = [meteringPlug, ledluxThermostat];

const named = PROFILES.filter((profile) => profile.namedDps);

/** What the transport asks a device that refuses the general query. */
export const NAMED_QUERY: Pick<TransportOptions, "namedDps" | "isWhole"> = {
  namedDps: named.flatMap((profile) => profile.namedDps ?? []),
  isWhole: (dps) => named.some((profile) => profile.match(dps)),
};
