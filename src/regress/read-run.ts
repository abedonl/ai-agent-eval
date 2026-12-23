import { readFile } from "node:fs/promises";
import path from "node:path";
import type { SeedSource } from "../run/seed.ts";

/** Rebuild the comparable signals an existing run directory (Phase 3 repro/regress). */
export async function readRunForRegress(runDir: string): Promise<{
  run: {
    run_id: string;
    outcome: string;
    run_seed?: number;
    seed_source?: SeedSource;
    run_index?: number;
    /** Legacy runs predate run_seed: data.seed/pacing.seed are the seed actually used. */
    data?: { seed?: number };
    pacing?: { seed?: number };
    scenario?: { id?: string };
    persona?: { id?: string };
    harness_version?: string;
    model_fingerprint?: string;
  };
  finding_states: Record<string, string>;
  action_sequence: string[];
}> {
  const run = JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8")) as {
    run_id: string;
    outcome: string;
    run_seed?: number;
    seed_source?: SeedSource;
    run_index?: number;
    /** Legacy runs predate run_seed: data.seed/pacing.seed are the seed actually used. */
    data?: { seed?: number };
    pacing?: { seed?: number };
    scenario?: { id?: string };
    persona?: { id?: string };
    harness_version?: string;
    model_fingerprint?: string;
  };

  let findingStates: Record<string, string> = {};
  try {
    const file = JSON.parse(await readFile(path.join(runDir, "findings.json"), "utf8")) as {
      findings?: Array<{ stable_id?: string; finding_id: string; status: string }>;
    };
    findingStates = Object.fromEntries(
      (file.findings ?? []).map((f) => [f.stable_id ?? f.finding_id, f.status]),
    );
  } catch {
    findingStates = {};
  }

  const actionSequence: string[] = [];
  try {
    const text = await readFile(path.join(runDir, "trace.jsonl"), "utf8");
    for (const line of text.trim().split("\n").filter(Boolean)) {
      const event = JSON.parse(line) as { type?: string; actor?: string; payload?: { tool?: string } };
      if (event.actor === "agent" && event.type === "intent" && event.payload?.tool) {
        actionSequence.push(event.payload.tool);
      }
    }
  } catch {
    // No trace: action similarity stays unavailable.
  }

  return { run, finding_states: findingStates, action_sequence: actionSequence };
}
