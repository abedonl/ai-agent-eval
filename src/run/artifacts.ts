import { stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Per-run artifacts that are appended while the run proceeds.
 *
 * A run directory can be reused: canary replays write into the same `bad-N`, and `--out` may
 * point at a folder that already holds a run. `run.json` is overwritten on every run, but these
 * three are opened in append mode, so the second run keeps the first run's lines. Observed in
 * `eval/canary/runs/debounce-drops-keys/bad-1`: 81 lines of the 11-27 run followed by 70 lines of
 * the 12-07 run in one `trace.jsonl`. Every reader (tree, timeline, review, tool-duration) then
 * merges two runs as if they were one, and the error is invisible: the file is valid JSONL.
 *
 * The fix is to reset them at the one place that owns the directory, before the session starts.
 * Truncation rather than unlink keeps the file handle/permissions and still leaves a file that
 * exists for the rest of the run.
 */
export const RUN_APPEND_FILES = ["trace.jsonl", "feedback.jsonl", "safety-actions.jsonl"] as const;

/**
 * Empties the append-only artifacts of a previous run in `dir`.
 * Returns the files that actually held content, so the caller can say so instead of silently
 * destroying evidence: a reused directory is usually a deliberate replay, but not always.
 */
export async function resetRunArtifacts(dir: string): Promise<string[]> {
  const cleared: string[] = [];
  for (const name of RUN_APPEND_FILES) {
    const file = path.join(dir, name);
    let size = 0;
    try {
      size = (await stat(file)).size;
    } catch {
      continue;
    }
    if (size === 0) continue;
    await writeFile(file, "", "utf8");
    cleared.push(`${name}（${size} 字节）`);
  }
  return cleared;
}
