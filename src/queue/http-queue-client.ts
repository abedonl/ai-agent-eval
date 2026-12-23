import type {
  ClaimResult,
  CompleteOutcome,
  Lease,
  QueueClient,
  QueueStats,
  QueueTask,
  TaskResult,
  TaskView,
} from "./contracts.ts";

/**
 * QueueClient over the local HTTP broker. A Redis-backed client implements the same interface,
 * so worker and controller code never learns which transport is in use.
 */
export class HttpQueueClient<TPayload = unknown, TResult = unknown> implements QueueClient<TPayload, TResult> {
  constructor(private readonly url: string) {}

  private async post(path: string, body: Record<string, unknown>): Promise<unknown> {
    const response = await fetch(`${this.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!response.ok) {
      throw new Error(`queue ${path} failed (${response.status}): ${text.slice(0, 200)}`);
    }
    return parsed;
  }

  private async get(path: string): Promise<unknown> {
    const response = await fetch(`${this.url}${path}`);
    const text = await response.text();
    if (!response.ok) throw new Error(`queue ${path} failed (${response.status}): ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  async enqueue(tasks: QueueTask<TPayload>[]): Promise<void> {
    await this.post("/enqueue", { tasks });
  }

  async claim(workerId: string, leaseMs?: number): Promise<ClaimResult<TPayload> | null> {
    const result = await this.post("/claim", { workerId, leaseMs }) as { claim: ClaimResult<TPayload> | null };
    return result.claim ?? null;
  }

  async heartbeat(lease: Lease, leaseMs?: number): Promise<boolean> {
    const result = await this.post("/heartbeat", { lease, leaseMs }) as { ok: boolean };
    return result.ok === true;
  }

  async complete(lease: Lease, workerId: string, value: TResult): Promise<CompleteOutcome> {
    return await this.post("/complete", { lease, workerId, value }) as CompleteOutcome;
  }

  async view(): Promise<TaskView[]> {
    return await this.get("/view") as TaskView[];
  }

  async stats(): Promise<QueueStats> {
    return await this.get("/stats") as QueueStats;
  }

  async results(): Promise<TaskResult<TResult>[]> {
    return await this.get("/results") as TaskResult<TResult>[];
  }

  async close(): Promise<void> {
    // HTTP is stateless; the controller owns the broker lifecycle.
  }
}
