import { loadRunIndex } from "../admin/model/run.ts";

/**
 * Suite-level metrics (testing-gaps P1-11).
 *
 * The whole point of this file is to avoid three specific lies:
 *   1. a "pass rate" that silently drops `unknown`/`error` runs from the denominator;
 *   2. a "pass@k" computed over single trials, which is just a pass rate wearing a hat;
 *   3. a "cost per pass" that treats missing token data as zero.
 * Every one of those is reported with its denominator attached.
 */

export interface RunSample {
  run_id: string;
  scenario: string;
  app: string;
  /** Repeat batch id when the run was part of `--repeat k`; null for a one-off run. */
  batch: string | null;
  repeat_index: number;
  repeat_total: number;
  product_verdict: string;
  harness_status: string;
  outcome: string;
  started_at: string;
  duration_ms: number | null;
  /** Summed agent+judge usage. Null when the run predates token accounting. */
  tokens: { total_tokens: number; cost_usd: number } | null;
}

export type TrialBucket = "pass" | "fail" | "unknown";

export interface ScenarioMetrics {
  scenario: string;
  app: string;
  runs: number;
  pass: number;
  fail: number;
  unknown: number;
  trials: number;
  pass_at_k: boolean | null;
  flaky: boolean;
  p50_ms: number | null;
  p95_ms: number | null;
  cost_usd: number | null;
}

export interface SuiteMetrics {
  window: { from: string | null; to: string | null };
  totals: {
    runs: number;
    scenarios: number;
    apps: number;
    pass: number;
    fail: number;
    unknown: number;
  };
  /** pass / (pass + fail). `unknown` is excluded from the ratio but stated in `denominator`. */
  pass_rate: { value: number | null; denominator: number; excluded_unknown: number };
  /**
   * pass / all runs — the overview's 达成率. Kept here so the CLI and the console print the
   * same number under the same name. Previously `metrics` only printed the judged-only rate,
   * which made 86.2% here contradict 92.5% on the overview for the same run set.
   */
  achieved_rate: { value: number | null; numerator: number; denominator: number; ignored_unknown: number };
  pass_at_k: {
    /** Groups with k >= 2 only; a k=1 group is not evidence of stability. */
    groups: number;
    passed: number;
    k_values: number[];
    note: string;
  };
  flake: { groups: number; flaky: number; rate: number | null; scenarios: string[] };
  cost: {
    /** Sum over runs that actually reported tokens. */
    total_usd: number;
    runs_with_cost: number;
    runs_without_cost: number;
    per_pass_usd: number | null;
    per_run_usd: number | null;
  };
  duration: { p50_ms: number | null; p95_ms: number | null };
  per_scenario: ScenarioMetrics[];
  notes: string[];
}

function trialOf(verdict: string, harness: string): TrialBucket {
  if (harness === "error" || verdict === "unknown") return "unknown";
  return verdict === "pass" ? "pass" : "fail";
}

/** Nearest-rank percentile; returns null for an empty sample so callers cannot read 0 as "fast". */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank - 1, 0), sorted.length - 1)]!;
}

/**
 * One trial group = one batch. Runs without a batch id are their own group (k=1), which is
 * correct: a single run cannot prove flakiness either way.
 */
function groupTrials(samples: RunSample[]): Map<string, RunSample[]> {
  const groups = new Map<string, RunSample[]>();
  for (const sample of samples) {
    const key = sample.batch ?? `single:${sample.run_id}`;
    const list = groups.get(key) ?? [];
    list.push(sample);
    groups.set(key, list);
  }
  return groups;
}

