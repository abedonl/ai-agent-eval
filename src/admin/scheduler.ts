/**
 * Same-machine worker pool with resource locks.
 *
 * This is deliberately NOT a distributed scheduler: every job is a child process on this
 * host, and the only coordination is an in-process lock table. The point is to stop the
 * blunt "two jobs globally, third gets 429" rule from blocking jobs that do not contend:
 * a web crawl on app A need not wait for a desktop run on app B.
 *
 * Lock keys are opaque strings supplied by the caller (see resources.ts). A job starts only
 * when every key it needs is free AND a worker slot is available. Queued jobs are drained
 * oldest-first, skipping blocked ones so a single occupied resource cannot stall unrelated
 * work (no head-of-line blocking).
 */

export interface BlockedBy {
  key: string;
  holder: string;
}

export interface SubmitResult {
  status: "running" | "queued";
  /** Resource keys held by other jobs at submission time. */
  blockedBy: BlockedBy[];
  /** True when the global worker cap was the reason for queuing. */
  capacityFull: boolean;
}

interface QueuedJob {
  id: string;
  keys: string[];
}

export class WorkerPool {
  /** resource key -> job id currently holding it. */
  private readonly held = new Map<string, string>();
  private readonly running = new Set<string>();
  private readonly queue: QueuedJob[] = [];

  constructor(readonly maxConcurrent: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error(`maxConcurrent 必须是正整数：${maxConcurrent}`);
    }
  }

  /** Register a captured job after a console restart so new jobs respect its locks. */
  adopt(id: string, keys: string[]): void {
    this.reserve(id, [...new Set(keys)].sort());
  }

  /**
   * Reserve capacity for a job, or place it in the queue. The caller decides whether to
   * actually spawn the child; nothing is started here.
   */
  submit(id: string, keys: string[]): SubmitResult {
    const unique = [...new Set(keys)].sort();
    const blockedBy = unique
      .map((key) => ({ key, holder: this.held.get(key) }))
      .filter((item): item is BlockedBy => item.holder !== undefined);
    const capacityFull = this.running.size >= this.maxConcurrent;
    if (!blockedBy.length && !capacityFull) {
      this.reserve(id, unique);
      return { status: "running", blockedBy: [], capacityFull: false };
    }
    this.queue.push({ id, keys: unique });
    return { status: "queued", blockedBy, capacityFull };
  }

  /** Release a finished job and return the ids of queued jobs that may now start. */
  finish(id: string): string[] {
    this.running.delete(id);
    for (const [key, holder] of this.held) {
      if (holder === id) this.held.delete(key);
    }
    return this.drain();
  }

  /** Remove a still-queued job. Returns false if it was running or already gone. */
  cancel(id: string): boolean {
    const index = this.queue.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  /** Drop all in-memory state; used before rebuilding the ledger from disk. */
  reset(): void {
    this.held.clear();
    this.running.clear();
    this.queue.length = 0;
  }

  /** Try to start queued jobs, oldest first, without letting a blocked job stop the line. */
  drain(): string[] {
    const started: string[] = [];
    for (let index = 0; index < this.queue.length;) {
      const entry = this.queue[index]!;
      if (this.running.size >= this.maxConcurrent) break;
      if (entry.keys.some((key) => this.held.has(key))) {
        index += 1;
        continue;
      }
      this.queue.splice(index, 1);
      this.reserve(entry.id, entry.keys);
      started.push(entry.id);
    }
    return started;
  }

  get runningCount(): number {
    return this.running.size;
  }

  get queuedIds(): string[] {
    return this.queue.map((entry) => entry.id);
  }

  private reserve(id: string, keys: string[]): void {
    this.running.add(id);
    for (const key of keys) this.held.set(key, id);
  }
}

/** Human-readable reason stored on a queued job so the console can explain the wait. */
export function describeQueue(result: SubmitResult, maxConcurrent: number): string {
  if (result.blockedBy.length) {
    const detail = result.blockedBy
      .map((item) => `${item.key}（${item.holder}）`)
      .join("、");
    return `等待资源：${detail}`;
  }
  if (result.capacityFull) {
    return `已达本机并发上限 ${maxConcurrent}，排队等待空闲槽位`;
  }
  return "等待调度";
}
