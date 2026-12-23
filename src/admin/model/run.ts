import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../../config/load.ts";
import type { HarnessStatus, ProductVerdict } from "../../flake/pool.ts";
import type { ToolDurationSummary } from "../../metrics/tool-duration.ts";
import { usageSummaryOf, type UsageSummary } from "../../metrics/usage.ts";
import { attributeRun, type Attribution } from "../../run/attribution.ts";
import { runStateOf, type RunState } from "../../run/state.ts";
import { getRunStore } from "../../store/run-store.ts";
import { numberOrNull, relFromEval, relFromRoot } from "../paths.ts";
import { scenarioMeta } from "./scenario.ts";

/**
 * Read model for one run directory (`run.json` + `trace.jsonl`), plus the index the list pages,
 * reports, stability view and CSV export all share. Nothing here aggregates across records —
 * counts and rates are computed by `src/admin/aggregate/*` on top of `RunSummary[]`.
 */

export interface RunSummary {
  /**
   * Unique key and deep-link id: the run directory relative to `eval/`. Directory basenames
   * are not unique (A/B arms and repeat folders reuse `A`, `B`, `r1`), so `id` used to point
   * at whichever run happened to sort first.
   */
  id: string;
  /** Folder name only, for display. */
  short_id: string;
  run_id: string;
  source: string;
  scenario_id: string;
  feature: string;
  mode: string;
  /** What the run was asked to do; kept in run.json so the list is readable without the scenario files. */
  goal: string;
  app: string;
  platform: string;
  /** Legacy projection written by the runner. Use `state` for anything a human reads. */
  outcome: string;
  /** Canonical terminal state derived from the three-way verdict; see src/run/state.ts. */
  state: RunState;
  /** What the agent said about itself; distinguishes a false success from a plain miss. */
  agent_claim: string;
  judge: boolean | null;
  oracle: string | null;
  oracle_source: string | null;
  duration_ms: number;
  /** duration split: environment lifecycle vs agent work; null on runs written before the split. */
  env_ms: number | null;
  agent_ms: number | null;
  /** Tool-call breakdown recovered from trace receipts; null on runs written before it existed. */
  tool_duration_ms: ToolDurationSummary | null;
  /** Agent-loop token totals; null on runs written before token accounting existed. */
  tokens: UsageSummary | null;
  /** Agent + judge totals for the whole run; null on runs written before it existed. */
  tokens_total: UsageSummary | null;
  tools_called: number;
  steps: number;
  tool_errors: number;
  started_at: string;
  seed: number | null;
  /** Repeat-batch identity; single runs fall back to run_id. */
  batch_id: string;
  repeat_index: number;
  repeat_total: number;
  /** Recomputed batch class only exists after a repeat batch finishes; may be stale. */
  flake_class: string;
  product_verdict: ProductVerdict;
  harness_status: HarnessStatus;
  /** Who owns a non-passing run; null-free so every row can be filtered and labelled. */
  attribution: Attribution;
  /** One line explaining the label, used as its tooltip. */
  attribution_reason: string;
  harness_version: string;
  /** Model profile this run was pinned to; null on runs written before profile pinning. */
  model_profile: string | null;
  /** UX notes the agent wrote mid-run; ids dedupe across runs. */
  feedback_count: number;
  feedback_ids: string[];
  dir: string;
}

export interface RunIndex {
  runs: RunSummary[];
  generated_at: string;
}

export interface TraceEvent {
  actor?: string;
  type?: string;
  tool?: string;
  args?: unknown;
  at?: string;
  [key: string]: unknown;
}

export interface TraceDigest {
  events: number;
  by_type: Record<string, number>;
  denied: number;
  wrong_foreground: number;
  tool_errors: number;
  timeline: TraceEvent[];
  truncated: boolean;
}

export interface RunDetail {
  summary: RunSummary;
  raw: Record<string, unknown>;
  files: Array<{ name: string; size: number }>;
  trace: TraceDigest | null;
  trace_file: string | null;
}

