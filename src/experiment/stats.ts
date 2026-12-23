import type { HarnessStatus, ProductVerdict, RunOutcome } from "../run/explore.ts";
import type { ArmLabel } from "./schema.ts";

/** One run as consumed by the product-variant experiment analyser. */
export interface ExperimentRunRecord {
  arm: ArmLabel;
  persona_id: string;
  scenario_id: string;
  replicate: number;
  run_id: string;
  run_seed: number;
  outcome: RunOutcome;
  duration_ms: number;
  variant_app: string;
  /**
   * Three-way verdict (same source as flake / run.json). Optional because summaries produced
   * before the split only carry the legacy `outcome`; those runs fall back to it.
   */
  product_verdict?: ProductVerdict | null;
  harness_status?: HarnessStatus | null;
  orders_total?: number | null;
  duplicate_submit?: boolean;
  budget_exceeded?: string | null;
  oracle_conflict?: boolean;
  judge_achieved?: boolean | null;
  schedule_position?: number;
  order_source?: string;
}

/**
 * Project the three-way verdict back onto the legacy outcome scale used by McNemar / arm stats.
 * `unknown` and harness failures are treated as `error`, i.e. not a valid product observation:
 * a run that never finished must not be counted as "B failed".
 */
export function effectiveOutcome(
  run: Pick<ExperimentRunRecord, "outcome" | "product_verdict" | "harness_status">,
): RunOutcome {
  if (!run.product_verdict || !run.harness_status) return run.outcome;
  // Any harness-level failure (including "abandoned") is an unjudgeable run, not a product
  // observation: projecting it to "abandoned" would add it to not_achieved_rate.
  if (run.harness_status !== "completed") return "error";
  if (run.product_verdict === "pass") return "achieved";
  if (run.product_verdict === "fail") return "false_success";
  return "error";
}

export interface PairRecord {
  persona_id: string;
  scenario_id: string;
  replicate: number;
  a: RunOutcome;
  b: RunOutcome;
  a_run_id: string;
  b_run_id: string;
  a_product_verdict?: ProductVerdict | null;
  b_product_verdict?: ProductVerdict | null;
  a_harness_status?: HarnessStatus | null;
  b_harness_status?: HarnessStatus | null;
}

export type PairStatus = "complete" | "A_only_valid" | "B_only_valid" | "both_error";

export function classifyPair(a: RunOutcome, b: RunOutcome): PairStatus {
  if (a === "error" && b === "error") return "both_error";
  if (a === "error") return "B_only_valid";
  if (b === "error") return "A_only_valid";
  return "complete";
}

export function isNotAchieved(outcome: RunOutcome): boolean {
  return outcome === "false_success" || outcome === "abandoned";
}

export function buildPairs(runs: ExperimentRunRecord[]): PairRecord[] {
  const byKey = new Map<string, Partial<Record<ArmLabel, ExperimentRunRecord>>>();
  for (const run of runs) {
    const key = `${run.persona_id}\u0000${run.scenario_id}\u0000${run.replicate}`;
    const entry = byKey.get(key) ?? {};
    entry[run.arm] = run;
    byKey.set(key, entry);
  }
  const pairs: PairRecord[] = [];
  for (const [key, entry] of byKey) {
    if (!entry.A || !entry.B) continue;
    const [persona_id, scenario_id, replicate] = key.split("\u0000");
    pairs.push({
      persona_id: persona_id ?? "",
      scenario_id: scenario_id ?? "",
      replicate: Number(replicate),
      a: effectiveOutcome(entry.A),
      b: effectiveOutcome(entry.B),
      a_run_id: entry.A.run_id,
      b_run_id: entry.B.run_id,
      a_product_verdict: entry.A.product_verdict ?? null,
      b_product_verdict: entry.B.product_verdict ?? null,
      a_harness_status: entry.A.harness_status ?? null,
      b_harness_status: entry.B.harness_status ?? null,
    });
  }
  return pairs.sort((x, y) =>
    x.persona_id.localeCompare(y.persona_id)
    || x.scenario_id.localeCompare(y.scenario_id)
    || x.replicate - y.replicate,
  );
}

