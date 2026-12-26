/** The "Local devices" and "Local keys" settings. Never logs; errors never hold a key. */

export interface LocalDevice {
  /** The device's name in the app, or its Tuya id. */
  ref: string;
  host: string;
  version: string;
  /** Null: taken from the cloud sign-in. */
  key: string | null;
}

const VERSIONS = ["3.3", "3.4", "3.5"];
const KEY_LENGTH = 16;

/** `devices`: "name or id = address [version]", separated by commas. `keys`: in the same order, by spaces. */
export function readLocalDevices(devices: string, keys: string): LocalDevice[] {
  const entries = devices.split(",").map((entry) => entry.trim()).filter(Boolean);
  const keyList = keys.split(/\s+/).filter(Boolean);
  if (keyList.length > 0 && keyList.length !== entries.length) {
    throw new Error(`Local keys: ${keyList.length} for ${entries.length} local devices`);
  }
  const bad = keyList.findIndex((key) => key.length !== KEY_LENGTH);
  if (bad >= 0) throw new Error(`Local key ${bad + 1} must be ${KEY_LENGTH} characters, not ${keyList[bad].length}`);
  const list = entries.map((entry, i) => {
    const at = entry.lastIndexOf("=");
    const ref = entry.slice(0, Math.max(at, 0)).trim();
    const [host, version = "3.3", ...rest] = entry.slice(at + 1).trim().split(/\s+/);
    if (!ref || !host || rest.length > 0 || !VERSIONS.includes(version)) {
      throw new Error(`Local device ${i + 1} must read "name = address", with 3.4 or 3.5 after it if needed`);
    }
    return { ref, host, version, key: keyList[i] ?? null };
  });
  if (new Set(list.map((d) => d.ref.toLowerCase())).size < list.length) throw new Error("A local device is listed twice");
  return list;
}
