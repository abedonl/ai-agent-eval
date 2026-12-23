import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildStateCoverage,
  coerceDiscoveryReport,
  renderStateCoverageMarkdown,
  suggestStateTasks,
  writeStateCoverage,
} from "../src/statecoverage/graph.ts";
import { normalizeTasks } from "../src/discover/plan.ts";
import type { CapabilityTask, DiscoveryReport, Surface } from "../src/discover/types.ts";

function surface(overrides: Partial<Surface> = {}): Surface {
  return {
    id: "home",
    label: "首页",
    kind: "page",
    path: [],
    url: "https://example.com/",
    title: "首页",
    headings: [],
    text: "",
    controls: [],
    fields: [],
    buttons: [],
    columns: [],
    alerts: [],
    via: "entry",
    navigable: true,
    ...overrides,
  };
}

function scan(surfaces: Surface[]): DiscoveryReport {
  return {
    app: "demo",
    platform: "web",
    started_at: "2026-12-07T00:00:00.000Z",
    entry_url: "https://example.com/",
    account: null,
    auth: { attempted: false, ok: false, detail: "" },
    surfaces,
    skipped: [],
    budget: { max_surfaces: 20, elapsed_ms: 10, exhausted: false },
  };
}

describe("state coverage graph", () => {
  it("derives transitions from breadcrumbs and only credits passing runs", () => {
    const input = scan([
      surface({ controls: ["link: 订单"], buttons: ["订单"] }),
      surface({ id: "orders", label: "订单", path: ["订单"], url: "https://example.com/orders", via: "订单", buttons: ["新建订单"] }),
    ]);
    const planned: CapabilityTask[] = [{
      surface_id: "home",
      surface_label: "首页",
      kind: "navigation",
      goal: "在首页点击「订单」进入订单列表",
      expect_hint: "订单列表可见",
    }];
    const bare = buildStateCoverage({ report: input });
    expect(bare.transitions).toHaveLength(1);
    expect(bare.transitions[0]).toMatchObject({ from: "state:home", to: "state:orders", action: "订单", status: "uncovered" });
    expect(bare.coverage.transitions.covered).toBe(0);

    const attempted = buildStateCoverage({ report: input, tasks: planned });
    expect(attempted.transitions[0]?.status).toBe("attempted");
    expect(attempted.coverage.transitions.covered).toBe(0);

    const passed = buildStateCoverage({
      report: input,
      tasks: planned,
      runs: [{ scenario_id: "nav", surface_id: "home", goal: planned[0]!.goal, outcome: "achieved" }],
    });
    expect(passed.transitions[0]?.status).toBe("covered");
    expect(passed.coverage.states.covered).toBe(1);
  });

  it("treats same-route surfaces with different controls as state variants", () => {
    const input = scan([
      surface({ controls: ["link: 购物车"], buttons: ["购物车"] }),
      surface({ id: "cart-empty", label: "空购物车", path: ["购物车"], url: "https://example.com/cart", via: "购物车", buttons: ["加入购物车"], controls: ["button: 加入购物车"] }),
      surface({ id: "cart-full", label: "有商品的购物车", path: ["购物车", "购物车"], url: "https://example.com/cart", via: "加入购物车", buttons: ["加入购物车", "结账"], controls: ["button: 加入购物车", "button: 结账"] }),
    ]);
    const graph = buildStateCoverage({ report: input });
    expect(graph.variants).toHaveLength(1);
    expect(graph.variants[0]?.gained_controls).toContain("结账");
    expect(graph.states.find((state) => state.id === "state:cart-full")?.conditional_controls).toContain("结账");
    expect(graph.transitions.some((edge) => edge.kind === "state_action" && edge.critical)).toBe(true);
    expect(graph.gaps.some((gap) => gap.type === "conditional_control_unseen" && gap.severity === "high")).toBe(true);
    expect(graph.coverage.states.covered).toBe(0);
  });

  it("suggests safe state-transition tasks but leaves destructive flows manual", () => {
    const input = scan([
      surface({ buttons: ["购物车"] }),
      surface({ id: "cart-empty", label: "空购物车", path: ["购物车"], url: "https://example.com/cart", via: "购物车", buttons: ["加入购物车"] }),
      surface({ id: "cart-full", label: "有商品的购物车", path: ["购物车", "购物车"], url: "https://example.com/cart", via: "加入购物车", buttons: ["加入购物车", "结账"], controls: ["button: 结账"] }),
    ]);
    const graph = buildStateCoverage({ report: input });
    const suggestions = suggestStateTasks({ report: input, states: graph.states, transitions: graph.transitions, gaps: graph.gaps });
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0]).toMatchObject({ kind: "state_transition", surface_id: "cart-empty" });
    expect(suggestions[0]?.goal).toContain("加入购物车");
    expect(suggestions.some((task) => task.goal.includes("结账"))).toBe(false);
    expect(graph.gaps.some((gap) => gap.requires_authorization === true)).toBe(true);
  });

  it("keeps state-transition tasks ahead of model suggestions under the same cap", () => {
    const stateTask: CapabilityTask = {
      surface_id: "home",
      surface_label: "首页",
      kind: "state_transition",
      goal: "在首页点击「购物车」进入购物车状态",
      expect_hint: "购物车可见",
    };
    const modelTask: CapabilityTask = {
      surface_id: "home",
      surface_label: "首页",
      kind: "navigation",
      goal: "打开首页，确认标题正常显示",
      expect_hint: "标题可见",
    };
    const home = surface({ buttons: ["购物车"] });
    const normalized = normalizeTasks([home], [modelTask], { extraTasks: [stateTask] });
    expect(normalized[0]?.kind).toBe("state_transition");
    expect(normalizeTasks([home], [stateTask], { extraTasks: [stateTask] })).toHaveLength(1);
  });

  it("accepts legacy scans that used pages instead of surfaces", () => {
    const legacy = coerceDiscoveryReport({
      app: "old",
      platform: "web",
      pages: [{ id: "home", label: "首页", path: [], url: "https://example.com/" }],
    });
    expect(legacy.surfaces[0]?.controls).toEqual([]);
    expect(buildStateCoverage({ report: legacy }).states).toHaveLength(1);
  });

  it("writes JSON and Markdown artifacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pi-state-coverage-"));
    try {
      const graph = buildStateCoverage({ report: scan([surface()]) });
      const files = await writeStateCoverage(dir, graph);
      const json = JSON.parse(await readFile(files.json, "utf8")) as typeof graph;
      const md = await readFile(files.md, "utf8");
      expect(json.app).toBe("demo");
      expect(md).toContain("状态 / 路径覆盖");
      expect(renderStateCoverageMarkdown(graph)).toContain("状态变体");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
