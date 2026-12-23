import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  dedupeFeedback,
  feedbackId,
  normalizeFeedback,
  normalizeSummary,
  readFeedbackFile,
} from "../src/feedback/schema.ts";
import {
  collectFeedback,
  groupFeedback,
  renderFeedbackMarkdown,
  writeFeedbackPool,
  type FeedbackOccurrence,
} from "../src/feedback/pool.ts";
import {
  loadFeedbackStatus,
  setFeedbackStatus,
  statusFile,
} from "../src/feedback/status.ts";

let dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "eval-feedback-"));
  dirs.push(dir);
  return dir;
}

function occurrence(overrides: Partial<FeedbackOccurrence> = {}): FeedbackOccurrence {
  return {
    feedback_id: "FB-1",
    kind: "friction",
    severity: "major",
    summary: "提交后没有任何成功提示",
    step: 3,
    at: "2026-11-27T08:00:00.000Z",
    run_id: "run-1",
    outcome: "achieved",
    started_at: "2026-11-27T07:59:00.000Z",
    app: "demo-desktop",
    scenario_id: "desktop-order-create",
    ...overrides,
  };
}

describe("feedback record", () => {
  it("normalizes wording into one identity across punctuation and spacing", () => {
    expect(normalizeSummary("提交后没有反馈！")).toBe(normalizeSummary("提交后 没有反馈"));
    expect(feedbackId("friction", "提交后没有反馈！")).toBe(feedbackId("friction", "提交后 没有反馈"));
    // A feature request is a different requirement even with identical wording.
    expect(feedbackId("friction", "缺少批量删除")).not.toBe(feedbackId("feature", "缺少批量删除"));
  });

  it("clips long text, defaults severity and keeps run context", () => {
    const record = normalizeFeedback(
      { kind: "feature", summary: "x".repeat(400), detail: "  当时在填表单  " },
      { app: "demo-desktop", scenario_id: "s-1", persona_id: "p-1", step: 7, surface: "订单表单" },
    );
    expect(record.summary.length).toBe(120);
    expect(record.summary.endsWith("…")).toBe(true);
    expect(record.kind).toBe("feature");
    expect(record.severity).toBe("major");
    expect(record.detail).toBe("当时在填表单");
    expect(record.step).toBe(7);
    expect(record.app).toBe("demo-desktop");
    expect(record.surface).toBe("订单表单");
    expect(record.feedback_id).toMatch(/^FB-[0-9a-f]{10}$/);
  });

  it("rejects an empty summary instead of storing a blank requirement", () => {
    expect(() => normalizeFeedback({ kind: "friction", summary: "   " })).toThrow(/summary/);
  });

  it("drops repeated notes inside one run", () => {
    const once = normalizeFeedback({ kind: "friction", summary: "提交后没有反馈" });
    const twice = normalizeFeedback({ kind: "friction", summary: "提交后 没有反馈！" });
    expect(dedupeFeedback([once, twice])).toHaveLength(1);
  });

  it("reads a jsonl file and survives a truncated last line", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "feedback.jsonl");
    await writeFile(file, [
      JSON.stringify({ kind: "friction", summary: "入口太深", step: 2, at: "2026-11-27T08:00:00.000Z" }),
      "{not json",
      "",
    ].join("\n"));
    const records = await readFeedbackFile(file);
    expect(records).toHaveLength(1);
    expect(records[0]!.summary).toBe("入口太深");
    expect(records[0]!.feedback_id).toBe(feedbackId("friction", "入口太深"));
    expect(await readFeedbackFile(path.join(dir, "missing.jsonl"))).toEqual([]);
  });
});

