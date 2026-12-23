import { describe, expect, it } from "vitest";
import { compareArms, compareScenario, type DifferentialRun } from "../src/differential/compare.ts";

const run = (over: Partial<DifferentialRun> = {}): DifferentialRun => ({
  run_id: "r1",
  scenario: "s1",
  arm: "agent/human/physical",
  persona: "p1",
  seed: 1,
  product_verdict: "pass",
  harness_status: "completed",
  started_at: "2026-12-07T00:00:00.000Z",
  ...over,
});

describe("compareScenario", () => {
  it("labels all-pass as stable_pass", () => {
    const result = compareScenario("s1", [run(), run({ run_id: "r2", arm: "steps/human/physical" })]);
    expect(result.label).toBe("stable_pass");
    expect(result.independent_conditions).toBe(2);
  });

  it("calls all-fail across independent conditions a product failure", () => {
    const result = compareScenario("s1", [
      run({ product_verdict: "fail" }),
      run({ run_id: "r2", arm: "steps/human/physical", product_verdict: "fail" }),
    ]);
    expect(result.label).toBe("product_failure");
    expect(result.reason).toContain("可复现");
  });

  it("refuses to call a single failing observation a product failure", () => {
    // The most common credibility loss: one agent run goes wrong and a bug is filed.
    const result = compareScenario("s1", [run({ product_verdict: "fail" })]);
    expect(result.label).toBe("needs_repeat");
    expect(result.reason).toContain("无法排除 agent");
  });

  it("counts repeats of the same condition as one observation", () => {
    const result = compareScenario("s1", [
      run({ run_id: "r1", product_verdict: "fail" }),
      run({ run_id: "r2", product_verdict: "fail" }),
      run({ run_id: "r3", product_verdict: "fail" }),
    ]);
    expect(result.independent_conditions).toBe(1);
    expect(result.label).toBe("needs_repeat");
  });

  it("labels mixed results as agent_dependent", () => {
    const result = compareScenario("s1", [
      run({ product_verdict: "pass" }),
      run({ run_id: "r2", arm: "steps/human/physical", product_verdict: "fail" }),
    ]);
    expect(result.label).toBe("agent_dependent");
    expect(result.reason).toContain("不应直接记为产品缺陷");
  });

  it("labels all-unknown as unmeasured, not as passing", () => {
    const result = compareScenario("s1", [
      run({ product_verdict: "unknown" }),
      run({ run_id: "r2", harness_status: "error", product_verdict: "fail" }),
    ]);
    expect(result.label).toBe("unmeasured");
    expect(result.independent_conditions).toBe(0);
  });

  it("summarises each arm", () => {
    const result = compareScenario("s1", [
      run({ arm: "a", product_verdict: "pass" }),
      run({ run_id: "r2", arm: "a", product_verdict: "fail" }),
      run({ run_id: "r3", arm: "b", product_verdict: "pass" }),
    ]);
    expect(result.arms.map((arm) => [arm.arm, arm.verdict])).toEqual([["a", "mixed"], ["b", "pass"]]);
  });

  it("treats a different seed as an independent condition", () => {
    const result = compareScenario("s1", [
      run({ product_verdict: "fail", seed: 1 }),
      run({ run_id: "r2", product_verdict: "fail", seed: 2 }),
    ]);
    expect(result.independent_conditions).toBe(2);
    expect(result.label).toBe("product_failure");
  });

  it("treats a missing seed as its own condition value", () => {
    const result = compareScenario("s1", [
      run({ seed: null }),
      run({ run_id: "r2", seed: null, persona: "p2" }),
    ]);
    expect(result.independent_conditions).toBe(2);
  });
});

describe("compareArms", () => {
  it("sorts scenarios and totals labels", () => {
    const report = compareArms([
      run({ scenario: "b", product_verdict: "fail" }),
      run({ run_id: "r2", scenario: "b", arm: "steps", product_verdict: "fail" }),
      run({ run_id: "r3", scenario: "a" }),
    ]);
    expect(report.scenarios.map((row) => row.scenario)).toEqual(["a", "b"]);
    expect(report.totals.product_failure).toBe(1);
    expect(report.totals.stable_pass).toBe(1);
    expect(report.notes.join()).toContain("可以按产品缺陷处理");
  });

  it("explains why each label matters", () => {
    const report = compareArms([
      run({ scenario: "a" }),
      run({ run_id: "r2", scenario: "a", arm: "steps", product_verdict: "fail" }),
      run({ run_id: "r3", scenario: "c", product_verdict: "unknown" }),
      run({ run_id: "r4", scenario: "d", product_verdict: "fail" }),
    ]);
    expect(report.totals.agent_dependent).toBe(1);
    expect(report.totals.unmeasured).toBe(1);
    expect(report.totals.needs_repeat).toBe(1);
    expect(report.notes.join()).toContain("通过率");
  });
});
