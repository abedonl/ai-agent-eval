import {
  collectFeedback,
  type FeedbackGroup,
  type FeedbackStats,
} from "../../feedback/pool.ts";
import {
  loadFeedbackStatus,
  setFeedbackStatus,
  FeedbackStatusError,
  FEEDBACK_STATUSES,
  type FeedbackStatus,
} from "../../feedback/status.ts";

/**
 * Aggregation layer for the requirement pool: it folds per-run `feedback` notes into deduped
 * groups (done in src/feedback/pool.ts), joins triage state from `eval/feedback/status.json`,
 * and recomputes counters for whatever scope the page asked for.
 */

export interface FeedbackGroupView extends FeedbackGroup {
  /** Triage state lives in eval/feedback/status.json; unset means `open`. */
  status: FeedbackStatus;
  status_updated_at: string | null;
}

export interface FeedbackPoolView {
  generated_at: string;
  stats: FeedbackStats;
  /** Triage counters for the same scope as `groups`, so the header cannot disagree with the cards. */
  status_counts: Record<FeedbackStatus, number>;
  groups: FeedbackGroupView[];
}

let feedbackCache: { at: number; app: string; pool: FeedbackPoolView } | null = null;
const FEEDBACK_CACHE_MS = 5000;

/** Recompute counters for an app-scoped view instead of showing global totals beside filtered cards. */
function feedbackStatsFor(groups: FeedbackGroup[]): FeedbackStats {
  return {
    records: groups.reduce((sum, group) => sum + group.occurrences, 0),
    groups: groups.length,
    friction: groups.filter((group) => group.kind === "friction").length,
    feature: groups.filter((group) => group.kind === "feature").length,
    blocker: groups.filter((group) => group.severity === "blocker").length,
    major: groups.filter((group) => group.severity === "major").length,
    minor: groups.filter((group) => group.severity === "minor").length,
    runs: new Set(groups.flatMap((group) => group.run_ids)).size,
    apps: new Set(groups.flatMap((group) => group.apps)).size,
  };
}

/** Same aggregation the CLI writes, so the console and pool.md never disagree. */
export async function listFeedback(force = false, app = ""): Promise<FeedbackPoolView> {
  if (!force && feedbackCache && feedbackCache.app === app && Date.now() - feedbackCache.at < FEEDBACK_CACHE_MS) {
    return feedbackCache.pool;
  }
  const [{ groups, stats }, triage] = await Promise.all([collectFeedback(), loadFeedbackStatus()]);
  const scoped = app ? groups.filter((group) => group.apps.includes(app)) : groups;
  const views: FeedbackGroupView[] = scoped.map((group) => ({
    ...group,
    status: triage.items[group.key]?.status ?? "open",
    status_updated_at: triage.items[group.key]?.updated_at ?? null,
  }));
  const status_counts = Object.fromEntries(
    FEEDBACK_STATUSES.map((status) => [status, views.filter((group) => group.status === status).length]),
  ) as Record<FeedbackStatus, number>;
  const pool: FeedbackPoolView = {
    generated_at: new Date().toISOString(),
    stats: app ? feedbackStatsFor(views) : stats,
    status_counts,
    groups: views,
  };
  feedbackCache = { at: Date.now(), app, pool };
  return pool;
}

/**
 * Move one requirement through triage. The id must exist in the derived pool, otherwise a typo
 * would create a phantom entry that no card ever shows.
 */
export async function setFeedbackGroupStatus(
  feedbackId: string,
  status: string,
): Promise<{ feedback_id: string; status: FeedbackStatus; updated_at: string }> {
  const { groups } = await collectFeedback();
  const known = groups.find((group) => group.key === feedbackId);
  if (!known) {
    throw new FeedbackStatusError("需求不存在（可能已被新的运行合并或移除）", 404);
  }
  const entry = await setFeedbackStatus(feedbackId, status);
  feedbackCache = null;
  return { feedback_id: feedbackId, status: entry.status, updated_at: entry.updated_at };
}
