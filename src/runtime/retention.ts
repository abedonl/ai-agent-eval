import { readdir, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { EVAL_DIR } from "../admin/paths.ts";

/**
 * Retention and privacy policy (testing-gaps P1-12).
 *
 * Redaction removes secrets from a file; retention decides how long the file exists at all. Both
 * are needed: a redacted trace still records who did what and when, so it must expire too.
 *
 * Three deliberate choices:
 *   - `run.json` outlives `trace.jsonl`. The summary is the measurement history; the trace holds
 *     the interaction detail. Losing a trace is already a known run state ("trace 缺失"), losing
 *     the run is losing evidence.
 *   - Baselines and gate evidence are never pruned. Deleting a baseline silently turns "matches
 *     baseline" into "new baseline", which would hide regressions.
 *   - Planning is pure and separate from deleting: the CLI shows the plan and only deletes with an
 *     explicit `--apply`, so a wrong policy costs nothing.
 */

export const RetentionPolicySchema = z.object({
  version: z.literal(1),
  /** Whole runs, including the summary. */
  runs_days: z.number().int().min(1).default(90),
  /** Interaction detail: prompts, tool calls, page text. This is the privacy-sensitive part. */
  traces_days: z.number().int().min(1).default(30),
  /** Screenshots and other binaries attached to a run. */
  media_days: z.number().int().min(1).default(14),
  /** `eval/runs/<app>/<run>/` and friends; relative to eval/. */
  scan_roots: z.array(z.string()).default(["runs", "reports", "web", "ab"]),
  /** Never touched, whatever the age. Relative to eval/. */
  keep_roots: z.array(z.string()).default(["baselines", "gate-smoke", "config", "scenarios", "fixtures", "personas", "triage"]),
});

export type RetentionPolicy = z.infer<typeof RetentionPolicySchema>;

export type FileKind = "run_summary" | "trace" | "media" | "other";

export interface FileEntry {
  /** Path relative to `eval/`, forward slashes. */
  path: string;
  bytes: number;
  age_days: number;
}

export interface RetentionItem extends FileEntry {
  kind: FileKind;
  action: "delete" | "keep";
  reason: string;
}

export interface RetentionPlan {
  policy: {
    runs_days: number;
    traces_days: number;
    media_days: number;
  };
  /** False means nothing was deleted; the CLI defaults to this. */
  applied: boolean;
  items: RetentionItem[];
  totals: {
    scanned: number;
    bytes_scanned: number;
    to_delete: number;
    bytes_to_delete: number;
    protected: number;
    by_kind: Record<FileKind, number>;
  };
  notes: string[];
}

export function classify(relativePath: string): FileKind {
  const name = path.posix.basename(relativePath);
  if (name === "run.json") return "run_summary";
  if (name.endsWith(".jsonl")) return "trace";
  if (/\.(png|jpe?g|webp|gif|mp4|webm|zip)$/i.test(name)) return "media";
  return "other";
}

function retentionFor(kind: FileKind, policy: RetentionPolicy): number | null {
  if (kind === "run_summary") return policy.runs_days;
  if (kind === "trace") return policy.traces_days;
  if (kind === "media") return policy.media_days;
  // Unknown file types ride with the run summary: they are inside a run directory, so they belong
  // to the same evidence as the summary.
  return policy.runs_days;
}

const isUnder = (relativePath: string, root: string): boolean => {
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/$/, "");
  return relativePath === normalizedRoot || relativePath.startsWith(`${normalizedRoot}/`);
};

/**
 * Pure decision layer. Every file gets a reason string, because "why was this deleted" is the
 * question asked after the fact, when the file is gone.
 */
