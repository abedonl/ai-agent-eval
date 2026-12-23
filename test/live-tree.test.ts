import { afterAll, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { EVAL_DIR } from "../src/admin/data.ts";
import { getLiveBehavior } from "../src/tree/live.ts";
import { behaviorLayout, BH_COL_W, BH_TEXT_W, BH_TITLE_FS } from "../src/admin/public/behavior-flow.js";
import { clipText, textWidth } from "../src/admin/public/text-fit.js";

const app = `live-tree-test-${Date.now()}`;
const root = path.join(EVAL_DIR, "runs", app);
const runDir = path.join(root, "sample-run");

const baseLines = [
  { type: "observe", run_id: `${app}-scenario-p-test-1790000000000`, payload: { step: 0, url: "https://example.com/", title: "示例站点" } },
  { type: "note", payload: { text: "先观察页面，再点击导航。" } },
  { type: "intent", payload: { tool: "web_click", args: { ref: "e2" }, target: { role: "link", name: "番剧" } } },
  { type: "receipt", payload: { tool: "web_click", is_error: false, duration_ms: 980 } },
  { type: "intent", payload: { tool: "web_type", args: { ref: "e3", text: "hi" }, target: { role: "textbox", name: "搜索" } } },
  { type: "receipt", payload: { tool: "web_type", is_error: true, duration_ms: 4000, error: "mask intercepts pointer events" } },
];

/** A second run of the same app that takes a different first step. */
const branchLines = [
  { type: "observe", run_id: `${app}-scenario-p-test-1790000000001`, payload: { step: 0, url: "https://example.com/", title: "示例站点" } },
  { type: "intent", payload: { tool: "web_click", args: { ref: "e9" }, target: { role: "link", name: "直播" } } },
  { type: "receipt", payload: { tool: "web_click", is_error: false, duration_ms: 420 } },
];

const writeTrace = async (dir: string, lines: unknown[]) => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "trace.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
};

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("live behaviour tree", () => {
  it("builds an action chain from a trace that has no run.json yet", async () => {
    await writeTrace(runDir, baseLines);
    const live = await getLiveBehavior(app);
    expect(live.status).toBe("running");
    expect(live.events).toBe(baseLines.length);
    expect(live.nodes.some((node) => node.kind === "act" && node.label.includes("番剧"))).toBe(true);
    const failedTool = live.nodes.find((node) => node.kind === "act" && node.status === "warn");
    expect(failedTool?.detail).toContain("mask intercepts");
    expect(live.nodes.at(-1)?.kind).toBe("running");
  });

  it("folds agent notes into the step they announce instead of adding leaf branches", async () => {
    const live = await getLiveBehavior(app);
    // Notes used to be sibling leaves, which doubled the height of every chain and
    // buried the real branches under annotation noise.
    expect(live.nodes.some((node) => node.kind === "note")).toBe(false);
    const click = live.nodes.find((node) => node.label.includes("番剧"));
    expect(click?.detail).toContain("先观察页面");
  });

  it("keeps harness errors out of product-failure attribution", async () => {
    const outcome = {
      type: "outcome",
      payload: {
        outcome: "error",
        product_verdict: "fail",
        agent_claim: "none",
        harness_status: "error",
        judge: null,
      },
    };
    await writeTrace(runDir, [...baseLines, outcome]);
    const live = await getLiveBehavior(app);
    expect(live.verdict?.attribution).toBe("harness");
    expect(live.nodes.some((node) => node.kind === "outcome" && node.status === "warn")).toBe(true);
  });

  it("merges several runs into one tree that branches out of the root", async () => {
    await writeTrace(path.join(root, "branch-run"), branchLines);
    const live = await getLiveBehavior(app);
    expect(live.merged_runs).toBeGreaterThanOrEqual(2);
    const rootNode = live.nodes.find((node) => node.kind === "root" && !node.parent_id);
    expect(rootNode).toBeTruthy();
    const branches = live.nodes.filter((node) => node.parent_id === rootNode!.id);
    // The whole point: the root fans out instead of leaving a single chain.
    expect(branches.length).toBeGreaterThanOrEqual(2);
    expect(branches.map((node) => node.label)).toEqual(expect.arrayContaining([expect.stringContaining("番剧"), expect.stringContaining("直播")]));
    // Nodes that only exist in another run are marked, so the reader can tell them apart.
    expect(live.nodes.some((node) => node.current === false)).toBe(true);
    // A shared node counts every run that walked through it.
    const shared = live.nodes.find((node) => (node.runs ?? 1) > 1);
    expect(shared).toBeTruthy();
  });

  it("ignores an out-of-tree run path", async () => {
    const live = await getLiveBehavior(app, "../../etc");
    expect(live.run_dir).not.toContain("etc");
  });

  it("places a chained action path in increasing columns", () => {
    const nodes = Array.from({ length: 6 }, (_, index) => ({
      id: `n${index + 1}`,
      parent_id: index === 0 ? null : `n${index}`,
      label: `step ${index + 1}`,
    }));
    const { placed, width } = behaviorLayout(nodes);
    expect(placed.map((item) => item.x)).toEqual(nodes.map((_, index) => index * BH_COL_W));
    expect(placed.every((item) => item.y === placed[0]!.y)).toBe(true);
    expect(width).toBeGreaterThan(5 * BH_COL_W);
  });

  it("never puts two nodes of the same depth on the same row", () => {
    const nodes = [
      { id: "root", parent_id: null },
      { id: "a", parent_id: "root" },
      { id: "b", parent_id: "root" },
      { id: "c", parent_id: "a" },
      { id: "d", parent_id: "b" },
      { id: "e", parent_id: "a" },
      { id: "f", parent_id: "b" },
    ];
    const { placed } = behaviorLayout(nodes);
    const depth = new Map<string, number>();
    for (const node of nodes) {
      depth.set(node.id, node.parent_id ? (depth.get(node.parent_id) ?? 0) + 1 : 0);
    }
    const seen = new Set<string>();
    for (const item of placed) {
      const key = `${depth.get(item.node.id)}:${Math.round(item.y)}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it("clips node text to the pixel budget of the box", () => {
    // Counting characters is not enough: a CJK glyph is about twice as wide.
    const long = "打开 https://www.bilibili.com/anime/ 番剧列表页面";
    expect(textWidth(long, BH_TITLE_FS)).toBeGreaterThan(BH_TEXT_W);
    const clipped = clipText(long, BH_TEXT_W, BH_TITLE_FS);
    expect(textWidth(clipped, BH_TITLE_FS)).toBeLessThanOrEqual(BH_TEXT_W);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipText("短", BH_TEXT_W, BH_TITLE_FS)).toBe("短");
  });

  it("renders the object-page panel as a numbered SVG flowchart", async () => {
    const script = await readFile(path.join(process.cwd(), "src/admin/public/app.js"), "utf8");
    expect(script).toMatch(/from "\.\/behavior-flow\.js(?:\?v=\d+)?"/);
    expect(script).toContain('marker id="bh-arrow"');
    expect(script).toContain('data-action="behavior-node"');
    expect(script).toContain('class="bh-code"');
    expect(script).toContain("function applyBehaviorZoom");
  });
});
