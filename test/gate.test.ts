import { describe, expect, it } from "vitest";
import { checkRedGate } from "../src/ci/gate.ts";

describe("Phase 3 red-node CI gate", () => {
  it("passes with identical red-node sets", () => {
    const r = checkRedGate({ baseline_red_ids: ["n1", "n2"], current_red_ids: ["n1", "n2"] });
    expect(r.passed).toBe(true);
    expect(r.retained.sort()).toEqual(["n1", "n2"]);
    expect(r.added).toEqual([]);
  });

  it("fails when a new red node appears", () => {
    const r = checkRedGate({ baseline_red_ids: ["n1"], current_red_ids: ["n1", "n3"] });
    expect(r.passed).toBe(false);
    expect(r.added).toEqual(["n3"]);
    expect(r.reasons.some((x) => x.includes("new red"))).toBe(true);
  });

  it("passes when red nodes are resolved (fix)", () => {
    const r = checkRedGate({ baseline_red_ids: ["n1", "n2"], current_red_ids: ["n1"] });
    expect(r.passed).toBe(true);
    expect(r.removed).toEqual(["n2"]);
  });

  it("passes clean baseline to clean current", () => {
    const r = checkRedGate({ baseline_red_ids: [], current_red_ids: [] });
    expect(r.passed).toBe(true);
  });

  it("reports stable_id churn alongside added nodes", () => {
    const r = checkRedGate({
      baseline_red_ids: ["n1"],
      current_red_ids: ["n1", "n2"],
      baseline_stable_ids: ["SF_old"],
      current_stable_ids: ["SF_new"],
    });
    expect(r.passed).toBe(false);
    expect(r.stable_id_changes).toContain("SF_old");
  });

  it("pure stable_id churn without new red node is reported but passes", () => {
    const r = checkRedGate({
      baseline_red_ids: ["n1"],
      current_red_ids: ["n1"],
      baseline_stable_ids: ["SF_old"],
      current_stable_ids: ["SF_new"],
    });
    expect(r.passed).toBe(true);
    expect(r.stable_id_changes).toEqual([]); // churn check gated on an added red node
  });
});
