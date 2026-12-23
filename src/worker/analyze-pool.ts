import { spawn } from "node:child_process";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { finalizeRuns, readRunFiles, type RunSummary } from "../admin/model/run.ts";

/**
 * Fan a batch of run.json files out to local child processes, then merge into one ordered,
 * de-duplicated RunSummary[] through the same `finalizeRuns` the admin index uses.
 *
 * This is local parallelism, not a distributed queue: no leases, no cross-node coordination.
 * The worker script is stateless, so the same code can later be pointed at files fetched from
 * object storage without changing the parse or aggregate logic.
 */
export interface AnalyzePoolOptions {
  workers?: number;
  /** Injectable so tests can run the pool deterministically. */
  childEntry?: string;
  execArgv?: string[];
}

export interface AnalyzePoolResult {
  runs: RunSummary[];
  shards: number;
  workers: number;
}

function chunksOf<T>(items: T[], count: number): T[][] {
  const shards: T[][] = Array.from({ length: count }, () => []);
  items.forEach((item, index) => shards[index % count]!.push(item));
  return shards.filter((shard) => shard.length > 0);
}

function runChild(files: string[], entry: string, execArgv: string[]): Promise<RunSummary[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...execArgv, entry], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`analyze child exited ${code}: ${stderr.trim()}`));
      try {
        const parsed = JSON.parse(stdout);
        resolve(Array.isArray(parsed) ? parsed as RunSummary[] : []);
      } catch {
        reject(new Error(`analyze child emitted invalid JSON: ${stdout.slice(0, 200)}`));
      }
    });
    child.stdin?.end(JSON.stringify(files));
  });
}

export async function analyzePool(files: string[], options: AnalyzePoolOptions = {}): Promise<AnalyzePoolResult> {
  const wanted = Math.max(1, Math.min(options.workers ?? 2, files.length || 1));
  // A single worker skips the child process entirely: same code path as the admin index,
  // which also makes a serial-vs-parallel equivalence check meaningful.
  if (wanted === 1) {
    return { runs: await finalizeRuns(await readRunFiles(files)), shards: 1, workers: 1 };
  }
  const entry = options.childEntry ?? path.join(ROOT, "src", "worker", "analyze-child.ts");
  const execArgv = options.execArgv ?? [path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs")];
  const shards = chunksOf(files, wanted);
  const parts = await Promise.all(shards.map((shard) => runChild(shard, entry, execArgv)));
  return { runs: await finalizeRuns(parts.flat()), shards: shards.length, workers: wanted };
}
