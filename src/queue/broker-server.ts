import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Lease, QueueTask, TaskResult } from "./contracts.ts";
import { LeaseQueue, type LeaseQueueOptions } from "./lease-queue.ts";

/**
 * Minimal HTTP broker exposing a LeaseQueue to worker processes on localhost.
 *
 * This is the "local simulation" boundary: workers are separate OS processes talking over a
 * real socket, so claim/heartbeat/takeover semantics are genuine. Only the fault domain is
 * single-machine; replacing this broker with Redis means implementing the same wire contract.
 */
export interface BrokerOptions extends LeaseQueueOptions {
  reapMs?: number;
  onEvent?: (event: string, detail: unknown) => void;
}

export class LeaseBroker<TPayload = unknown, TResult = TPayload> {
  readonly queue: LeaseQueue<TPayload, TResult>;
  private readonly server: http.Server;
  private readonly reapTimer: NodeJS.Timeout;
  private readonly onEvent?: (event: string, detail: unknown) => void;
  private listening = false;

  constructor(options: BrokerOptions = {}) {
    this.queue = new LeaseQueue<TPayload, TResult>(options);
    this.onEvent = options.onEvent;
    this.reapTimer = setInterval(() => {
      const count = this.queue.reap();
      if (count > 0) this.onEvent?.("reap", { count });
    }, options.reapMs ?? 100);
    this.reapTimer.unref();
    this.server = http.createServer((request, response) => {
      void this.handle(request, response);
    });
  }

  listen(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        this.listening = true;
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  get url(): string {
    if (!this.listening) throw new Error("broker is not listening");
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private async body(request: http.IncomingMessage): Promise<Record<string, unknown>> {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (!raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const pathname = (request.url ?? "/").split("?")[0];
    try {
      let payload: Record<string, unknown> = {};
      if (request.method === "POST") payload = await this.body(request);
      let result: unknown;

      if (request.method === "POST" && pathname === "/enqueue") {
        const tasks = Array.isArray(payload.tasks)
          ? (payload.tasks as QueueTask<TPayload>[]).filter((task) => typeof task?.id === "string")
          : [];
        this.queue.enqueue(tasks);
        this.onEvent?.("enqueue", { count: tasks.length });
        result = { queued: tasks.length };
      } else if (request.method === "POST" && pathname === "/claim") {
        const workerId = String(payload.workerId ?? "unknown");
        const leaseMs = typeof payload.leaseMs === "number" ? payload.leaseMs : undefined;
        const claim = this.queue.claim(workerId, leaseMs);
        if (claim) this.onEvent?.("claim", { taskId: claim.lease.taskId, workerId, token: claim.lease.token });
        result = { claim };
      } else if (request.method === "POST" && pathname === "/heartbeat") {
        const lease = payload.lease as Lease;
        const leaseMs = typeof payload.leaseMs === "number" ? payload.leaseMs : undefined;
        result = { ok: this.queue.heartbeat(lease, leaseMs) };
      } else if (request.method === "POST" && pathname === "/complete") {
        const lease = payload.lease as Lease;
        const workerId = String(payload.workerId ?? "unknown");
        const outcome = this.queue.complete(lease, workerId, payload.value as TResult);
        this.onEvent?.("complete", { taskId: lease.taskId, workerId, ...outcome });
        result = outcome;
      } else if (request.method === "GET" && pathname === "/view") {
        result = this.queue.view();
      } else if (request.method === "GET" && pathname === "/stats") {
        result = this.queue.stats();
      } else if (request.method === "GET" && pathname === "/results") {
        result = this.queue.results() as TaskResult<TResult>[];
      } else {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result ?? null));
    } catch (error) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  close(): Promise<void> {
    clearInterval(this.reapTimer);
    if (!this.listening) return Promise.resolve();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }
}
