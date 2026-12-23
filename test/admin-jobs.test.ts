import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exitStatusFor, isProcessAlive, pruneJobs, readJobs, recoverJob, saveJob, type JobRecord } from "../src/admin/jobs.ts";
import { buildAblationArgs, buildExperimentArgs, JobArgError, withModelProfile } from "../src/admin/job-args.ts";

let dir: string;

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job-a",
    type: "run",
    scenario_id: "scenario-a",
    seed: 42,
    status: "running",
    started_at: "2026-11-27T08:00:00.000Z",
    ended_at: null,
    exit_code: null,
    pid: 4242,
    log: "",
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "admin-jobs-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("job ledger", () => {
  it("round-trips records in start order", async () => {
    await saveJob(job({ id: "job-b", started_at: "2026-11-27T09:00:00.000Z", status: "succeeded", exit_code: 0 }), dir);
    await saveJob(job({ id: "job-a" }), dir);
    const records = await readJobs(dir);
    expect(records.map((record) => record.id)).toEqual(["job-a", "job-b"]);
    expect(records[1]?.exit_code).toBe(0);
    expect(records[1]?.pid).toBe(4242);
  });

  it("keeps a recovery note across a reload", async () => {
    await saveJob(job({ status: "interrupted", recovered: "lost", note: "进程已退出" }), dir);
    const [record] = await readJobs(dir);
    expect(record?.recovered).toBe("lost");
    expect(record?.note).toBe("进程已退出");
  });

  it("prunes the oldest records first", async () => {
    for (const [index, id] of ["job-1", "job-2", "job-3"].entries()) {
      await saveJob(job({ id, started_at: `2026-11-27T0${index + 1}:00:00.000Z` }), dir);
    }
    await pruneJobs(2, dir);
    expect((await readJobs(dir)).map((record) => record.id)).toEqual(["job-2", "job-3"]);
  });
});

describe("recoverJob", () => {
  const context = (alive: boolean, artifact?: { id: string; outcome: string }) => ({
    alive: () => alive,
    findRunAfter: () => artifact,
  });

  it("keeps a live process running and says it was adopted", () => {
    const result = recoverJob(job(), context(true));
    expect(result.status).toBe("running");
    expect(result.recovered).toBe("adopted");
    expect(result.note).toContain("日志无法续接");
  });

  it("marks a finished run succeeded from its artifact", () => {
    const result = recoverJob(job(), context(false, { id: "run-9", outcome: "achieved" }));
    expect(result.status).toBe("succeeded");
    expect(result.recovered).toBe("artifact");
    expect(result.note).toContain("run-9");
  });

  it("marks a vanished process interrupted rather than failed", () => {
    const result = recoverJob(job(), context(false));
    expect(result.status).toBe("interrupted");
    expect(result.recovered).toBe("lost");
    expect(result.exit_code).toBeNull();
  });

  it("never rewrites a finished record", () => {
    const finished = job({ status: "succeeded", exit_code: 0, ended_at: "2026-11-27T08:05:00.000Z" });
    const result = recoverJob(finished, context(false));
    expect(result).toBe(finished);
    expect(result.recovered).toBeUndefined();
  });
});

describe("exitStatusFor", () => {
  it("treats exit 0 as success for every job kind", () => {
    for (const kind of ["case", "full", "repro", "verify", "experiment", "ablation"] as const) {
      expect(exitStatusFor(kind, 0)).toBe("succeeded");
    }
  });

  it("keeps exit 1 as success for run-like jobs (not achieved / not confirmed is a result)", () => {
    expect(exitStatusFor("case", 1)).toBe("succeeded");
    expect(exitStatusFor("repro", 1)).toBe("succeeded");
    expect(exitStatusFor("verify", 1)).toBe("succeeded");
  });

  it("treats exit 1 as failure for study jobs whose success path is always exit 0", () => {
    expect(exitStatusFor("full", 1)).toBe("failed");
    expect(exitStatusFor("experiment", 1)).toBe("failed");
    expect(exitStatusFor("ablation", 1)).toBe("failed");
  });

  it("treats other non-zero codes and null as failure", () => {
    expect(exitStatusFor("case", 2)).toBe("failed");
    expect(exitStatusFor("experiment", null)).toBe("failed");
  });
});

describe("isProcessAlive", () => {
  it("recognises the current process", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("rejects missing pids", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(null)).toBe(false);
    expect(isProcessAlive(2_147_483_000)).toBe(false);
  });
});

describe("experiment job args", () => {
  it("maps a pre-registered config to the CLI", () => {
    expect(buildExperimentArgs({
      config: "eval/experiments/pilot-order-debounce/experiment.yaml",
      replicates: 2,
      seed: 7,
    })).toEqual({
      command: "experiment",
      args: [
        "--config", "eval/experiments/pilot-order-debounce/experiment.yaml",
        "--replicates", "2", "--seed", "7",
      ],
    });
  });

  it("rejects configs outside eval/experiments", () => {
    expect(() => buildExperimentArgs({ config: "eval/config/apps.yaml" })).toThrow(JobArgError);
  });

  it("maps an ablation with validated pacing arms", () => {
    expect(buildAblationArgs({
      app: "demo-desktop",
      scenario: "desktop-order-create",
      n: 3,
      arms: ["human", "fast", "bogus"],
      seed: 1,
    })).toEqual({
      command: "ablation",
      args: ["--app", "demo-desktop", "--scenario", "desktop-order-create", "--n", "3", "--arms", "human,fast", "--seed", "1"],
    });
  });
});

describe("per-job model profile", () => {
  it("appends the flag the CLI turns into PI_EVAL_MODEL_PROFILE", () => {
    expect(withModelProfile(["--scenario", "s", "--app", "a"], "fast")).toEqual([
      "--scenario", "s", "--app", "a", "--model-profile", "fast",
    ]);
  });

  it("leaves the args untouched when no profile is pinned", () => {
    const args = ["--scenario", "s"];
    // Same array back: an absent choice must not look like a pin.
    expect(withModelProfile(args, undefined)).toBe(args);
    expect(withModelProfile(args, "  ")).toBe(args);
  });

  it("rejects a name that could break out of the argument list", () => {
    expect(() => withModelProfile([], "fast; rm -rf /")).toThrow(JobArgError);
    expect(() => withModelProfile([], "--headed")).toThrow(JobArgError);
  });
});
