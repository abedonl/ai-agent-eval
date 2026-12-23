import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { EVAL_DIR } from "../admin/paths.ts";
import { loadScenario } from "../config/load.ts";
import { getRunStore } from "../store/run-store.ts";
import type { Requirement } from "./schema.ts";

/**
 * Requirement → scenario → run → verdict matrix (testing-gaps P1-6).
 *
 * The question this answers is "which requirements did we never test", so a requirement with no
 * scenario is a gap even when every existing scenario passes. The computation is pure; the file
 * and run-store reads sit in `requirementCoverage()` so the matrix logic is testable.
 */

export type RequirementStatus =
  | "covered_pass"
  | "covered_fail"
  | "covered_unknown"
  /** Some scenarios never ran: the requirement's evidence is incomplete, not green. */
  | "partially_run"
  | "never_run"
  | "no_scenario";

export interface ScenarioRef {
  id: string;
  app: string;
  mode: string;
  requirements: string[];
}

export interface RunRef {
  run_id: string;
  scenario: string;
  product_verdict: string;
  harness_status: string;
  started_at: string;
}

export interface RequirementScenarioRow {
  scenario: string;
  app: string;
  mode: string;
  last: { run_id: string; product_verdict: string; harness_status: string; started_at: string } | null;
}

export interface RequirementRow {
  id: string;
  title: string;
  priority: string;
  owner: string | null;
  status: RequirementStatus;
  scenarios: RequirementScenarioRow[];
}

export interface RequirementCoverage {
  requirements: RequirementRow[];
  totals: {
    requirements: number;
    covered: number;
    failing: number;
    partial: number;
    never_run: number;
    no_scenario: number;
    scenarios: number;
    scenarios_without_requirement: number;
  };
  /** Requirements that a scenario references but the register has never heard of. */
  unregistered: string[];
  untagged_scenarios: string[];
  gaps: string[];
}

/**
 * Ordering is by "what does a human have to do next", not by score:
 * a failure to fix, an unjudgeable run to re-run, an unrun scenario to run, a missing scenario to
 * write, and only then "all green". So `no_scenario` outranks `covered_pass` — knowing nothing is
 * a bigger gap than knowing something is fine.
 */
const SEVERITY: RequirementStatus[] = [
  "covered_fail",
  "covered_unknown",
  "partially_run",
  "never_run",
  "no_scenario",
  "covered_pass",
];

function worst(statuses: RequirementStatus[]): RequirementStatus {
  for (const candidate of SEVERITY) if (statuses.includes(candidate)) return candidate;
  return "no_scenario";
}

function latestPerScenario(runs: RunRef[]): Map<string, RunRef> {
  const latest = new Map<string, RunRef>();
  for (const run of runs) {
    const current = latest.get(run.scenario);
    // ISO timestamps compare lexicographically; a missing/invalid one loses to any real date.
    if (!current || (run.started_at ?? "") > (current.started_at ?? "")) latest.set(run.scenario, run);
  }
  return latest;
}

function statusOf(run: RunRef | undefined): RequirementStatus {
  if (!run) return "never_run";
  if (run.harness_status === "error" || run.product_verdict === "unknown") return "covered_unknown";
  return run.product_verdict === "pass" ? "covered_pass" : "covered_fail";
}