/** New runs write `metrics.tokens.<agent|total>`; CLI-shaped files keep a top-level `token_usage`. */
function tokensOf(raw: Record<string, unknown>, segment: "agent" | "total"): Record<string, unknown> | null {
  const fromMetrics = (raw.metrics as Record<string, unknown> | undefined)?.tokens;
  const fromTop = raw.token_usage;
  for (const source of [fromMetrics, fromTop]) {
    if (source && typeof source === "object") {
      const value = (source as Record<string, unknown>)[segment];
      if (value && typeof value === "object") return value as Record<string, unknown>;
    }
  }
  return null;
}

/**
 * Runs written before the three-way split only have `outcome`. Project it back so the
 * stability page can include them instead of dropping the history it is meant to show.
 */
function verdictOf(raw: Record<string, unknown>, outcome: string): ProductVerdict {
  const value = raw.product_verdict;
  if (value === "pass" || value === "fail" || value === "unknown") return value;
  if (outcome === "achieved") return "pass";
  if (outcome === "not_achieved" || outcome === "false_success") return "fail";
  return "unknown";
}

function harnessStatusOf(raw: Record<string, unknown>, outcome: string): HarnessStatus {
  const value = raw.harness_status;
  if (value === "completed" || value === "abandoned" || value === "error") return value;
  if (outcome === "abandoned") return "abandoned";
  if (outcome === "error") return "error";
  return "completed";
}

export function parseRunSummary(raw: Record<string, unknown>, runDir: string): RunSummary {
  const scenario = (raw.scenario ?? {}) as Record<string, unknown>;
  const judge = raw.judge as { achieved?: boolean; error?: string; reasons?: unknown } | null | undefined;
  const metrics = (raw.metrics ?? {}) as Record<string, unknown>;
  const feedback = Array.isArray(raw.feedback) ? (raw.feedback as Array<Record<string, unknown>>) : [];
  const repeatBatch = (raw.repeat_batch ?? {}) as Record<string, unknown>;
  const runId = typeof raw.run_id === "string" ? raw.run_id : path.basename(runDir);
  const outcome = typeof raw.outcome === "string" ? raw.outcome : "unknown";
  const agentClaim = typeof raw.agent_claim === "string" ? raw.agent_claim : "";
  // `runStateOf` reads the raw verdict fields on purpose: the projections below turn a legacy
  // `abandoned` into `unknown`/`abandoned`, which would be re-read as an environment block.
  const rawVerdict = typeof raw.product_verdict === "string" ? raw.product_verdict : null;
  const rawHarness = typeof raw.harness_status === "string" ? raw.harness_status : null;
  const budgetExceeded = typeof raw.budget_exceeded === "string" ? raw.budget_exceeded : null;
  const state = runStateOf({
    outcome,
    product_verdict: rawVerdict,
    harness_status: rawHarness,
    agent_claim: agentClaim,
    budget_exceeded: budgetExceeded,
  });
  const attribution = attributeRun({
    state,
    outcome,
    product_verdict: rawVerdict,
    harness_status: rawHarness,
    harness_reason: typeof raw.harness_reason === "string" ? raw.harness_reason : null,
    error: typeof raw.error === "string" ? raw.error : null,
    budget_exceeded: budgetExceeded,
    agent_claim: agentClaim,
    login_wall: raw.login_wall && typeof raw.login_wall === "object"
      ? (raw.login_wall as { detected?: boolean; evidence?: string | null })
      : null,
    judge_reasons: Array.isArray(judge?.reasons)
      ? (judge.reasons as unknown[]).filter((item): item is string => typeof item === "string")
      : null,
    tool_errors: numberOrNull(metrics.tool_errors) ?? 0,
    trace_incomplete: metrics.trace_incomplete === true,
    steps: numberOrNull(raw.steps) ?? 0,
  });
  return {
    id: relFromEval(runDir),
    short_id: path.basename(runDir),
    run_id: runId,
    source: relFromEval(path.dirname(runDir)),
    scenario_id: typeof scenario.id === "string" ? scenario.id : "",
    feature: typeof scenario.feature === "string" ? scenario.feature : "",
    mode: typeof scenario.mode === "string" ? scenario.mode : "",
    goal: typeof scenario.goal === "string" ? scenario.goal : "",
    app: typeof raw.app === "string" ? raw.app : "",
    platform: typeof raw.platform === "string" ? raw.platform : "",
    outcome,
    state,
    attribution: attribution.kind,
    attribution_reason: attribution.reason,
    agent_claim: agentClaim,
    // A judge that errored out has no verdict. Treating the missing `achieved` as false would
    // quietly count an outage as "review failed" and drag the review pass rate down.
    judge: judge && typeof judge.achieved === "boolean" ? judge.achieved : null,
    oracle: typeof raw.oracle === "string" ? raw.oracle : null,
    oracle_source: typeof raw.oracle_source === "string" ? raw.oracle_source : null,
    duration_ms: numberOrNull(raw.duration_ms) ?? 0,
    env_ms: numberOrNull(raw.env_ms),
    agent_ms: numberOrNull(raw.agent_ms),
    tool_duration_ms: raw.tool_duration_ms && typeof raw.tool_duration_ms === "object"
      ? (raw.tool_duration_ms as ToolDurationSummary)
      : null,
    tokens: usageSummaryOf(tokensOf(raw, "agent")),
    tokens_total: usageSummaryOf(tokensOf(raw, "total")),
    tools_called: numberOrNull(raw.tools_called) ?? 0,
    steps: numberOrNull(raw.steps) ?? 0,
    tool_errors: numberOrNull(metrics.tool_errors) ?? 0,
    started_at: typeof raw.started_at === "string" ? raw.started_at : "",
    seed: numberOrNull((raw.data as Record<string, unknown> | undefined)?.seed),
    batch_id: typeof raw.batch_id === "string" && raw.batch_id
      ? raw.batch_id
      : typeof repeatBatch.batch_id === "string" && repeatBatch.batch_id ? repeatBatch.batch_id : runId,
    repeat_index: numberOrNull(raw.repeat_index) ?? 0,
    repeat_total: numberOrNull(raw.repeat_total) ?? numberOrNull(repeatBatch.total) ?? 1,
    flake_class: typeof raw.flake_class === "string" ? raw.flake_class : "single",
    product_verdict: verdictOf(raw, outcome),
    harness_status: harnessStatusOf(raw, outcome),
    harness_version: typeof raw.harness_version === "string" ? raw.harness_version : "",
    model_profile: typeof raw.model_profile === "string" && raw.model_profile ? raw.model_profile : null,
    feedback_count: feedback.length,
    feedback_ids: feedback
      .map((item) => (typeof item.feedback_id === "string" ? item.feedback_id : ""))
      .filter(Boolean),
    dir: relFromRoot(runDir),
  };
}

