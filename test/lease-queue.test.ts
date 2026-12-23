import { describe, expect, it } from "vitest";
import { LeaseQueue } from "../src/queue/lease-queue.ts";
import { LeaseBroker } from "../src/queue/broker-server.ts";
import { HttpQueueClient } from "../src/queue/http-queue-client.ts";
import { spawn } from "node:child_process";
import path from "node:path";

interface Payload { work: string }
interface Result { parsed: number; worker: string }

function queue(clock: () => number, count = 2) {
  const q = new LeaseQueue<Payload, Result>({ clock, leaseMs: 100 });
  q.enqueue(Array.from({ length: count }, (_, index) => ({
    id: String.fromCharCode(97 + index),
    payload: { work: String(index + 1) },
  })));
  return q;
}

describe("LeaseQueue state machine", () => {
  it("hands each task to one worker at a time and increments fencing tokens", () => {
    let now = 0;
    const q = queue(() => now);
    const first = q.claim("w1")!;
    const second = q.claim("w2")!;
    expect(first.lease.token).toBe(1);
    expect(second.lease.token).toBe(1);
    expect(q.claim("w3")).toBeNull();
    expect(q.stats().running).toBe(2);
    expect(q.complete(first.lease, "w1", { parsed: 1, worker: "w1" }).accepted).toBe(true);
    expect(q.stats().done).toBe(1);
  });

  it("extends a live lease on heartbeat and refuses a stale one", () => {
    let now = 0;
    const q = queue(() => now);
    const claim = q.claim("w1")!;
    now = 80;
    expect(q.heartbeat(claim.lease)).toBe(true);
    expect(claim.lease.expiresAt).toBe(180);
    now = 150;
    expect(q.heartbeat(claim.lease)).toBe(true);
    expect(q.stats().heartbeats).toBe(2);
    now = 260;
    expect(q.heartbeat(claim.lease)).toBe(false);
  });

  it("reclaims an expired lease so another worker can take over", () => {
    let now = 0;
    const q = queue(() => now, 1);
    const first = q.claim("w1")!;
    now = 101;
    expect(q.reap()).toBe(1);
    expect(q.stats().pending).toBe(1);
    const second = q.claim("w2")!;
    expect(second.lease.token).toBe(2);
    expect(second.task.id).toBe(first.task.id);
    expect(q.stats().reaped).toBe(1);
  });

  it("rejects a revived worker's stale token after takeover", () => {
    let now = 0;
    const q = queue(() => now, 1);
    const stale = q.claim("w1")!;
    now = 101;
    q.reap();
    const fresh = q.claim("w2")!;
    expect(q.complete(fresh.lease, "w2", { parsed: 2, worker: "w2" }).reason).toBe("accepted");
    const revived = q.complete(stale.lease, "w1", { parsed: 999, worker: "w1" });
    expect(revived).toEqual({ accepted: false, reason: "stale-token" });
    expect(q.results()[0]!.value).toEqual({ parsed: 2, worker: "w2" });
    expect(q.stats().rejectedWrites).toBe(1);
  });

  it("is idempotent for a retry with the winning token", () => {
    let now = 0;
    const q = queue(() => now, 1);
    const claim = q.claim("w1")!;
    const value = { parsed: 5, worker: "w1" };
    expect(q.complete(claim.lease, "w1", value).reason).toBe("accepted");
    expect(q.complete(claim.lease, "w1", value)).toEqual({ accepted: true, reason: "already-done" });
    expect(q.results()).toHaveLength(1);
    expect(q.stats().rejectedWrites).toBe(0);
  });

  it("refuses a completion whose lease already expired", () => {
    let now = 0;
    const q = queue(() => now, 1);
    const claim = q.claim("w1")!;
    now = 101;
    expect(q.complete(claim.lease, "w1", { parsed: 1, worker: "w1" })).toEqual({
      accepted: false, reason: "expired",
    });
  });
});

