import path from "node:path";
import { ROOT } from "../config/load.ts";

/**
 * Shared filesystem anchors and small parsing helpers for the admin read models.
 *
 * The console is a view over files the harness already writes (`eval/run.json`, `trace.jsonl`,
 * `summary.json`, `pages.json`, scenario YAML), so every module below resolves paths from here
 * instead of inventing its own root.
 */

export const EVAL_DIR = path.join(ROOT, "eval");

/** Directories under `eval/` that never hold a console-readable record. */
export const SKIP_DIRS = new Set(["node_modules", ".git", "probe-ui", "baselines", "fixtures", "personas", "config", "canary", "gate-smoke"]);

/** Stable id / deep-link form: path relative to `eval/`, with forward slashes. */
export function relFromEval(target: string): string {
  return path.relative(EVAL_DIR, target).replace(/\\/g, "/") || ".";
}

/** Display / job-argument form: path relative to the repo root. */
export function relFromRoot(target: string): string {
  return path.relative(ROOT, target).replace(/\\/g, "/");
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Session tokens ride in scan URLs; the console must not echo them back to a browser. */
export function redact(value: string): string {
  return value.replace(/([?&](?:t|token|code|session|sessionid|auth)=)[^&\s"']+/gi, "$1redacted");
}