let runCache: { at: number; index: RunIndex } | null = null;
const RUN_CACHE_MS = 4000;

export async function loadRunIndex(force = false): Promise<RunIndex> {
  if (!force && runCache && Date.now() - runCache.at < RUN_CACHE_MS) return runCache.index;
  const runs = await readRunFiles(await getRunStore().listRunFiles());
  const index = { runs: await finalizeRuns(runs), generated_at: new Date().toISOString() };
  runCache = { at: Date.now(), index };
  return index;
}

/**
 * Raw run.json files -> parsed summaries. Shared by the admin read model and the analyze
 * worker so a run is interpreted exactly once, no matter which process reads it.
 */
export async function readRunFiles(files: string[]): Promise<RunSummary[]> {
  const store = getRunStore();
  const runs: RunSummary[] = [];
  for (const file of files) {
    try {
      const raw = await store.readRun(file);
      runs.push(parseRunSummary(raw, path.dirname(file)));
    } catch {
      // A half-written run is expected while a job is running; it appears on the next poll.
    }
  }
  return runs;
}

/**
 * Order, de-duplicate and back-fill a set of summaries. Pure with respect to the input array
 * except for the scenario library lookup, so the admin index and the worker's merged result
 * both converge on the same list (and therefore the same page numbers).
 */