export function buildRequirementCoverage(input: {
  requirements: Requirement[];
  scenarios: ScenarioRef[];
  runs: RunRef[];
}): RequirementCoverage {
  const latest = latestPerScenario(input.runs);
  const registered = new Set(input.requirements.map((requirement) => requirement.id));
  const byRequirement = new Map<string, ScenarioRef[]>();
  for (const scenario of input.scenarios) {
    for (const id of scenario.requirements) {
      const list = byRequirement.get(id) ?? [];
      list.push(scenario);
      byRequirement.set(id, list);
    }
  }

  const rows: RequirementRow[] = input.requirements.map((requirement) => {
    const scenarios = (byRequirement.get(requirement.id) ?? []).map((scenario) => {
      const run = latest.get(scenario.id);
      return {
        scenario: scenario.id,
        app: scenario.app,
        mode: scenario.mode,
        last: run
          ? {
            run_id: run.run_id,
            product_verdict: run.product_verdict,
            harness_status: run.harness_status,
            started_at: run.started_at,
          }
          : null,
      };
    });
    const statuses: RequirementStatus[] = scenarios.length === 0
      ? ["no_scenario"]
      : scenarios.map((scenario) => statusOf(latest.get(scenario.scenario)));
    // One unrun scenario among runnable ones is `partially_run`, not `never_run`: the difference
    // tells the reader whether to run something for the first time or to finish a series.
    if (statuses.includes("never_run") && statuses.some((status) => status !== "never_run")) {
      statuses.push("partially_run");
    }
    return {
      id: requirement.id,
      title: requirement.title,
      priority: requirement.priority,
      owner: requirement.owner ?? null,
      status: worst(statuses),
      scenarios,
    };
  });

  const unregistered = [...new Set(input.scenarios.flatMap((scenario) => scenario.requirements))]
    .filter((id) => !registered.has(id))
    .sort();
  const untagged = input.scenarios.filter((scenario) => scenario.requirements.length === 0).map((scenario) => scenario.id);

  const totals = {
    requirements: rows.length,
    covered: rows.filter((row) => row.status === "covered_pass").length,
    failing: rows.filter((row) => row.status === "covered_fail").length,
    partial: rows.filter((row) => row.status === "partially_run").length,
    never_run: rows.filter((row) => row.status === "never_run").length,
    no_scenario: rows.filter((row) => row.status === "no_scenario").length,
    scenarios: input.scenarios.length,
    scenarios_without_requirement: untagged.length,
  };

  const gaps: string[] = [];
  if (rows.length === 0) {
    gaps.push("需求清单为空：在 eval/config/requirements.yaml 登记需求 id，场景才谈得上「覆盖了哪条需求」");
  }
  const noScenario = rows.filter((row) => row.status === "no_scenario");
  if (noScenario.length > 0) {
    gaps.push(`${noScenario.length} 条需求没有任何场景：${noScenario.map((row) => `${row.id}(${row.priority})`).join(", ")}`);
  }
  const neverRun = rows.filter((row) => row.status === "never_run");
  if (neverRun.length > 0) {
    gaps.push(`${neverRun.length} 条需求有场景但从未运行：${neverRun.map((row) => row.id).join(", ")}`);
  }
  const partial = rows.filter((row) => row.status === "partially_run");
  if (partial.length > 0) {
    // Called out separately from never_run: these look green in a "did the last run pass" view.
    gaps.push(`${partial.length} 条需求只跑过部分场景，剩下的场景没有证据：${partial.map((row) => row.id).join(", ")}`);
  }
  const failing = rows.filter((row) => row.status === "covered_fail");
  if (failing.length > 0) {
    gaps.push(`${failing.length} 条需求最新运行判 fail：${failing.map((row) => row.id).join(", ")}`);
  }
  const unknown = rows.filter((row) => row.status === "covered_unknown");
  if (unknown.length > 0) {
    gaps.push(`${unknown.length} 条需求最新运行不可判（unknown/error），需要重跑或人工复核：${unknown.map((row) => row.id).join(", ")}`);
  }
  if (unregistered.length > 0) {
    gaps.push(`场景引用了未登记的需求 id：${unregistered.join(", ")}（先在 requirements.yaml 登记，否则覆盖矩阵会漏掉它）`);
  }
  if (untagged.length > 0) {
    gaps.push(`${untagged.length}/${input.scenarios.length} 个场景没有挂需求 id，覆盖矩阵对它们不可见`);
  }
  return { requirements: rows, totals, unregistered, untagged_scenarios: untagged, gaps };
}

async function scenarioFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 2) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === "legacy") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await scenarioFiles(full, depth + 1));
    else if (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")) files.push(full);
  }
  return files;
}

