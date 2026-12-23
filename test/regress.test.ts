import { describe, expect, it } from "vitest";
import { compareRegress, sequenceSimilarity, type RegressInput } from "../src/regress/compare.ts";
import type { BaselineRecord } from "../src/baseline/baseline.ts";

const baseline = (over: Partial<BaselineRecord> = {}): BaselineRecord => ({
  key: "hv1", scenario_id: "s1", persona_id: "p", run_id: "base",
  outcome: "achieved", achieved: true, red_node_ids: [],
  finding_states: { SF_a: "fixed", SF_b: "open" }, saved_at: "", ...over,
});

describe("Phase 3 regress consistency", () => {
  it("identical state is consistent", () => {
    const r = compareRegress({
      baseline: baseline(),
      current: { outcome: "achieved", finding_states: { SF_a: "fixed", SF_b: "open" } },
    });
    expect(r.consistent).toBe(true);
    expect(r.outcome_match).toBe(true);
    expect(r.stable_matches.sort()).toEqual(["SF_a", "SF_b"]);
  });

  it("terminal outcome change fails", () => {
    const r = compareRegress({
      baseline: baseline(),
      current: { outcome: "false_success", finding_states: { SF_a: "fixed", SF_b: "open" } },
    });
    expect(r.consistent).toBe(false);
    expect(r.reasons.some((x) => x.includes("outcome"))).toBe(true);
  });

  it("old stable_id state change fails", () => {
    const r = compareRegress({
      baseline: baseline(),
      current: { outcome: "achieved", finding_states: { SF_a: "fixed", SF_b: "not_seen" } },
    });
    expect(r.consistent).toBe(false);
    expect(r.stable_state_changes).toEqual([{ stable_id: "SF_b", baseline: "open", current: "not_seen" }]);
  });

  it("resolved finding disappearing is consistent (fix worked)", () => {
    const r = compareRegress({
      baseline: baseline(),
      current: { outcome: "achieved", finding_states: { SF_b: "open" } },
    });
    expect(r.consistent).toBe(true);
    expect(r.stable_missing).toEqual(["SF_a"]);
    expect(r.reasons.some((x) => x.includes("resolved"))).toBe(true);
  });

  it("new stable_id is reported separately, not a failure", () => {
    const r = compareRegress({
      baseline: baseline(),
      current: { outcome: "achieved", finding_states: { SF_a: "fixed", SF_b: "open", SF_new: "open" } },
    });
    expect(r.consistent).toBe(true);
    expect(r.new_ids).toEqual(["SF_new"]);
  });
});

describe("sequenceSimilarity (auxiliary only)", () => {
  it("identical sequences = 1, disjoint = 0", () => {
    expect(sequenceSimilarity(["a", "b", "c"], ["a", "b", "c"])).toBe(1);
    expect(sequenceSimilarity(["a"], ["b"])).toBe(0);
  });

  it("symmetric and bounded", () => {
    const a = ["read", "click", "type"];
    const b = ["read", "click", "press"];
    expect(sequenceSimilarity(a, b)).toBe(sequenceSimilarity(b, a));
    expect(sequenceSimilarity(a, b)).toBeGreaterThan(0);
    expect(sequenceSimilarity(a, b)).toBeLessThan(1);
  });

  it("feeds action_similarity but never flips consistent", () => {
    const input: RegressInput = {
      baseline: baseline(),
      current: { outcome: "achieved", finding_states: { SF_a: "fixed", SF_b: "open" }, action_sequence: ["x"] },
      baseline_action_sequence: ["y"],
    };
    const r = compareRegress(input);
    expect(r.action_similarity).toBe(0);
    expect(r.consistent).toBe(true); // edit distance is auxiliary
  });
});
