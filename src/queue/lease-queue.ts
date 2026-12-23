import type {
  ClaimResult,
  CompleteOutcome,
  Lease,
  QueueStats,
  QueueTask,
  TaskResult,
  TaskState,
  TaskView,
} from "./contracts.ts";

/**
 * In-memory leased queue state machine, independent of any transport.
 *
 * Guarantees:
 * - a task is handed to one worker at a time (lease + mutual exclusion);
 * - an expired lease is reclaimed and the task can be taken over (crash recovery);
 * - every claim gets a strictly increasing token, so a revived old worker cannot write
 *   its result over the newer one (fencing token);
 * - completing an already-done task with the winning token is a no-op (idempotency).
 *
 * A Redis implementation can mirror these rules with Lua scripts; the worker API stays the same.
 */
export interface LeaseQueueOptions {
  clock?: () => number;
  leaseMs?: number;
  idPrefix?: string;
}

interface Entry<TPayload> {
  task: QueueTask<TPayload>;
  state: TaskState;
  attempts: number;
  workerId?: string;
  token?: number;
  expiresAt?: number;
  leaseId?: string;
}

export class LeaseQueue<TPayload = unknown, TResult = TPayload> {
  private readonly entries = new Map<string, Entry<TPayload>>();
  private readonly pending: string[] = [];
  private readonly resultMap = new Map<string, TaskResult<TResult>>();
  private readonly clock: () => number;
  private readonly defaultLeaseMs: number;
  private readonly prefix: string;
  private reaped = 0;
  private rejectedWrites = 0;
  private heartbeats = 0;

  constructor(options: LeaseQueueOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.defaultLeaseMs = options.leaseMs ?? 3_000;
    this.prefix = options.idPrefix ?? "lease";
  }

  enqueue(tasks: QueueTask<TPayload>[]): void {
    for (const task of tasks) {
      if (this.entries.has(task.id)) continue;
      this.entries.set(task.id, { task, state: "pending", attempts: 0 });
      this.pending.push(task.id);
    }
  }

  /** Reclaim every lease whose TTL elapsed. Returns the number reclaimed. */
  reap(): number {
    const now = this.clock();
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.state !== "running" || entry.expiresAt === undefined || entry.expiresAt > now) continue;
      entry.state = "pending";
      delete entry.workerId;
      delete entry.leaseId;
      delete entry.expiresAt;
      // entry.token deliberately survives: the next claim gets a higher fencing token.
      this.pending.push(entry.task.id);
      count += 1;
    }
    this.reaped += count;
    return count;
  }

  claim(workerId: string, leaseMs = this.defaultLeaseMs): ClaimResult<TPayload> | null {
    this.reap();
    const id = this.pending.shift();
    if (!id) return null;
    const entry = this.entries.get(id)!;
    const token = (entry.token ?? 0) + 1;
    const lease: Lease = {
      taskId: id,
      leaseId: `${this.prefix}-${id}-${token}`,
      token,
      expiresAt: this.clock() + leaseMs,
    };
    entry.state = "running";
    entry.attempts += 1;
    entry.workerId = workerId;
    entry.token = token;
    entry.leaseId = lease.leaseId;
    entry.expiresAt = lease.expiresAt;
    return { task: entry.task, lease };
  }

  heartbeat(lease: Lease, leaseMs = this.defaultLeaseMs): boolean {
    const entry = this.entries.get(lease.taskId);
    if (!entry || entry.state !== "running") return false;
    if (entry.leaseId !== lease.leaseId || entry.token !== lease.token) return false;
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.clock()) return false;
    entry.expiresAt = this.clock() + leaseMs;
    lease.expiresAt = entry.expiresAt;
    this.heartbeats += 1;
    return true;
  }

  complete(lease: Lease, workerId: string, value: TResult): CompleteOutcome {
    const entry = this.entries.get(lease.taskId);
    if (!entry) {
      this.rejectedWrites += 1;
      return { accepted: false, reason: "unknown-task" };
    }
    const existing = this.resultMap.get(lease.taskId);
    if (existing) {
      // Retry with the winning token is safe; a stale worker must never be told it succeeded.
      if (existing.token === lease.token) return { accepted: true, reason: "already-done" };
      this.rejectedWrites += 1;
      return { accepted: false, reason: "stale-token" };
    }
    if (entry.state !== "running") {
      this.rejectedWrites += 1;
      return { accepted: false, reason: "not-running" };
    }
    if (entry.leaseId !== lease.leaseId) {
      this.rejectedWrites += 1;
      return { accepted: false, reason: "stale-lease" };
    }
    if (entry.token !== lease.token) {
      this.rejectedWrites += 1;
      return { accepted: false, reason: "stale-token" };
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.clock()) {
      this.rejectedWrites += 1;
      return { accepted: false, reason: "expired" };
    }
    entry.state = "done";
    entry.workerId = workerId;
    this.resultMap.set(lease.taskId, {
      taskId: lease.taskId,
      workerId,
      value,
      completedAt: this.clock(),
      token: lease.token,
    });
    return { accepted: true, reason: "accepted" };
  }

  view(): TaskView[] {
    return [...this.entries.values()].map((entry) => {
      const view: TaskView = { id: entry.task.id, state: entry.state, attempts: entry.attempts };
      if (entry.workerId !== undefined) view.workerId = entry.workerId;
      if (entry.token !== undefined) view.token = entry.token;
      if (entry.expiresAt !== undefined) view.expiresAt = entry.expiresAt;
      return view;
    });
  }

  stats(): QueueStats {
    const states = this.view();
    return {
      total: states.length,
      pending: states.filter((item) => item.state === "pending").length,
      running: states.filter((item) => item.state === "running").length,
      done: states.filter((item) => item.state === "done").length,
      reaped: this.reaped,
      heartbeats: this.heartbeats,
      rejectedWrites: this.rejectedWrites,
    };
  }

  results(): TaskResult<TResult>[] {
    return [...this.resultMap.values()];
  }
}
