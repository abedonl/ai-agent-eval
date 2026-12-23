import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildFlakeReport,
  readOwners,
  type FlakeReport,
  type FlakeRunInput,
} from "../../flake/pool.ts";
import { loadQuarantineOverrides, QUARANTINE_FILE, type QuarantineOverride } from "../../flake/quarantine.ts";
import { EVAL_DIR } from "../paths.ts";
import { loadRunIndex, type RunSummary } from "../model/run.ts";

/**
 * Aggregation layer for the stability page: flake rates, slowest batches and quarantine owners,
 * computed over the same run index the runs page lists.
 */

export interface StabilityView extends FlakeReport {
  /** Newest run anywhere, so an empty trend can say "all history is older than the window". */
  latest_batch_at: string | null;
}

let stabilityCache: { at: number; days: number; app: string; view: StabilityView } | null = null;
const STABILITY_CACHE_MS = 5000;

export function toFlakeInput(run: RunSummary): FlakeRunInput {
  return {
    run_id: run.run_id,
    scenario_id: run.scenario_id || run.short_id || run.id,
    app: run.app,
    platform: run.platform,
    source: run.source,
    batch_id: run.batch_id,
    started_at: run.started_at,
    product_verdict: run.product_verdict,
    harness_status: run.harness_status,
    repeat_total: run.repeat_total,
    duration_ms: run.duration_ms,
    env_ms: run.env_ms,
    agent_ms: run.agent_ms,
    tool_total_ms: run.tool_duration_ms && run.tool_duration_ms.n > 0 ? run.tool_duration_ms.total_ms : null,
    tool_share: run.tool_duration_ms && run.tool_duration_ms.n > 0 ? run.tool_duration_ms.share_of_agent : null,
    harness_version: run.harness_version,
  };
}

/**
 * Cross-batch flake view. Built from the same run index the runs page uses, so a batch that
 * appears here always has a row there, and owners survive because they are read back from
 * the committed flaky.json rather than held in memory.
 */
export async function getStability(days = 14, force = false, app = ""): Promise<StabilityView> {
  const windowDays = Math.min(Math.max(Math.floor(days) || 14, 1), 90);
  if (!force && stabilityCache && stabilityCache.days === windowDays && stabilityCache.app === app
    && Date.now() - stabilityCache.at < STABILITY_CACHE_MS) {
    return stabilityCache.view;
  }
  // Manual release/hold claims are part of the verdict, not decoration: the console must show the
  // same quarantine list `npm run flaky` writes into flaky.md, or the two disagree on screen.
  const [{ runs }, owners] = await Promise.all([loadRunIndex(), readOwners(path.join(EVAL_DIR, "flaky.json"))]);
  let overrides: QuarantineOverride[] = [];
  let overrideNote: string | null = null;
  try {
    overrides = await loadQuarantineOverrides(QUARANTINE_FILE);
  } catch (error) {
    // A broken override file must not take the whole stability page down; it falls back to the
    // automatic rule and says so, because "override ignored" and "override absent" look identical.
    overrideNote = `人工覆盖（eval/config/quarantine.yaml）读取失败，当前只按自动规则判定：${error instanceof Error ? error.message : String(error)}`;
  }
  const scoped = app ? runs.filter((run) => run.app === app) : runs;
  const report = buildFlakeReport(scoped.map(toFlakeInput), { windowDays, owners, quarantineOverrides: overrides });
  if (overrideNote) report.notes.push(overrideNote);
  const view: StabilityView = {
    ...report,
    // Only repeated batches carry flake evidence; single runs are summarised in `totals`.
    batches: report.batches.filter((batch) => batch.declared > 1).slice(0, 120),
    latest_batch_at: scoped[0]?.started_at ?? null,
  };
  stabilityCache = { at: Date.now(), days: windowDays, app, view };
  return view;
}

/**
 * Owner assignment is the one write the stability page performs. It lands in flaky.json's
 * `owners` map so the next `npm run flaky` keeps it instead of resetting the list.
 */
export async function setFlakeOwner(scenarioId: string, owner: string): Promise<Record<string, string>> {
  const file = path.join(EVAL_DIR, "flaky.json");
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const owners = { ...((raw.owners ?? {}) as Record<string, string>) };
  const trimmed = owner.trim();
  if (trimmed) owners[scenarioId] = trimmed;
  else delete owners[scenarioId];
  await writeFile(file, JSON.stringify({ ...raw, owners }, null, 2));
  stabilityCache = null;
  return owners;
}
