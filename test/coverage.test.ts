import { describe, expect, it } from "vitest";
import {
  buildCoverageSnapshot,
  buildCoverageTree,
  completeCoverageTree,
  finishCoverageTask,
  noteCoverageBacktrack,
  noteCoverageRetest,
  pickBacktrackScenario,
  startCoverageTask,
  type CoverageInput,
} from "../src/tree/coverage.ts";
import { buildJobArgs, JobArgError } from "../src/admin/job-args.ts";
import type { CapabilityTask, DiscoveryReport } from "../src/discover/types.ts";
import type { Scenario } from "../src/persona/schema.ts";

const scan: DiscoveryReport = {
  app: "demo",
  platform: "web",
  started_at: "2026-01-01T00:00:00.000Z",
  entry_url: "http://127.0.0.1:8501/",
  account: null,
  auth: { attempted: false, ok: false, detail: "none" },
  surfaces: [
    { id: "s1", label: "首页", kind: "page", path: [], url: "http://x/", title: "Home", headings: [], text: "", controls: [], fields: [], buttons: [], columns: [], alerts: [], via: "entry", navigable: false },
    { id: "s2", label: "订单页", kind: "page", path: ["订单"], url: "http://x/orders", title: "Orders", headings: [], text: "", controls: [], fields: [], buttons: [], columns: [], alerts: [], via: "点击订单", navigable: true },
  ],
  skipped: [],
  budget: { max_surfaces: 10, elapsed_ms: 100, exhausted: false },
};

const tasks: CapabilityTask[] = [
  { surface_id: "s1", surface_label: "首页", kind: "happy_path", goal: "打开首页", expect_hint: "" },
  { surface_id: "s2", surface_label: "订单页", kind: "validation", goal: "提交空订单", expect_hint: "" },
];

const scenarios = [
  { id: "demo-s1-happy_path", tags: ["a", "happy_path", "s1"] },
  { id: "demo-s2-validation", tags: ["a", "validation", "s2"] },
] as unknown as Scenario[];

function tree() {
  return buildCoverageTree({ app: "demo", platform: "web", scan, tasks, scenarios } as CoverageInput);
}

describe("functional coverage tree", () => {
  it("builds app -> surface -> task hierarchy with pending status", () => {
    const t = tree();
    expect(t.nodes.filter((n) => n.kind === "app")).toHaveLength(1);
    expect(t.nodes.filter((n) => n.kind === "surface")).toHaveLength(2);
    expect(t.nodes.filter((n) => n.kind === "task")).toHaveLength(2);
    expect(t.totals.pending).toBe(2);
    expect(t.status).toBe("running");
    const task = t.nodes.find((n) => n.id === "task:s1:0")!;
    expect(task.scenario_id).toBe("demo-s1-happy_path");
    expect(task.parent_id).toBe("surface:s1");
  });

  it("moves status through running and pass, and rolls up to parents", () => {
    const t = tree();
    startCoverageTask(t, "demo-s1-happy_path");
    expect(t.nodes.find((n) => n.id === "task:s1:0")!.status).toBe("running");
    expect(t.nodes.find((n) => n.id === "surface:s1")!.status).toBe("running");

    finishCoverageTask(t, "demo-s1-happy_path", {
      outcome: "achieved",
      run_id: "r1",
      run_dir: "discover/demo/runs/01-demo-s1-happy_path",
      snapshot: "discover/demo/runs/01-demo-s1-happy_path/snapshot.json",
      duration_ms: 1200,
      tools: 5,
    });
    expect(t.nodes.find((n) => n.id === "task:s1:0")!.status).toBe("pass");
    expect(t.nodes.find((n) => n.id === "surface:s1")!.status).toBe("pass");
    expect(t.totals.pass).toBe(1);
    expect(t.totals.pending).toBe(1);
  });

  it("separates fail from error and counts a retest", () => {
    const t = tree();
    finishCoverageTask(t, "demo-s1-happy_path", { outcome: "not_achieved" });
    finishCoverageTask(t, "demo-s2-validation", { outcome: "error: boom" });
    expect(t.totals.fail).toBe(1);
    expect(t.totals.error).toBe(1);
    noteCoverageRetest(t, "demo-s1-happy_path");
    expect(t.nodes.find((n) => n.id === "task:s1:0")!.retests).toBe(1);
  });

  it("completes the tree without changing task verdicts", () => {
    const t = tree();
    finishCoverageTask(t, "demo-s1-happy_path", { outcome: "achieved" });
    finishCoverageTask(t, "demo-s2-validation", { outcome: "achieved" });
    completeCoverageTree(t);
    expect(t.status).toBe("done");
    expect(t.totals.pass).toBe(2);
    expect(t.nodes.find((n) => n.id === "app")!.status).toBe("pass");
  });

  it("builds a snapshot with the final page state and evidence", () => {
    const snap = buildCoverageSnapshot({
      scenarioId: "demo-s1-happy_path",
      app: "demo",
      outcome: "achieved",
      page: { url: "http://x/", title: "Home", text: "hello", alerts: [], console_errors: [] },
      expect: [{ type: "web_text", ok: true, detail: "hello" }],
      judge: { achieved: true, reasons: ["ok"] },
      durationMs: 900,
      tools: 3,
    });
    expect(snap.page?.text).toBe("hello");
    expect(snap.expect?.[0]!.ok).toBe(true);
    expect(snap.judge?.achieved).toBe(true);
    expect(snap.duration_ms).toBe(900);
  });
});

