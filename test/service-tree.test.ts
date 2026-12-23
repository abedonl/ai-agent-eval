import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  compactObserve,
  renderServiceHtml,
  type MergedTree,
  type MergedTreeNode,
  type NodeKind,
  type NodeStatus,
} from "../src/tree/tree.ts";
import { buildServiceTree, listServices } from "../src/tree/service.ts";

function node(
  id: string,
  parent_id: string | null,
  kind: NodeKind,
  label: string,
  status: NodeStatus = "ok",
): MergedTreeNode {
  return {
    id,
    parent_id,
    kind,
    label,
    status,
    occurrences: [{ run_id: "run-1", arm: "fast", status, ts_mono: 0 }],
    ok_count: status === "ok" ? 1 : 0,
    warn_count: status === "warn" ? 1 : 0,
    fail_count: status === "fail" ? 1 : 0,
    drops: 0,
  };
}

function merged(nodes: MergedTreeNode[]): MergedTree {
  return {
    nodes,
    run_count: 3,
    red_nodes: nodes.filter((item) => item.status === "fail").length,
    scenario_id: "scenario-a",
    goal: "创建一条订单",
    persona_id: "p-1",
  };
}

let dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

describe("compactObserve", () => {
  it("drops healthy screen reads and re-parents their children", () => {
    const { merged: compacted, hidden } = compactObserve(
      merged([
        node("root", null, "root", "start"),
        node("r1", "root", "observe", "computer_read"),
        node("a1", "r1", "act", "点击「提交订单」"),
        node("o1", "a1", "outcome", "结果: achieved"),
      ]),
    );
    expect(hidden).toBe(1);
    expect(compacted.nodes.map((item) => item.id)).toEqual(["root", "a1", "o1"]);
    expect(compacted.nodes.find((item) => item.id === "a1")?.parent_id).toBe("root");
  });

  it("keeps failing screen reads, because they are evidence", () => {
    const { merged: compacted, hidden } = compactObserve(
      merged([
        node("root", null, "root", "start"),
        node("r1", "root", "observe", "computer_read", "fail"),
        node("a1", "r1", "act", "点击「提交订单」"),
      ]),
    );
    expect(hidden).toBe(0);
    expect(compacted.nodes).toHaveLength(3);
  });

  it("leaves waits alone", () => {
    const { hidden } = compactObserve(
      merged([node("root", null, "root", "start"), node("w1", "root", "observe", "等待 2000 ms")]),
    );
    expect(hidden).toBe(0);
  });
});

describe("renderServiceHtml", () => {
  it("writes one section per scenario with a table of contents", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "service-tree-"));
    dirs.push(dir);
    const out = path.join(dir, "service-demo.html");
    const result = await renderServiceHtml(
      {
        app: "demo",
        platform: "web",
        runs: 5,
        generated_at: "2026-11-27 10:00:00",
        sections: [
          { scenario_id: "scenario-a", goal: "创建订单", merged: merged([node("root", null, "root", "start")]) },
          {
            scenario_id: "scenario-b",
            goal: "重复提交",
            merged: merged([
              node("root", null, "root", "start"),
              node("f1", "root", "outcome", "结果: false_success", "fail"),
            ]),
          },
        ],
      },
      out,
    );
    const html = await readFile(out, "utf8");
    expect(result.redNodes).toBe(1);
    expect(html).toContain("demo · 服务行为树");
    expect(html).toContain('class="toc-item has-red"');
    expect(html.match(/class="scene"/g)).toHaveLength(2);
    expect(html).toContain("红色节点");
    // Flowchart rendering: numbered boxes, orthogonal elbows and arrowheads.
    expect(html).toContain('class="flow-code"');
    expect(html).toMatch(/<path d="M[\d.]+,[\d.]+ L[\d.]+,[\d.]+ L[\d.]+,[\d.]+/);
    expect(html).toContain("flow-arrow-");
    // The failing scenario is listed first, so problems are seen before green paths.
    expect(html.indexOf("scenario-b")).toBeLessThan(html.indexOf("scenario-a"));
  });
});

describe("service registry", () => {
  it("lists the tested services with their tree files", async () => {
    const services = await listServices();
    expect(services.length).toBeGreaterThan(0);
    for (const service of services) {
      expect(service.app).toBeTruthy();
      expect(service.runs).toBeGreaterThan(0);
      expect(service.tree === null || service.tree.endsWith(".html")).toBe(true);
    }
  });

  it("rejects a service that has never run", async () => {
    await expect(buildServiceTree("no-such-app")).rejects.toThrow(/没有 no-such-app 的运行记录/);
  });
});
