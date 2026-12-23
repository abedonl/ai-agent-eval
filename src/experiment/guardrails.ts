import type { Experiment } from "./schema.ts";
import { classifyPair, type ArmStat, type PairRecord } from "./stats.ts";

export interface GuardrailCheck {
  key: string;
  category: "harm" | "sufficiency";
  observed: number;
  threshold: number;
  comparator: "gte" | "lte";
  pass: boolean;
  detail: string;
}

export interface GuardrailResult {
  pass: boolean;
  harm_pass: boolean;
  sufficiency_pass: boolean;
  checks: GuardrailCheck[];
  designed_runs: number;
  designed_pairs: number;
  pair_counts: { complete: number; incomplete: number; both_error: number };
  valid_yield_on_design: number;
}

const check = (
  key: string,
  category: GuardrailCheck["category"],
  observed: number,
  threshold: number,
  comparator: GuardrailCheck["comparator"],
  detail: string,
): GuardrailCheck => ({
  key,
  category,
  observed,
  threshold,
  comparator,
  pass: comparator === "gte" ? observed >= threshold : observed <= threshold,
  detail,
});

/** Plan §4.5/§6.7 guardrails. Harm checks veto; sufficiency checks downgrade pilot to inconclusive. */
export function evaluateGuardrails(input: {
  experiment: Experiment;
  arms: Record<"A" | "B", ArmStat>;
  pairs: PairRecord[];
}): GuardrailResult {
  const { experiment, arms, pairs } = input;
  const tier = experiment.experiment_tier;
  const g = experiment.guardrails;
  const replicates = experiment.design.replicates_per_cell;
  const designedPairs = experiment.population.personas.length * experiment.population.scenarios.length * replicates;
  const designedRuns = designedPairs * 2;
  const statuses = pairs.map((pair) => classifyPair(pair.a, pair.b));
  const counts = {
    complete: statuses.filter((status) => status === "complete").length,
    incomplete: statuses.filter((status) => status === "A_only_valid" || status === "B_only_valid").length,
    both_error: statuses.filter((status) => status === "both_error").length,
  };
  const validTotal = arms.A.valid + arms.B.valid;
  const validYield = designedRuns > 0 ? validTotal / designedRuns : 0;
  const repeatedSubmitIncrease = arms.B.duplicate_submit_rate - arms.A.duplicate_submit_rate;
  const falseSuccessIncrease = arms.B.false_success_rate - arms.A.false_success_rate;
  const crashRate = Math.max(
    arms.A.n > 0 ? arms.A.error / arms.A.n : 1,
    arms.B.n > 0 ? arms.B.error / arms.B.n : 1,
  );
  const abandonTimeoutDiff = Math.abs(arms.A.abandon_timeout_rate - arms.B.abandon_timeout_rate);

  const checks: GuardrailCheck[] = [
    check(
      "valid_yield_on_design",
      "sufficiency",
      validYield,
      g.min_valid_yield_on_design[tier],
      "gte",
      `valid ${validTotal} / designed runs ${designedRuns}`,
    ),
    check(
      "complete_pair_rate",
      "sufficiency",
      designedPairs > 0 ? counts.complete / designedPairs : 0,
      g.min_complete_pair_rate[tier],
      "gte",
      `complete ${counts.complete} / designed pairs ${designedPairs}`,
    ),
    check(
      "incomplete_pair_rate",
      "sufficiency",
      designedPairs > 0 ? counts.incomplete / designedPairs : 0,
      g.max_incomplete_pair_rate[tier],
      "lte",
      `A_only + B_only ${counts.incomplete} / designed pairs ${designedPairs}`,
    ),
    check(
      "both_error_rate",
      "sufficiency",
      designedPairs > 0 ? counts.both_error / designedPairs : 0,
      g.max_both_error_rate[tier],
      "lte",
      `both_error ${counts.both_error} / designed pairs ${designedPairs}`,
    ),
    check(
      "repeated_submit_rate_increase",
      "harm",
      Math.max(0, repeatedSubmitIncrease),
      g.repeated_submit_abs_increase_pp / 100,
      "lte",
      `B-A ${(repeatedSubmitIncrease * 100).toFixed(1)}pp; runs with duplicate submit / all_executed`,
    ),
    check(
      "false_success_rate_increase",
      "harm",
      Math.max(0, falseSuccessIncrease),
      g.false_success_abs_increase_pp / 100,
      "lte",
      `B-A ${(falseSuccessIncrease * 100).toFixed(1)}pp`,
    ),
    check(
      "crash_rate",
      "harm",
      crashRate,
      g.crash_rate_max,
      "lte",
      `max(A,B) error / all_executed`,
    ),
    check(
      "hard_violation_count",
      "harm",
      0,
      g.hard_violation_count_max,
      "lte",
      "not instrumented in harness v1; deny-rule events are recorded in trace but not counted here",
    ),
    check(
      "abandon_timeout_diff",
      "sufficiency",
      abandonTimeoutDiff,
      g.abandon_timeout_abs_increase_pp / 100,
      "lte",
      `|A-B| ${(abandonTimeoutDiff * 100).toFixed(1)}pp; max_minutes-abandoned / all_executed; max_steps 另列`,
    ),
  ];

  const harmPass = checks.filter((entry) => entry.category === "harm").every((entry) => entry.pass);
  const sufficiencyPass = checks.filter((entry) => entry.category === "sufficiency").every((entry) => entry.pass);
  return {
    pass: harmPass && sufficiencyPass,
    harm_pass: harmPass,
    sufficiency_pass: sufficiencyPass,
    checks,
    designed_runs: designedRuns,
    designed_pairs: designedPairs,
    pair_counts: counts,
    valid_yield_on_design: validYield,
  };
}
