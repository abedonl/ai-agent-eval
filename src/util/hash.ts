import { createHash } from "node:crypto";

/** Recursively sort object keys and drop undefined values so equal inputs serialize identically. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) out[key] = sortValue(source[key]);
    }
    return out;
  }
  return value;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/** stable_id uses logical element role, never a physical ref or variant (plan §4.4). */
export function stableId(parts: {
  appId: string;
  feature: string;
  elementRole: string;
  phenomenonType: string;
}): string {
  return sha256Hex(
    canonicalJson([parts.appId, parts.feature, parts.elementRole, parts.phenomenonType]),
  );
}
