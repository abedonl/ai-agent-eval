import { z } from "zod";

/**
 * Suites and cadence (testing-gaps P1-9).
 *
 * A suite is a named list of scenarios that someone promised to keep green at a stated cadence.
 * The only question this file answers is "which promise is currently broken": overdue, never run,
 * or pointing at a scenario that no longer exists. It deliberately does not schedule anything —
 * a scheduler that silently re-runs suites would hide the fact that nobody looked.
 */

export const SuiteSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1).optional(),
  /** How often this suite is expected to run. 0 means "on demand only, never overdue". */
  cadence_hours: z.number().int().min(0).default(24),
  /** A required suite being overdue fails the plan; optional suites are reported only. */
  required: z.boolean().default(true),
  scenarios: z.array(z.string().min(1)).min(1),
  /**
   * Where the "last ran" timestamp comes from. Defect-injection runs live under `eval/canary/runs`
   * and are deliberately excluded from pass-rate metrics, so a suite made of those scenarios would
   * look permanently overdue while its report is actually fresh. Such a suite declares that its
   * evidence is the canary report instead of run records.
   */
  evidence: z.enum(["runs", "canary_report", "smoke_report"]).default("runs"),
});

export type Suite = z.infer<typeof SuiteSchema>;

export const SuitesConfigSchema = z.object({
  version: z.literal(1),
  suites: z.array(SuiteSchema).default([]),
}).superRefine((config, ctx) => {
  const seen = new Set<string>();
  for (const suite of config.suites) {
    if (seen.has(suite.id)) {
      ctx.addIssue({ code: "custom", path: ["suites"], message: `套件 id 重复：${suite.id}` });
    }
    seen.add(suite.id);
    if (new Set(suite.scenarios).size !== suite.scenarios.length) {
      ctx.addIssue({ code: "custom", path: ["suites"], message: `套件 ${suite.id} 里场景重复` });
    }
  }
});

export type SuitesConfig = z.infer<typeof SuitesConfigSchema>;

export interface SuiteRunRef {
  scenario: string;
  started_at: string;
  product_verdict: string;
  harness_status: string;
  run_id: string;
}

export type SuiteStatus = "fresh" | "overdue" | "never_run" | "on_demand";

export interface SuitePlanRow {
  id: string;
  description: string | null;
  required: boolean;
  cadence_hours: number;
  status: SuiteStatus;
  /** Where the timestamp below came from: run records, or a suite-level report. */
  evidence: "runs" | "canary_report" | "smoke_report";
  /**
   * Hours since the **least recently run** scenario, not the newest one.
   *
   * A suite is one promise covering all its scenarios: running `api-demo-contract` today must not
   * make a suite whose desktop scenarios last ran ten days ago look fresh. Using the newest run
   * let one fresh scenario mask the rest, which is the same class of error as a fake green gate.
   */
  age_hours: number | null;
  /** Newest run across the suite; what "最近一次" means to a reader. */
  last_run_at: string | null;
  /** Oldest run across the suite; the timestamp `age_hours` is measured from. */
  oldest_run_at: string | null;
  /** Scenario that has gone longest without running (the one holding the suite back). */
  stalest_scenario: string | null;
  /** Scenarios older than the cadence, so "overdue" comes with a name instead of a number. */
  stale_scenarios: string[];
  last_verdict: string | null;
  scenarios: Array<{
    scenario: string;
    last_run_at: string | null;
    product_verdict: string | null;
  }>;
  /** Scenario ids in the suite that no scenario file defines. */
  unknown_scenarios: string[];
  /** Scenario ids in the suite that never ran at all. */
  never_run_scenarios: string[];
  /**
   * Scenarios the suite lists but the report behind it never exercised. A report covers what it
   * covers; listing a scenario the run never touched turns "3 of 4 checked" into a green suite.
   */
  uncovered_scenarios: string[];
}

