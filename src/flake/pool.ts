import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { dayKey, shiftDayKey } from "../util/time.ts";
import {
  applyQuarantineOverrides,
  type OverrideState,
  type QuarantineAction,
  type QuarantineOverride,
  type QuarantineVerdict,
} from "./quarantine.ts";

/**
 * Cross-batch flake aggregation (P0-2).
 *
 * A single run cannot separate "the product is broken" from "the agent took another path".
 * `run --repeat N` already answers that inside one batch; this module answers it across
 * batches: which scenarios keep flipping, how the rate moves over time, and which ones
 * should be quarantined instead of silently retried green.
 *
 * Everything here is pure over a list of run records so the console and the CLI cannot
 * disagree, and so old runs (written before repeat existed) still appear as `single`.
 */

export type ProductVerdict = "pass" | "fail" | "unknown";
export type HarnessStatus = "completed" | "abandoned" | "error";

/**
 * `single`   — one attempt, flakiness is unknowable.
 * `pending`  — a repeated batch that is still being written (or was interrupted).
 * `stable_*` — every attempt agreed.
 * `flaky`    — attempts disagreed; the batch is neither a pass nor a fail.
 * `inconclusive` — a harness failure / unknown verdict makes the split meaningless.
 */
export type BatchClass = "single" | "pending" | "stable_pass" | "stable_fail" | "flaky" | "inconclusive";

export interface FlakeRunInput {
  run_id: string;
  scenario_id: string;
  app: string;
  platform: string;
  /** Directory group the run lives in, e.g. `runs` or `discover/xxx/runs`. */
  source: string;
  /** Repeat batches share one id; single runs fall back to their own run id. */
  batch_id: string;
  started_at: string;
  product_verdict: ProductVerdict;
  harness_status: HarnessStatus;
  repeat_total: number;
  duration_ms: number;
  /** Environment lifecycle vs agent work; absent on runs written before the split existed. */
  env_ms?: number | null;
  agent_ms?: number | null;
  /** Tool-call time from trace receipts; only new run.json files carry it. */
  tool_total_ms?: number | null;
  tool_share?: number | null;
  harness_version: string;
}

/**
 * How long one attempt took. `duration_ms` in run.json is the whole run wall clock —
 * it includes bringing the app up and tearing it down, so it answers "how expensive is
 * this scenario to run", not "how fast was the model thinking".
 */
export interface DurationStats {
  /** Runs that contributed a usable duration (> 0 and finite). */
  n: number;
  min_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
  /** max / min: 1.0 means every attempt cost the same. 0 when there is nothing to compare. */
  spread: number;
}

/**
 * Where the wall clock went. Only runs that report both halves are counted, so `n` here
 * is usually smaller than `DurationStats.n` — old run.json files predate the split.
 */
export interface DurationSplit {
  n: number;
  env_p50_ms: number;
  agent_p50_ms: number;
  /** env / (env + agent), median. High means the wall clock is dominated by the harness. */
  env_share: number;
}

export interface FlakeBatch {
  batch_id: string;
  scenario_id: string;
  app: string;
  platform: string;
  source: string;
  started_at: string;
  ended_at: string;
  /** Declared attempts (max `repeat_total`). */
  declared: number;
  /** Attempts actually found on disk. */
  found: number;
  complete: boolean;
  /** Only complete, repeated batches carry a flake verdict. */
  judged: boolean;
  flake_class: BatchClass;
  counts: { pass: number; fail: number; unknown: number };
  pass_rate: number;
  /** Sum of every attempt's wall clock — the cost of the batch, not a typical attempt. */
  duration_ms: number;
  /** Spread across the attempts in this batch. */
  duration_stats: DurationStats;
  run_ids: string[];
  flaky: boolean;
}

export interface FlakeTotals {
  batches: number;  repeated: number;
  judged: number;
  single: number;
  pending: number;
  runs: number;
  flaky: number;
  stable_pass: number;
  stable_fail: number;
  inconclusive: number;
  /** flaky / judged — the only honest denominator. */
  flake_rate: number;
  /** stable_pass / (stable_pass + stable_fail); flaky batches count as neither. */
  effective_pass_rate: number;
  /** stable_pass / judged, for comparison with effective_pass_rate. */
  raw_pass_rate: number;
  /** How much of the window was actually repeated; below ~0.2 the rate is not trustworthy. */
  repeat_coverage: number;
  /** Every run in the window, so a slow-down is visible even for single-run scenarios. */
  duration_stats: DurationStats;
  duration_split: DurationSplit;
  /** Same wall-clock distribution split by product verdict: "are slow runs more likely to fail?". */
  duration_by_verdict: Record<"pass" | "fail" | "unknown", DurationStats>;
  /** fail p50 / pass p50; 1.0 means no association, 0 means there is not enough evidence. */
  slow_failure_ratio: number;
  /** Coverage of the trace-derived tool breakdown; old runs have no receipts summary. */
  tool_duration: { runs: number; coverage: number; share_p50: number };
}

