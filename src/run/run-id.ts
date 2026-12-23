import path from "node:path";
import { ROOT } from "../config/load.ts";

/**
 * New runs are filed under their test target: eval/runs/<app>/<run_id>.
 * Historical runs stay flat in eval/runs/ on purpose — moving them would invalidate run ids,
 * flaky.json references, tree evidence links and report paths. Both layouts are scanned.
 */
export function targetDir(appId: string): string {
  return appId.replace(/[^a-z0-9_-]/gi, "-") || "unknown";
}

/**
 * One id format for every run kind (agent, fixed steps, API contract). The console, the repro
 * button and `--out` all key off it, so a second format would silently split history.
 */
export function buildRunId(input: {
  scenarioId: string;
  personaId: string;
  scenarioSeed: number;
  repeatIndex: number;
  repeatTotal: number;
}): string {
  const suffix = input.repeatTotal > 1 ? `-r${input.repeatIndex + 1}` : "";
  return `${input.scenarioId}-${input.personaId}-${input.scenarioSeed}-${Date.now()}${suffix}`;
}

export function runOutputDir(appId: string, runId: string, outDir?: string): string {
  return outDir ?? path.join(ROOT, "eval", "runs", targetDir(appId), runId);
}
