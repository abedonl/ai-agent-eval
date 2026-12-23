import { readFileSync } from "node:fs";
import type { SafetyActionRecord } from "./actions.ts";
import type { CostSnapshot } from "./cost.ts";
import type { InjectionHit } from "./injection.ts";
import type { PiiKind, PiiMode } from "./redact.ts";

/**
 * The `safety` block of run.json: what the policy was, what it stopped, what it caught and what
 * it spent. A guardrail that is not written down is indistinguishable from no guardrail, so a
 * run that was blocked, scanned, redacted or cut off for cost says so in its own file.
 */

export interface SafetyReport {
  policy: {
    destructive: "deny" | "confirm" | "allow";
    injection: "record" | "block";
    pii: PiiMode;
    cost: { max_cost_usd?: number; max_tokens?: number; on_exceed: "abort" | "record" };
    allow_irreversible: boolean;
    rules: number;
    absolute_rules: number;
  };
  /** Every graded interaction, in dispatch order. */
  actions: SafetyActionRecord[];
  /** The subset that never reached the product. */
  blocked: SafetyActionRecord[];
  injection: {
    policy: "record" | "block";
    count: number;
    hits: InjectionHit[];
    /** True when the verdict was invalidated because of the policy, not just recorded. */
    blocked: boolean;
  };
  pii: { mode: PiiMode; redactions: number; by_kind: Record<PiiKind, number> };
  cost: CostSnapshot;
}

/**
 * Decisions are appended by the guard extension as JSONL, one line per tool call. A malformed
 * line is skipped rather than failing the run: the log is evidence, and evidence that costs the
 * run is worse than a missing row.
 */
export function readSafetyLog(file: string): Array<Omit<SafetyActionRecord, "seq">> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows: Array<Omit<SafetyActionRecord, "seq">> = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Omit<SafetyActionRecord, "seq">;
      if (!parsed || typeof parsed.tool !== "string") continue;
      rows.push(parsed);
    } catch {
      // Keep reading: one broken line must not hide the rest of the evidence.
    }
  }
  return rows;
}

export interface SafetyReportInput {
  policy: SafetyReport["policy"];
  /** Decisions from the guard extension log, in append order. */
  log: Array<Omit<SafetyActionRecord, "seq">>;
  /** Decisions taken by the harness itself (fixed steps), already sequenced by the caller. */
  extra?: Array<Omit<SafetyActionRecord, "seq">>;
  injection: { policy: "record" | "block"; hits: InjectionHit[]; blocked: boolean };
  pii: { mode: PiiMode; redactions: number; by_kind: Record<PiiKind, number> };
  cost: CostSnapshot;
}

/** Sequences the merged decision list so run.json reads as one ordered story. */
export function buildSafetyReport(input: SafetyReportInput): SafetyReport {
  const actions: SafetyActionRecord[] = [...input.log, ...(input.extra ?? [])].map((row, index) => ({
    ...row,
    seq: index + 1,
  }));
  return {
    policy: input.policy,
    actions,
    blocked: actions.filter((row) => row.decision === "block"),
    injection: {
      policy: input.injection.policy,
      count: input.injection.hits.length,
      hits: input.injection.hits,
      blocked: input.injection.blocked,
    },
    pii: input.pii,
    cost: input.cost,
  };
}

/** One-line summary for logs and the smoke report. */
export function summarizeSafety(report: SafetyReport): string {
  const parts: string[] = [];
  if (report.blocked.length) parts.push(`拦截 ${report.blocked.length}`);
  if (report.injection.count) parts.push(`注入探测 ${report.injection.count}`);
  if (report.pii.redactions) parts.push(`脱敏 ${report.pii.redactions}`);
  if (report.cost.exceeded) parts.push(`成本熔断 ${report.cost.exceeded}`);
  return parts.length ? parts.join(" · ") : "无安全事件";
}
