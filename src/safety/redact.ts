import { sha256Hex } from "../util/hash.ts";

/**
 * PII redaction for everything the harness persists or sends out.
 *
 * run.json, trace.jsonl and the judge payload all carried raw phone numbers, test-account
 * passwords and page text verbatim. That is a real leak: artifacts are committed, shared and
 * replayed, and the judge call leaves the building. Masking keeps the artifacts diagnostic —
 * two different numbers still look different, the same number still looks the same — while the
 * actual digits stop travelling.
 */

export type PiiMode = "mask" | "hash" | "off";
export type PiiKind = "phone" | "email" | "id_card" | "secret" | "literal";

export interface Redactor {
  readonly mode: PiiMode;
  text(input: string): string;
  /** Walks strings inside objects/arrays, so a field name never has to be taught. */
  deep<T>(value: T): T;
  /** How many replacements were made, per kind; recorded in run.json. */
  counts(): Record<PiiKind, number>;
  /** Total replacements, for a one-line report. */
  total(): number;
}

interface Replacement {
  kind: PiiKind;
  re: RegExp;
  /** `value` is the raw match; returns the replacement text. */
  render(value: string, match: RegExpExecArray): string;
}

function hashToken(kind: PiiKind, value: string): string {
  return `<${kind}:${sha256Hex(value).slice(0, 8)}>`;
}

/** Keep enough of the value to stay debuggable, hide the rest. */
export function maskPhone(value: string): string {
  return `${value.slice(0, 3)}****${value.slice(-4)}`;
}

export function maskEmail(value: string): string {
  const at = value.lastIndexOf("@");
  if (at <= 0) return "***";
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  return `${local.slice(0, 1)}***@${domain}`;
}

export function maskIdCard(value: string): string {
  return `${value.slice(0, 3)}${"*".repeat(Math.max(0, value.length - 7))}${value.slice(-4)}`;
}

const REPLACEMENTS: Replacement[] = [
  {
    kind: "phone",
    // A CN mobile number is 11 digits starting with 1[3-9]; the boundaries keep it from
    // chewing a longer digit run (order ids, timestamps).
    re: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    render: (value) => maskPhone(value),
  },
  {
    kind: "id_card",
    re: /(?<!\d)\d{17}[\dXx](?!\d)/g,
    render: (value) => maskIdCard(value),
  },
  {
    kind: "email",
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    render: (value) => maskEmail(value),
  },
  {
    kind: "secret",
    // Bearer tokens, provider keys, and password values in JSON/query form.
    re: /\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g,
    render: () => "***",
  },
  {
    kind: "secret",
    // Covers JSON (`"password":"x"`), YAML/env (`password: x`) and query (`password=x`) forms.
    re: /("?(?:password|passwd|pwd|token|secret|api_key)"?\s*[:=]\s*"?)([^"',\s}]{1,})("?)/gi,
    render: (value, match) => `${match[1]}***${match[3]}`,
  },
];

function renderFor(kind: PiiKind, mode: Exclude<PiiMode, "off">, replacement: Replacement): Replacement["render"] {
  return (value: string, match: RegExpExecArray) => {
    if (mode === "hash") return hashToken(kind, value);
    return replacement.render(value, match);
  };
}

export function createRedactor(options: { mode?: PiiMode; extraLiterals?: string[] } = {}): Redactor {
  const mode: PiiMode = options.mode ?? "mask";
  const literals = (options.extraLiterals ?? []).filter(Boolean);
  const counts: Record<PiiKind, number> = { phone: 0, email: 0, id_card: 0, secret: 0, literal: 0 };

  const text = (input: string): string => {
    if (mode === "off" || !input) return input;
    let output = input;
    for (const literal of literals) {
      if (!output.includes(literal)) continue;
      // A configured literal is a known secret: it is removed whole, not partly shown. Mask
      // mode still leaves a marker so a reader can see that a configured value was there.
      const replacement = mode === "hash" ? hashToken("literal", literal) : "***";
      counts.literal += output.split(literal).length - 1;
      output = output.split(literal).join(replacement);
    }
    for (const replacement of REPLACEMENTS) {
      const render = renderFor(replacement.kind, mode === "hash" ? "hash" : "mask", replacement);
      replacement.re.lastIndex = 0;
      output = output.replace(replacement.re, (value, ...rest) => {
        counts[replacement.kind] += 1;
        const match = [value, ...rest] as unknown as RegExpExecArray;
        return render(value, match);
      });
    }
    return output;
  };

  const deep = <T>(value: T): T => {
    if (mode === "off") return value;
    if (typeof value === "string") return text(value) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => deep(item)) as unknown as T;
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) out[key] = deep(inner);
      return out as unknown as T;
    }
    return value;
  };

  return {
    mode,
    text,
    deep,
    counts: () => ({ ...counts }),
    total: () => Object.values(counts).reduce((sum, item) => sum + item, 0),
  };
}

/**
 * Fields of run.json that carry user-entered data. Redaction is targeted on purpose: hashes,
 * fingerprints and ids are hex strings, and a blanket regex over them could rewrite a baseline
 * key by accident — masking a phone number must never change what a run is compared against.
 */
export const ARTIFACT_PII_KEYS = [
  "agent_final_text",
  "submitted_phones",
  "data",
  "feedback",
  "step_results",
  "expect",
  "judge",
  "harness_reason",
  "harness_notes",
  "error",
  "signal",
  "fixture_results",
] as const;

export function redactArtifact<T extends Record<string, unknown>>(payload: T, redactor: Redactor): T {
  if (redactor.mode === "off") return payload;
  const out: Record<string, unknown> = { ...payload };
  for (const key of ARTIFACT_PII_KEYS) {
    if (key in out) out[key] = redactor.deep(out[key]);
  }
  return out as T;
}