export interface ArmStat {
  arm: ArmLabel;
  n: number;
  valid: number;
  error: number;
  achieved: number;
  false_success: number;
  abandoned: number;
  not_achieved_valid: number;
  valid_yield: number;
  not_achieved_rate: number;
  not_achieved_rate_all_executed: number;
  false_success_rate: number;
  duplicate_submit_rate: number;
  /** Only budget_exceeded=max_minutes counts as a timeout abandonment. */
  abandon_timeout_rate: number;
  /** budget_exceeded=max_steps is reported separately, never folded into timeout guardrails. */
  abandon_max_steps_rate: number;
  oracle_conflict: number;
  judge_diagnostic_count: number;
  judge_achieved_rate: number | null;
  /** Runs carrying the three-way verdict (vs legacy outcome-only summaries). */
  verdict_tracked: number;
  /** Harness-level failures, kept separate from product failures. */
  harness_abandoned: number;
  harness_error: number;
  verdict_unknown: number;
}

const ratio = (numerator: number, denominator: number) => (denominator > 0 ? numerator / denominator : 0);

export function summarizeArm(arm: ArmLabel, runs: ExperimentRunRecord[]): ArmStat {
  const outcomes: Record<RunOutcome, number> = { achieved: 0, false_success: 0, abandoned: 0, error: 0 };
  const effective = new Map<ExperimentRunRecord, RunOutcome>();
  for (const run of runs) {
    const value = effectiveOutcome(run);
    effective.set(run, value);
    outcomes[value] += 1;
  }
  const n = runs.length;
  const valid = n - outcomes.error;
  const notAchieved = outcomes.false_success + outcomes.abandoned;
  const judged = runs.filter((run) => run.judge_achieved !== null && run.judge_achieved !== undefined);
  return {
    arm,
    n,
    valid,
    error: outcomes.error,
    achieved: outcomes.achieved,
    false_success: outcomes.false_success,
    abandoned: outcomes.abandoned,
    not_achieved_valid: notAchieved,
    valid_yield: ratio(valid, n),
    not_achieved_rate: ratio(notAchieved, valid),
    not_achieved_rate_all_executed: ratio(notAchieved + outcomes.error, n),
    false_success_rate: ratio(outcomes.false_success, n),
    duplicate_submit_rate: ratio(
      runs.filter((run) => run.duplicate_submit || (typeof run.orders_total === "number" && run.orders_total > 1)).length,
      n,
    ),
    abandon_timeout_rate: ratio(
      runs.filter((run) => effective.get(run) === "abandoned" && run.budget_exceeded === "max_minutes").length,
      n,
    ),
    abandon_max_steps_rate: ratio(
      runs.filter((run) => effective.get(run) === "abandoned" && run.budget_exceeded === "max_steps").length,
      n,
    ),
    oracle_conflict: runs.filter((run) => run.oracle_conflict).length,
    judge_diagnostic_count: judged.length,
    judge_achieved_rate: judged.length ? ratio(judged.filter((run) => run.judge_achieved === true).length, judged.length) : null,
    verdict_tracked: runs.filter((run) => run.product_verdict && run.harness_status).length,
    harness_abandoned: runs.filter((run) => run.harness_status === "abandoned").length,
    harness_error: runs.filter((run) => run.harness_status === "error").length,
    verdict_unknown: runs.filter((run) => run.product_verdict === "unknown").length,
  };
}

/** Exact two-sided McNemar test on discordant pairs; b/c are the two off-diagonal cells. */
export function mcnemarExact(b: number, c: number): { p: number; discordant: number } {
  const n = b + c;
  if (n <= 0) return { p: 1, discordant: 0 };
  const k = Math.min(b, c);
  let combination = 1;
  let tail = 0;
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) combination = (combination * (n - i + 1)) / i;
    tail += combination;
  }
  const denominator = 2 ** n;
  return { p: Math.min(1, (2 * tail) / denominator), discordant: n };
}

export interface StratumStat {
  persona_id: string;
  scenario_id: string;
  designed_pairs: number;
  complete_pairs: number;
  incomplete_pairs: number;
  both_error: number;
  /** b: A not achieved, B achieved. c: A achieved, B not achieved. */
  b: number;
  c: number;
  discordant: number;
  discordant_proportion: number;
  risk_diff: number;
  mcnemar_p: number;
}

