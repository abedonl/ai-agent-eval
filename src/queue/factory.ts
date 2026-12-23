import type { QueueClient } from "./contracts.ts";
import { HttpQueueClient } from "./http-queue-client.ts";
import { RedisQueueClient } from "./redis-queue.ts";

export type QueueTransport = "http" | "redis";

/**
 * Single place that decides which QueueClient implementation a worker or controller uses.
 * Both transports satisfy the same contract, so the lease workflow never branches on transport.
 */
export function createQueueClient<TPayload = unknown, TResult = unknown>(
  transport: QueueTransport,
  url: string,
  options: { prefix?: string; leaseMs?: number } = {},
): QueueClient<TPayload, TResult> {
  if (transport === "redis") {
    return new RedisQueueClient<TPayload, TResult>({
      url,
      prefix: options.prefix,
      leaseMs: options.leaseMs,
    });
  }
  if (transport !== "http") throw new Error(`unknown queue transport: ${transport}`);
  return new HttpQueueClient<TPayload, TResult>(url);
}

export function parseTransport(value: string | undefined): QueueTransport {
  return value === "redis" ? "redis" : "http";
}
