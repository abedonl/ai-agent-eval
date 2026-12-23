import { describe, expect, it } from "vitest";
import { buildRequirementCoverage, verdictOf, type RunRef, type ScenarioRef } from "../src/reqs/coverage.ts";
import { RequirementIdSchema, RequirementsConfigSchema } from "../src/reqs/schema.ts";

const req = (id: string, priority: "P0" | "P1" | "P2" = "P1", owner?: string) => ({
  id,
  title: `title ${id}`,
  priority,
  ...(owner ? { owner } : {}),
});

const scenario = (id: string, requirements: string[]): ScenarioRef => ({
  id,
  app: "demo-desktop",
  mode: "explore",
  requirements,
});

const run = (scenarioId: string, startedAt: string, product = "pass", harness = "ok"): RunRef => ({
  run_id: `runs/demo/${scenarioId}-${startedAt}`,
  scenario: scenarioId,
  product_verdict: product,
  harness_status: harness,
  started_at: startedAt,
});

describe("requirement id", () => {
  it("accepts REQ- prefixed ids and rejects bare names", () => {
    expect(RequirementIdSchema.safeParse("REQ-001").success).toBe(true);
    expect(RequirementIdSchema.safeParse("REQ-checkout.idempotent").success).toBe(true);
    expect(RequirementIdSchema.safeParse("checkout").success).toBe(false);
    expect(RequirementIdSchema.safeParse("REQ-").success).toBe(false);
  });

  it("rejects a duplicated register entry", () => {
    const parsed = RequirementsConfigSchema.safeParse({
      version: 1,
      requirements: [req("REQ-001"), req("REQ-001")],
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]!.message).toContain("需求 id 重复");
  });

  it("defaults an empty register", () => {
    const parsed = RequirementsConfigSchema.parse({ version: 1 });
    expect(parsed.requirements).toEqual([]);
  });
});

