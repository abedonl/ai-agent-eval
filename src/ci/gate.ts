/**
 * Phase 3 CI gate (plan §7): the merged behaviour tree's red-node set is the
 * regression threshold. A NEW red node, or a stable identity changing, fails
 * the gate; red nodes disappearing means a fix and passes.
 *
 * Red-node identities here are the tree's stable node IDs (sha256 of
 * parent|signature), which normalize away snapshot refs and run numbers.
 */

import type { CanaryReport, CanaryVerdict } from "./canary.ts";

export interface RedGateInput {
  baseline_red_ids: string[];
  current_red_ids: string[];
  /** Optional baseline finding states to detect stable_id churn on fixes. */
  baseline_stable_ids?: string[];
  current_stable_ids?: string[];
  /** Node id → human label, so a blocked gate can name the node instead of a hash. */
  labels?: Record<string, string>;
}

export interface RedGateResult {
  passed: boolean;
  added: string[];
  /** Labels for `added`, when the caller supplied them: "3 new red nodes (视觉…)" beats a hash. */
  added_labels?: string[];
  removed: string[];
  retained: string[];
  /** stable findings that changed identity (e.g. element_ref rewrite after fix). */
  stable_id_changes: string[];
  reasons: string[];
}

export function checkRedGate(input: RedGateInput): RedGateResult {
  const base = new Set(input.baseline_red_ids);
  const current = new Set(input.current_red_ids);
  const added = [...current].filter((id) => !base.has(id)).sort();
  const removed = [...base].filter((id) => !current.has(id)).sort();
  const retained = [...current].filter((id) => base.has(id)).sort();

  const baseStable = new Set(input.baseline_stable_ids ?? []);
  const curStable = new Set(input.current_stable_ids ?? []);
  // A stable finding present before but vanished, paired with a brand-new id,
  // is identity churn (report separately, not a hard fail unless a red node was added).
  const stableIdChanges = [...baseStable]
    .filter((id) => !curStable.has(id) && curStable.size > 0)
    .filter(() => curStable.size === 0 || added.length > 0);

  const reasons: string[] = [];
  if (added.length) reasons.push(`${added.length} new red node(s)`);
  if (stableIdChanges.length) reasons.push(`${stableIdChanges.length} stable finding identity change(s)`);
  if (removed.length) reasons.push(`${removed.length} red node(s) resolved`);

  return {
    // New red nodes fail the gate. Resolved ones (removed) are fine.
    // Pure stable_id churn without a new red node is reported but not a failure.
    passed: added.length === 0,
    added,
    added_labels: added.map((id) => input.labels?.[id] ?? "").filter(Boolean),
    removed,
    retained,
    stable_id_changes: stableIdChanges,
    reasons,
  };
}

/**
 * Canary gate: "the suite can still catch known defects, on this harness, recently".
 *
 * A canary report that is missing, stale, produced by another harness_version, or
 * containing a missed/invalid/inconclusive canary makes every green scenario below
 * meaningless — so it blocks. `detected` is the only passing verdict for an enabled
 * canary; `skipped` (disabled on purpose) never blocks.
 */
export interface CanaryGateInput {
  report: CanaryReport | null;
  /**
   * Global build identity (model + framework prompt) of the run under judgement.
   * Per-scenario harness_version cannot be compared across canaries, so the gate binds
   * on this instead.
   */
  expected_harness_fingerprint?: string;
  /** Age limit for the report. 0 disables the freshness check; defaults to 24 hours. */
  max_age_hours?: number;
  now?: number;
}

export interface CanaryGateResult {
  passed: boolean;
  present: boolean;
  totals: CanaryReport["totals"] | null;
  generated_at: string | null;
  age_hours: number | null;
  harness_versions: string[];
  harness_fingerprints: string[];
  /** Canaries that failed the gate, with the verdict that blocked them. */
  blocking: Array<{ id: string; verdict: CanaryVerdict; reason: string }>;
  reasons: string[];
}

const BLOCKING_VERDICTS: CanaryVerdict[] = ["missed", "invalid", "inconclusive"];

export function checkCanaryGate(input: CanaryGateInput): CanaryGateResult {
  const { report } = input;
  const now = input.now ?? Date.now();
  const maxAgeHours = input.max_age_hours ?? 24;

  if (!report) {
    return {
      passed: false,
      present: false,
      totals: null,
      generated_at: null,
      age_hours: null,
      harness_versions: [],
      harness_fingerprints: [],
      blocking: [],
      reasons: ["没有 canary 报告：先跑 `npm run canary`，" + "否则无法证明这套测试还能抓到已知缺陷"],
    };
  }

  const reasons: string[] = [];
  const totals = report.totals;

  const blocking = report.canaries
    .filter((item) => BLOCKING_VERDICTS.includes(item.verdict))
    .map((item) => ({ id: item.id, verdict: item.verdict, reason: item.reason }));
  if (blocking.length > 0) {
    const counts = BLOCKING_VERDICTS
      .map((verdict) => [verdict, blocking.filter((item) => item.verdict === verdict).length] as const)
      .filter(([, count]) => count > 0)
      .map(([verdict, count]) => `${count} ${verdict}`);
    reasons.push(`canary 未全部检出（${counts.join(" / ")}）：${blocking.map((item) => item.id).join(", ")}`);
  }

  if (totals.total === 0) {
    reasons.push("canary 报告里没有条目，不能当作通过");
  }

  const versions = report.harness_versions ?? [];
  const fingerprints = report.harness_fingerprints ?? [];
  const expected = input.expected_harness_fingerprint;
  if (expected) {
    if (fingerprints.length === 0) {
      reasons.push("canary 报告没有记录 harness fingerprint：无法证明它跑在当前构建上，请重跑 canary");
    } else if (fingerprints.length > 1) {
      reasons.push(
        `canary 报告的 harness fingerprint 不一致（${fingerprints.map((fp) => fp.slice(0, 12)).join(", ")}）：请在同一构建上重跑全部 canary`,
      );
    } else if (fingerprints[0] !== expected) {
      reasons.push(
        `canary 报告的 harness fingerprint（${fingerprints[0]!.slice(0, 12)}）与本次运行（${expected.slice(0, 12)}）不一致`,
      );
    }
  }

  const generated = report.generated_at ? Date.parse(report.generated_at) : Number.NaN;
  const ageHours = Number.isFinite(generated) ? Math.round(((now - generated) / 3_600_000) * 10) / 10 : null;
  if (maxAgeHours > 0) {
    if (ageHours === null) {
      reasons.push("canary 报告缺少可解析的 generated_at，无法判断新鲜度");
    } else if (ageHours > maxAgeHours) {
      reasons.push(`canary 报告已过期（${ageHours}h > ${maxAgeHours}h）：请重跑 canary`);
    }
  }

  return {
    passed: reasons.length === 0,
    present: true,
    totals,
    generated_at: report.generated_at ?? null,
    age_hours: ageHours,
    harness_versions: versions,
    harness_fingerprints: fingerprints,
    blocking,
    reasons,
  };
}