describe("branch backtracking", () => {
  const sibling = { id: "demo-s1-validation", tags: ["discover", "validation", "s1"] } as unknown as Scenario;
  const all = [...scenarios, sibling];

  it("picks an unexecuted sibling under the same surface after a failed leaf", () => {
    const executed = new Set(["demo-s1-happy_path"]);
    expect(pickBacktrackScenario(all, executed, "demo-s1-happy_path")?.id).toBe(sibling.id);
    executed.add(sibling.id);
    expect(pickBacktrackScenario(all, executed, "demo-s1-happy_path")).toBeUndefined();
  });

  it("records the backtrack edge on both nodes without changing verdicts", () => {
    const t = buildCoverageTree({
      app: "demo",
      platform: "web",
      scan,
      tasks: [
        ...tasks,
        { surface_id: "s1", surface_label: "首页", kind: "validation", goal: "在首页搜索空关键词", expect_hint: "" },
      ],
      scenarios: all,
    } as CoverageInput);
    finishCoverageTask(t, "demo-s1-happy_path", { outcome: "not_achieved" });
    noteCoverageBacktrack(t, "demo-s1-happy_path", sibling.id);
    const failed = t.nodes.find((node) => node.scenario_id === "demo-s1-happy_path")!;
    const retry = t.nodes.find((node) => node.scenario_id === sibling.id)!;
    expect(failed.status).toBe("fail");
    expect(failed.backtrack_to).toBe(retry.id);
    expect(retry.backtracked_from).toBe(failed.id);
    expect(retry.backtrack_reason).toBe("not_achieved");
    expect(t.totals.fail).toBe(1);
  });

  it("keeps a backtracked snapshot's origin", () => {
    const snap = buildCoverageSnapshot({
      scenarioId: sibling.id,
      app: "demo",
      outcome: "achieved",
      backtrackedFrom: "task:s1:0",
    });
    expect(snap.backtracked_from).toBe("task:s1:0");
  });
});

describe("single-node retest routing", () => {
  it("adds --retest-node to the fulltest command", () => {
    const args = buildJobArgs({
      scenario: { id: "full-suite", app: "*", mode: "full" },
      app: "demo",
      retestNodeId: "task:s1:0",
    });
    expect(args.command).toBe("fulltest");
    expect(args.args).toContain("--retest-node");
    expect(args.args).toContain("task:s1:0");
  });

  it("rejects a malformed node id", () => {
    expect(() => buildJobArgs({
      scenario: { id: "full-suite", app: "*", mode: "full" },
      app: "demo",
      retestNodeId: "../evil",
    })).toThrow(JobArgError);
  });

  it("requires a target for full scenarios", () => {
    expect(() => buildJobArgs({
      scenario: { id: "full-suite", app: "*", mode: "full" },
      retestNodeId: "task:s1:0",
    })).toThrow(/全量测试需要选择测试对象/);
  });
});