export function computeSuiteMetrics(samples: RunSample[]): SuiteMetrics {
  const notes: string[] = [];
  const totals = { runs: samples.length, scenarios: 0, apps: 0, pass: 0, fail: 0, unknown: 0 };
  const scenarios = new Map<string, RunSample[]>();
  for (const sample of samples) {
    const bucket = trialOf(sample.product_verdict, sample.harness_status);
    totals[bucket] += 1;
    const list = scenarios.get(sample.scenario) ?? [];
    list.push(sample);
    scenarios.set(sample.scenario, list);
  }
  totals.scenarios = scenarios.size;
  totals.apps = new Set(samples.map((sample) => sample.app)).size;

  const judgeable = totals.pass + totals.fail;
  const pass_rate = {
    value: judgeable === 0 ? null : Math.round((totals.pass / judgeable) * 10_000) / 10_000,
    denominator: judgeable,
    excluded_unknown: totals.unknown,
  };
  const achieved_rate = {
    value: totals.runs === 0 ? null : Math.round((totals.pass / totals.runs) * 10_000) / 10_000,
    numerator: totals.pass,
    denominator: totals.runs,
    ignored_unknown: totals.unknown,
  };

  const groups = groupTrials(samples);
  let kGroups = 0;
  let kPassed = 0;
  const kValues = new Set<number>();
  const flakyScenarios = new Set<string>();
  let flakeGroups = 0;
  for (const trials of groups.values()) {
    const buckets = trials.map((trial) => trialOf(trial.product_verdict, trial.harness_status));
    const k = Math.max(...trials.map((trial) => trial.repeat_total || trials.length), trials.length);
    const hasPass = buckets.includes("pass");
    const hasFail = buckets.includes("fail");
    if (k >= 2) {
      kGroups += 1;
      kValues.add(k);
      if (hasPass) kPassed += 1;
    }
    // Flakiness needs contradictory evidence inside one batch. A batch that is all-unknown is
    // unstable for a different reason (harness), so it is not counted here.
    if (k >= 2 && hasPass && hasFail) {
      flakeGroups += 1;
      for (const trial of trials) flakyScenarios.add(trial.scenario);
    }
  }
  if (kGroups === 0) {
    notes.push("没有任何 repeat>=2 的批次：pass@k 无样本，稳定性无从谈起（跑 `--repeat 3` 才有数据）");
  }

  const withCost = samples.filter((sample) => sample.tokens !== null);
  const totalCost = withCost.reduce((sum, sample) => sum + (sample.tokens?.cost_usd ?? 0), 0);
  // Denominator is "passes that actually reported cost". Dividing known cost by all passes would
  // understate cost per pass whenever some passing runs are missing token data.
  const passesWithCost = withCost.filter((sample) => trialOf(sample.product_verdict, sample.harness_status) === "pass").length;
  const cost = {
    total_usd: Math.round(totalCost * 10_000) / 10_000,
    runs_with_cost: withCost.length,
    runs_without_cost: samples.length - withCost.length,
    per_pass_usd: passesWithCost > 0 ? Math.round((totalCost / passesWithCost) * 10_000) / 10_000 : null,
    per_run_usd: withCost.length > 0 ? Math.round((totalCost / withCost.length) * 10_000) / 10_000 : null,
  };
  if (cost.runs_without_cost > 0) {
    // Without this note the per-run cost silently averages over a partial sample.
    notes.push(`${cost.runs_without_cost}/${samples.length} 次运行没有 token 记录（早期运行或采集失败），成本只统计了 ${withCost.length} 次`);
  }
  if (totals.pass > passesWithCost) {
    notes.push(`${totals.pass - passesWithCost} 次通过没有成本记录，每次通过的成本按有记录的 ${passesWithCost} 次计算`);
  }

  const durations = samples.map((sample) => sample.duration_ms).filter((value): value is number => typeof value === "number");
  const duration = { p50_ms: percentile(durations, 50), p95_ms: percentile(durations, 95) };

  const per_scenario: ScenarioMetrics[] = [...scenarios.entries()].map(([scenario, runs]) => {
    const buckets = runs.map((run) => trialOf(run.product_verdict, run.harness_status));
    const scenarioGroups = [...groupTrials(runs).values()].filter((trials) => {
      const k = Math.max(...trials.map((trial) => trial.repeat_total || trials.length), trials.length);
      return k >= 2;
    });
    const scenarioDurations = runs.map((run) => run.duration_ms).filter((value): value is number => typeof value === "number");
    const scenarioCosts = runs.map((run) => run.tokens?.cost_usd).filter((value): value is number => typeof value === "number");
    return {
      scenario,
      app: runs[0]!.app,
      runs: runs.length,
      pass: buckets.filter((bucket) => bucket === "pass").length,
      fail: buckets.filter((bucket) => bucket === "fail").length,
      unknown: buckets.filter((bucket) => bucket === "unknown").length,
      trials: scenarioGroups.length,
      // null (not false) when there is no k>=2 batch: "not measured" is not "did not pass".
      pass_at_k: scenarioGroups.length === 0
        ? null
        : scenarioGroups.every((trials) => trials.some((trial) => trialOf(trial.product_verdict, trial.harness_status) === "pass")),
      flaky: scenarioGroups.some((trials) => {
        const list = trials.map((trial) => trialOf(trial.product_verdict, trial.harness_status));
        return list.includes("pass") && list.includes("fail");
      }),
      p50_ms: percentile(scenarioDurations, 50),
      p95_ms: percentile(scenarioDurations, 95),
      cost_usd: scenarioCosts.length > 0 ? Math.round(scenarioCosts.reduce((sum, value) => sum + value, 0) * 10_000) / 10_000 : null,
    };
  }).sort((a, b) => a.scenario.localeCompare(b.scenario));

  const starts = samples.map((sample) => sample.started_at).filter(Boolean).sort();

  return {
    window: { from: starts[0] ?? null, to: starts[starts.length - 1] ?? null },
    totals,
    pass_rate,
    achieved_rate,
    pass_at_k: {
      groups: kGroups,
      passed: kPassed,
      k_values: [...kValues].sort((a, b) => a - b),
      note: "pass@k = 该批次内至少一次 pass 的批次占比；k<2 的批次不计入",
    },
    flake: {
      groups: kGroups,
      flaky: flakeGroups,
      rate: kGroups === 0 ? null : Math.round((flakeGroups / kGroups) * 10_000) / 10_000,
      scenarios: [...flakyScenarios].sort(),
    },
    cost,
    duration,
    per_scenario,
    notes,
  };
}

