import { combineUsage, type UsageSummary } from "../../metrics/usage.ts";
import { dayKey } from "../../util/time.ts";
import { isConsoleItself } from "../../targets/console.ts";
import { listTargets } from "../../targets/registry.ts";
import { listDiscoveries } from "../model/discovery.ts";
import { listExperiments } from "../model/experiment.ts";
import { loadRunIndex, type RunSummary } from "../model/run.ts";
import type { RunState } from "../../run/state.ts";
import { listScenarios } from "../model/scenario.ts";
import { listFeedback } from "./feedback.ts";

/**
 * Aggregation layer for the overview page: counts, rates and per-target roll-ups computed from
 * the run index. The read models know nothing about these totals; everything here is derived.
 */

export interface Overview {
  runs: number;
  achieved: number;
  pass_rate: number;
  judge_rate: number | null;
  today: number;
  avg_duration_ms: number;
  /**
   * Distribution of the canonical terminal state (not the legacy `outcome` field): a product
   * failure the agent admitted used to be counted under "放弃" here but under "产品失败"
   * everywhere else.
   */
  states: Array<{ state: RunState; count: number }>;
  sources: Array<{ source: string; count: number; achieved: number }>;
  recent: RunSummary[];
  /** Product failures the harness actually completed — the "needs attention" list (capped at 6). */
  failing: RunSummary[];
  /** Real size of that list; `failing` is truncated for the page, so its length cannot be the count. */
  failing_count: number;
  /** Runs the harness never finished (timeout/budget/URL detour/blocker): not a product signal. */
  harness_blocked: number;
  experiments: number;
  discoveries: number;
  scenarios: number;
  /** Distinct requirements recorded by agents, not raw note count. */
  feedback: number;
  /** Token accounting over runs that recorded it (agent loop + judge); null when nothing has usage yet. */
  tokens: UsageSummary | null;
  /** Per-target roll-up: drives the global target filter and the overview grouping card. */
  apps: Array<{
    app: string;
    runs: number;
    achieved: number;
    pass_rate: number;
    last_run_at: string | null;
    configured: boolean;
  }>;
  targets: number;
}

export function buildOverview(
  runs: RunSummary[],
  extras: {
    experiments: number;
    discoveries: number;
    scenarios: number;
    feedback: number;
    apps: Overview["apps"];
    targets: number;
  },
): Overview {
  const today = dayKey();
  const count = (state: RunState): number => runs.filter((run) => run.state === state).length;
  const achieved = count("achieved");
  const states = [...new Set(runs.map((run) => run.state))].map((state) => ({
    state,
    count: runs.filter((run) => run.state === state).length,
  })).sort((a, b) => b.count - a.count);
  const sourceMap = new Map<string, { source: string; count: number; achieved: number }>();
  for (const run of runs) {
    const row = sourceMap.get(run.source) ?? { source: run.source, count: 0, achieved: 0 };
    row.count += 1;
    if (run.state === "achieved") row.achieved += 1;
    sourceMap.set(run.source, row);
  }
  const judged = runs.filter((run) => run.judge !== null);
  // Token totals over the runs in scope (agent loop + judge). Runs without usage (pre-feature
  // history) contribute nothing, so the card only appears when real accounting exists.
  const tokenRuns = runs.filter((run) => run.tokens_total !== null);
  const tokens = tokenRuns.length ? combineUsage(tokenRuns.map((run) => run.tokens_total)) : null;
  return {
    runs: runs.length,
    achieved,
    pass_rate: runs.length ? achieved / runs.length : 0,
    judge_rate: judged.length ? judged.filter((run) => run.judge).length / judged.length : null,
    today: runs.filter((run) => dayKey(run.started_at) === today).length,
    // Runs that never started record 0ms; averaging them in would invent a "0s run" and drag
    // the number down. Same rule as the stability page's duration stats.
    avg_duration_ms: (() => {
      const timed = runs.filter((run) => run.duration_ms > 0);
      return timed.length ? timed.reduce((sum, run) => sum + run.duration_ms, 0) / timed.length : 0;
    })(),
    states,
    sources: [...sourceMap.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    recent: runs.slice(0, 8),
    // "Needs attention" = a settled product failure. `product_verdict === "fail"` already covers
    // both new runs (harness completed, oracle negative) and legacy `false_success` (verdictOf
    // projects it to "fail"), while a run the harness couldn't finish projects to "unknown" and
    // is deliberately kept OUT of this list — it is not a product signal.
    failing: runs.filter((run) => run.product_verdict === "fail").slice(0, 6),
    failing_count: runs.filter((run) => run.product_verdict === "fail").length,
    harness_blocked: runs.filter((run) => run.product_verdict === "unknown").length,
    experiments: extras.experiments,
    discoveries: extras.discoveries,
    scenarios: extras.scenarios,
    feedback: extras.feedback,
    apps: extras.apps,
    targets: extras.targets,
    tokens,
  };
}

/**
 * Roll runs up per target, including targets that have no runs yet (the filter needs them) and
 * `(未标注)` for history written before `app` was recorded.
 */
export function rollupApps(runs: RunSummary[], configured: Set<string>): Overview["apps"] {
  const appMap = new Map<string, { app: string; runs: number; achieved: number; last_run_at: string | null }>();
  for (const run of runs) {
    const key = run.app || "(未标注)";
    const row = appMap.get(key) ?? { app: key, runs: 0, achieved: 0, last_run_at: null };
    row.runs += 1;
    if (run.state === "achieved") row.achieved += 1;
    if (!row.last_run_at || run.started_at > row.last_run_at) row.last_run_at = run.started_at;
    appMap.set(key, row);
  }
  return [...appMap.values()]
    .map((row) => ({ ...row, pass_rate: row.runs ? row.achieved / row.runs : 0, configured: configured.has(row.app) }))
    .sort((a, b) => b.runs - a.runs);
}

export async function getOverview(app = ""): Promise<Overview> {
  const [{ runs }, experiments, discoveries, scenarios, targets, feedbackPool] = await Promise.all([
    loadRunIndex(),
    listExperiments(),
    listDiscoveries(),
    listScenarios(),
    listTargets(),
    // Same aggregation the 需求池 page renders: counting distinct feedback ids per run gave 11
    // while the page showed 19 rows, so the badge and the page disagreed.
    listFeedback(false, app),
  ]);
  const selected = app ? runs.filter((run) => run.app === app) : runs;
  const configured = new Set(targets.map((target) => target.id));
  // Count what the catalog lists: the console's self-discovered entry is not a test target,
  // and a nav badge that disagrees with the page erodes trust in every other number.
  const visibleTargets = targets.filter((target) => !isConsoleItself(target));
  return buildOverview(selected, {
    experiments: app ? experiments.filter((entry) => entry.app === app).length : experiments.length,
    discoveries: app ? discoveries.filter((entry) => entry.app === app).length : discoveries.length,
    scenarios: app ? scenarios.filter((entry) => entry.app === app).length : scenarios.length,
    feedback: feedbackPool.groups.length,
    apps: rollupApps(runs, configured),
    targets: visibleTargets.length,
  });
}