export interface SuitePlan {
  rows: SuitePlanRow[];
  totals: {
    suites: number;
    fresh: number;
    overdue: number;
    never_run: number;
    required_broken: number;
  };
  gaps: string[];
}

const hoursSince = (iso: string, now: number): number | null => {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.round(((now - time) / 3_600_000) * 10) / 10);
};

export function planSuites(input: {
  suites: Suite[];
  /** Scenario ids that actually exist on disk. */
  knownScenarios: string[];
  runs: SuiteRunRef[];
  /** The newest `eval/canary/report.json`, when one exists. */
  canary_report?: { generated_at: string | null; passed: boolean; scenarios?: string[] } | null;
  /**
   * The newest `eval/gate-smoke/report.json`. Smoke runs live under `eval/gate-smoke/runs`, which
   * the run store skips (same reason as canary), so without this a suite made of smoke scenarios
   * is permanently overdue no matter how often the pipeline runs it.
   */
  smoke_report?: { generated_at: string | null; passed: boolean; scenarios?: string[] } | null;
  now?: number;
}): SuitePlan {
  const now = input.now ?? Date.now();
  const known = new Set(input.knownScenarios);
  const latestByScenario = new Map<string, SuiteRunRef>();
  for (const run of input.runs) {
    const current = latestByScenario.get(run.scenario);
    if (!current || (run.started_at ?? "") > (current.started_at ?? "")) latestByScenario.set(run.scenario, run);
  }
  const reportOf = (evidence: Suite["evidence"]): { generated_at: string | null; passed: boolean; scenarios?: string[] } | null => {
    if (evidence === "canary_report") return input.canary_report ?? null;
    if (evidence === "smoke_report") return input.smoke_report ?? null;
    return null;
  };
  const missingReports: string[] = [];

  const rows: SuitePlanRow[] = input.suites.map((suite) => {
    const fromReport = suite.evidence !== "runs";
    const report = reportOf(suite.evidence);
    const reportAt = report?.generated_at ?? null;
    if (fromReport && reportAt === null) missingReports.push(suite.id);
    const scenarios = suite.scenarios.map((scenario) => {
      const run = latestByScenario.get(scenario);
      return {
        scenario,
        last_run_at: fromReport ? null : run?.started_at ?? null,
        product_verdict: fromReport ? null : run?.product_verdict ?? null,
      };
    });
    const lastRun = fromReport
      ? reportAt
      : scenarios
          .map((scenario) => scenario.last_run_at)
          .filter((value): value is string => value !== null)
          .sort()
          .pop() ?? null;
    // The suite is only as fresh as its stalest scenario. `lastRun` above stays as the
    // human-facing "最近一次"; the status runs off the oldest.
    const ranScenarios = scenarios
      .filter((scenario): scenario is { scenario: string; last_run_at: string; product_verdict: string | null } =>
        scenario.last_run_at !== null)
      .sort((left, right) => left.last_run_at.localeCompare(right.last_run_at));
    const oldestRun = fromReport ? reportAt : ranScenarios[0]?.last_run_at ?? null;
    const age = oldestRun === null ? null : hoursSince(oldestRun, now);
    const status: SuiteStatus = suite.cadence_hours === 0
      ? "on_demand"
      : oldestRun === null
        ? "never_run"
        : (age ?? 0) > suite.cadence_hours
          ? "overdue"
          : "fresh";
    const staleScenarios = status === "overdue"
      ? ranScenarios
          .filter((scenario) => (hoursSince(scenario.last_run_at, now) ?? 0) > suite.cadence_hours)
          .map((scenario) => scenario.scenario)
      : [];
    return {
      id: suite.id,
      description: suite.description ?? null,
      required: suite.required,
      cadence_hours: suite.cadence_hours,
      evidence: suite.evidence,
      status,
      age_hours: age,
      last_run_at: lastRun,
      oldest_run_at: oldestRun,
      stalest_scenario: fromReport ? null : staleScenarios[0] ?? null,
      stale_scenarios: staleScenarios,
      // A canary report is one artifact covering the whole suite: it cannot prove that an
      // individual scenario ran, so per-scenario "never ran" would be a false alarm.
      last_verdict: fromReport
        ? report ? (report.passed ? "pass" : "fail") : null
        : scenarios
            .map((scenario) => scenario.product_verdict)
            .find((verdict) => verdict !== null) ?? null,
      scenarios,
      unknown_scenarios: suite.scenarios.filter((scenario) => !known.has(scenario)),
      uncovered_scenarios: fromReport && report?.scenarios
        ? suite.scenarios.filter((scenario) => !report.scenarios!.includes(scenario))
        : [],
      never_run_scenarios: fromReport
        ? []
        : scenarios.filter((scenario) => scenario.last_run_at === null).map((scenario) => scenario.scenario),
    };
  });

  const gaps: string[] = [];
  if (rows.length === 0) gaps.push("没有定义任何套件：在 eval/config/suites.yaml 里写清楚「哪些场景要在多久内跑一次」");
  const overdue = rows.filter((row) => row.status === "overdue");
  if (overdue.length > 0) {
    gaps.push(
      `${overdue.length} 个套件超过约定周期：${overdue
        // A report-backed suite is overdue as a whole, not because one scenario is stale;
        // printing "?" there read like a missing scenario name.
        .map((row) => `${row.id}(${row.stalest_scenario ?? (row.evidence === "runs" ? "?" : "整体")} ${Math.round(row.age_hours ?? 0)}h>${row.cadence_hours}h)`)
        .join(", ")}`,
    );
  }
  const neverRun = rows.filter((row) => row.status === "never_run");
  if (neverRun.length > 0) gaps.push(`${neverRun.length} 个套件从未运行：${neverRun.map((row) => row.id).join(", ")}`);
  if (missingReports.length > 0) {
    gaps.push(`${missingReports.length} 个套件以报告为证据，但没有报告：${missingReports.join(", ")}（先跑 npm run canary / smoke）`);
  }
  const unknown = rows.flatMap((row) => row.unknown_scenarios);
  if (unknown.length > 0) gaps.push(`套件引用了不存在的场景：${[...new Set(unknown)].join(", ")}（改名或删除后套件会静默少测）`);
  const partial = rows.filter((row) => row.status !== "never_run" && row.never_run_scenarios.length > 0 && row.cadence_hours > 0);
  if (partial.length > 0) {
    gaps.push(`${partial.length} 个套件里有场景从未单独运行过：${partial.map((row) => `${row.id}[${row.never_run_scenarios.join("/")}]`).join(", ")}（套件整体"新鲜"不代表每个场景都跑过）`);
  }

  // A required suite with a scenario that never ran is broken even when the rest are fresh: the
  // promise covers every scenario it lists, not the ones that happened to be exercised.
  const uncovered = rows.filter((row) => row.uncovered_scenarios.length > 0);
  if (uncovered.length > 0) {
    gaps.push(
      `${uncovered.length} 个套件的报告没有覆盖它列出的场景：${uncovered
        .map((row) => `${row.id}[${row.uncovered_scenarios.join("/")}]`)
        .join(", ")}（报告只能证明它跑过的那些）`,
    );
  }

  // A required suite with a scenario that never ran is broken even when the rest are fresh: the
  // promise covers every scenario it lists, not the ones that happened to be exercised.
  const requiredBroken = rows.filter(
    (row) => row.required
      && (row.status === "overdue" || row.status === "never_run" || row.never_run_scenarios.length > 0 || row.uncovered_scenarios.length > 0),
  );
  return {
    rows,
    totals: {
      suites: rows.length,
      fresh: rows.filter((row) => row.status === "fresh").length,
      overdue: overdue.length,
      never_run: neverRun.length,
      required_broken: requiredBroken.length,
    },
    gaps,
  };
}
