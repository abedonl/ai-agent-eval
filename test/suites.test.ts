import { describe, expect, it } from "vitest";
import { planSuites, SuitesConfigSchema, type Suite, type SuiteRunRef } from "../src/suites/plan.ts";

const suite = (over: Partial<Suite> = {}): Suite => ({
  id: "gate-smoke",
  cadence_hours: 24,
  required: true,
  scenarios: ["s1"],
  evidence: "runs",
  ...over,
});

const run = (scenario: string, startedAt: string, verdict = "pass"): SuiteRunRef => ({
  scenario,
  started_at: startedAt,
  product_verdict: verdict,
  harness_status: "completed",
  run_id: `r-${scenario}`,
});

const NOW = new Date("2026-12-07T12:00:00.000Z").getTime();

describe("config", () => {
  it("rejects duplicate suite ids and duplicate scenarios", () => {
    expect(SuitesConfigSchema.safeParse({ version: 1, suites: [suite(), suite()] }).success).toBe(false);
    expect(SuitesConfigSchema.safeParse({ version: 1, suites: [suite({ scenarios: ["a", "a"] })] }).success).toBe(false);
  });

  it("defaults an empty config", () => {
    expect(SuitesConfigSchema.parse({ version: 1 }).suites).toEqual([]);
  });
});