export interface FlakeDay {
  date: string;
  batches: number;
  judged: number;
  flaky: number;
  stable_pass: number;
  stable_fail: number;
  inconclusive: number;
  runs: number;
  flake_rate: number;
  /** Wall clock of every run started that day, including single runs. */
  duration_stats: DurationStats;
}

export interface FlakeScenario {
  scenario_id: string;
  app: string;
  platform: string;
  batches: number;
  repeated: number;
  judged: number;
  single: number;
  pending: number;
  runs: number;
  pass_runs: number;
  fail_runs: number;
  unknown_runs: number;
  flaky_batches: number;
  stable_fail_batches: number;
  stable_pass_batches: number;
  flake_rate: number;
  effective_pass_rate: number;
  last_seen: string;
  last_flake_at: string | null;
  quarantined: boolean;
  /**
   * The manual override behind `quarantined`, when one exists. Kept next to the flag (rather than
   * only in the report-level list) so a row can never be read without the claim that produced it.
   */
  quarantine_override: {
    action: QuarantineAction;
    state: OverrideState;
    reason: string;
    claimed_at: string;
    until: string | null;
    flaky_after_claim: number;
  } | null;
  owner: string;
  flaky_batch_ids: string[];
  /** Wall-clock distribution of this scenario's runs in the window. */
  duration_stats: DurationStats;
  duration_split: DurationSplit;
}

/** Per-target roll-up computed straight from run.app and batch.app (never from scenario
 *  groups: one scenario id can be reused across canary builds, which would misattribute runs). */
export interface FlakeAppRow {
  app: string;
  runs: number;
  scenarios: number;
  batches: number;
  judged: number;
  flaky_batches: number;
  stable_pass_batches: number;
  stable_fail_batches: number;
  inconclusive_batches: number;
  quarantined: boolean;
  flake_rate: number;
  effective_pass_rate: number;
  duration_stats: DurationStats;
  last_run_at: string | null;
  /** Same day buckets as the global trend, scoped to this target. */
  days: FlakeDay[];
}

export interface FlakeReport {
  generated_at: string;
  window_days: number;
  window_start: string;
  totals: FlakeTotals;
  /** Same numbers as the console's target page, kept in the JSON report as well. */
  by_app: FlakeAppRow[];
  days: FlakeDay[];
  scenarios: FlakeScenario[];
  /** Sorted by flake count, then rate, then recency. */
  unstable: FlakeScenario[];
  /** Sorted by p95 wall clock; the batch that costs the most to keep green comes first. */
  slowest: FlakeScenario[];
  quarantined: FlakeScenario[];
  /** Manual overrides that were applied, with the state they ended up in. */
  quarantine_overrides: QuarantineVerdict[];
  /** Every batch inside the window, newest first. */
  batches: FlakeBatch[];
  flaky_batches: FlakeBatch[];
  notes: string[];
}

export interface FlakeOptions {
  windowDays?: number;
  now?: Date;
  /** Existing `scenario_id -> owner` assignments, usually read back from flaky.json. */
  owners?: Record<string, string>;
  /** Manual `release` / `hold` claims from eval/config/quarantine.yaml. */
  quarantineOverrides?: QuarantineOverride[];
}

const DAY_MS = 86_400_000;

/** Two flips in a window is a pattern; one flip can still be a one-off environment blip. */
export const QUARANTINE_MIN_FLAKY = 2;
export const QUARANTINE_MIN_JUDGED = 3;
export const QUARANTINE_RATE = 0.34;

/** max/min at or above this is flagged in the console and the markdown report. */
export const DURATION_SPREAD_WARN = 3;

export function shouldQuarantine(row: Pick<FlakeScenario, "flaky_batches" | "judged" | "flake_rate">): boolean {
  if (row.flaky_batches >= QUARANTINE_MIN_FLAKY) return true;
  return row.judged >= QUARANTINE_MIN_JUDGED && row.flake_rate >= QUARANTINE_RATE;
}

const EMPTY_DURATION: DurationStats = { n: 0, min_ms: 0, p50_ms: 0, p95_ms: 0, max_ms: 0, spread: 0 };
const EMPTY_SPLIT: DurationSplit = { n: 0, env_p50_ms: 0, agent_p50_ms: 0, env_share: 0 };

/** Nearest-rank percentile: with n=3, p95 is the slowest attempt, which is what users feel. */
function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

/**
 * Runs that failed to start report 0ms; keeping them would fake a "0s fastest attempt"
 * and make every scenario look infinitely unstable.
 */
export function summarizeDurations(values: Array<number | null | undefined>): DurationStats {
  const clean = values
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (!clean.length) return { ...EMPTY_DURATION };
  const min = clean[0]!;
  const max = clean[clean.length - 1]!;
  return {
    n: clean.length,
    min_ms: Math.round(min),
    p50_ms: Math.round(percentile(clean, 50)),
    p95_ms: Math.round(percentile(clean, 95)),
    max_ms: Math.round(max),
    spread: min > 0 ? Math.round((max / min) * 100) / 100 : 0,
  };
}

