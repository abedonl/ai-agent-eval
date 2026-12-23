/**
 * Transport-neutral contract for a leased task queue.
 *
 * The local HTTP broker and a future Redis implementation both implement `QueueClient`.
 * Swapping transports must not change worker or controller logic: leases, fencing tokens,
 * idempotent completion and crash takeover live in the queue state machine, not in the wire.
 */

export type TaskState = "pending" | "running" | "done";

export interface QueueTask<T = unknown> {
  /** Stable identity: enqueue is idempotent and results are keyed by it. */
  id: string;
  payload: T;
}

export interface Lease {
  taskId: string;
  leaseId: string;
  /** Monotonically increasing per task; a stale token can never write a result. */
  token: number;
  expiresAt: number;
}

export interface ClaimResult<T = unknown> {
  task: QueueTask<T>;
  lease: Lease;
}

export interface TaskResult<T = unknown> {
  taskId: string;
  workerId: string;
  value: T;
  completedAt: number;
  token: number;
}

export interface TaskView {
  id: string;
  state: TaskState;
  attempts: number;
  workerId?: string;
  token?: number;
  expiresAt?: number;
}

export interface QueueStats {
  total: number;
  pending: number;
  running: number;
  done: number;
  /** Number of running leases reclaimed after expiry (crash takeovers). */
  reaped: number;
  /** Successful lease renewals while workers were processing. */
  heartbeats: number;
  /** Number of writes rejected by fencing-token / lease checks. */
  rejectedWrites: number;
}

export type CompleteReason =
  | "accepted"
  | "already-done"
  | "unknown-task"
  | "not-running"
  | "stale-lease"
  | "stale-token"
  | "expired";

export interface CompleteOutcome {
  accepted: boolean;
  reason: CompleteReason;
}

export interface QueueClient<TPayload = unknown, TResult = unknown> {
  enqueue(tasks: QueueTask<TPayload>[]): Promise<void>;
  claim(workerId: string, leaseMs?: number): Promise<ClaimResult<TPayload> | null>;
  heartbeat(lease: Lease, leaseMs?: number): Promise<boolean>;
  complete(lease: Lease, workerId: string, value: TResult): Promise<CompleteOutcome>;
  view(): Promise<TaskView[]>;
  stats(): Promise<QueueStats>;
  results(): Promise<TaskResult<TResult>[]>;
  close(): Promise<void>;
}
