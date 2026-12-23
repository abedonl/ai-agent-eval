import { readFile } from "node:fs/promises";
import { sha256Hex } from "../util/hash.ts";

/**
 * In-run product feedback. The agent is acting as the user, so "this step is awkward" and
 * "this feature does not exist" are requirements evidence, not pass/fail verdicts: they are
 * recorded next to the run and never change `product_verdict`.
 */

export const FEEDBACK_TOOL = "note_feedback";
/** A cap keeps one run from turning the pool into a complaint dump. */
export const MAX_FEEDBACK_PER_RUN = 8;

export type FeedbackKind = "friction" | "feature";
export type FeedbackSeverity = "blocker" | "major" | "minor";

export const FEEDBACK_KIND_LABEL: Record<FeedbackKind, string> = {
  friction: "体验摩擦",
  feature: "功能缺失",
};

export const SEVERITY_RANK: Record<FeedbackSeverity, number> = { blocker: 3, major: 2, minor: 1 };

export interface FeedbackInput {
  kind: FeedbackKind;
  /** One line, in the user's words: what was awkward or what is missing. */
  summary: string;
  /** What the agent was doing when it hit this. */
  detail?: string;
  /** What the agent expected instead. */
  suggestion?: string;
  /** Screen / page / field, so the reader can find it again. */
  where?: string;
  severity?: FeedbackSeverity;
}

export interface FeedbackRecord {
  /** Stable identity across runs: same kind + same normalized wording = same requirement. */
  feedback_id: string;
  kind: FeedbackKind;
  severity: FeedbackSeverity;
  summary: string;
  detail?: string;
  suggestion?: string;
  where?: string;
  app?: string;
  scenario_id?: string;
  persona_id?: string;
  /** Tool calls completed when the note was written; 0 means "before the first action". */
  step: number;
  /** URL (web) or window title (desktop) the agent was looking at. */
  surface?: string;
  at: string;
}

export const FEEDBACK_LIMITS = {
  summary: 120,
  detail: 600,
  suggestion: 300,
  where: 120,
  surface: 200,
} as const;

export function clipText(value: unknown, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Two runs rarely phrase one request identically. Whitespace, case and punctuation are the
 * cheap normalization that merges "提交后没有反馈！" with "提交后 没有反馈".
 */
export function normalizeSummary(summary: string): string {
  return summary
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。、；：！？,.;:!?"'“”‘’（）()[\]【】<>《》/\\|_\-—~`]+/g, "");
}

export function feedbackId(kind: FeedbackKind, summary: string): string {
  return `FB-${sha256Hex(`${kind}|${normalizeSummary(summary)}`).slice(0, 10)}`;
}

function severityOf(value: unknown): FeedbackSeverity {
  return value === "blocker" || value === "major" || value === "minor" ? value : "major";
}

export interface FeedbackContext {
  app?: string;
  scenario_id?: string;
  persona_id?: string;
  step?: number;
  surface?: string;
  at?: string;
}

/** Trims, clips and validates one agent note into the shape stored on disk. */
export function normalizeFeedback(input: FeedbackInput, ctx: FeedbackContext = {}): FeedbackRecord {
  const summary = clipText(input.summary, FEEDBACK_LIMITS.summary);
  if (!summary) throw new Error("summary 不能为空：用一句话说清哪里难受或缺什么");
  const kind: FeedbackKind = input.kind === "feature" ? "feature" : "friction";
  const detail = clipText(input.detail, FEEDBACK_LIMITS.detail);
  const suggestion = clipText(input.suggestion, FEEDBACK_LIMITS.suggestion);
  const where = clipText(input.where, FEEDBACK_LIMITS.where);
  const surface = clipText(ctx.surface, FEEDBACK_LIMITS.surface);
  return {
    feedback_id: feedbackId(kind, summary),
    kind,
    severity: severityOf(input.severity),
    summary,
    ...(detail ? { detail } : {}),
    ...(suggestion ? { suggestion } : {}),
    ...(where ? { where } : {}),
    ...(ctx.app ? { app: ctx.app } : {}),
    ...(ctx.scenario_id ? { scenario_id: ctx.scenario_id } : {}),
    ...(ctx.persona_id ? { persona_id: ctx.persona_id } : {}),
    step: Math.max(0, Math.round(ctx.step ?? 0)),
    ...(surface ? { surface } : {}),
    at: ctx.at ?? new Date().toISOString(),
  };
}

/** One run may repeat itself; the first wording wins and later duplicates are dropped. */
export function dedupeFeedback(records: FeedbackRecord[]): FeedbackRecord[] {
  const seen = new Set<string>();
  const out: FeedbackRecord[] = [];
  for (const record of records) {
    if (!record?.feedback_id || seen.has(record.feedback_id)) continue;
    seen.add(record.feedback_id);
    out.push(record);
  }
  return out;
}

/** A missing or half-written file is normal (older runs); never turn it into a run error. */
export async function readFeedbackFile(file: string): Promise<FeedbackRecord[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const records: FeedbackRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<FeedbackRecord>;
      if (typeof parsed.summary !== "string" || !parsed.summary.trim()) continue;
      const kind: FeedbackKind = parsed.kind === "feature" ? "feature" : "friction";
      records.push({
        feedback_id: typeof parsed.feedback_id === "string" && parsed.feedback_id
          ? parsed.feedback_id
          : feedbackId(kind, parsed.summary),
        kind,
        severity: severityOf(parsed.severity),
        summary: parsed.summary,
        ...(parsed.detail ? { detail: String(parsed.detail) } : {}),
        ...(parsed.suggestion ? { suggestion: String(parsed.suggestion) } : {}),
        ...(parsed.where ? { where: String(parsed.where) } : {}),
        ...(parsed.app ? { app: String(parsed.app) } : {}),
        ...(parsed.scenario_id ? { scenario_id: String(parsed.scenario_id) } : {}),
        ...(parsed.persona_id ? { persona_id: String(parsed.persona_id) } : {}),
        step: Number.isFinite(parsed.step) ? Number(parsed.step) : 0,
        ...(parsed.surface ? { surface: String(parsed.surface) } : {}),
        at: typeof parsed.at === "string" ? parsed.at : new Date().toISOString(),
      });
    } catch {
      // A truncated last line (process killed mid-write) must not break the run.
    }
  }
  return dedupeFeedback(records);
}
