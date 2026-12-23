import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { EVAL_DIR } from "./data.ts";

/**
 * Job ledger for the admin console.
 *
 * A run started from the console outlives the console process: on Windows the child keeps
 * running after its parent dies, and the run artifacts land on disk either way. The ledger
 * therefore lives on disk too, so a restart can tell "still running", "finished" and
 * "vanished" apart instead of losing every record.
 */

export type JobStatus = "running" | "queued" | "succeeded" | "failed" | "cancelled" | "interrupted";

/**
 * Resource keys reserved for this job (see scheduler.ts / resources.ts). Persisted so a
 * console restart can re-adopt a running child with the same locks.
 */
export interface JobResourceFields {
  resource_keys?: string[];
  /** Why a job is waiting in the queue; absent once it starts. */
  queue_reason?: string;
  queued_at?: string;
}

/**
 * Exit codes mean different things per command:
 * - run/repro/verify emit exit 1 for a completed-but-negative result (not achieved / not confirmed),
 *   which is a normal outcome and must stay "succeeded".
 * - fulltest/experiment/ablation exit 0 on every success path; their exit 1 is the top-level
 *   `main().catch` throwing, i.e. a crash that must not be reported as success.
 * Treating every exit 1 as success silently hides crashed experiments.
 */
export function exitStatusFor(kind: JobRecord["kind"], code: number | null): "succeeded" | "failed" {
  if (code === 0) return "succeeded";
  if (code === 1 && (kind === "case" || kind === "repro" || kind === "verify")) return "succeeded";
  return "failed";
}

export interface JobRecord extends JobResourceFields {
  id: string;
  type: "run";
  scenario_id: string;
  /** Test target chosen for this job; generic scenarios cannot run without it. */
  app?: string;
  /** `full` = autonomous suite, `repro` = replay, `verify` = finding, experiment/ablation = diagnostic studies, `discover` = smart target onboarding. */
  kind?: "case" | "full" | "repro" | "verify" | "experiment" | "ablation" | "discover";
  /** Human label for non-scenario jobs shown in the dock. */
  label?: string;
  /** Coverage node being individually re-run, if any. */
  retest_node_id?: string;
  run_id?: string;
  seed: number | null;
  /** Model profile pinned for this job; null = whatever the console process uses. */
  model_profile?: string | null;
  status: JobStatus;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  /** Child pid, so a restarted console can still tell whether the run is alive. */
  pid: number | null;
  log: string;
  /** Set only on records rebuilt after a console restart. */
  recovered?: "adopted" | "artifact" | "lost";
  note?: string;
}

export const JOBS_DIR = path.join(EVAL_DIR, "admin", "jobs");
const KEEP = 200;

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

function fileOf(id: string, dir: string): string {
  return path.join(dir, `${id}.json`);
}

/** Atomic write: a crash mid-write must not leave a truncated ledger entry behind. */
export async function saveJob(job: JobRecord, dir = JOBS_DIR): Promise<void> {
  await ensureDir(dir);
  const file = fileOf(job.id, dir);
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(job), "utf8");
  await rename(tmp, file);
}

export async function readJobs(dir = JOBS_DIR): Promise<JobRecord[]> {
  await ensureDir(dir);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: JobRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(await readFile(path.join(dir, entry.name), "utf8")) as JobRecord;
      if (!raw?.id || !raw?.started_at) continue;
      out.push({ ...raw, pid: raw.pid ?? null, log: raw.log ?? "" });
    } catch {
      // A half-written or hand-edited file is skipped rather than breaking the console.
    }
  }
  out.sort((a, b) => a.started_at.localeCompare(b.started_at));
  return out;
}

export async function pruneJobs(keep = KEEP, dir = JOBS_DIR): Promise<void> {
  const records = await readJobs(dir);
  if (records.length <= keep) return;
  for (const record of records.slice(0, records.length - keep)) {
    await unlink(fileOf(record.id, dir)).catch(() => undefined);
  }
}

/** Signal 0 probes existence; EPERM means the pid is alive but owned by someone else. */
export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RecoverContext {
  alive: (pid: number | null) => boolean;
  /** A run of the same scenario that started no earlier than the job, with tolerance. */
  findRunAfter: (scenarioId: string, startedAt: string) => { id: string; outcome: string } | undefined;
}

const START_TOLERANCE_MS = 5_000;

/**
 * Rebuild one record after a restart. A record is only ever downgraded when the evidence
 * says so: a live pid keeps it running, a run artifact proves it finished, and otherwise it
 * is marked interrupted rather than silently reported as failed.
 */
export function recoverJob(job: JobRecord, context: RecoverContext): JobRecord {
  // A queued job never spawned a child; after a restart its scheduling state is gone, so it
  // must not be silently turned into a success or left waiting forever.
  if (job.status === "queued") {
    return {
      ...job,
      status: "interrupted",
      ended_at: job.ended_at ?? new Date().toISOString(),
      queue_reason: undefined,
      recovered: "lost",
      note: "后台重启时任务仍在排队，未启动，请重新发起",
    };
  }
  if (job.status !== "running") return job;
  if (context.alive(job.pid)) {
    return {
      ...job,
      recovered: "adopted",
      note: "后台重启前启动的进程仍在运行，已接管；日志无法续接，结束后退出码未知",
    };
  }
  const run = context.findRunAfter(job.scenario_id, job.started_at);
  if (run) {
    return {
      ...job,
      status: "succeeded",
      ended_at: job.ended_at ?? new Date().toISOString(),
      recovered: "artifact",
      note: `后台重启前已执行完成，按运行产物补记（${run.id} · ${run.outcome}）`,
    };
  }
  return {
    ...job,
    status: "interrupted",
    ended_at: job.ended_at ?? new Date().toISOString(),
    recovered: "lost",
    note: "后台重启时进程已退出，且没有留下运行产物，无法确认结果",
  };
}

export { START_TOLERANCE_MS };