/**
 * Reads the same canonical run index the console's overview uses.
 *
 * This used to re-read raw run.json files and project `product_verdict` independently. That
 * silently disagreed with the overview in two ways: legacy runs without `product_verdict` were
 * counted as `unknown` instead of using their `outcome`, and evidence copies were counted twice.
 * One read model, one set of totals: both surfaces now answer "how many runs" and "did it work"
 * from `parseRunSummary`/`finalizeRuns`, so 247-vs-241 and 218-vs-11 stop being a riddle.
 */
export async function loadRunSamples(): Promise<RunSample[]> {
  const { runs } = await loadRunIndex();
  return runs
    .filter((run) => !!run.scenario_id)
    .map((run) => ({
      run_id: run.run_id,
      scenario: run.scenario_id,
      app: run.app,
      batch: run.batch_id,
      repeat_index: run.repeat_index,
      repeat_total: run.repeat_total,
      // Derived from the canonical state, not the raw field: `achieved` means pass here even
      // when an older file only recorded `outcome: achieved`.
      product_verdict: run.state === "achieved" ? "pass"
        : run.state === "false_success" || run.state === "not_achieved" ? "fail"
        : "unknown",
      harness_status: run.state === "error" ? "error" : "completed",
      outcome: run.outcome,
      started_at: run.started_at,
      duration_ms: run.duration_ms > 0 ? run.duration_ms : null,
      tokens: run.tokens_total
        ? { total_tokens: run.tokens_total.total_tokens, cost_usd: run.tokens_total.cost_usd }
        : null,
    }));
}

export async function suiteMetrics(): Promise<SuiteMetrics> {
  return computeSuiteMetrics(await loadRunSamples());
}
