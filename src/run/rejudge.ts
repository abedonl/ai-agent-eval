import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { loadScenario } from "../config/load.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { judgeScenario, type JudgeInput, type JudgeResult } from "../oracle/judge.ts";
import type { Scenario } from "../persona/schema.ts";
import { deriveRunVerdict } from "./verdict.ts";

/**
 * Re-run one saved run's model judgment without replaying the whole scenario.
 *
 * A gateway outage used to mean "run the scenario again": the end state and the agent's text
 * are gone, so there was nothing else to judge. `runExplore` now persists the structured judge
 * input and the exact verdict inputs, which makes the judge call replayable. Write-back also
 * recomputes the derived fields from the same inputs, so a corrected verdict is consistent
 * with how the run would have been classified the first time.
 */

export interface RejudgeDeps {
  scenario?: Pick<Scenario, "goal_judge">;
  runtime?: ModelRuntime;
  agentModel?: Model<Api>;
  judgeModel?: Model<Api>;
}

export interface RejudgeOptions {
  /** A run directory or its run.json. */
  runPath: string;
  /** Patch the corrected verdict into run.json. Without it this is a dry read. */
  write?: boolean;
  /** Override the scenario's consistency setting (`single` / `double`). */
  consistency?: "single" | "double";
  /** Test seam: replaces config/model loading. Production callers never pass this. */
  deps?: RejudgeDeps;
}

export interface RejudgeResult {
  run_file: string;
  scenario_id: string;
  written: boolean;
  before: {
    judge_achieved: boolean | null;
    product_verdict: string;
    outcome: string;
    harness_status: string;
  };
  after: {
    judge_achieved: boolean | null;
    product_verdict: string;
    outcome: string;
    harness_status: string;
  };
  judge: Omit<JudgeResult, "raw">;
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function runFileOf(target: string): string {
  const resolved = path.resolve(target);
  return path.basename(resolved) === "run.json" ? resolved : path.join(resolved, "run.json");
}

export async function rejudgeRun(options: RejudgeOptions): Promise<RejudgeResult> {
  const runFile = runFileOf(options.runPath);
  const raw = await readJson(runFile);
  if (!raw) throw new Error(`读不到运行结果：${runFile}`);
  const dir = path.dirname(runFile);

  const scenarioId = String((raw.scenario as { id?: string } | undefined)?.id ?? "");
  if (!scenarioId) throw new Error("run.json 里没有 scenario.id，无法重判");
  const oracle = String(raw.oracle ?? "");
  if (oracle === "hard") throw new Error("这条运行 oracle=hard，没有模型判定，无需重判");
  if (!oracle) throw new Error("run.json 里没有 oracle 字段，无法确定判定口径");

  const judgeInput = await readJson(path.join(dir, "judge_input.raw.json"));
  if (!judgeInput) {
    throw new Error("缺少 judge_input.raw.json：这条运行可能来自旧版本，无法单条重判；请重跑该场景");
  }
  const verdictInput = await readJson(path.join(dir, "verdict_input.json"));
  if (!verdictInput) {
    throw new Error("缺少 verdict_input.json：重判后无法重算结论；请重跑该场景");
  }

  const scenario = options.deps?.scenario ?? await loadScenario(scenarioId);
  let runtime = options.deps?.runtime;
  let agentModel = options.deps?.agentModel;
  let judgeModel = options.deps?.judgeModel;
  if (!runtime || !agentModel) {
    const created = await createModelRuntime((await loadModelFacts()).config);
    runtime = created.runtime;
    agentModel = created.model;
    judgeModel = judgeModel ?? created.judgeModel;
  }
  const judge = await judgeScenario({
    runtime,
    agentModel,
    judgeModel,
    judge: judgeInput as unknown as JudgeInput,
    scenario,
    consistency: options.consistency ?? scenario.goal_judge.consistency,
  });

  // The saved copy keeps the non-judge gate evidence (page alerts) separately; the judge's own
  // reasons are exactly what may change, so they are merged in fresh here.
  const observed = Array.isArray(verdictInput.gate_evidence_observed)
    ? (verdictInput.gate_evidence_observed as string[])
    : [];
  const { gate_evidence_observed: _observed, ...replay } = verdictInput;
  const derived = deriveRunVerdict({
    ...(replay as unknown as Parameters<typeof deriveRunVerdict>[0]),
    judge,
    gateEvidence: [...(judge.reasons ?? []), ...observed],
  });

  const previousJudge = raw.judge as { achieved?: boolean } | null | undefined;
  const before = {
    judge_achieved: typeof previousJudge?.achieved === "boolean" ? previousJudge.achieved : null,
    product_verdict: String(raw.product_verdict ?? "unknown"),
    outcome: String(raw.outcome ?? "unknown"),
    harness_status: String(raw.harness_status ?? "unknown"),
  };
  const after = {
    judge_achieved: judge.error ? null : judge.achieved,
    product_verdict: derived.product_verdict,
    outcome: derived.outcome,
    harness_status: derived.harness_status,
  };

  if (options.write) {
    raw.judge = judge;
    raw.product_verdict = derived.product_verdict;
    raw.agent_claim = derived.agent_claim;
    raw.harness_status = derived.harness_status;
    raw.harness_reason = derived.harness_reason ?? null;
    // Keep the notes the original run collected: rejudge only changes the judge, and the
    // persisted notes also carry visual/a11y/perf findings the verdict function never sees.
    raw.product_reason = derived.product_reason ?? null;
    raw.outcome = derived.outcome;
    raw.error = derived.error ?? null;
    raw.rejudge = {
      at: new Date().toISOString(),
      model_id: judge.model_id,
      prompt_version: judge.prompt_version,
      consistency: judge.agreement ?? "single",
      usage: judge.usage ?? null,
      previous: before,
    };
    await writeFile(runFile, JSON.stringify(raw, null, 2));
  }

  const { raw: _raw, ...judgeSummary } = judge;
  return {
    run_file: runFile,
    scenario_id: scenarioId,
    written: Boolean(options.write),
    before,
    after,
    judge: judgeSummary,
  };
}
