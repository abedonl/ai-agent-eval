/**
 * Differential / metamorphic verdicts (testing-gaps P1-5, the "difference" half).
 *
 * One run tells you a scenario ended in `fail`. It does not tell you whether the product is broken
 * or the agent chose a bad path — and those two need opposite responses (file a bug vs fix the
 * prompt/persona). The differential view answers that by comparing the *same scenario* across arms,
 * personas and seeds:
 *
 *   - every arm fails (and there are at least two independent observations) → the product fails;
 *     the agent cannot be blamed for a path it was not the only one to take.
 *   - some arms pass, some fail → the product can do it, so the failure is agent-dependent or
 *     flaky, not a deterministic product defect.
 *   - one failing observation and nothing else → neither conclusion is available. Saying "product
 *     bug" here is the most common way an evaluation suite loses credibility.
 */

export interface DifferentialRun {
  run_id: string;
  scenario: string;
  /** Execution arm (e.g. fixed steps vs agent, or a pacing profile). */
  arm: string;
  persona: string;
  seed: number | string | null;
  product_verdict: string;
  harness_status: string;
  started_at: string;
}

export type ArmVerdict = "pass" | "fail" | "mixed" | "unknown";

export type DifferentialLabel =
  | "stable_pass"
  /** Reproduced failure under independent conditions: safe to file as a product defect. */
  | "product_failure"
  /** Passed somewhere and failed somewhere with the same product build: agent/flake, not product. */
  | "agent_dependent"
  /** One failing observation, nothing to compare against: needs repeats before anyone files a bug. */
  | "needs_repeat"
  /** Nothing judgeable (all unknown/error). */
  | "unmeasured";

export interface ArmSummary {
  arm: string;
  runs: number;
  pass: number;
  fail: number;
  unknown: number;
  verdict: ArmVerdict;
}

export interface ScenarioDifferential {
  scenario: string;
  runs: number;
  arms: ArmSummary[];
  /** Distinct (arm, persona, seed) tuples that produced a judgeable verdict. */
  independent_conditions: number;
  label: DifferentialLabel;
  reason: string;
}

export interface DifferentialReport {
  scenarios: ScenarioDifferential[];
  totals: Record<DifferentialLabel, number>;
  notes: string[];
}

const judgeable = (run: DifferentialRun): boolean =>
  !(run.harness_status === "error" || run.product_verdict === "unknown");

const conditionKey = (run: DifferentialRun): string =>
  `${run.arm}|${run.persona}|${run.seed === null ? "none" : String(run.seed)}`;

function summarizeArm(arm: string, runs: DifferentialRun[]): ArmSummary {
  const pass = runs.filter((run) => judgeable(run) && run.product_verdict === "pass").length;
  const fail = runs.filter((run) => judgeable(run) && run.product_verdict !== "pass").length;
  const unknown = runs.length - pass - fail;
  const verdict: ArmVerdict = pass > 0 && fail > 0 ? "mixed" : pass > 0 ? "pass" : fail > 0 ? "fail" : "unknown";
  return { arm, runs: runs.length, pass, fail, unknown, verdict };
}

export function compareScenario(scenario: string, runs: DifferentialRun[]): ScenarioDifferential {
  const arms = new Map<string, DifferentialRun[]>();
  for (const run of runs) {
    const list = arms.get(run.arm) ?? [];
    list.push(run);
    arms.set(run.arm, list);
  }
  const summaries = [...arms.entries()].map(([arm, list]) => summarizeArm(arm, list)).sort((a, b) => a.arm.localeCompare(b.arm));
  const judgeableRuns = runs.filter(judgeable);
  const conditions = new Set(judgeableRuns.map(conditionKey));
  const passCount = judgeableRuns.filter((run) => run.product_verdict === "pass").length;
  const failCount = judgeableRuns.length - passCount;
  const base = { scenario, runs: runs.length, arms: summaries, independent_conditions: conditions.size };

  if (judgeableRuns.length === 0) {
    return { ...base, label: "unmeasured", reason: `${runs.length} 次运行全部不可判（unknown/harness error），没有任何可比结论` };
  }
  if (failCount === 0) {
    return { ...base, label: "stable_pass", reason: `${judgeableRuns.length} 次可判运行全部通过（${conditions.size} 组独立条件）` };
  }
  if (passCount === 0) {
    // Reproducibility gate: one failing run is an anecdote, and it is usually the agent's fault.
    if (conditions.size < 2) {
      return { ...base, label: "needs_repeat", reason: `仅 1 组独立条件下失败，无法排除 agent 偶发：至少再跑一组（换臂/换 persona/换 seed）` };
    }
    return { ...base, label: "product_failure", reason: `${conditions.size} 组独立条件全部失败，产品侧可复现` };
  }
  return {
    ...base,
    label: "agent_dependent",
    reason: `${passCount} 过 / ${failCount} 败：同一产品换条件就过，失败更像 agent 路径或抖动，不应直接记为产品缺陷`,
  };
}

export function compareArms(runs: DifferentialRun[]): DifferentialReport {
  const byScenario = new Map<string, DifferentialRun[]>();
  for (const run of runs) {
    const list = byScenario.get(run.scenario) ?? [];
    list.push(run);
    byScenario.set(run.scenario, list);
  }
  const scenarios = [...byScenario.entries()]
    .map(([scenario, list]) => compareScenario(scenario, list))
    .sort((a, b) => a.scenario.localeCompare(b.scenario));

  const totals: Record<DifferentialLabel, number> = {
    stable_pass: 0, product_failure: 0, agent_dependent: 0, needs_repeat: 0, unmeasured: 0,
  };
  for (const scenario of scenarios) totals[scenario.label] += 1;

  const notes: string[] = [];
  if (totals.product_failure > 0) {
    notes.push(`${totals.product_failure} 个场景在多个独立条件下都失败：这些可以按产品缺陷处理`);
  }
  if (totals.agent_dependent > 0) {
    notes.push(`${totals.agent_dependent} 个场景换条件就过：记成产品缺陷会把 agent 的问题写进产品账上`);
  }
  if (totals.needs_repeat > 0) {
    notes.push(`${totals.needs_repeat} 个场景只有一组失败观测：结论不足，先补一组 repeat`);
  }
  if (totals.unmeasured > 0) {
    notes.push(`${totals.unmeasured} 个场景没有任何可判运行：它们的"通过率"是空的，不是 100%`);
  }
  return { scenarios, totals, notes };
}
