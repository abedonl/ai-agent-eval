import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";

/**
 * Requirement triage state.
 *
 * The pool itself is derived from `run.json` and must stay reproducible, so triage lives in a
 * side file keyed by `feedback_id`. Without it the requirement page is a read-only report:
 * "we saw it" never becomes "we accepted / shipped / closed it", and that is the one arc of
 * the loop the agent cannot close on its own.
 */

export type FeedbackStatus = "open" | "accepted" | "resolved" | "declined";

export const FEEDBACK_STATUSES: FeedbackStatus[] = ["open", "accepted", "resolved", "declined"];

export const FEEDBACK_STATUS_LABEL: Record<FeedbackStatus, string> = {
  open: "待处理",
  accepted: "已采纳",
  resolved: "已解决",
  declined: "不处理",
};

export interface FeedbackStatusEntry {
  status: FeedbackStatus;
  updated_at: string;
}

export interface FeedbackStatusFile {
  version: 1;
  updated_at: string;
  /** Keyed by `feedback_id` (kind + normalized wording), so it survives new runs. */
  items: Record<string, FeedbackStatusEntry>;
}

export class FeedbackStatusError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function statusFile(evalDir = path.join(ROOT, "eval")): string {
  return path.join(evalDir, "feedback", "status.json");
}

export function isFeedbackStatus(value: string): value is FeedbackStatus {
  return (FEEDBACK_STATUSES as string[]).includes(value);
}

/** A missing or corrupt file means "nothing triaged yet" — never an exception on read. */
export async function loadFeedbackStatus(evalDir = path.join(ROOT, "eval")): Promise<FeedbackStatusFile> {
  try {
    const parsed = JSON.parse(await readFile(statusFile(evalDir), "utf8")) as FeedbackStatusFile;
    const items: Record<string, FeedbackStatusEntry> = {};
    for (const [key, entry] of Object.entries(parsed.items ?? {})) {
      if (!entry || !isFeedbackStatus(entry.status)) continue;
      items[key] = { status: entry.status, updated_at: entry.updated_at ?? "" };
    }
    return { version: 1, updated_at: parsed.updated_at ?? "", items };
  } catch {
    return { version: 1, updated_at: "", items: {} };
  }
}

export async function setFeedbackStatus(
  feedbackId: string,
  status: string,
  options: { evalDir?: string; now?: Date } = {},
): Promise<FeedbackStatusEntry> {
  if (!feedbackId) throw new FeedbackStatusError("缺少 feedback_id");
  if (!isFeedbackStatus(status)) {
    throw new FeedbackStatusError(`状态只能是 ${FEEDBACK_STATUSES.join(" / ")}`);
  }
  const file = statusFile(options.evalDir);
  const current = await loadFeedbackStatus(options.evalDir);
  const entry: FeedbackStatusEntry = {
    status,
    updated_at: (options.now ?? new Date()).toISOString(),
  };
  const payload: FeedbackStatusFile = {
    version: 1,
    updated_at: entry.updated_at,
    items: { ...current.items, [feedbackId]: entry },
  };
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await rename(tmp, file);
  return entry;
}