/**
 * Old runs have no split at all; counting them as "0ms env" would claim the harness is free,
 * so only runs that report both halves contribute.
 */
export function summarizeSplit(rows: Array<Pick<FlakeRunInput, "env_ms" | "agent_ms">>): DurationSplit {
  const pairs = rows
    .map((row) => [row.env_ms, row.agent_ms] as const)
    .filter((pair): pair is readonly [number, number] =>
      typeof pair[0] === "number" && typeof pair[1] === "number"
      && Number.isFinite(pair[0]) && Number.isFinite(pair[1])
      && pair[0] >= 0 && pair[1] >= 0 && pair[0] + pair[1] > 0);
  if (!pairs.length) return { ...EMPTY_SPLIT };
  const envs = pairs.map(([env]) => env).sort((a, b) => a - b);
  const agents = pairs.map(([, agent]) => agent).sort((a, b) => a - b);
  const shares = pairs.map(([env, agent]) => env / (env + agent)).sort((a, b) => a - b);
  return {
    n: pairs.length,
    env_p50_ms: Math.round(percentile(envs, 50)),
    agent_p50_ms: Math.round(percentile(agents, 50)),
    env_share: Math.round(percentile(shares, 50) * 100) / 100,
  };
}

function rate(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

function batchKey(run: FlakeRunInput): string {
  return run.batch_id || run.run_id;
}

/**
 * Group by batch, then classify from the attempts themselves rather than trusting the
 * stamp written into run.json — a stamped class goes stale the moment a batch is re-run
 * or partially cleaned, and the console must never show a `stable_pass` over a mixed batch.
 */
export function groupBatches(runs: FlakeRunInput[]): FlakeBatch[] {
  const groups = new Map<string, FlakeRunInput[]>();
  for (const run of runs) {
    const key = batchKey(run);
    const list = groups.get(key);
    if (list) list.push(run);
    else groups.set(key, [run]);
  }
  const batches: FlakeBatch[] = [];
  for (const [batchId, group] of groups) {
    const ordered = [...group].sort((a, b) => a.started_at.localeCompare(b.started_at));
    const declared = Math.max(1, ...ordered.map((run) => run.repeat_total || 1));
    const complete = ordered.length >= declared;
    const pass = ordered.filter((run) => run.product_verdict === "pass").length;
    const fail = ordered.filter((run) => run.product_verdict === "fail").length;
    const unknown = ordered.filter((run) => run.product_verdict === "unknown").length;
    const flakeClass = classifyBatch(ordered, declared, complete);
    batches.push({
      batch_id: batchId,
      scenario_id: ordered[0]!.scenario_id,
      app: ordered[0]!.app,
      platform: ordered[0]!.platform,
      source: ordered[0]!.source,
      started_at: ordered[0]!.started_at,
      ended_at: ordered[ordered.length - 1]!.started_at,
      declared,
      found: ordered.length,
      complete,
      judged: declared > 1 && complete,
      flake_class: flakeClass,
      counts: { pass, fail, unknown },
      pass_rate: rate(pass, ordered.length),
      duration_ms: ordered.reduce((sum, run) => sum + (Number.isFinite(run.duration_ms) ? run.duration_ms : 0), 0),
      duration_stats: summarizeDurations(ordered.map((run) => run.duration_ms)),
      run_ids: ordered.map((run) => run.run_id),
      flaky: flakeClass === "flaky",
    });
  }
  return batches.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function classifyBatch(runs: FlakeRunInput[], declared = runs.length, complete = true): BatchClass {
  if (!complete) return "pending";
  if (declared <= 1) return "single";
  if (runs.some((run) => run.harness_status !== "completed")) return "inconclusive";
  if (runs.some((run) => run.product_verdict === "unknown")) return "inconclusive";
  const pass = runs.filter((run) => run.product_verdict === "pass").length;
  if (pass === runs.length) return "stable_pass";
  if (pass === 0) return "stable_fail";
  return "flaky";
}

function totalsOf(batches: FlakeBatch[], runs: FlakeRunInput[]): FlakeTotals {
  const count = (cls: BatchClass): number => batches.filter((batch) => batch.flake_class === cls).length;
  const judgedBatches = batches.filter((batch) => batch.judged);
  const flaky = count("flaky");
  const stablePass = count("stable_pass");
  const stableFail = count("stable_fail");
  const decided = stablePass + stableFail;
  const byVerdict = {
    pass: summarizeDurations(runs.filter((run) => run.product_verdict === "pass").map((run) => run.duration_ms)),
    fail: summarizeDurations(runs.filter((run) => run.product_verdict === "fail").map((run) => run.duration_ms)),
    unknown: summarizeDurations(runs.filter((run) => run.product_verdict === "unknown").map((run) => run.duration_ms)),
  };
  const trackedTool = runs.filter((run) => typeof run.tool_total_ms === "number" && Number.isFinite(run.tool_total_ms));
  const toolShares = trackedTool
    .map((run) => run.tool_share)
    .filter((share): share is number => typeof share === "number" && Number.isFinite(share))
    .sort((a, b) => a - b);
  return {
    batches: batches.length,
    repeated: batches.filter((batch) => batch.declared > 1).length,
    judged: judgedBatches.length,
    single: count("single"),
    pending: count("pending"),
    runs: batches.reduce((sum, batch) => sum + batch.found, 0),
    flaky,
    stable_pass: stablePass,
    stable_fail: stableFail,
    inconclusive: count("inconclusive"),
    flake_rate: rate(flaky, judgedBatches.length),
    effective_pass_rate: rate(stablePass, decided),
    raw_pass_rate: rate(stablePass, judgedBatches.length),
    repeat_coverage: rate(judgedBatches.length, batches.length),
    duration_stats: summarizeDurations(runs.map((run) => run.duration_ms)),
    duration_split: summarizeSplit(runs),
    duration_by_verdict: byVerdict,
    slow_failure_ratio: byVerdict.pass.p50_ms > 0 && byVerdict.fail.n > 0
      ? Math.round((byVerdict.fail.p50_ms / byVerdict.pass.p50_ms) * 100) / 100
      : 0,
    tool_duration: {
      runs: trackedTool.length,
      coverage: rate(trackedTool.length, runs.length),
      share_p50: toolShares.length ? Math.round(percentile(toolShares, 50) * 1000) / 1000 : 0,
    },
  };
}

function scenarioRows(batches: FlakeBatch[], runs: FlakeRunInput[], owners: Record<string, string>): FlakeScenario[] {
  const groups = new Map<string, FlakeBatch[]>();
  for (const batch of batches) {
    const list = groups.get(batch.scenario_id);
    if (list) list.push(batch);
    else groups.set(batch.scenario_id, [batch]);
  }
  const runGroups = new Map<string, FlakeRunInput[]>();
  for (const run of runs) {
    const list = runGroups.get(run.scenario_id);
    if (list) list.push(run);
    else runGroups.set(run.scenario_id, [run]);
  }
  const rows: FlakeScenario[] = [];
  for (const [scenarioId, group] of groups) {
    const judged = group.filter((batch) => batch.judged);
    const flakyBatches = group.filter((batch) => batch.flaky);
    const stablePass = group.filter((batch) => batch.flake_class === "stable_pass").length;
    const stableFail = group.filter((batch) => batch.flake_class === "stable_fail").length;
    const decided = stablePass + stableFail;
    const passRuns = group.reduce((sum, batch) => sum + batch.counts.pass, 0);
    const failRuns = group.reduce((sum, batch) => sum + batch.counts.fail, 0);
    const unknownRuns = group.reduce((sum, batch) => sum + batch.counts.unknown, 0);
    const lastSeen = group.reduce((latest, batch) => (batch.ended_at > latest ? batch.ended_at : latest), "");
    const lastFlake = flakyBatches.reduce((latest, batch) => (batch.ended_at > latest ? batch.ended_at : latest), "");
    const row: FlakeScenario = {
      scenario_id: scenarioId,
      app: group[0]!.app,
      platform: group[0]!.platform,
      batches: group.length,
      repeated: group.filter((batch) => batch.declared > 1).length,
      judged: judged.length,
      single: group.filter((batch) => batch.flake_class === "single").length,
      pending: group.filter((batch) => batch.flake_class === "pending").length,
      runs: group.reduce((sum, batch) => sum + batch.found, 0),
      pass_runs: passRuns,
      fail_runs: failRuns,
      unknown_runs: unknownRuns,
      flaky_batches: flakyBatches.length,
      stable_fail_batches: stableFail,
      stable_pass_batches: stablePass,
      flake_rate: rate(flakyBatches.length, judged.length),
      effective_pass_rate: rate(stablePass, decided),
      last_seen: lastSeen,
      last_flake_at: lastFlake || null,
      quarantined: false,
      quarantine_override: null,
      owner: owners[scenarioId] ?? "",
      flaky_batch_ids: flakyBatches.map((batch) => batch.batch_id),
      duration_stats: summarizeDurations((runGroups.get(scenarioId) ?? []).map((run) => run.duration_ms)),
      duration_split: summarizeSplit(runGroups.get(scenarioId) ?? []),
    };
    row.quarantined = shouldQuarantine(row);
    rows.push(row);
  }
  return rows;
}

function appRows(batches: FlakeBatch[], runs: FlakeRunInput[], windowDays: number, now: Date): FlakeAppRow[] {
  const acc = new Map<string, { row: FlakeAppRow; scenarios: Set<string>; durations: number[] }>();
  const ensure = (app: string) => {
    const key = app || "(未标注)";
    let entry = acc.get(key);
    if (!entry) {
      entry = {
        row: {
          app: key, runs: 0, scenarios: 0, batches: 0, judged: 0,
          flaky_batches: 0, stable_pass_batches: 0, stable_fail_batches: 0, inconclusive_batches: 0,
          quarantined: false, flake_rate: 0, effective_pass_rate: 0,
          duration_stats: { ...EMPTY_DURATION }, last_run_at: null, days: [],
        },
        scenarios: new Set<string>(),
        durations: [],
      };
      acc.set(key, entry);
    }
    return entry;
  };
  for (const run of runs) {
    const entry = ensure(run.app);
    entry.row.runs += 1;
    entry.scenarios.add(run.scenario_id);
    entry.durations.push(run.duration_ms);
    if (!entry.row.last_run_at || run.started_at > entry.row.last_run_at) entry.row.last_run_at = run.started_at;
  }
  for (const batch of batches) {
    const entry = ensure(batch.app);
    entry.row.batches += 1;
    if (!batch.judged) continue;
    entry.row.judged += 1;
    if (batch.flake_class === "flaky") entry.row.flaky_batches += 1;
    else if (batch.flake_class === "stable_pass") entry.row.stable_pass_batches += 1;
    else if (batch.flake_class === "stable_fail") entry.row.stable_fail_batches += 1;
    else if (batch.flake_class === "inconclusive") entry.row.inconclusive_batches += 1;
  }
  return [...acc.values()].map(({ row, scenarios, durations }) => {
    const decided = row.stable_pass_batches + row.stable_fail_batches;
    row.scenarios = scenarios.size;
    row.flake_rate = rate(row.flaky_batches, row.judged);
    row.effective_pass_rate = rate(row.stable_pass_batches, decided);
    row.duration_stats = summarizeDurations(durations);
    row.quarantined = shouldQuarantine({ flaky_batches: row.flaky_batches, judged: row.judged, flake_rate: row.flake_rate });
    // Per-target trend uses the same buckets and the same batch rules as the global chart,
    // so the two never disagree about what "flaky on 11-27" means.
    row.days = daysOf(
      batches.filter((batch) => (batch.app || "(未标注)") === row.app),
      runs.filter((run) => (run.app || "(未标注)") === row.app),
      windowDays,
      now,
    );
    return row;
  }).sort((a, b) => b.runs - a.runs || a.app.localeCompare(b.app));
}

function daysOf(batches: FlakeBatch[], runs: FlakeRunInput[], windowDays: number, now: Date): FlakeDay[] {
  const buckets = new Map<string, FlakeDay>();
  const durations = new Map<string, number[]>();
  // Buckets follow the operator's calendar: the list shows local times, so a run at 00:30
  // must land in today's column, not yesterday's UTC one.
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    const date = shiftDayKey(-offset, now);
    buckets.set(date, {
      date, batches: 0, judged: 0, flaky: 0, stable_pass: 0, stable_fail: 0,
      inconclusive: 0, runs: 0, flake_rate: 0, duration_stats: { ...EMPTY_DURATION },
    });
  }
  for (const run of runs) {
    const date = dayKey(run.started_at);
    if (!buckets.has(date)) continue;
    const list = durations.get(date);
    if (list) list.push(run.duration_ms);
    else durations.set(date, [run.duration_ms]);
  }
  for (const batch of batches) {
    const bucket = buckets.get(dayKey(batch.ended_at));
    if (!bucket) continue;
    bucket.batches += 1;
    bucket.runs += batch.found;
    if (batch.judged) bucket.judged += 1;
    if (batch.flake_class === "flaky") bucket.flaky += 1;
    if (batch.flake_class === "stable_pass") bucket.stable_pass += 1;
    if (batch.flake_class === "stable_fail") bucket.stable_fail += 1;
    if (batch.flake_class === "inconclusive") bucket.inconclusive += 1;
  }
  return [...buckets.values()].map((day) => ({
    ...day,
    flake_rate: rate(day.flaky, day.judged),
    duration_stats: summarizeDurations(durations.get(day.date) ?? []),
  }));
}

export function buildFlakeReport(runs: FlakeRunInput[], options: FlakeOptions = {}): FlakeReport {
  const windowDays = Math.max(1, Math.floor(options.windowDays ?? 14));
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - windowDays * DAY_MS).toISOString();
  const windowRuns = runs.filter((run) => (run.started_at || "") >= since);
  const batches = groupBatches(windowRuns);
  const scenarios = scenarioRows(batches, windowRuns, options.owners ?? {});
  // Manual claims are applied after the automatic rule so the report can say which one won.
  const verdicts = applyQuarantineOverrides(
    scenarios.map((row) => ({ scenario_id: row.scenario_id, quarantined: row.quarantined })),
    batches.map((batch) => ({ scenario_id: batch.scenario_id, flaky: batch.flaky, ended_at: batch.ended_at })),
    options.quarantineOverrides ?? [],
    { now },
  );
  for (const row of scenarios) {
    const verdict = verdicts.get(row.scenario_id);
    if (!verdict) continue;
    row.quarantined = verdict.quarantined;
    row.quarantine_override = {
      action: verdict.action,
      state: verdict.state,
      reason: verdict.reason,
      claimed_at: verdict.claimed_at,
      until: verdict.until,
      flaky_after_claim: verdict.flaky_after_claim,
    };
    // An override on a scenario the window never saw keeps its claim in the file but has no row.
  }
  const unstable = [...scenarios]
    .filter((row) => row.flaky_batches > 0)
    .sort((a, b) =>
      b.flaky_batches - a.flaky_batches
      || b.flake_rate - a.flake_rate
      || (b.last_flake_at ?? "").localeCompare(a.last_flake_at ?? ""));
  const slowest = [...scenarios]
    .filter((row) => row.duration_stats.n > 0)
    .sort((a, b) =>
      b.duration_stats.p95_ms - a.duration_stats.p95_ms
      || b.duration_stats.spread - a.duration_stats.spread
      || b.duration_stats.n - a.duration_stats.n);
  const totals = totalsOf(batches, windowRuns);
  const overrideList = [...verdicts.values()].sort((a, b) => a.scenario.localeCompare(b.scenario));
  const falsified = overrideList.filter((verdict) => verdict.state === "falsified");
  const released = overrideList.filter((verdict) => verdict.action === "release" && verdict.state === "active");
  const holds = overrideList.filter((verdict) => verdict.action === "hold");
  const expired = overrideList.filter((verdict) => verdict.state === "expired");
  const notes: string[] = [
    `波动率的分母是「完整的重复批次」（${totals.judged} 个）；单次运行无法判断是否波动，不参与计算。`,
    `波动批次既不算通过也不算失败，有效通过率 = 稳定通过 /（稳定通过 + 稳定失败）。`,
    `隔离规则：窗口内波动 ≥ ${QUARANTINE_MIN_FLAKY} 个批次，或重复批次 ≥ ${QUARANTINE_MIN_JUDGED} 且波动率 ≥ ${Math.round(QUARANTINE_RATE * 100)}%。`,
    "隔离只用于标记与分流，不允许自动重跑至绿：重跑只用于分类，不改变首次结论。",
    `耗时取整次运行的墙钟时间（duration_ms，含被测服务启动与清理）；0ms 或缺失的运行被排除，p95 用最近秩法（样本少时等于最大值）。`,
    `环境段（env_ms）与 agent 段（agent_ms）是同一段墙钟的拆分：环境只含进程与浏览器生命周期，agent 含会话、工具循环、判定与写盘，两者之和等于 duration_ms；旧 run.json 没有这两个字段，不参与拆分统计。`,
    `max÷min ≥ ${DURATION_SPREAD_WARN}× 只在页面上标为「波动大」，不参与隔离——判定与耗时是两条独立的信号。`,
    "耗时与判定交叉按产品判定（product_verdict）分组；失败与通过的中位耗时比 1.0 表示没有关联，0 表示样本不足（不等于「失败更快」）。相关性不等于因果：慢可能是失败后重试造成的。",
    `工具耗时（tool_duration_ms）由 trace.jsonl 的 receipt 汇总而来，只有新 run.json 写入；本窗口 ${totals.tool_duration.runs}/${totals.runs} 次运行带工具分解（覆盖率 ${Math.round(totals.tool_duration.coverage * 100)}%），工具时间之外的 agent 段是模型推理、会话与判定/写盘的合计。`,
    `人工覆盖（eval/config/quarantine.yaml，可用 --quarantine-file 换位置）：release 生效 ${released.length} 条、hold ${holds.length} 条、已过期 ${expired.length} 条、被证伪 ${falsified.length} 条。release 只是「我修好了」的声明：声明之后只要再出现一个 flaky 批次就自动恢复隔离。`,
  ];
  if (falsified.length > 0) {
    notes.push(`以下场景的 release 已被证伪（声明之后又出现 flaky 批次），已恢复隔离：${falsified.map((verdict) => `${verdict.scenario}(${verdict.flaky_after_claim})`).join(", ")}`);
  }
  return {
    generated_at: now.toISOString(),
    window_days: windowDays,
    window_start: since,
    totals,
    by_app: appRows(batches, windowRuns, windowDays, now),
    days: daysOf(batches, windowRuns, windowDays, now),
    scenarios: scenarios.sort((a, b) => b.batches - a.batches || a.scenario_id.localeCompare(b.scenario_id)),
    unstable: unstable.slice(0, 12),
    slowest: slowest.slice(0, 12),
    quarantined: scenarios.filter((row) => row.quarantined).sort((a, b) => b.flake_rate - a.flake_rate),
    quarantine_overrides: overrideList,
    batches,
    flaky_batches: batches.filter((batch) => batch.flaky),
    notes,
  };
}