async function loadScenarioRefs(): Promise<ScenarioRef[]> {
  const files = await scenarioFiles(path.join(EVAL_DIR, "scenarios"));
  const refs: ScenarioRef[] = [];
  for (const file of files) {
    let doc: { scenarios?: Array<Record<string, unknown>> };
    try {
      doc = YAML.parse(await readFile(file, "utf8")) as { scenarios?: Array<Record<string, unknown>> };
    } catch {
      continue;
    }
    for (const row of doc.scenarios ?? []) {
      const id = typeof row.id === "string" ? row.id : "";
      if (!id) continue;
      try {
        const scenario = await loadScenario(id);
        refs.push({ id: scenario.id, app: scenario.app, mode: scenario.mode, requirements: scenario.requirements });
      } catch {
        // A draft that does not validate yet is not coverage; skip it.
      }
    }
  }
  return refs;
}

/** Runs the analysis layer may read. Only the fields the matrix needs are kept. */
async function loadRunRefs(): Promise<RunRef[]> {
  const store = getRunStore();
  const files = await store.listRunFiles();
  const runs: RunRef[] = [];
  for (const file of files) {
    let raw: Record<string, unknown>;
    try {
      raw = await store.readRun(file);
    } catch {
      continue; // half-written run: not evidence
    }
    // `run.json` stores the scenario as an object ({id, feature, mode, seed}); older runs and
    // hand-written fixtures use a bare id. Both must read as an id or the matrix reports a suite
    // with hundreds of runs as "never run".
    const rawScenario = raw.scenario;
    const scenario = typeof rawScenario === "string"
      ? rawScenario
      : rawScenario && typeof rawScenario === "object" && typeof (rawScenario as { id?: unknown }).id === "string"
        ? (rawScenario as { id: string }).id
        : typeof raw.scenario_id === "string"
          ? raw.scenario_id
          : "";
    if (!scenario) continue;
    const verdict = verdictOf(raw);
    runs.push({
      run_id: typeof raw.run_id === "string" ? raw.run_id : path.relative(EVAL_DIR, file).split(path.sep).join("/"),
      scenario,
      product_verdict: verdict.product_verdict,
      harness_status: verdict.harness_status,
      started_at: typeof raw.started_at === "string" ? raw.started_at : "",
    });
  }
  return runs;
}

/**
 * Reads the three-way verdict, falling back to the legacy `outcome` for old runs.
 *
 * Without the fallback every historical run reads as `unknown`, so a requirement whose latest
 * run was a legacy `achieved` shows "不可判" here while the run list shows "达成" — the same
 * file contradicting itself across pages. The mapping mirrors `runStateOf`.
 */
export function verdictOf(raw: {
  product_verdict?: unknown;
  harness_status?: unknown;
  outcome?: unknown;
  budget_exceeded?: unknown;
}): { product_verdict: string; harness_status: string } {
  if (typeof raw.product_verdict === "string") {
    return {
      product_verdict: raw.product_verdict,
      harness_status: typeof raw.harness_status === "string" ? raw.harness_status : "unknown",
    };
  }
  const outcome = typeof raw.outcome === "string" ? raw.outcome : "";
  const budget = typeof raw.budget_exceeded === "string" && raw.budget_exceeded.length > 0;
  const product_verdict = outcome === "achieved"
    ? "pass"
    : outcome === "false_success" || outcome === "not_achieved"
      ? "fail"
      : outcome === "abandoned"
        // A budget stop says nothing about the product; a plain give-up is a miss.
        ? (budget ? "unknown" : "fail")
        : "unknown";
  const harness_status = outcome === "error"
    ? "error"
    : outcome === "abandoned" && budget
      ? "abandoned"
      : outcome
        ? "completed"
        : "unknown";
  return { product_verdict, harness_status };
}

export async function requirementCoverage(): Promise<RequirementCoverage> {
  const { loadRequirementsConfig } = await import("../config/load.ts");
  const config = await loadRequirementsConfig();
  const [scenarios, runs] = await Promise.all([loadScenarioRefs(), loadRunRefs()]);
  return buildRequirementCoverage({ requirements: config.requirements, scenarios, runs });
}
