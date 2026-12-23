import { readFile } from "node:fs/promises";
import { walkFiles } from "../util/walk.ts";
import { EVAL_DIR, SKIP_DIRS } from "../admin/paths.ts";

/**
 * Storage boundary for the analysis layer.
 *
 * The read models, aggregates, reports and the analyze worker all consume run records through
 * this interface instead of calling `readFile(path.join(eval, ...))` themselves. The default
 * implementation is the local filesystem, so behaviour is unchanged; a future implementation
 * can back it with object storage or a HTTP service without touching the parsers or aggregates.
 *
 * Scope is deliberately narrow: only `run.json` reads that feed analysis go through here.
 * Writes by the harness, scenario YAML, findings and trace files keep their existing paths.
 */
export interface RunStore {
  /** Every `run.json` the analysis layer may read, as absolute paths. */
  listRunFiles(): Promise<string[]>;
  /** Read one raw run record. Throws on a missing or half-written file. */
  readRun(file: string): Promise<Record<string, unknown>>;
}

export class FsRunStore implements RunStore {
  async listRunFiles(): Promise<string[]> {
    return walkFiles(EVAL_DIR, "run.json", { maxDepth: 12, skip: SKIP_DIRS });
  }

  async readRun(file: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  }
}

let active: RunStore = new FsRunStore();

/** The store used by the read models. Tests and alternate backends can replace it. */
export function getRunStore(): RunStore {
  return active;
}

export function setRunStore(store: RunStore): void {
  active = store;
}

export function resetRunStore(): void {
  active = new FsRunStore();
}
