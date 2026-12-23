import { describe, expect, it } from "vitest";
import {
  applyRetention,
  classify,
  DEFAULT_RETENTION_POLICY as policy,
  planRetention,
  RetentionPolicySchema,
  scanEvalFiles,
  type FileEntry,
} from "../src/runtime/retention.ts";

const entry = (path: string, age: number, bytes = 100): FileEntry => ({ path, age_days: age, bytes });

const runDir = (app: string, run: string) => `${app}/${run}`;

describe("classify", () => {
  it("recognises the three kinds that matter", () => {
    expect(classify("demo/r1/run.json")).toBe("run_summary");
    expect(classify("demo/r1/trace.jsonl")).toBe("trace");
    expect(classify("demo/r1/shot.png")).toBe("media");
    expect(classify("demo/r1/notes.md")).toBe("other");
  });

  it("does not mistake a nested json for a summary", () => {
    expect(classify("demo/r1/findings.json")).toBe("other");
  });
});

describe("planRetention", () => {
  it("keeps everything inside a protected directory regardless of age", () => {
    const plan = planRetention([entry("baselines/visual/x.png", 4000)], policy);
    expect(plan.items[0]!.action).toBe("keep");
    expect(plan.items[0]!.reason).toContain("受保护目录");
    expect(plan.totals.to_delete).toBe(0);
    expect(plan.totals.protected).toBe(1);
  });

  it("matches protected roots on segment boundaries only", () => {
    // "baselines2/" must not be read as "baselines/".
    const plan = planRetention([entry("baselines2/old/run.json", 4000)], policy);
    expect(plan.items[0]!.action).toBe("delete");
  });

  it("deletes a trace before the run summary", () => {
    const plan = planRetention([
      entry(`${runDir("demo", "r1")}/run.json`, 45),
      entry(`${runDir("demo", "r1")}/trace.jsonl`, 45),
    ], policy);
    const trace = plan.items.find((item) => item.kind === "trace")!;
    const summary = plan.items.find((item) => item.kind === "run_summary")!;
    expect(trace.action).toBe("delete");
    expect(summary.action).toBe("keep");
    expect(plan.notes.join()).toContain("trace 会被删而对应 run.json 保留");
  });

  it("deletes the summary once past its own window", () => {
    const plan = planRetention([entry(`${runDir("demo", "r1")}/run.json`, 91)], policy);
    expect(plan.items[0]!.action).toBe("delete");
    expect(plan.items[0]!.reason).toContain("超过 90 天");
  });

  it("treats the boundary day as kept", () => {
    // Deleting on the boundary would make the policy mean "days - 1" to a reader.
    const plan = planRetention([entry(`${runDir("demo", "r1")}/run.json`, 90)], policy);
    expect(plan.items[0]!.action).toBe("keep");
  });

  it("ages media faster than everything else", () => {
    const plan = planRetention([
      entry("demo/r1/shot.png", 20),
      entry("demo/r1/run.json", 20),
    ], policy);
    expect(plan.items.find((item) => item.kind === "media")!.action).toBe("delete");
    expect(plan.items.find((item) => item.kind === "run_summary")!.action).toBe("keep");
  });

  it("keeps unknown file types with the run summary", () => {
    const plan = planRetention([entry("demo/r1/report.html", 45)], policy);
    expect(plan.items[0]!.reason).toContain("超过 90 天");
  });

  it("sums what it would free", () => {
    const plan = planRetention([
      entry("demo/r1/trace.jsonl", 60, 1000),
      entry("demo/r1/shot.png", 60, 500),
      entry("demo/r1/run.json", 10, 200),
    ], policy);
    expect(plan.totals).toMatchObject({ scanned: 3, to_delete: 2, bytes_to_delete: 1500, bytes_scanned: 1700 });
    expect(plan.totals.by_kind).toMatchObject({ trace: 1, media: 1, run_summary: 1 });
  });

  it("is a plan, not an action", () => {
    const plan = planRetention([entry("demo/r1/run.json", 400)], policy);
    expect(plan.applied).toBe(false);
  });

  it("says so when nothing is due", () => {
    const plan = planRetention([entry("demo/r1/run.json", 1)], policy);
    expect(plan.notes.join()).toContain("没有需要清理的文件");
  });
});

describe("policy schema", () => {
  it("defaults to 90/30/14 and refuses a zero-day window", () => {
    const parsed = RetentionPolicySchema.parse({ version: 1 });
    expect(parsed).toMatchObject({ runs_days: 90, traces_days: 30, media_days: 14 });
    expect(RetentionPolicySchema.safeParse({ version: 1, traces_days: 0 }).success).toBe(false);
  });
});

describe("applyRetention", () => {
  it("reports failures instead of pretending success", async () => {
    // A path outside eval/ cannot be removed by the relative join alone; the point of the test is
    // that failures are collected rather than thrown away.
    const plan = planRetention([entry("demo/r1/run.json", 400)], policy);
    plan.items.forEach((item) => { item.path = ""; });
    const result = await applyRetention(plan);
    expect(result.deleted + result.failed.length).toBe(1);
  });
});

describe("scan", () => {
  it("returns only files under the configured roots", async () => {
    const files = await scanEvalFiles(policy);
    for (const file of files) {
      expect(policy.scan_roots.some((root) => file.path.startsWith(`${root}/`))).toBe(true);
      expect(file.bytes).toBeGreaterThanOrEqual(0);
      expect(file.age_days).toBeGreaterThanOrEqual(0);
    }
  });
});
