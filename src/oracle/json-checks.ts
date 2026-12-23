/**
 * Field-level JSON comparisons shared by `http_json` expects and API contract cases.
 *
 * They must agree on purpose: the same fact asserted through an expect and through an API
 * case has to mean the same thing, or two reports of the same response can disagree.
 */

export interface JsonCheckSpec {
  /** Primitive equality; objects/arrays compare by JSON text. */
  eq?: string | number | boolean | null;
  gte?: number;
  lte?: number;
  /** Array/string length, or a numeric field that already holds the number. */
  length_eq?: number;
  exists?: boolean;
}

/** Human-readable comparison summary, e.g. "eq 1, >= 2". */
export function describeJsonChecks(spec: JsonCheckSpec): string {
  const parts: string[] = [];
  if (spec.exists !== undefined) parts.push(`exists=${spec.exists}`);
  if (spec.eq !== undefined) parts.push(`eq ${JSON.stringify(spec.eq)}`);
  if (spec.gte !== undefined) parts.push(`>= ${spec.gte}`);
  if (spec.lte !== undefined) parts.push(`<= ${spec.lte}`);
  if (spec.length_eq !== undefined) parts.push(`length == ${spec.length_eq}`);
  return parts.join(", ");
}

export function applyJsonChecks(value: unknown, spec: JsonCheckSpec): { ok: boolean; details: string[] } {
  const details: string[] = [];
  let ok = true;
  if (spec.exists !== undefined) {
    // `undefined` is the only "absent" signal: a null value exists on purpose.
    const exists = value !== undefined;
    if (exists !== spec.exists) ok = false;
    details.push(`exists=${exists}`);
  }
  if (spec.eq !== undefined) {
    if (JSON.stringify(value) !== JSON.stringify(spec.eq)) ok = false;
    details.push(`eq ${JSON.stringify(spec.eq)}`);
  }
  if (spec.gte !== undefined) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < spec.gte) ok = false;
    details.push(`>= ${spec.gte}`);
  }
  if (spec.lte !== undefined) {
    const number = Number(value);
    if (!Number.isFinite(number) || number > spec.lte) ok = false;
    details.push(`<= ${spec.lte}`);
  }
  if (spec.length_eq !== undefined) {
    const length = Array.isArray(value) || typeof value === "string"
      ? value.length
      : typeof value === "number" ? value : undefined;
    if (length !== spec.length_eq) ok = false;
    details.push(`length == ${spec.length_eq}`);
  }
  return { ok, details };
}
