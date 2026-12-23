import { describe, expect, it } from "vitest";
import { describeQueue, WorkerPool } from "../src/admin/scheduler.ts";
import { resourceKeysFor } from "../src/admin/resources.ts";
import { recoverJob, type JobRecord } from "../src/admin/jobs.ts";

function record(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job-a",
    type: "run",
    scenario_id: "scenario-a",
    seed: null,
    status: "running",
    started_at: "2026-11-27T08:00:00.000Z",
    ended_at: null,
    exit_code: null,
    pid: 4242,
    log: "",
    ...overrides,
  };
}

describe("WorkerPool", () => {
  it("starts jobs with disjoint resources beyond the old global cap", () => {
    const pool = new WorkerPool(2);
    expect(pool.submit("a", ["app:one"]).status).toBe("running");
    expect(pool.submit("b", ["app:two"]).status).toBe("running");
    expect(pool.runningCount).toBe(2);
    expect(pool.submit("c", ["app:three"]).capacityFull).toBe(true);
  });

  it("queues jobs that share a resource key", () => {
    const pool = new WorkerPool(4);
    expect(pool.submit("a", ["desktop", "app:one"]).status).toBe("running");
    const queued = pool.submit("b", ["desktop"]);
    expect(queued.status).toBe("queued");
    expect(queued.blockedBy.map((item) => item.key)).toEqual(["desktop"]);
    expect(queued.blockedBy[0]?.holder).toBe("a");
    expect(queued.capacityFull).toBe(false);
    expect(pool.queuedIds).toEqual(["b"]);
  });

  it("releases locks on finish and admits the waiting job", () => {
    const pool = new WorkerPool(2);
    pool.submit("a", ["port:8787"]);
    pool.submit("b", ["port:8787"]);
    expect(pool.finish("a")).toEqual(["b"]);
    expect(pool.runningCount).toBe(1);
    expect(pool.submit("c", ["port:8787"]).status).toBe("queued");
  });

  it("does not let a blocked head-of-line job stall unrelated work", () => {
    const pool = new WorkerPool(2);
    pool.adopt("holder", ["desktop"]);
    pool.submit("slot", ["app:slot"]);
    pool.submit("blocked", ["desktop"]);
    pool.submit("free", ["app:web"]);
    // Both waiting jobs are queued: one on the desktop lock, one on the full worker cap.
    expect(pool.queuedIds).toEqual(["blocked", "free"]);
    // Freeing an unrelated slot must not be held up by the still-locked desktop job.
    expect(pool.finish("slot")).toEqual(["free"]);
    expect(pool.queuedIds).toEqual(["blocked"]);
  });

  it("keeps FIFO order among eligible jobs", () => {
    const pool = new WorkerPool(1);
    pool.submit("a", ["app:a"]);
    pool.submit("b", ["app:b"]);
    pool.submit("c", ["app:c"]);
    expect(pool.finish("a")).toEqual(["b"]);
    expect(pool.finish("b")).toEqual(["c"]);
  });

  it("cancel removes only a queued job and frees its place", () => {
    const pool = new WorkerPool(1);
    pool.submit("a", ["app:a"]);
    pool.submit("b", ["app:a"]);
    expect(pool.cancel("b")).toBe(true);
    expect(pool.queuedIds).toEqual([]);
    expect(pool.cancel("a")).toBe(false);
    expect(pool.finish("a")).toEqual([]);
  });

  it("adopt reserves locks for a child recovered after restart", () => {
    const pool = new WorkerPool(4);
    pool.adopt("old", ["desktop", "port:8787"]);
    const result = pool.submit("new", ["desktop", "app:web"]);
    expect(result.blockedBy.map((item) => item.key)).toEqual(["desktop"]);
  });

  it("reset clears every lock, slot and queued entry", () => {
    const pool = new WorkerPool(1);
    pool.submit("a", ["desktop"]);
    pool.submit("b", ["desktop"]);
    pool.reset();
    expect(pool.runningCount).toBe(0);
    expect(pool.queuedIds).toEqual([]);
    expect(pool.submit("c", ["desktop"]).status).toBe("running");
  });

  it("rejects an invalid capacity", () => {
    expect(() => new WorkerPool(0)).toThrow(/正整数/);
  });
});

describe("describeQueue", () => {
  it("names the blocking resource and holder", () => {
    const text = describeQueue({
      status: "queued",
      blockedBy: [{ key: "port:8787", holder: "job-a" }],
      capacityFull: false,
    }, 2);
    expect(text).toContain("port:8787");
    expect(text).toContain("job-a");
  });

  it("falls back to the capacity explanation", () => {
    const text = describeQueue({ status: "queued", blockedBy: [], capacityFull: true }, 3);
    expect(text).toContain("3");
  });
});

describe("resourceKeysFor", () => {
  it("locks the global desktop session and demo API port for a desktop run", () => {
    expect(resourceKeysFor({
      kind: "case",
      app: "demo-desktop",
      platform: "desktop",
      apiBaseUrl: "http://127.0.0.1:8787",
    })).toEqual(["app:demo-desktop", "desktop", "port:8787"]);
  });

  it("locks only the web target for a remote web scenario", () => {
    expect(resourceKeysFor({ kind: "case", app: "rag-web", platform: "web" }))
      .toEqual(["app:rag-web"]);
  });

  it("uses the scenario key when a generic scenario has no chosen app", () => {
    expect(resourceKeysFor({ kind: "case", scenarioId: "full-suite" }))
      .toEqual(["scenario:full-suite"]);
  });

  it("locks discovery by origin for a URL and by desktop for an executable", () => {
    expect(resourceKeysFor({ kind: "discover", url: "https://example.test/a" }))
      .toEqual(["origin:example.test"]);
    expect(resourceKeysFor({ kind: "discover", executable: "C:\\app.exe" }))
      .toEqual(["desktop"]);
  });

  it("ignores an unparsable URL instead of emitting a broken key", () => {
    expect(resourceKeysFor({ kind: "discover", url: "not-a-url" })).toEqual([]);
  });
});

describe("queued job recovery", () => {
  it("marks a still-queued job interrupted after a console restart", () => {
    const result = recoverJob(record({ status: "queued", pid: null, queue_reason: "等待资源" }), {
      alive: () => false,
      findRunAfter: () => undefined,
    });
    expect(result.status).toBe("interrupted");
    expect(result.recovered).toBe("lost");
    expect(result.note).toContain("排队");
    expect(result.queue_reason).toBeUndefined();
  });
});
