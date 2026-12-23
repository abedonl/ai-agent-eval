import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT, loadScenario } from "../config/load.ts";
import type { PacingName } from "../motor/profile.ts";
import { runExplore, type RunOutcome, type RunResult } from "../run/explore.ts";

/**
 * Motor (pacing) ablation: same app, scenario, persona, model and seed — only the input path or
 * timing differs. This answers "is this defect an artifact of how we drive the UI", so it belongs
 * to the harness/diagnosis layer, not to product-variant experiments (src/experiment/).
 */

export interface AbOptions {
  appId: string;
  scenarioId: string;
  personaId?: string;
  /** Arms to run; each arm gets n runs. */
  arms?: PacingName[];
  /** Runs per arm. */
  n?: number;
  /** Explicit run_seed override (CLI --seed), shared by all paired arms. */
  seed?: number;
  outDir?: string;
}

export interface ArmSummary {
  pacing: PacingName;
  n: number;
  achieved: number;
  achieved_rate: number;
  outcomes: Record<RunOutcome, number>;
  duration_ms: { p50: number | null; p95: number | null; values: number[] };
  tools_called: { p50: number | null; values: number[] };
  orders_total: number[];
  /** Runs whose backend recorded more than one order: the duplicate-submit defect fired. */
  duplicate_orders: number;
  /** Runs whose backend saw more than one submit attempt. */
  duplicate_submits: number;
  attempts_per_run: number[];
  /** Backend rejections (e.g. a phone number shortened by dropped keystrokes). */
  rejected_per_run: number[];
  rejected_runs: number;
  /** Characters the app's input debounce swallowed, per run. */
  drops_per_run: number[];
  drops_total: number;
  drop_runs: number;
  /** Intervals between consecutive clicks (pre-registered pacing-alignment sample for click defects). */
  inter_click_ms: number[];
  /** Average per-character cost of each typed string (alignment sample for typing defects). */
  typing_intervals_ms: number[];
  in_window: number;
  in_window_fraction: number;
  pacing_alignment: "pass" | "failed" | "not_applicable";
}

type TriggerMetric = "duplicate_submits" | "rejected_runs" | "input_drops";

export interface AbSummary {
  scenario_id: string;
  persona_id: string;
  n_per_arm: number;
  arms_requested: PacingName[];
  /** --seed override when present; null means run_seed was derived per replicate. */
  seed_override: number | null;
  started_at: string;
  duration_ms: number;
  pacing_window_ms: [number, number] | null;
  alignment: { arm: PacingName | null; source: "inter_click" | "typing" };
  arms: Partial<Record<PacingName, ArmSummary>>;
  /** Pre-registered §6.6 rule, no p-values. Direction is defined by expected_trigger_arm. */
  decision: {
    metric: TriggerMetric;
    expected_arm: PacingName | null;
    control_arm: PacingName | null;
    expected: number;
    control: number;
    others: Partial<Record<PacingName, number>>;
    verdict: "clear" | "tendency" | "negative" | "inconclusive";
  };
  runs: Array<Pick<RunResult, "run_id" | "run_seed" | "seed_source" | "run_index" | "outcome" | "duration_ms" | "tools_called" | "orders_total" | "rejected_total" | "input_drops" | "error"> & {
    pacing: PacingName;
    attempts: number;
    budget_exceeded: string | null;
  }>;
  summary_file: string;
}