export function summarizeStrata(pairs: PairRecord[], designedPairsByStratum: Map<string, number>): StratumStat[] {
  const groups = new Map<string, PairRecord[]>();
  for (const pair of pairs) {
    const key = `${pair.persona_id}\u0000${pair.scenario_id}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(pair);
  }
  const out: StratumStat[] = [];
  for (const [key, group] of groups) {
    const [persona_id, scenario_id] = key.split("\u0000");
    const complete = group.filter((pair) => classifyPair(pair.a, pair.b) === "complete");
    let b = 0;
    let c = 0;
    for (const pair of complete) {
      const aBad = isNotAchieved(pair.a);
      const bBad = isNotAchieved(pair.b);
      if (aBad && !bBad) b += 1;
      if (!aBad && bBad) c += 1;
    }
    const aRate = ratio(complete.filter((pair) => isNotAchieved(pair.a)).length, complete.length);
    const bRate = ratio(complete.filter((pair) => isNotAchieved(pair.b)).length, complete.length);
    const exact = mcnemarExact(b, c);
    out.push({
      persona_id: persona_id ?? "",
      scenario_id: scenario_id ?? "",
      designed_pairs: designedPairsByStratum.get(key) ?? group.length,
      complete_pairs: complete.length,
      incomplete_pairs: group.filter((pair) => classifyPair(pair.a, pair.b) !== "complete" && classifyPair(pair.a, pair.b) !== "both_error").length,
      both_error: group.filter((pair) => classifyPair(pair.a, pair.b) === "both_error").length,
      b,
      c,
      discordant: exact.discordant,
      discordant_proportion: ratio(exact.discordant, complete.length),
      risk_diff: aRate - bRate,
      mcnemar_p: exact.p,
    });
  }
  return out.sort((x, y) => x.persona_id.localeCompare(y.persona_id) || x.scenario_id.localeCompare(y.scenario_id));
}

export function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export interface BootstrapResult {
  point_estimate: number;
  ci: [number, number];
  ci_half_width: number;
  ci_excludes_zero: boolean;
  iterations: number;
  strata: number;
  complete_pairs: number;
}

/**
 * Plan §6.7: paired bootstrap resamples pairs, never individual runs. Persona/scenario strata keep
 * their own sizes so a dominant stratum cannot silently replace a weak one.
 */
export function stratifiedBootstrap(
  pairs: PairRecord[],
  options: { iterations: number; alpha: number; seed: number },
): BootstrapResult {
  const complete = pairs.filter((pair) => classifyPair(pair.a, pair.b) === "complete");
  const groups = new Map<string, PairRecord[]>();
  for (const pair of complete) {
    const key = `${pair.persona_id}\u0000${pair.scenario_id}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(pair);
  }
  const strata = [...groups.values()];
  const total = complete.length;
  if (!total) {
    return { point_estimate: 0, ci: [0, 0], ci_half_width: 0, ci_excludes_zero: false, iterations: options.iterations, strata: 0, complete_pairs: 0 };
  }
  const diffOf = (group: PairRecord[]) => {
    const a = ratio(group.filter((pair) => isNotAchieved(pair.a)).length, group.length);
    const b = ratio(group.filter((pair) => isNotAchieved(pair.b)).length, group.length);
    return a - b;
  };
  const point = strata.reduce((sum, group) => sum + diffOf(group) * group.length, 0) / total;
  const rng = makeRng(options.seed);
  const diffs = new Array<number>(options.iterations);
  for (let iteration = 0; iteration < options.iterations; iteration += 1) {
    let weighted = 0;
    for (const group of strata) {
      const sample: PairRecord[] = new Array(group.length);
      for (let index = 0; index < group.length; index += 1) {
        sample[index] = group[Math.floor(rng() * group.length)]!;
      }
      weighted += diffOf(sample) * group.length;
    }
    diffs[iteration] = weighted / total;
  }
  diffs.sort((x, y) => x - y);
  const lower = percentile(diffs, options.alpha / 2);
  const upper = percentile(diffs, 1 - options.alpha / 2);
  return {
    point_estimate: point,
    ci: [lower, upper],
    ci_half_width: Math.max(Math.abs(point - lower), Math.abs(upper - point)),
    ci_excludes_zero: lower > 0 || upper < 0,
    iterations: options.iterations,
    strata: strata.length,
    complete_pairs: total,
  };
}