/** Owners live in flaky.json so the assignment survives regeneration. */
export async function readOwners(file = path.join("eval", "flaky.json")): Promise<Record<string, string>> {
  try {
    const raw = JSON.parse(await readFile(path.resolve(file), "utf8")) as { owners?: Record<string, string> };
    return raw.owners && typeof raw.owners === "object" ? raw.owners : {};
  } catch {
    return {};
  }
}

export function renderFlakeMarkdown(report: FlakeReport): string {
  const t = report.totals;
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
  const dur = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
  const lines: string[] = [
    "# 跨批次 flake 汇总",
    "",
    `生成时间：${report.generated_at} · 窗口：最近 ${report.window_days} 天（自 ${report.window_start.slice(0, 10)}）`,
    "",
    "## 摘要",
    "",
    `- 批次 ${t.batches} 个（重复 ${t.repeated}，可判定 ${t.judged}，单次 ${t.single}，未完成 ${t.pending}），共 ${t.runs} 次运行`,
    `- flaky 批次 ${t.flaky} 个 · **flake rate ${pct(t.flake_rate)}**`,
    `- stable_pass ${t.stable_pass} · stable_fail ${t.stable_fail} · inconclusive ${t.inconclusive}`,
    `- 有效通过率 ${pct(t.effective_pass_rate)}（flaky 不计入分母）· 原始 重复批次通过率 ${pct(t.raw_pass_rate)}`,
    `- 重复执行覆盖率 ${pct(t.repeat_coverage)}${t.repeat_coverage < 0.2 ? " ⚠️ 偏低，flake rate 只代表被重复执行的那部分" : ""}`,
    t.duration_stats.n
      ? `- 耗时（${t.duration_stats.n} 次运行）：min ${dur(t.duration_stats.min_ms)} · p50 ${dur(t.duration_stats.p50_ms)} · p95 ${dur(t.duration_stats.p95_ms)} · max ${dur(t.duration_stats.max_ms)} · max÷min ${t.duration_stats.spread}×`
      : "- 耗时：窗口内没有可用的 duration_ms",
    t.slow_failure_ratio > 0
      ? `- 慢与失败：fail p50 / pass p50 = **${t.slow_failure_ratio}×**（pass ${t.duration_by_verdict.pass.n} 次 / fail ${t.duration_by_verdict.fail.n} 次）`
      : "- 慢与失败：窗口内 pass 或 fail 样本不足，无法比较",
    `- 工具耗时分解覆盖 ${t.tool_duration.runs}/${t.runs} 次运行（${pct(t.tool_duration.coverage)}），工具时间中位占比 ${pct(t.tool_duration.share_p50)}`,
    "",
    "## 按测试对象",
    "",
    "与后台「测试对象」页同源：直接按 run.app / batch.app 聚合，不经过场景分组（同一场景 id 可能在 canary 坏构建下复用）。有效通过率只取完整重复批次里的 stable_pass / (stable_pass + stable_fail)。",
    "",
    "| 测试对象 | 运行数 | 场景数 | flaky 批次 | 隔离 | 有效通过率 | 耗时 p50 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...((report.by_app ?? []).length
      ? report.by_app.map((row) => `| ${row.app} | ${row.runs} | ${row.scenarios} | ${row.flaky_batches} | ${row.quarantined ? "是" : "否"} | ${row.judged ? pct(row.effective_pass_rate) : "—"} | ${row.duration_stats.n ? dur(row.duration_stats.p50_ms) : "—"} |`)
      : ["| （窗口内无运行） | 0 | 0 | 0 | 否 | — | — |"]),
    "",
    "## 按天",
    "",
    "| 日期 | 批次 | 可判定 | flaky | pass | fail | flake rate | 耗时 p50 | p95 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...report.days.filter((day) => day.batches > 0).map((day) =>
      `| ${day.date} | ${day.batches} | ${day.judged} | ${day.flaky} | ${day.stable_pass} | ${day.stable_fail} | ${pct(day.flake_rate)} | ${day.duration_stats.n ? dur(day.duration_stats.p50_ms) : "—"} | ${day.duration_stats.n ? dur(day.duration_stats.p95_ms) : "—"} |`),
    "",
    "## 最不稳定场景",
    "",
    ...(report.unstable.length
      ? [
          "| 场景 | 批次 | 可判定 | flaky | flake rate | 有效通过率 | 最近 flake | 隔离 | owner |",
          "| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |",
          ...report.unstable.map((row) =>
            `| ${row.scenario_id} | ${row.batches} | ${row.judged} | ${row.flaky_batches} | ${pct(row.flake_rate)} | ${pct(row.effective_pass_rate)} | ${(row.last_flake_at ?? "—").slice(0, 16).replace("T", " ")} | ${row.quarantined ? "是" : "否"} | ${row.owner || "—"} |`),
        ]
      : ["窗口内没有出现 flaky 批次。"]),
    "",
    "## 耗时与判定交叉",
    "",
    "按 product_verdict 分组比较整次运行墙钟；这是相关性，不是因果——失败后的重试、撞预算等待同样会把 fail 组拖慢。",
    "",
    "| 判定 | 运行数 | min | p50 | p95 | max | max÷min |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...(["pass", "fail", "unknown"] as const).map((verdict) => {
      const d = t.duration_by_verdict[verdict];
      return `| ${verdict} | ${d.n} | ${d.n ? dur(d.min_ms) : "—"} | ${d.n ? dur(d.p50_ms) : "—"} | ${d.n ? dur(d.p95_ms) : "—"} | ${d.n ? dur(d.max_ms) : "—"} | ${d.n ? `${d.spread}×` : "—"} |`;
    }),
    "",
    t.slow_failure_ratio > 0
      ? `**fail p50 / pass p50 = ${t.slow_failure_ratio}×**。> 1 表示失败的运行整体更慢；≈ 1 表示两者没有明显耗时差异。`
      : "窗口内 pass 或 fail 样本不足，不做结论。",
    "",
    "## 耗时分布",
    "",
    "墙钟耗时，含被测服务启动与清理；按 p95 降序。max÷min ≥ 3× 标波动大，仅提示，不参与隔离。",
    "env p50 = 环境生命周期（起停被测服务 + 开关浏览器）的中位数，括号内是它在总耗时里的占比；agent p50 = 其余（会话、工具循环、判定）。旧 run.json 没有这半个拆分，显示为 —。",
    "",
    ...(report.slowest.length
      ? [
          "| 场景 | 运行数 | min | p50 | p95 | max | max÷min | env p50 | agent p50 |",
          "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
          ...report.slowest.map((row) =>
            `| ${row.scenario_id} | ${row.duration_stats.n} | ${dur(row.duration_stats.min_ms)} | ${dur(row.duration_stats.p50_ms)} | ${dur(row.duration_stats.p95_ms)} | ${dur(row.duration_stats.max_ms)} | ${row.duration_stats.spread}×${row.duration_stats.spread >= DURATION_SPREAD_WARN ? " ⚠️" : ""} | ${row.duration_split.n ? `${dur(row.duration_split.env_p50_ms)} (${Math.round(row.duration_split.env_share * 100)}%, ${row.duration_split.n}/${row.duration_stats.n})` : "—"} | ${row.duration_split.n ? dur(row.duration_split.agent_p50_ms) : "—"} |`),
        ]
      : ["窗口内没有可用的耗时数据。"]),
    "",
    "## flaky 批次明细",
    "",
    ...(report.flaky_batches.length
      ? [
          "| 批次 | 场景 | 通过/尝试 | 分类 | p50 / max | 时间 |",
          "| --- | --- | ---: | --- | ---: | --- |",
          ...report.flaky_batches.map((batch) =>
            `| ${batch.batch_id} | ${batch.scenario_id} | ${batch.counts.pass}/${batch.found} | ${batch.flake_class} | ${dur(batch.duration_stats.p50_ms)} / ${dur(batch.duration_stats.max_ms)} | ${batch.ended_at.slice(0, 16).replace("T", " ")} |`),
        ]
      : ["无。"]),
    "",
    "## 人工覆盖",
    "",
    ...((report.quarantine_overrides ?? []).length
      ? [
          "release 是「我修好了」的声明：声明（claimed_at）之后只要再出现一个 flaky 批次就判为 falsified 并恢复隔离；有 until 的到期后交回自动规则。hold 是「证据过期了但问题没修」的反向声明。",
          "",
          "| 场景 | 动作 | 状态 | 声明时间 | 到期 | 声明后 flaky | 自动结论 | 生效结论 | 理由 |",
          "| --- | --- | --- | --- | --- | ---: | --- | --- | --- |",
          ...report.quarantine_overrides.map((verdict) =>
            `| ${verdict.scenario} | ${verdict.action} | ${verdict.state} | ${verdict.claimed_at.slice(0, 16).replace("T", " ")} | ${verdict.until ?? "—"} | ${verdict.flaky_after_claim} | ${verdict.automatic ? "隔离" : "不隔离"} | ${verdict.quarantined ? "隔离" : "不隔离"} | ${verdict.reason.replace(/\|/g, "\\|")} |`),
        ]
      : ["没有人工覆盖。"]),
    "",
    "## 口径",
    "",
    ...report.notes.map((note) => `- ${note}`),
    "",
  ];
  return lines.join("\n");
}

export async function writeFlakeReport(
  report: FlakeReport,
  options: { dir?: string; owners?: Record<string, string> } = {},
): Promise<{ json: string; markdown: string }> {
  const dir = path.resolve(options.dir ?? "eval");
  await mkdir(dir, { recursive: true });
  const owners = options.owners ?? {};
  const jsonFile = path.join(dir, "flaky.json");
  const mdFile = path.join(dir, "flaky.md");
  const merged: Record<string, string> = { ...owners };
  for (const row of report.quarantined) merged[row.scenario_id] = row.owner || merged[row.scenario_id] || "";
  // Single-run batches are already counted in `totals`/`scenarios`; keeping 200 of them in the
  // file only makes it unreadable, so the batch list is reduced to what a flake report is about.
  const persisted = { ...report, batches: report.batches.filter((batch) => batch.declared > 1), owners: merged };
  await writeFile(jsonFile, JSON.stringify(persisted, null, 2));
  await writeFile(mdFile, renderFlakeMarkdown(report));
  return { json: jsonFile, markdown: mdFile };
}