describe("feedback pool", () => {
  it("merges the same requirement across runs and keeps the worst severity", () => {
    const groups = groupFeedback([
      occurrence({ run_id: "run-1", severity: "minor", at: "2026-11-27T08:00:00.000Z" }),
      occurrence({
        run_id: "run-2",
        app: "rag-web",
        scenario_id: "rag-ask",
        severity: "blocker",
        at: "2026-11-27T09:00:00.000Z",
        suggestion: "提交后显示订单号",
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.occurrences).toBe(2);
    expect(groups[0]!.severity).toBe("blocker");
    expect(groups[0]!.apps).toEqual(["demo-desktop", "rag-web"]);
    expect(groups[0]!.run_ids).toEqual(["run-1", "run-2"]);
    expect(groups[0]!.suggestions).toEqual(["提交后显示订单号"]);
    expect(groups[0]!.first_seen).toBe("2026-11-27T08:00:00.000Z");
    expect(groups[0]!.last_seen).toBe("2026-11-27T09:00:00.000Z");
  });

  it("sorts blockers first, then by how often the agent hit them", () => {
    const groups = groupFeedback([
      occurrence({ feedback_id: "FB-a", summary: "次要问题", severity: "minor" }),
      occurrence({ feedback_id: "FB-b", summary: "多次出现的摩擦", severity: "major" }),
      occurrence({ feedback_id: "FB-b", summary: "多次出现的摩擦", severity: "major", run_id: "run-2" }),
      occurrence({ feedback_id: "FB-c", summary: "阻断问题", severity: "blocker" }),
    ]);
    expect(groups.map((group) => group.key)).toEqual(["FB-c", "FB-b", "FB-a"]);
  });

  it("collects feedback from run.json without a separate ledger", async () => {
    const evalDir = await tempDir();
    const write = async (name: string, payload: Record<string, unknown>) => {
      const dir = path.join(evalDir, "runs", name);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "run.json"), JSON.stringify(payload));
    };
    await write("run-1", {
      run_id: "run-1",
      app: "demo-desktop",
      outcome: "achieved",
      started_at: "2026-11-27T08:00:00.000Z",
      scenario: { id: "s-1" },
      feedback: [{ feedback_id: "FB-1", kind: "friction", severity: "major", summary: "提交后没有反馈", step: 4, at: "2026-11-27T08:00:10.000Z" }],
    });
    await write("run-2", {
      run_id: "run-2",
      app: "demo-desktop",
      outcome: "achieved",
      started_at: "2026-11-27T09:00:00.000Z",
      scenario: { id: "s-1" },
      feedback: [
        { feedback_id: "FB-1", kind: "friction", severity: "major", summary: "提交后没有反馈", step: 5, at: "2026-11-27T09:00:10.000Z" },
        { feedback_id: "FB-2", kind: "feature", severity: "minor", summary: "希望支持批量导入", step: 6, at: "2026-11-27T09:00:20.000Z" },
      ],
    });
    await write("run-3", { run_id: "run-3", app: "demo-desktop", outcome: "achieved", started_at: "2026-11-27T10:00:00.000Z" });

    const { items, groups, stats } = await collectFeedback({ evalDir });
    expect(items).toHaveLength(3);
    expect(groups).toHaveLength(2);
    expect(stats).toMatchObject({ records: 3, groups: 2, friction: 1, feature: 1, runs: 2, apps: 1 });
    // scenario_id falls back to the run's scenario when the note has none.
    expect(items[0]!.scenario_id).toBe("s-1");
  });

  it("renders a readable pool and an explicit empty state", () => {
    const groups = groupFeedback([occurrence({ detail: "点击提交后页面没有变化" })]);
    const markdown = renderFeedbackMarkdown(groups, {
      records: 1, groups: 1, friction: 1, feature: 0, blocker: 0, major: 1, minor: 0, runs: 1, apps: 1,
    }, "2026-11-27T12:00:00.000Z");
    expect(markdown).toContain("# 需求池");
    expect(markdown).toContain("## 体验摩擦（1）");
    expect(markdown).toContain("### [主要] 提交后没有任何成功提示");
    expect(markdown).toContain("出现 **1** 次");
    expect(markdown).toContain("场景还原：点击提交后页面没有变化");

    const empty = renderFeedbackMarkdown([], {
      records: 0, groups: 0, friction: 0, feature: 0, blocker: 0, major: 0, minor: 0, runs: 0, apps: 0,
    }, "2026-11-27T12:00:00.000Z");
    expect(empty).toContain("暂无记录");
  });

  it("writes both pool.json and pool.md", async () => {
    const evalDir = await tempDir();
    const runDir = path.join(evalDir, "runs", "run-1");
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, "run.json"), JSON.stringify({
      run_id: "run-1",
      app: "demo-desktop",
      outcome: "achieved",
      started_at: "2026-11-27T08:00:00.000Z",
      scenario: { id: "s-1" },
      feedback: [{ feedback_id: "FB-1", kind: "feature", severity: "major", summary: "希望能导出订单", step: 2, at: "2026-11-27T08:00:05.000Z" }],
    }));

    const result = await writeFeedbackPool({ evalDir, outDir: path.join(evalDir, "feedback"), now: new Date("2026-11-27T12:00:00.000Z") });
    expect(result.stats.groups).toBe(1);
    const pool = JSON.parse(await readFile(path.join(evalDir, "feedback", "pool.json"), "utf8")) as {
      stats: { groups: number; feature: number };
      groups: Array<{ summary: string }>;
    };
    expect(pool.stats).toMatchObject({ groups: 1, feature: 1 });
    expect(pool.groups[0]!.summary).toBe("希望能导出订单");
    const markdown = await readFile(path.join(evalDir, "feedback", "pool.md"), "utf8");
    expect(markdown).toContain("## 功能缺失（1）");
  });
});

describe("requirement triage status", () => {
  it("defaults to nothing triaged and survives a missing file", async () => {
    const evalDir = await tempDir();
    expect((await loadFeedbackStatus(evalDir)).items).toEqual({});
    expect((await loadFeedbackStatus(evalDir)).items["FB-1"]).toBeUndefined();
  });

  it("persists a status per feedback_id and rejects unknown values", async () => {
    const evalDir = await tempDir();
    const entry = await setFeedbackStatus("FB-1", "accepted", { evalDir, now: new Date("2026-12-04T08:00:00.000Z") });
    expect(entry.status).toBe("accepted");
    await setFeedbackStatus("FB-2", "resolved", { evalDir });
    const loaded = await loadFeedbackStatus(evalDir);
    expect(loaded.items["FB-1"]).toMatchObject({ status: "accepted", updated_at: "2026-12-04T08:00:00.000Z" });
    expect(loaded.items["FB-2"]!.status).toBe("resolved");
    await expect(setFeedbackStatus("FB-3", "done", { evalDir })).rejects.toThrow(/open \/ accepted/);
    await expect(setFeedbackStatus("", "open", { evalDir })).rejects.toThrow(/feedback_id/);
    expect(statusFile(evalDir)).toContain(path.join("feedback", "status.json"));
  });

  it("ignores a corrupt file instead of failing the pool", async () => {
    const evalDir = await tempDir();
    await mkdir(path.join(evalDir, "feedback"), { recursive: true });
    await writeFile(path.join(evalDir, "feedback", "status.json"), "{not json");
    expect((await loadFeedbackStatus(evalDir)).items).toEqual({});
  });
});