interface RunMetrics {
  clicks: number[];
  typingIntervals: number[];
  attempts: number;
  rejected: number;
  drops: number;
  budget_exceeded: string | null;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** Reads the artifacts, not the run's in-memory state, so the numbers can be re-derived later. */
async function readMetrics(run: RunResult): Promise<RunMetrics> {
  const runJson = JSON.parse(await readFile(run.run_file, "utf8")) as {
    signal?: { attempts_seen?: number } | null;
    rejected_total?: number | null;
    input_drops?: number | null;
    budget_exceeded?: string | null;
  };
  const trace = await readFile(run.trace_file, "utf8");
  const clicks: number[] = [];
  const typed: number[] = [];
  const typeDurations: number[] = [];
  for (const line of trace.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line) as {
      type?: string;
      ts_mono?: number;
      payload?: { tool?: string; duration_ms?: number; args?: { text?: unknown } };
    };
    if (event.type === "action" && event.payload?.tool === "computer_click" && typeof event.ts_mono === "number") {
      clicks.push(event.ts_mono);
    }
    if (event.type === "action" && event.payload?.tool === "computer_type") {
      const text = event.payload.args?.text;
      typed.push(typeof text === "string" ? text.length : 0);
    }
    if (event.type === "receipt" && event.payload?.tool === "computer_type" && typeof event.payload.duration_ms === "number") {
      typeDurations.push(event.payload.duration_ms);
    }
  }
  // Average per-character cost stands in for keystroke spacing; replace/set_value shows up as ~0.
  const typingIntervals = typeDurations
    .map((duration, index) => {
      const length = typed[index] ?? 0;
      return length > 0 ? round(duration / length) : null;
    })
    .filter((value): value is number => value !== null);
  const rejected = runJson.rejected_total ?? 0;
  return {
    clicks,
    typingIntervals,
    attempts: runJson.signal?.attempts_seen ?? 0,
    rejected,
    drops: runJson.input_drops ?? 0,
    budget_exceeded: runJson.budget_exceeded ?? null,
  };
}

function summarize(
  pacing: PacingName,
  results: RunResult[],
  metrics: RunMetrics[],
  window: [number, number] | null,
  source: "inter_click" | "typing",
): ArmSummary {
  const outcomes: Record<RunOutcome, number> = { achieved: 0, false_success: 0, abandoned: 0, error: 0 };
  for (const result of results) outcomes[result.outcome] += 1;
  const durations = results.map((result) => result.duration_ms);
  const tools = results.map((result) => result.tools_called);
  const orders = results.map((result) => result.orders_total).filter((value): value is number => typeof value === "number");
  const interClicks = metrics.flatMap(({ clicks }) =>
    clicks.slice(1).map((value, index) => Math.round(value - (clicks[index] ?? value))),
  );
  const typing = metrics.flatMap(({ typingIntervals }) => typingIntervals);
  const intervals = source === "typing" ? typing : interClicks;
  // §6.6: an arm needs >=10 samples and >= max(3, ceil(0.15n)) in-window events.
  const inWindow = window ? intervals.filter((value) => value >= window[0] && value <= window[1]).length : 0;
  const needed = Math.max(3, Math.ceil(0.15 * intervals.length));
  const aligned = window !== null && intervals.length >= 10 && inWindow >= needed && inWindow / intervals.length >= 0.15;
  return {
    pacing,
    n: results.length,
    achieved: outcomes.achieved,
    achieved_rate: results.length ? Math.round((outcomes.achieved / results.length) * 1000) / 1000 : 0,
    outcomes,
    duration_ms: { p50: percentile(durations, 50), p95: percentile(durations, 95), values: durations },
    tools_called: { p50: percentile(tools, 50), values: tools },
    orders_total: orders,
    duplicate_orders: orders.filter((value) => value > 1).length,
    duplicate_submits: metrics.filter(({ attempts }) => attempts > 1).length,
    attempts_per_run: metrics.map(({ attempts }) => attempts),
    rejected_per_run: metrics.map(({ rejected }) => rejected),
    rejected_runs: metrics.filter(({ rejected }) => rejected > 0).length,
    drops_per_run: metrics.map(({ drops }) => drops),
    drops_total: metrics.reduce((sum, { drops }) => sum + drops, 0),
    drop_runs: metrics.filter(({ drops }) => drops > 0).length,
    inter_click_ms: interClicks,
    typing_intervals_ms: typing,
    in_window: inWindow,
    in_window_fraction: intervals.length ? Math.round((inWindow / intervals.length) * 1000) / 1000 : 0,
    pacing_alignment: window === null ? "not_applicable" : aligned ? "pass" : "failed",
  };
}

function decide(
  arms: Partial<Record<PacingName, ArmSummary>>,
  metric: TriggerMetric,
  expectedArm: PacingName | null,
  controlArm: PacingName | null,
): AbSummary["decision"] {
  const count = (arm: PacingName | null) => {
    if (!arm || !arms[arm]) return 0;
    const summary = arms[arm]!;
    if (metric === "duplicate_submits") return summary.duplicate_submits;
    if (metric === "rejected_runs") return summary.rejected_runs;
    return summary.drop_runs;
  };
  const expected = count(expectedArm);
  const control = count(controlArm);
  const diff = expected - control;
  const verdict = diff >= 3 ? "clear" : diff >= 2 ? "tendency" : diff <= -1 ? "negative" : "inconclusive";
  const others: Partial<Record<PacingName, number>> = {};
  for (const pacing of Object.keys(arms) as PacingName[]) {
    if (pacing !== expectedArm && pacing !== controlArm) others[pacing] = count(pacing);
  }
  return { metric, expected_arm: expectedArm, control_arm: controlArm, expected, control, others, verdict };
}

