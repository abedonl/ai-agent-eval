import { afterAll, describe, expect, it } from "vitest";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { Redis } from "ioredis";
import { RedisQueueClient } from "../src/queue/redis-queue.ts";

const REDIS_URL = process.env.EVAL_REDIS_URL ?? "redis://127.0.0.1:6379";

async function redisAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(6379, "127.0.0.1");
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
}

const available = await redisAvailable();
const describeRedis = available ? describe : describe.skip;

interface Result { n: number }

describeRedis("RedisQueueClient (real Redis)", () => {
  const redis = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });
  const prefixes: string[] = [];

  function client(prefix: string, leaseMs = 120) {
    prefixes.push(prefix);
    return new RedisQueueClient<{ work: string }, Result>({
      url: REDIS_URL, prefix, leaseMs, lazyConnect: true,
    });
  }

  afterAll(async () => {
    for (const prefix of prefixes) {
      const keys = await redis.keys(`${prefix}:*`);
      if (keys.length) await redis.del(...keys);
    }
    await redis.quit();
  });

  it("claims exclusively, renews on heartbeat and completes idempotently", async () => {
    const q = client(`eval:test:basic:${Date.now()}`);
    await q.enqueue([{ id: "a", payload: { work: "1" } }, { id: "b", payload: { work: "2" } }]);
    const a = (await q.claim("w1"))!;
    const b = (await q.claim("w2"))!;
    expect(a.task.payload).toEqual({ work: "1" });
    expect(b.task.payload).toEqual({ work: "2" });
    expect(await q.claim("w3")).toBeNull();
    expect(await q.heartbeat(a.lease)).toBe(true);
    expect(await q.complete(a.lease, "w1", { n: 1 })).toEqual({ accepted: true, reason: "accepted" });
    expect(await q.complete(a.lease, "w1", { n: 1 })).toEqual({ accepted: true, reason: "already-done" });
    expect((await q.stats()).done).toBe(1);
    await q.close();
  });

  it("reclaims an expired lease with a higher fencing token", async () => {
    const q = client(`eval:test:takeover:${Date.now()}`, 100);
    await q.enqueue([{ id: "a", payload: { work: "1" } }]);
    const stale = (await q.claim("w1"))!;
    await new Promise((resolve) => setTimeout(resolve, 180));
    const fresh = (await q.claim("w2"))!;
    expect(fresh.lease.token).toBe(2);
    expect(await q.complete(fresh.lease, "w2", { n: 2 })).toEqual({ accepted: true, reason: "accepted" });
    expect(await q.complete(stale.lease, "w1", { n: -1 })).toEqual({ accepted: false, reason: "stale-token" });
    const stats = await q.stats();
    expect(stats.reaped).toBe(1);
    expect(stats.rejectedWrites).toBe(1);
    expect((await q.results())[0]!.value).toEqual({ n: 2 });
    await q.close();
  });

  it("rejects a completion after the lease expired but before takeover", async () => {
    const q = client(`eval:test:expired:${Date.now()}`, 80);
    await q.enqueue([{ id: "a", payload: { work: "1" } }]);
    const claim = (await q.claim("w1"))!;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await q.complete(claim.lease, "w1", { n: 1 })).toEqual({ accepted: false, reason: "expired" });
    await q.close();
  });

  it("keeps independent namespaces isolated", async () => {
    const one = client(`eval:test:iso1:${Date.now()}`);
    const two = client(`eval:test:iso2:${Date.now()}`);
    await one.enqueue([{ id: "a", payload: { work: "1" } }]);
    expect(await two.claim("w2")).toBeNull();
    expect(await one.claim("w1")).not.toBeNull();
    await one.close();
    await two.close();
  });

  it("runs real worker processes against Redis with crash takeover", async () => {
    const prefix = `eval:test:proc:${Date.now()}`;
    prefixes.push(prefix);
    const q = new RedisQueueClient<{ files: string[] }, Result>({
      url: REDIS_URL, prefix, leaseMs: 400, lazyConnect: true,
    });
    await q.enqueue([
      { id: "crash-me", payload: { files: [] } },
      { id: "normal", payload: { files: [] } },
    ]);
    const events: Array<Record<string, unknown>> = [];
    const children: ReturnType<typeof spawn>[] = [];
    const entry = path.join(process.cwd(), "src", "worker", "lease-worker.ts");
    const tsx = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    try {
      const startWorker = (workerId: string, crash: boolean) => {
        const args = [tsx, entry, "--transport", "redis", "--redis-url", REDIS_URL,
          "--prefix", prefix, "--worker-id", workerId, "--lease-ms", "400",
          "--heartbeat-ms", "60", "--max-ticks", "30", "--empty-limit", "8", "--empty-wait-ms", "120"];
        if (crash) args.push("--crash-on", "crash-me");
        const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        child.stdout?.on("data", (chunk: Buffer) => {
          for (const line of String(chunk).split("\n")) {
            if (!line.trim()) continue;
            try { events.push(JSON.parse(line)); } catch { /* partial */ }
          }
        });
      };
      // Let the crasher take crash-me first; a simultaneously started survivor would
      // otherwise complete it cleanly and no takeover would be exercised.
      startWorker("crasher", true);
      const crashDeadline = Date.now() + 20_000;
      while (Date.now() < crashDeadline && !events.some((event) => event.event === "crash")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(events.some((event) => event.event === "crash")).toBe(true);
      startWorker("survivor", false);

      const deadline = Date.now() + 45_000;
      let stats = await q.stats();
      while (Date.now() < deadline && (stats.pending > 0 || stats.running > 0)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stats = await q.stats();
      }
      expect(stats.done).toBe(2);
      expect(stats.reaped).toBeGreaterThanOrEqual(1);
      const views = await q.view();
      expect(views.find((view) => view.id === "crash-me")!.attempts).toBe(2);
      const crash = events.find((event) => event.event === "crash");
      expect(crash).toBeDefined();
      const rejected = await q.complete(crash!.lease as never, "revived", { n: -1 });
      expect(rejected.accepted).toBe(false);
      const results = await q.results();
      expect(results).toHaveLength(2);
      expect(results.find((result) => result.taskId === "crash-me")!.workerId).toBe("survivor");
    } finally {
      for (const child of children) child.kill();
      await q.close();
    }
  }, 90_000);
});