describe("planSuites", () => {
  it("calls a suite fresh inside its cadence", () => {
    const plan = planSuites({
      suites: [suite()],
      knownScenarios: ["s1"],
      runs: [run("s1", "2026-12-07T06:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.age_hours).toBe(6);
    expect(plan.totals.required_broken).toBe(0);
  });

  it("calls a suite overdue past its cadence", () => {
    const plan = planSuites({
      suites: [suite()],
      knownScenarios: ["s1"],
      runs: [run("s1", "2026-12-05T00:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("overdue");
    expect(plan.gaps.join()).toContain("超过约定周期");
    expect(plan.totals.required_broken).toBe(1);
  });

  it("treats cadence 0 as on demand, never overdue", () => {
    const plan = planSuites({
      suites: [suite({ cadence_hours: 0 })],
      knownScenarios: ["s1"],
      runs: [run("s1", "2020-01-01T00:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("on_demand");
    expect(plan.totals.overdue).toBe(0);
  });

  it("reports a suite that never ran", () => {
    const plan = planSuites({ suites: [suite()], knownScenarios: ["s1"], runs: [], now: NOW });
    expect(plan.rows[0]!.status).toBe("never_run");
    expect(plan.rows[0]!.age_hours).toBeNull();
    expect(plan.gaps.join()).toContain("从未运行");
  });

  it("does not fail on an overdue optional suite", () => {
    const plan = planSuites({
      suites: [suite({ required: false })],
      knownScenarios: ["s1"],
      runs: [run("s1", "2026-01-01T00:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("overdue");
    expect(plan.totals.required_broken).toBe(0);
  });

  it("flags a scenario id that no longer exists", () => {
    const plan = planSuites({
      suites: [suite({ scenarios: ["s1", "deleted-scenario"] })],
      knownScenarios: ["s1"],
      runs: [run("s1", "2026-12-07T06:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.unknown_scenarios).toEqual(["deleted-scenario"]);
    expect(plan.gaps.join()).toContain("不存在的场景");
  });

  it("judges freshness by the stalest scenario, not the newest", () => {
    // A suite is one promise covering every scenario: today's api run must not mask a desktop
    // scenario that last ran six days ago (this is how `gate-smoke` looked "fresh" while three
    // of its four scenarios were 245h old).
    const plan = planSuites({
      suites: [suite({ scenarios: ["s1", "s2"] })],
      knownScenarios: ["s1", "s2"],
      runs: [run("s1", "2026-12-01T00:00:00.000Z"), run("s2", "2026-12-07T09:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.age_hours).toBe(156);
    expect(plan.rows[0]!.status).toBe("overdue");
    expect(plan.rows[0]!.stale_scenarios).toEqual(["s1"]);
    expect(plan.rows[0]!.stalest_scenario).toBe("s1");
    // The human-facing "最近一次" is still the newest run.
    expect(plan.rows[0]!.last_run_at).toBe("2026-12-07T09:00:00.000Z");
    expect(plan.gaps.join()).toContain("s1 156h>24h");
  });

  it("stays fresh only when every scenario is inside the cadence", () => {
    const plan = planSuites({
      suites: [suite({ scenarios: ["s1", "s2"] })],
      knownScenarios: ["s1", "s2"],
      runs: [run("s1", "2026-12-07T08:00:00.000Z"), run("s2", "2026-12-07T09:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.stale_scenarios).toEqual([]);
  });

  it("surfaces scenarios that never ran inside a fresh suite", () => {
    // The suite looks healthy because one scenario ran; that hides a scenario nobody ran.
    const plan = planSuites({
      suites: [suite({ scenarios: ["s1", "s2"] })],
      knownScenarios: ["s1", "s2"],
      runs: [run("s1", "2026-12-07T09:00:00.000Z")],
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.never_run_scenarios).toEqual(["s2"]);
    expect(plan.gaps.join()).toContain("从未单独运行过");
  });

  it("prefers the latest run per scenario, not the first", () => {
    const plan = planSuites({
      suites: [suite()],
      knownScenarios: ["s1"],
      runs: [run("s1", "2026-11-01T00:00:00.000Z", "fail"), run("s1", "2026-12-07T10:00:00.000Z", "pass")],
      now: NOW,
    });
    expect(plan.rows[0]!.last_verdict).toBe("pass");
  });

  it("says the plan is empty instead of looking healthy", () => {
    const plan = planSuites({ suites: [], knownScenarios: [], runs: [], now: NOW });
    expect(plan.gaps[0]).toContain("没有定义任何套件");
  });

  it("keeps a canary suite fresh from its report instead of its (excluded) run records", () => {
    // Canary runs live under eval/canary/runs and never enter the run store, so freshness has to
    // come from the report — otherwise the promise reads as overdue right after a successful run.
    const plan = planSuites({
      suites: [suite({ id: "canary", cadence_hours: 168, evidence: "canary_report" })],
      knownScenarios: ["s1"],
      runs: [],
      canary_report: { generated_at: "2026-12-07T06:00:00.000Z", passed: true },
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.last_verdict).toBe("pass");
    expect(plan.rows[0]!.never_run_scenarios).toEqual([]);
  });

  it("reports a canary suite whose report shows a missed or inconclusive canary", () => {
    const plan = planSuites({
      suites: [suite({ id: "canary", cadence_hours: 168, evidence: "canary_report" })],
      knownScenarios: ["s1"],
      runs: [],
      canary_report: { generated_at: "2026-12-07T06:00:00.000Z", passed: false },
      now: NOW,
    });
    // Freshness answers "did someone run it"; the verdict answers "did it still catch the defect".
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.last_verdict).toBe("fail");
  });

  it("calls a canary suite never run when there is no report, and says what to run", () => {
    const plan = planSuites({
      suites: [suite({ id: "canary", cadence_hours: 168, evidence: "canary_report" })],
      knownScenarios: ["s1"],
      runs: [],
      canary_report: null,
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("never_run");
    expect(plan.gaps.join()).toContain("以报告为证据");
    expect(plan.gaps.join()).toContain("npm run canary");
  });

  it("keeps a smoke suite fresh from the smoke report, which the run store never sees", () => {
    // `eval/gate-smoke/runs` is skipped by the run store (like canary), so reading run records
    // makes a suite that the pipeline just ran look permanently overdue.
    const plan = planSuites({
      suites: [suite({ id: "gate-smoke", evidence: "smoke_report", scenarios: ["s1"] })],
      knownScenarios: ["s1"],
      runs: [],
      smoke_report: { generated_at: "2026-12-07T06:00:00.000Z", passed: true, scenarios: ["s1"] },
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.age_hours).toBe(6);
    expect(plan.rows[0]!.last_verdict).toBe("pass");
    expect(plan.rows[0]!.uncovered_scenarios).toEqual([]);
  });

  it("refuses to let a report cover scenarios it never exercised", () => {
    // Observed for real: `gate-smoke` listed `rag-web-login` but smoke.yaml only ran three
    // desktop/API cases, so the report's timestamp silently stood in for a scenario nobody ran.
    const plan = planSuites({
      suites: [suite({ id: "gate-smoke", evidence: "smoke_report", scenarios: ["s1", "s2"] })],
      knownScenarios: ["s1", "s2"],
      runs: [],
      smoke_report: { generated_at: "2026-12-07T06:00:00.000Z", passed: true, scenarios: ["s1"] },
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("fresh");
    expect(plan.rows[0]!.uncovered_scenarios).toEqual(["s2"]);
    expect(plan.gaps.join()).toContain("报告没有覆盖它列出的场景");
    expect(plan.gaps.join()).toContain("gate-smoke[s2]");
    // A required suite that only covers part of its list is broken.
    expect(plan.totals.required_broken).toBe(1);
  });

  it("still calls a canary suite overdue when the report is older than the cadence", () => {
    const plan = planSuites({
      suites: [suite({ id: "canary", cadence_hours: 168, evidence: "canary_report" })],
      knownScenarios: ["s1"],
      runs: [],
      canary_report: { generated_at: "2026-11-20T00:00:00.000Z", passed: true },
      now: NOW,
    });
    expect(plan.rows[0]!.status).toBe("overdue");
    expect(plan.rows[0]!.age_hours).toBeGreaterThan(400);
  });
});