describe("requirement coverage", () => {
  it("marks a requirement with no scenario as a gap, even when every run passes", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", [])],
      runs: [run("s1", "2026-12-01T00:00:00Z")],
    });
    expect(coverage.requirements[0]!.status).toBe("no_scenario");
    expect(coverage.gaps.join()).toContain("REQ-001(P1)");
  });

  it("distinguishes never_run from no_scenario", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001"), req("REQ-002")],
      scenarios: [scenario("s1", ["REQ-001"])],
      runs: [],
    });
    expect(coverage.requirements[0]!.status).toBe("never_run");
    expect(coverage.requirements[1]!.status).toBe("no_scenario");
    expect(coverage.totals.never_run).toBe(1);
    expect(coverage.totals.no_scenario).toBe(1);
  });

  it("uses the latest run per scenario", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"])],
      runs: [
        run("s1", "2026-12-01T00:00:00Z", "pass"),
        run("s1", "2026-12-03T00:00:00Z", "fail"),
        run("s1", "2026-12-02T00:00:00Z", "pass"),
      ],
    });
    expect(coverage.requirements[0]!.status).toBe("covered_fail");
    expect(coverage.requirements[0]!.scenarios[0]!.last!.started_at).toBe("2026-12-03T00:00:00Z");
  });

  it("reports the weakest scenario, not the best one", () => {
    // The point of the matrix: one passing scenario must not hide a failing sibling.
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", ["REQ-001"])],
      runs: [run("s1", "2026-12-01T00:00:00Z", "pass"), run("s2", "2026-12-01T00:00:00Z", "fail")],
    });
    expect(coverage.requirements[0]!.status).toBe("covered_fail");
    expect(coverage.requirements[0]!.scenarios).toHaveLength(2);
  });

  it("treats harness error and unknown verdict as covered_unknown, not pass", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001"), req("REQ-002"), req("REQ-003")],
      scenarios: [
        scenario("s1", ["REQ-001"]),
        scenario("s2", ["REQ-002"]),
        scenario("s3", ["REQ-003"]),
      ],
      runs: [
        run("s1", "2026-12-01T00:00:00Z", "fail", "error"),
        run("s2", "2026-12-01T00:00:00Z", "unknown", "ok"),
        run("s3", "2026-12-01T00:00:00Z", "pass", "degraded"),
      ],
    });
    expect(coverage.requirements[0]!.status).toBe("covered_unknown");
    expect(coverage.requirements[1]!.status).toBe("covered_unknown");
    // A degraded harness with a real pass is still a pass: degraded says "we skipped a step",
    // not "we could not judge".
    expect(coverage.requirements[2]!.status).toBe("covered_pass");
  });

  it("the unknown branch outranks pass but loses to fail", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", ["REQ-001"]), scenario("s3", ["REQ-001"])],
      runs: [
        run("s1", "2026-12-01T00:00:00Z", "pass"),
        run("s2", "2026-12-01T00:00:00Z", "unknown", "error"),
        run("s3", "2026-12-01T00:00:00Z", "fail"),
      ],
    });
    expect(coverage.requirements[0]!.status).toBe("covered_fail");
  });

  it("lists scenarios that reference an unregistered requirement", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", ["REQ-999"])],
      runs: [],
    });
    expect(coverage.unregistered).toEqual(["REQ-999"]);
    expect(coverage.gaps.join()).toContain("REQ-999");
  });

  it("counts untagged scenarios so a mostly-unmapped suite is not read as full coverage", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", []), scenario("s3", [])],
      runs: [run("s1", "2026-12-01T00:00:00Z")],
    });
    expect(coverage.totals.scenarios_without_requirement).toBe(2);
    expect(coverage.untagged_scenarios).toEqual(["s2", "s3"]);
    expect(coverage.gaps.join()).toContain("2/3 个场景没有挂需求 id");
  });

  it("says the register is empty instead of reporting a clean matrix", () => {
    const coverage = buildRequirementCoverage({
      requirements: [],
      scenarios: [scenario("s1", [])],
      runs: [],
    });
    expect(coverage.totals.requirements).toBe(0);
    expect(coverage.gaps[0]).toContain("需求清单为空");
  });

  it("keeps owner and priority on the row", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001", "P0", "程雅")],
      scenarios: [scenario("s1", ["REQ-001"])],
      runs: [run("s1", "2026-12-01T00:00:00Z")],
    });
    expect(coverage.requirements[0]).toMatchObject({ priority: "P0", owner: "程雅", status: "covered_pass" });
  });

  it("carries the last run verdict into each scenario row", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", ["REQ-001"])],
      runs: [run("s1", "2026-12-01T00:00:00Z", "pass")],
    });
    const rows = coverage.requirements[0]!.scenarios;
    expect(rows[0]!.last).toMatchObject({ product_verdict: "pass" });
    expect(rows[1]!.last).toBeNull();
  });

  it("does not call a half-run requirement passing", () => {
    // One passing scenario plus one that never ran is the classic fake green: the matrix has to
    // say the evidence is incomplete.
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", ["REQ-001"])],
      runs: [run("s1", "2026-12-01T00:00:00Z", "pass")],
    });
    expect(coverage.requirements[0]!.status).toBe("partially_run");
    expect(coverage.totals.partial).toBe(1);
    expect(coverage.totals.covered).toBe(0);
    expect(coverage.gaps.join()).toContain("只跑过部分场景");
  });

  it("keeps never_run when nothing at all has run", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001")],
      scenarios: [scenario("s1", ["REQ-001"]), scenario("s2", ["REQ-001"])],
      runs: [],
    });
    expect(coverage.requirements[0]!.status).toBe("never_run");
  });

  it("ranks a missing scenario as worse than a pass", () => {
    const coverage = buildRequirementCoverage({
      requirements: [req("REQ-001"), req("REQ-002")],
      scenarios: [scenario("s1", ["REQ-001"])],
      runs: [run("s1", "2026-12-01T00:00:00Z", "pass")],
    });
    expect(coverage.requirements[0]!.status).toBe("covered_pass");
    expect(coverage.requirements[1]!.status).toBe("no_scenario");
    expect(coverage.totals.covered).toBe(1);
    expect(coverage.totals.no_scenario).toBe(1);
  });
});

describe("legacy run fallback", () => {
  it("maps the legacy outcome so old runs are not all 'unknown'", () => {
    // A pre-three-verdict run that the console already shows as 达成.
    expect(verdictOf({ outcome: "achieved" })).toEqual({ product_verdict: "pass", harness_status: "completed" });
    expect(verdictOf({ outcome: "false_success" })).toEqual({ product_verdict: "fail", harness_status: "completed" });
    expect(verdictOf({ outcome: "not_achieved" })).toEqual({ product_verdict: "fail", harness_status: "completed" });
    // A legacy abandoned with no budget record means "goal not reached", not "harness stopped".
    expect(verdictOf({ outcome: "abandoned" })).toEqual({ product_verdict: "fail", harness_status: "completed" });
    // A recorded budget stop is a harness fact, not a product verdict.
    expect(verdictOf({ outcome: "abandoned", budget_exceeded: "max_steps" })).toEqual({
      product_verdict: "unknown",
      harness_status: "abandoned",
    });
    expect(verdictOf({ outcome: "error" })).toEqual({ product_verdict: "unknown", harness_status: "error" });
  });

  it("prefers the three-way fields when they exist", () => {
    expect(verdictOf({ outcome: "achieved", product_verdict: "fail", harness_status: "completed" })).toEqual({
      product_verdict: "fail",
      harness_status: "completed",
    });
    expect(verdictOf({})).toEqual({ product_verdict: "unknown", harness_status: "unknown" });
  });
});
