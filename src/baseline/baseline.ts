import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "../util/hash.ts";
import type { MergedTree } from "../tree/tree.ts";

/**
 * Phase 3 baseline store (plan §7).
 * - Keyed by harness_version: a model/prompt/adapter upgrade changes the key,
 *   so an old baseline is never silently compared against a new harness.
 * - Append-only: a rerun is stored beside history, never overwriting it.
 * - "Latest passing" = most recent record with outcome=achieved AND no red nodes.
 */

export interface BaselineRecord {
  /** harness_version — the partition key. */
  key: string;
  scenario_id: string;
  persona_id: string;
  run_id: string;
  outcome: string;
  achieved: boolean;
  model_fingerprint?: string;
  /** Stable red-node identities from the merged behaviour tree. */
  red_node_ids: string[];
  /** finding_id -> status at baseline time. */
  finding_states: Record<string, string>;
  saved_at: string;
}

export interface BaselineInput {
  key: string;
  scenario_id: string;
  persona_id: string;
  run_id: string;
  outcome: string;
  model_fingerprint?: string;
  merged?: MergedTree;
  finding_states?: Record<string, string>;
}

export function baselineDir(root: string): string {
  return path.join(root, "eval", "baselines");
}

/** Passing = achieved with zero red nodes. */
export function isPassing(record: BaselineRecord): boolean {
  return record.achieved && record.red_node_ids.length === 0;
}

export async function saveBaseline(root: string, input: BaselineInput): Promise<BaselineRecord> {
  const dir = path.join(baselineDir(root), input.key);
  await mkdir(dir, { recursive: true });
  const record: BaselineRecord = {
    key: input.key,
    scenario_id: input.scenario_id,
    persona_id: input.persona_id,
    run_id: input.run_id,
    outcome: input.outcome,
    achieved: input.outcome === "achieved",
    model_fingerprint: input.model_fingerprint,
    red_node_ids: (input.merged?.nodes ?? [])
      .filter((node) => node.status === "fail")
      .map((node) => node.id)
      .sort(),
    finding_states: input.finding_states ?? {},
    saved_at: new Date().toISOString(),
  };
  // Append-only: timestamp + hash of run_id avoids collision on same-run re-save.
  const file = path.join(dir, `${Date.now()}-${sha256Hex(record.run_id).slice(0, 8)}.json`);
  await writeFile(file, JSON.stringify(record, null, 2));
  return record;
}

export async function listBaselines(root: string, key?: string): Promise<BaselineRecord[]> {
  const rootDir = baselineDir(root);
  let keys: string[];
  if (key) keys = [key];
  else {
    try {
      keys = (await readdir(rootDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return []; // no baselines saved yet
    }
  }
  const records: BaselineRecord[] = [];
  for (const k of keys) {
    const dir = path.join(rootDir, k);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
    } catch {
      continue; // key directory not created yet
    }
    for (const name of files) {
      try {
        records.push(JSON.parse(await readFile(path.join(dir, name), "utf8")) as BaselineRecord);
      } catch {
        // A truncated file is not a baseline; skip it.
      }
    }
  }
  return records.sort((a, b) => a.saved_at.localeCompare(b.saved_at));
}

/**
 * Latest passing baseline for a key, restricted to one subject.
 *
 * `key` is the harness_version, which is shared by every scenario that harness ran — so a
 * lookup by key alone can hand back a different scenario's baseline and make `regress`/`gate`
 * compare unrelated red nodes (a false regression, or a missed one). Callers that know what
 * they are comparing pass `scope`; `baseline latest` on the CLI keeps the key-only listing.
 */
export async function latestPassing(
  root: string,
  key: string,
  scope: { scenario_id?: string; persona_id?: string } = {},
): Promise<BaselineRecord | undefined> {
  const records = await listBaselines(root, key);
  const scoped = scope.scenario_id
    ? records.filter((record) => record.scenario_id === scope.scenario_id)
    : records;
  // Prefer the same persona; fall back to the scenario when that persona has no record yet
  // (renamed persona) instead of silently reporting "no baseline".
  const pool = scope.persona_id && scoped.some((record) => record.persona_id === scope.persona_id)
    ? scoped.filter((record) => record.persona_id === scope.persona_id)
    : scoped;
  return pool.filter(isPassing).at(-1);
}