describe("HTTP queue client", () => {
  it("performs claim / heartbeat / complete over a real socket", async () => {
    const broker = new LeaseBroker<Payload, Result>({ leaseMs: 200 });
    try {
      const port = await broker.listen(0);
      const client = new HttpQueueClient<Payload, Result>(`http://127.0.0.1:${port}`);
      await client.enqueue([{ id: "socket", payload: { work: "ok" } }]);
      const claim = await client.claim("w1");
      expect(claim?.task.id).toBe("socket");
      expect(await client.heartbeat(claim!.lease)).toBe(true);
      const outcome = await client.complete(claim!.lease, "w1", { parsed: 1, worker: "w1" });
      expect(outcome.accepted).toBe(true);
      expect((await client.stats()).done).toBe(1);
      expect((await client.results())[0]!.value.parsed).toBe(1);
    } finally {
      await broker.close();
    }
  });
});

describe("cross-process crash takeover", () => {
  // Spawns two tsx workers; keep the corpus tiny and give the suite room under CPU contention.
  it("reclaims a crashed task and rejects the revived worker's write", async () => {
    const events: Array<Record<string, unknown>> = [];
    const broker = new LeaseBroker<{ files: string[] }, Result>({
      leaseMs: 400,
      onEvent: (event, detail) => events.push({ event, source: "broker", ...(detail as Record<string, unknown>) }),
    });
    const children: ReturnType<typeof spawn>[] = [];
    let client: HttpQueueClient<{ files: string[] }, Result>;
    try {
      const port = await broker.listen(0);
      client = new HttpQueueClient<{ files: string[] }, Result>(`http://127.0.0.1:${port}`);
      await client.enqueue([
        { id: "crash-me", payload: { files: [] } },
        { id: "normal", payload: { files: [] } },
      ]);
      const entry = path.join(process.cwd(), "src", "worker", "lease-worker.ts");
      const tsx = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
      const startWorker = (workerId: string, crash: boolean) => {
        const args = [tsx, entry, "--broker", `http://127.0.0.1:${port}`,
          "--worker-id", workerId, "--lease-ms", "400", "--heartbeat-ms", "60",
          "--max-ticks", "30", "--empty-limit", "8", "--empty-wait-ms", "120"];
        if (crash) args.push("--crash-on", "crash-me");
        const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        child.stdout?.on("data", (chunk: Buffer) => {
          for (const line of String(chunk).split("\n")) {
            if (!line.trim()) continue;
            try { events.push({ ...JSON.parse(line), source: workerId }); } catch { /* partial */ }
          }
        });
      };
      // Stage the workers: the crasher must claim crash-me before the survivor starts,
      // otherwise the survivor can finish it cleanly and no takeover ever happens.
      startWorker("crasher", true);
      const crashDeadline = Date.now() + 20_000;
      while (Date.now() < crashDeadline && !events.some((event) => event.event === "crash")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(events.some((event) => event.event === "crash")).toBe(true);
      startWorker("survivor", false);

      const deadline = Date.now() + 45_000;
      let stats = await client.stats();
      while (Date.now() < deadline && (stats.pending > 0 || stats.running > 0)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stats = await client.stats();
      }
      expect(stats.done).toBe(2);
      expect(stats.reaped).toBeGreaterThanOrEqual(1);
      const crash = events.find((event) => event.event === "crash");
      expect(crash).toBeDefined();
      const views = await client.view();
      expect(views.find((view) => view.id === "crash-me")!.attempts).toBe(2);
      // The controller replays the stale lease, exactly as a revived process would.
      const rejected = await client.complete(crash!.lease as never, "revived", { parsed: -1, worker: "revived" });
      expect(rejected.accepted).toBe(false);
      expect((await client.stats()).rejectedWrites).toBe(1);
      const results = await client.results();
      expect(results).toHaveLength(2);
      expect(results.find((result) => result.taskId === "crash-me")!.workerId).toBe("survivor");
    } finally {
      for (const child of children) child.kill();
      await broker.close();
    }
  }, 90_000);
});