export async function finalizeRuns(runs: RunSummary[]): Promise<RunSummary[]> {
  runs.sort((a, b) => (b.started_at || b.dir).localeCompare(a.started_at || a.dir));
  // Evidence copies (e.g. eval/web/rag-v2/) repeat a run that already lives in eval/runs; count it once,
  // preferring the canonical runs/ copy, so totals, CSV and reports never double-count.
  const canonical = new Map<string, RunSummary>();
  for (const run of runs) {
    const key = run.run_id || run.id;
    const previous = canonical.get(key);
    if (!previous || (!previous.dir.startsWith("eval/runs/") && run.dir.startsWith("eval/runs/"))) canonical.set(key, run);
  }
  const uniqueRuns = runs.filter((run) => canonical.get(run.run_id || run.id) === run);
  // Runs written before goal landed in run.json recover it from the scenario library;
  // without this the list degrades to bare ids exactly where triage needs the wording.
  const meta = await scenarioMeta().catch(() => new Map<string, { surface: string; kind: string; goal: string }>());
  for (const run of uniqueRuns) {
    if (!run.goal && run.scenario_id) run.goal = meta.get(run.scenario_id)?.goal ?? "";
  }
  return uniqueRuns;
}

function locateRun(id: string, runs: RunSummary[]): RunSummary | undefined {
  const exact = runs.find((run) => run.id === id) ?? runs.find((run) => run.run_id === id);
  if (exact) return exact;
  // Links saved before ids carried the folder path only had the last segment. Honour them
  // while the name is unambiguous, and refuse rather than guess when it is not.
  const byShort = runs.filter((run) => run.short_id === id);
  return byShort.length === 1 ? byShort[0] : undefined;
}

const TIMELINE_TYPES = new Set(["intent", "action", "observe", "denied", "wrong_foreground", "receipt", "note", "feedback", "step"]);
const TIMELINE_MAX = 200;
const TRACE_MAX_BYTES = 8 * 1024 * 1024;

async function digestTrace(file: string): Promise<TraceDigest | null> {
  let content: string;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > TRACE_MAX_BYTES) return null;
    content = await readFile(file, "utf8");
  } catch {
    return null;
  }
  const byType: Record<string, number> = {};
  const timeline: TraceEvent[] = [];
  let denied = 0;
  let wrongForeground = 0;
  let toolErrors = 0;
  let events = 0;
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: TraceEvent;
    try {
      event = JSON.parse(line) as TraceEvent;
    } catch {
      continue;
    }
    events += 1;
    const type = event.type ?? "unknown";
    byType[type] = (byType[type] ?? 0) + 1;
    if (type === "denied") denied += 1;
    if (type === "wrong_foreground") wrongForeground += 1;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (type === "receipt" && payload.is_error === true) toolErrors += 1;
    if (timeline.length < TIMELINE_MAX && TIMELINE_TYPES.has(type)) {
      timeline.push({
        actor: event.actor,
        type,
        tool: typeof payload.tool === "string" ? payload.tool : undefined,
        args: payload.args,
        at: typeof event.at === "string" ? event.at : undefined,
      });
    }
  }
  return {
    events,
    by_type: byType,
    denied,
    wrong_foreground: wrongForeground,
    tool_errors: toolErrors,
    timeline,
    truncated: events > timeline.length,
  };
}

export async function getRunDetail(id: string): Promise<RunDetail | null> {
  const { runs } = await loadRunIndex();
  const summary = locateRun(id, runs);
  if (!summary) return null;
  const dir = path.join(ROOT, summary.dir);
  let raw: Record<string, unknown>;
  try {
    raw = await getRunStore().readRun(path.join(dir, "run.json"));
  } catch {
    return null;
  }
  const files: Array<{ name: string; size: number }> = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const info = await stat(path.join(dir, entry.name));
    files.push({ name: entry.name, size: info.size });
  }
  const traceName = typeof raw.trace_file === "string" ? path.basename(raw.trace_file) : "trace.jsonl";
  const tracePath = path.join(dir, traceName);
  return {
    summary,
    raw,
    files: files.sort((a, b) => b.size - a.size),
    trace: await digestTrace(tracePath),
    trace_file: relFromRoot(tracePath),
  };
}
