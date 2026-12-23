import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { baselineDir, isPassing, latestPassing, listBaselines, saveBaseline } from "../src/baseline/baseline.ts";
import type { MergedTree } from "../src/tree/tree.ts";

describe("Phase 3 baseline store", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), "pi-baseline-")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  const freshRoot = () => mkdtemp(path.join(os.tmpdir(), "pi-baseline-case-"));

  const merged = (redIds: string[]): MergedTree => ({
    nodes: redIds.map((id) => ({
      id, parent_id: null, kind: "signal" as const, label: id, status: "fail" as const,
      occurrences: [], ok_count: 0, warn_count: 0, fail_count: 1, drops: 0,
    })),
    run_count: 1, red_nodes: redIds.length, scenario_id: "s", goal: "", persona_id: "p",
  });

  const base = (over: Partial<Parameters<typeof saveBaseline>[1]> = {}) => ({
    key: "hv1", scenario_id: "s", persona_id: "p", run_id: "r1", outcome: "achieved",
    merged: merged([]), finding_states: {}, ...over,
  });

  it("isPassing requires achieved and zero red nodes", () => {
    const passing = { key: "k", scenario_id: "s", persona_id: "p", run_id: "r", outcome: "achieved", achieved: true, red_node_ids: [], finding_states: {}, saved_at: "" };
    expect(isPassing(passing)).toBe(true);
    expect(isPassing({ ...passing, red_node_ids: ["n1"] })).toBe(false);
    expect(isPassing({ ...passing, achieved: false })).toBe(false);
  });

  it("appends reruns instead of overwriting history", async () => {
    const r = await freshRoot();
    await saveBaseline(r, base({ run_id: "r1" }));
    await saveBaseline(r, base({ run_id: "r2", outcome: "false_success", merged: merged(["n1"]) }));
    const records = await listBaselines(r, "hv1");
    await rm(r, { recursive: true, force: true });
    expect(records.length).toBe(2);
    expect(records.map((r) => r.run_id)).toEqual(["r1", "r2"]);
  });

  it("partitions by harness_version key", async () => {
    const r = await freshRoot();
    await saveBaseline(r, base({ key: "hv1", run_id: "a" }));
    await saveBaseline(r, base({ key: "hv2", run_id: "b" }));
    expect((await listBaselines(r, "hv1")).map((x) => x.run_id)).toEqual(["a"]);
    expect((await listBaselines(r, "hv2")).map((x) => x.run_id)).toEqual(["b"]);
    await rm(r, { recursive: true, force: true });
  });

  it("latestPassing picks the most recent achieved + red-free record", async () => {
    const root2 = await mkdtemp(path.join(os.tmpdir(), "pi-baseline2-"));
    await saveBaseline(root2, base({ run_id: "pass-1" }));
    await saveBaseline(root2, base({ run_id: "fail", outcome: "false_success", merged: merged(["n1"]) }));
    await saveBaseline(root2, base({ run_id: "pass-2" }));
    const latest = await latestPassing(root2, "hv1");
    expect(latest?.run_id).toBe("pass-2");
    await rm(root2, { recursive: true, force: true });
  });

  it("missing key returns undefined rather than throwing", async () => {
    expect(await latestPassing(root, "no-such-key")).toBeUndefined();
    expect(await listBaselines(root, "no-such-key")).toEqual([]);
    expect(baselineDir(root).endsWith(path.join("eval", "baselines"))).toBe(true);
  });

  it("latestPassing stays inside the scenario it is asked about", async () => {
    const r = await freshRoot();
    await saveBaseline(r, base({ scenario_id: "s", run_id: "s-pass" }));
    // Same harness_version, different scenario, saved later: the older API would hand this back.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveBaseline(r, base({ scenario_id: "other", persona_id: "q", run_id: "other-pass" }));
    expect((await latestPassing(r, "hv1", { scenario_id: "s" }))?.run_id).toBe("s-pass");
    expect((await latestPassing(r, "hv1"))?.run_id).toBe("other-pass");
    expect(await latestPassing(r, "hv1", { scenario_id: "missing" })).toBeUndefined();
    await rm(r, { recursive: true, force: true });
  });
});
