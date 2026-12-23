import { describe, expect, it } from "vitest";
import { decidePilot } from "../src/experiment/decision.ts";
import { evaluateGuardrails } from "../src/experiment/guardrails.ts";
import { abbaOrder } from "../src/experiment/runner.ts";
import { ExperimentSchema, type Experiment } from "../src/experiment/schema.ts";
import {
  buildPairs,
  classifyPair,
  effectiveOutcome,
  makeRng,
  mcnemarExact,
  stratifiedBootstrap,
  summarizeArm,
  type ArmStat,
  type ExperimentRunRecord,
  type PairRecord,
} from "../src/experiment/stats.ts";
import { detectOracleConflict } from "../src/run/explore.ts";

function makeExperiment(): Experiment {
  return ExperimentSchema.parse({
    id: "exp-test",
    variant_kind: "app",
    experiment_tier: "pilot",
    hypothesis: "A_better",
    hypothesis_direction: "A_better",
    primary_metric: "not_achieved_rate",
    variants: { A: { app: "app-a" }, B: { app: "app-b" } },
    population: { personas: ["p1"], scenarios: ["s1"] },
    design: {
      assignment: "paired",
      replicates_per_cell: 4,
      order: "ABBA",
      pacing: "human",
      action_mode: "physical",
      cold_session_per_run: true,
      seed: 42,
    },
    analysis: { bootstrap_iters: 64, alpha: 0.05 },
    decision_policy: {},
    guardrails: {
      min_valid_yield_on_design: { pilot: 0.75, confirmatory: 0.9 },
      max_both_error_rate: { pilot: 0.1, confirmatory: 0.05 },
      min_complete_pair_rate: { pilot: 0.55, confirmatory: 0.8 },
      max_incomplete_pair_rate: { pilot: 0.45, confirmatory: 0.2 },
    },
  });
}

function makeArm(arm: "A" | "B", overrides: Partial<ArmStat> = {}): ArmStat {
  return {
    arm, n: 4, valid: 4, error: 0, achieved: 4, false_success: 0, abandoned: 0,
    not_achieved_valid: 0, valid_yield: 1, not_achieved_rate: 0,
    not_achieved_rate_all_executed: 0, false_success_rate: 0, duplicate_submit_rate: 0,
    abandon_timeout_rate: 0, abandon_max_steps_rate: 0, oracle_conflict: 0, judge_diagnostic_count: 0,
    judge_achieved_rate: null, verdict_tracked: 0, harness_abandoned: 0, harness_error: 0,
    verdict_unknown: 0, ...overrides,
  };
}

function makeRun(arm: "A" | "B", replicate: number, outcome: ExperimentRunRecord["outcome"]): ExperimentRunRecord {
  return {
    arm, persona_id: "p1", scenario_id: "s1", replicate,
    run_id: `${arm}-${replicate}`, run_seed: 1000 + replicate,
    outcome, duration_ms: 100, variant_app: `app-${arm.toLowerCase()}`,
  };
}