export function planRetention(entries: FileEntry[], policy: RetentionPolicy): RetentionPlan {
  const items: RetentionItem[] = [];
  const by_kind: Record<FileKind, number> = { run_summary: 0, trace: 0, media: 0, other: 0 };
  let protectedCount = 0;

  for (const entry of entries) {
    const kind = classify(entry.path);
    by_kind[kind] += 1;
    const keepRoot = policy.keep_roots.find((root) => isUnder(entry.path, root));
    if (keepRoot) {
      protectedCount += 1;
      items.push({ ...entry, kind, action: "keep", reason: `受保护目录 ${keepRoot}/` });
      continue;
    }
    const days = retentionFor(kind, policy)!;
    if (entry.age_days > days) {
      items.push({ ...entry, kind, action: "delete", reason: `${kind} 超过 ${days} 天（${entry.age_days} 天）` });
    } else {
      items.push({ ...entry, kind, action: "keep", reason: `未超过 ${days} 天（${entry.age_days} 天）` });
    }
  }

  const toDelete = items.filter((item) => item.action === "delete");
  const notes: string[] = [];
  if (toDelete.length === 0) {
    notes.push("按当前策略没有需要清理的文件");
  }
  if (protectedCount > 0) {
    notes.push(`${protectedCount} 个文件位于受保护目录（基线/门禁证据），任何年龄都不删`);
  }
  const orphanTraces = items.filter((item) => {
    if (item.kind !== "trace" || item.action !== "delete") return false;
    const dir = path.posix.dirname(item.path);
    const summary = items.find((other) => other.kind === "run_summary" && path.posix.dirname(other.path) === dir);
    return summary !== undefined && summary.action === "keep";
  }).length;
  if (orphanTraces > 0) {
    notes.push(`${orphanTraces} 个 trace 会被删而对应 run.json 保留：运行通过/失败仍可查，交互细节不可再查`);
  }

  return {
    policy: { runs_days: policy.runs_days, traces_days: policy.traces_days, media_days: policy.media_days },
    applied: false,
    items,
    totals: {
      scanned: entries.length,
      bytes_scanned: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      to_delete: toDelete.length,
      bytes_to_delete: toDelete.reduce((sum, entry) => sum + entry.bytes, 0),
      protected: protectedCount,
      by_kind,
    },
    notes,
  };
}

async function walk(dir: string, root: string, out: FileEntry[], now: number, depth = 0): Promise<void> {
  if (depth > 8) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, root, out, now, depth + 1);
      continue;
    }
    let info;
    try {
      info = await stat(full);
    } catch {
      continue;
    }
    out.push({
      path: path.relative(root, full).replace(/\\/g, "/"),
      bytes: info.size,
      age_days: Math.max(0, Math.floor((now - info.mtimeMs) / 86_400_000)),
    });
  }
}

/** Uses mtime, which is what the filesystem can answer without reading every run. */
export async function scanEvalFiles(policy: RetentionPolicy, now = Date.now()): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  for (const root of policy.scan_roots) {
    await walk(path.join(EVAL_DIR, root), EVAL_DIR, out, now);
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export interface ApplyResult {
  deleted: number;
  bytes: number;
  failed: Array<{ path: string; error: string }>;
  removed_dirs: number;
}

/** Deletes exactly the planned files, then removes directories left empty by the deletion. */
export async function applyRetention(plan: RetentionPlan): Promise<ApplyResult> {
  const result: ApplyResult = { deleted: 0, bytes: 0, failed: [], removed_dirs: 0 };
  const dirs = new Set<string>();
  for (const item of plan.items) {
    if (item.action !== "delete") continue;
    const full = path.join(EVAL_DIR, item.path);
    try {
      await rm(full, { force: true });
      result.deleted += 1;
      result.bytes += item.bytes;
      dirs.add(path.dirname(full));
    } catch (error) {
      result.failed.push({ path: item.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  // Deepest first so a run directory disappears once its last file is gone.
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      await rmdir(dir);
      result.removed_dirs += 1;
    } catch {
      // Not empty: something in it was kept, which is the correct outcome.
    }
  }
  return result;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = RetentionPolicySchema.parse({ version: 1 });