/**
 * Motor ablation: identical persona, scenario, model and seed; only motor timing (and, for the
 * semantic arm, the input path) differs. Arms rotate run by run so gateway drift is spread.
 */
export async function runAblation(options: AbOptions): Promise<AbSummary> {
  const n = options.n ?? 5;
  const armsRequested = options.arms ?? (["fast", "human"] as PacingName[]);
  const startedAt = new Date();
  const startedMono = performance.now();
  const dir = options.outDir ?? path.join(ROOT, "eval", "ab", `${options.scenarioId}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const scenario = await loadScenario(options.scenarioId);
  const hypothesis = scenario.timing_hypothesis;
  const window = hypothesis?.required_intervals_ms ?? null;
  const alignmentSource = hypothesis?.alignment_source ?? "inter_click";
  const alignmentArm = hypothesis?.alignment_arm ?? null;
  const expectedArm = hypothesis?.expected_trigger_arm ?? null;
  const triggerMetric = hypothesis?.trigger_metric ?? "duplicate_submits";
  const controlArm = expectedArm === "human" ? "fast" : expectedArm === "fast" ? "human" : null;

  const byArm: Partial<Record<PacingName, RunResult[]>> = {};
  const metricsByArm: Partial<Record<PacingName, RunMetrics[]>> = {};
  for (let index = 0; index < n; index += 1) {
    for (const pacing of armsRequested) {
      const label = `${pacing}-${index + 1}`;
      console.log(`[ab] ${label} start`);
      const result = await runExplore({
        appId: options.appId,
        scenarioId: options.scenarioId,
        personaId: options.personaId,
        pacing,
        // Plan §6.5: paired arms share one seed per replicate; app state resets independently.
        seed: options.seed,
        runIndex: index,
        outDir: path.join(dir, label),
      });
      const metrics = await readMetrics(result);
      (byArm[pacing] ??= []).push(result);
      (metricsByArm[pacing] ??= []).push(metrics);
      console.log(
        `[ab] ${label} ${result.outcome} ${result.duration_ms}ms tools=${result.tools_called} orders=${result.orders_total ?? "?"} rejected=${metrics.rejected} drops=${metrics.drops} attempts=${metrics.attempts} clicks=${metrics.clicks.length}`,
      );
    }
  }

  const arms: Partial<Record<PacingName, ArmSummary>> = {};
  for (const pacing of armsRequested) {
    arms[pacing] = summarize(pacing, byArm[pacing] ?? [], metricsByArm[pacing] ?? [], window, alignmentSource);
  }
  const summaryFile = path.join(dir, "summary.json");
  const summary: AbSummary = {
    scenario_id: options.scenarioId,
    persona_id: byArm[armsRequested[0] ?? "fast"]?.[0]?.persona_id ?? options.personaId ?? "",
    n_per_arm: n,
    arms_requested: armsRequested,
    seed_override: options.seed ?? null,
    started_at: startedAt.toISOString(),
    duration_ms: Math.round(performance.now() - startedMono),
    pacing_window_ms: window,
    alignment: { arm: alignmentArm, source: alignmentSource },
    arms,
    decision: decide(arms, triggerMetric, expectedArm, controlArm),
    runs: armsRequested.flatMap((pacing) =>
      (byArm[pacing] ?? []).map((result, index) => ({
        run_id: result.run_id,
        run_seed: result.run_seed,
        seed_source: result.seed_source,
        run_index: result.run_index,
        pacing,
        outcome: result.outcome,
        duration_ms: result.duration_ms,
        tools_called: result.tools_called,
        orders_total: result.orders_total,
        rejected_total: result.rejected_total,
        input_drops: result.input_drops,
        error: result.error,
        attempts: metricsByArm[pacing]?.[index]?.attempts ?? 0,
        budget_exceeded: metricsByArm[pacing]?.[index]?.budget_exceeded ?? null,
      })),
    ),
    summary_file: summaryFile,
  };
  await writeFile(summaryFile, JSON.stringify(summary, null, 2));
  return summary;
}