describe("Phase 4 pilot experiment rules", () => {
  it("ABBA is a schedule, not four runs per replicate", () => {
    const rng = makeRng(42);
    const orders = Array.from({ length: 10 }, (_, index) => abbaOrder(index, 10, rng).order);
    expect(orders).toEqual([
      ["A", "B"], ["B", "A"], ["B", "A"], ["A", "B"], ["A", "B"],
      ["B", "A"], ["B", "A"], ["A", "B"], ["A", "B"], ["B", "A"],
    ]);
    expect(orders.flat().filter((arm) => arm === "A")).toHaveLength(10);
    expect(orders.flat().filter((arm) => arm === "B")).toHaveLength(10);
  });

  it("uses experiment seed for the odd final replicate", () => {
    const a = abbaOrder(2, 3, makeRng(1));
    const b = abbaOrder(2, 3, makeRng(1));
    expect(a.source).toBe("experiment_seed_odd_replicate");
    expect(a.order).toEqual(b.order);
    expect(a.order.sort()).toEqual(["A", "B"]);
  });

  it("classifies pair validity without mixing both_error into incomplete", () => {
    expect(classifyPair("achieved", "achieved")).toBe("complete");
    expect(classifyPair("achieved", "error")).toBe("A_only_valid");
    expect(classifyPair("error", "achieved")).toBe("B_only_valid");
    expect(classifyPair("error", "error")).toBe("both_error");
  });

  it("projects the three-way verdict onto the legacy outcome scale", () => {
    expect(effectiveOutcome({ outcome: "achieved", product_verdict: "pass", harness_status: "completed" })).toBe("achieved");
    expect(effectiveOutcome({ outcome: "achieved", product_verdict: "fail", harness_status: "completed" })).toBe("false_success");
    expect(effectiveOutcome({ outcome: "abandoned", product_verdict: "unknown", harness_status: "completed" })).toBe("error");
    expect(effectiveOutcome({ outcome: "achieved", product_verdict: "unknown", harness_status: "abandoned" })).toBe("error");
    expect(effectiveOutcome({ outcome: "achieved", product_verdict: "pass", harness_status: "error" })).toBe("error");
    // Legacy summaries without the three-way verdict keep their recorded outcome.
    expect(effectiveOutcome({ outcome: "false_success" })).toBe("false_success");
  });

  it("keeps harness failures out of the product not-achieved rate", () => {
    const runs: ExperimentRunRecord[] = [
      { ...makeRun("A", 0, "achieved"), product_verdict: "pass", harness_status: "completed" },
      { ...makeRun("A", 1, "achieved"), product_verdict: "fail", harness_status: "completed" },
      { ...makeRun("A", 2, "abandoned"), product_verdict: "unknown", harness_status: "abandoned" },
      { ...makeRun("A", 3, "error"), product_verdict: "unknown", harness_status: "error" },
    ];
    const stat = summarizeArm("A", runs);
    expect(stat.valid).toBe(2);
    expect(stat.not_achieved_rate).toBe(0.5);
    expect(stat.harness_abandoned).toBe(1);
    expect(stat.harness_error).toBe(1);
    expect(stat.verdict_unknown).toBe(2);
    expect(stat.verdict_tracked).toBe(4);
  });

  it("excludes an unjudgeable arm from complete pairs", () => {
    const runs: ExperimentRunRecord[] = [
      { ...makeRun("A", 0, "achieved"), product_verdict: "pass", harness_status: "completed" },
      { ...makeRun("B", 0, "achieved"), product_verdict: "unknown", harness_status: "error" },
    ];
    const pairs = buildPairs(runs);
    expect(pairs[0]?.a).toBe("achieved");
    expect(pairs[0]?.b).toBe("error");
    expect(classifyPair(pairs[0]!.a, pairs[0]!.b)).toBe("A_only_valid");
  });

  it("computes exact McNemar on discordant pairs only", () => {
    expect(mcnemarExact(8, 2)).toEqual({ p: 0.109375, discordant: 10 });
    expect(mcnemarExact(0, 0)).toEqual({ p: 1, discordant: 0 });
  });

  it("keeps max_steps abandon out of the timeout guardrail", () => {
    const experiment = makeExperiment();
    const aRuns = Array.from({ length: 4 }, (_, index) => makeRun("A", index, "achieved"));
    aRuns[0] = { ...aRuns[0]!, outcome: "abandoned", budget_exceeded: "max_steps" };
    const bRuns = Array.from({ length: 4 }, (_, index) => makeRun("B", index, "achieved"));
    const arms = {
      A: summarizeArm("A", aRuns),
      B: summarizeArm("B", bRuns),
    };
    const pairs: PairRecord[] = Array.from({ length: 4 }, (_, index) => ({
      persona_id: "p1", scenario_id: "s1", replicate: index,
      a: arms.A.not_achieved_valid > 0 && index === 0 ? "abandoned" : "achieved",
      b: "achieved", a_run_id: `a${index}`, b_run_id: `b${index}`,
    }));
    const guardrails = evaluateGuardrails({ experiment, arms, pairs });

    expect(arms.A.abandon_timeout_rate).toBe(0);
    expect(arms.A.abandon_max_steps_rate).toBe(0.25);
    const timeoutCheck = guardrails.checks.find((entry) => entry.key === "abandon_timeout_diff");
    expect(timeoutCheck?.pass).toBe(true);
    expect(timeoutCheck?.observed).toBe(0);
  });

  it("bootstrap resamples pairs and is deterministic", () => {
    const pairs: PairRecord[] = Array.from({ length: 6 }, (_, index) => ({
      persona_id: "p1", scenario_id: "s1", replicate: index,
      a: "false_success", b: "achieved", a_run_id: `a${index}`, b_run_id: `b${index}`,
    }));
    const first = stratifiedBootstrap(pairs, { iterations: 32, alpha: 0.05, seed: 42 });
    const second = stratifiedBootstrap(pairs, { iterations: 32, alpha: 0.05, seed: 42 });
    expect(first.point_estimate).toBe(1);
    expect(first.ci).toEqual([1, 1]);
    expect(first).toEqual(second);
  });

  it("turns low valid yield into inconclusive and never emits a ship label", () => {
    const experiment = makeExperiment();
    const pairs: PairRecord[] = Array.from({ length: 4 }, (_, index) => ({
      persona_id: "p1", scenario_id: "s1", replicate: index,
      a: "achieved", b: "achieved", a_run_id: `a${index}`, b_run_id: `b${index}`,
    }));
    const arms = { A: makeArm("A"), B: makeArm("B") };
    const runs = [
      makeRun("A", 0, "achieved"),
      makeRun("B", 0, "achieved"), makeRun("B", 1, "achieved"),
      makeRun("B", 2, "achieved"), makeRun("B", 3, "achieved"),
    ];
    const invalidArms = {
      A: summarizeArm("A", runs.filter((run) => run.arm === "A")),
      B: summarizeArm("B", runs.filter((run) => run.arm === "B")),
    };
    const guardrails = evaluateGuardrails({ experiment, arms: invalidArms, pairs });
    const decision = decidePilot({
      experiment,
      arms,
      bootstrap: stratifiedBootstrap(pairs, { iterations: 32, alpha: 0.05, seed: 42 }),
      guardrails,
      hypothesis_form_ok: true,
    });
    expect(guardrails.sufficiency_pass).toBe(false);
    expect(decision.label).toBe("inconclusive");
    expect(decision.ship_label).toBeNull();
    expect(decision.reasons.some((reason) => reason.includes("valid_yield"))).toBe(true);
  });

  it("diagnostic goal_judge reports conflict without changing hard outcome", () => {
    expect(detectOracleConflict({
      oracle: "hard", expectCount: 2, hardOk: true, judgeOk: false, diagnosticOnly: true,
    })).toBe(true);
    expect(detectOracleConflict({
      oracle: "hard", expectCount: 2, hardOk: true, judgeOk: false,
    })).toBe(false);
  });
});
