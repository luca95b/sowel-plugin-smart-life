/** Reading of raw DP and order values, shared by the profiles. */

export function toNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function toBoolean(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (raw === 1 || raw === 0) return raw === 1;
  if (typeof raw === "string") {
    // Sowel's on/off surfaces send "ON"/"OFF" (spec 002 FR5).
    const s = raw.trim().toLowerCase();
    if (s === "1" || s === "true" || s === "on") return true;
    if (s === "0" || s === "false" || s === "off") return false;
  }
  return null;
}

export function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
