import path from "node:path";
import { getRunStore } from "../store/run-store.ts";
import { EVAL_DIR } from "../admin/paths.ts";
import type { DifferentialRun } from "./compare.ts";

/**
 * Reads runs for the differential view.
 *
 * "Arm" is the execution path that can differ between two runs of the same scenario: fixed steps vs
 * agent loop, plus the pacing profile when both are agent-driven. Persona and seed are kept apart
 * from the arm because they change the *conditions*, and the differential label depends on having
 * more than one independent condition.
 */
export async function loadDifferentialRuns(): Promise<DifferentialRun[]> {
  const store = getRunStore();
  const files = await store.listRunFiles();
  const runs: DifferentialRun[] = [];
  for (const file of files) {
    let raw: Record<string, unknown>;
    try {
      raw = await store.readRun(file);
    } catch {
      continue;
    }
    const scenario = raw.scenario;
    const scenarioId = typeof scenario === "string"
      ? scenario
      : scenario && typeof scenario === "object" && typeof (scenario as { id?: unknown }).id === "string"
        ? (scenario as { id: string }).id
        : "";
    if (!scenarioId) continue;
    const persona = raw.persona as { id?: unknown; data_seed?: unknown } | undefined;
    const pacing = raw.pacing as { name?: unknown; action_mode?: unknown } | undefined;
    const mode = typeof (raw.scenario as { mode?: unknown })?.mode === "string"
      ? String((raw.scenario as { mode: string }).mode)
      : "";
    const actionMode = typeof raw.action_mode === "string" ? raw.action_mode : (typeof pacing?.action_mode === "string" ? pacing.action_mode : "unknown");
    // `steps` means the script drove it; `explore`/`goal` means the model did.
    const driver = Array.isArray((raw as { step_results?: unknown }).step_results) && (raw as { step_results: unknown[] }).step_results.length > 0
      ? "steps"
      : mode || "agent";
    const arm = `${driver}${pacing && typeof pacing.name === "string" ? `/${pacing.name}` : ""}/${actionMode}`;
    runs.push({
      run_id: typeof raw.run_id === "string" ? raw.run_id : path.relative(EVAL_DIR, file).split(path.sep).join("/"),
      scenario: scenarioId,
      arm,
      persona: typeof persona?.id === "string" ? persona.id : "unknown",
      seed: typeof raw.run_seed === "number" ? raw.run_seed : (typeof persona?.data_seed === "number" ? persona.data_seed : null),
      product_verdict: typeof raw.product_verdict === "string" ? raw.product_verdict : "unknown",
      harness_status: typeof raw.harness_status === "string" ? raw.harness_status : "unknown",
      started_at: typeof raw.started_at === "string" ? raw.started_at : "",
    });
  }
  return runs;
}
