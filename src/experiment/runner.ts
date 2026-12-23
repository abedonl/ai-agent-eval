import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runExplore } from "../run/explore.ts";
import type { PacingName } from "../motor/profile.ts";
import { decidePilot, type PilotDecision } from "./decision.ts";
import { evaluateGuardrails, type GuardrailResult } from "./guardrails.ts";
import { renderExperimentReport } from "./report.ts";
import { loadExperiment, type ArmLabel, type Experiment } from "./schema.ts";
import {
  buildPairs,
  makeRng,
  stratifiedBootstrap,
  summarizeArm,
  summarizeStrata,
  type ArmStat,
  type BootstrapResult,
  type ExperimentRunRecord,
  type PairRecord,
  type StratumStat,
} from "./stats.ts";

export interface RunExperimentOptions {
  config: string;
  /** CLI smoke override; recorded separately from the pre-registered replicates_per_cell. */
  replicates?: number;
  bootstrapIters?: number;
  /** CLI --seed overrides run_seed for both arms; undefined keeps per-replicate derivation. */
  seed?: number;
  out?: string;
  maxMinutes?: number;
}

export interface ExperimentSummary {
  experiment_id: string;
  experiment_tier: string;
  config_file: string;
  config: Experiment;
  requested_replicates_per_cell: number;
  effective_replicates_per_cell: number;
  run_seed_override: number | null;
  experiment_rng_seed: number;
  started_at: string;
  duration_ms: number;
  runs: ExperimentRunRecord[];
  pairs: PairRecord[];
  arms: Record<"A" | "B", ArmStat>;
  strata: StratumStat[];
  bootstrap: BootstrapResult;
  guardrails: GuardrailResult;
  decision: PilotDecision;
  summary_file: string;
  report_file: string;
  runs_file: string;
}

export interface AbbaAssignment {
  order: ArmLabel[];
  source: "abba_cycle" | "experiment_seed_odd_replicate";
}

/** ABBA is a cross-replicate schedule; every replicate runs A and B exactly once. */
export function abbaOrder(
  replicateIndex: number,
  totalReplicates: number,
  rng: () => number,
): AbbaAssignment {
  const cycle: ArmLabel[][] = [["A", "B"], ["B", "A"], ["B", "A"], ["A", "B"]];
  if (totalReplicates % 2 === 1 && replicateIndex === totalReplicates - 1) {
    return {
      order: rng() < 0.5 ? ["A", "B"] : ["B", "A"],
      source: "experiment_seed_odd_replicate",
    };
  }
  return { order: cycle[replicateIndex % cycle.length]!, source: "abba_cycle" };
}

function hypothesisFormOk(experiment: Experiment): boolean {
  return (
    experiment.variant_kind === "app"
    && experiment.experiment_tier === "pilot"
    && experiment.primary_metric === "not_achieved_rate"
    && experiment.design.assignment === "paired"
    && experiment.design.order === "ABBA"
    && experiment.design.cold_session_per_run === true
    && experiment.analysis.bootstrap_unit === "pair"
    && experiment.analysis.combined_method === "stratified_bootstrap"
    && experiment.decision_policy.metric_direction === "lower_is_better"
    && experiment.guardrails.min_valid_yield_on_design.pilot > 0
  );
}

/** Product-variant A/B runner (Phase 4). Motor ablations live in src/ablation/. */
export async function runExperiment(options: RunExperimentOptions): Promise<ExperimentSummary> {
  const { experiment, file } = await loadExperiment(options.config);
  if (experiment.variant_kind !== "app") {
    throw new Error("Only variant_kind: app is supported; harness variants are diagnostic only");
  }
  if (experiment.experiment_tier !== "pilot") {
    throw new Error("Phase 4 runner currently supports experiment_tier: pilot only");
  }
  const requested = options.replicates ?? experiment.design.replicates_per_cell;
  const maxReplicates = experiment.design.max_replicates_per_cell ?? 40;
  if (!Number.isInteger(requested) || requested < 1) throw new Error("--replicates must be a positive integer");
  if (requested > maxReplicates) {
    throw new Error(`pilot replicates_per_cell ${requested} exceeds max ${maxReplicates}`);
  }

  const effective: Experiment = {
    ...experiment,
    design: { ...experiment.design, replicates_per_cell: requested },
  };
  const runDir = options.out ?? path.join(path.dirname(file), "runs", `run-${Date.now()}`);
  await mkdir(runDir, { recursive: true });
  const startedAt = new Date();
  const startedMono = performance.now();
  const rng = makeRng(experiment.design.seed);
  const maxMinutes = options.maxMinutes
    ?? (experiment.design.run_constraints_override?.enabled ? experiment.design.run_constraints_override.max_minutes : undefined);
  const runs: ExperimentRunRecord[] = [];

  for (const personaId of experiment.population.personas) {
    for (const scenarioId of experiment.population.scenarios) {
      for (let replicate = 0; replicate < requested; replicate += 1) {
        const assignment = abbaOrder(replicate, requested, rng);
        for (let position = 0; position < assignment.order.length; position += 1) {
          const arm = assignment.order[position]!;
          const variant = experiment.variants[arm];
          const label = `${personaId}/${scenarioId}/r${replicate + 1}/${arm}`;
          console.log(`[experiment] ${label} app=${variant.app} order=${assignment.source}`);
          const result = await runExplore({
            appId: variant.app,
            scenarioId,
            personaId,
            pacing: experiment.design.pacing as PacingName,
            seed: options.seed,
            runIndex: replicate,
            maxMinutes,
            outDir: path.join(runDir, "runs", personaId, scenarioId, `r${replicate + 1}`, arm),
          });
          let budgetExceeded: string | null = null;
          let attemptsSeen = 0;
          try {
            const runJson = JSON.parse(await readFile(result.run_file, "utf8")) as {
              budget_exceeded?: string | null;
              signal?: { attempts_seen?: number } | null;
            };
            budgetExceeded = runJson.budget_exceeded ?? null;
            attemptsSeen = runJson.signal?.attempts_seen ?? 0;
          } catch {
            // run.json is written by runExplore; a parse failure should not erase the run outcome.
          }
          runs.push({
            arm,
            persona_id: personaId,
            scenario_id: scenarioId,
            replicate,
            run_id: result.run_id,
            run_seed: result.run_seed,
            outcome: result.outcome,
            // Same three-way verdict as run.json / flake: a harness failure or an unknown
            // product verdict is not evidence that the variant is worse.
            product_verdict: result.product_verdict,
            harness_status: result.harness_status,
            duration_ms: result.duration_ms,
            variant_app: variant.app,
            orders_total: result.orders_total ?? null,
            duplicate_submit: attemptsSeen > 1,
            budget_exceeded: budgetExceeded,
            oracle_conflict: result.oracle_conflict ?? false,
            judge_achieved: result.judge?.achieved ?? null,
            schedule_position: position,
            order_source: assignment.source,
          });
          console.log(`[experiment] ${label} ${result.outcome} seed=${result.run_seed} ${result.duration_ms}ms`);
        }
      }
    }
  }

  const pairs = buildPairs(runs);
  const arms = {
    A: summarizeArm("A", runs.filter((run) => run.arm === "A")),
    B: summarizeArm("B", runs.filter((run) => run.arm === "B")),
  };
  const designedPairsByStratum = new Map<string, number>();
  for (const personaId of experiment.population.personas) {
    for (const scenarioId of experiment.population.scenarios) {
      designedPairsByStratum.set(`${personaId}\u0000${scenarioId}`, requested);
    }
  }
  const strata = summarizeStrata(pairs, designedPairsByStratum);
  const bootstrap = stratifiedBootstrap(pairs, {
    iterations: options.bootstrapIters ?? experiment.analysis.bootstrap_iters,
    alpha: experiment.analysis.alpha,
    seed: experiment.design.seed,
  });
  const guardrails = evaluateGuardrails({ experiment: effective, arms, pairs });
  const decision = decidePilot({
    experiment: effective,
    arms,
    bootstrap,
    guardrails,
    hypothesis_form_ok: hypothesisFormOk(effective),
  });

  const summaryFile = path.join(runDir, "summary.json");
  const reportFile = path.join(runDir, "report.md");
  const runsFile = path.join(runDir, "runs.json");
  const summary: ExperimentSummary = {
    experiment_id: experiment.id,
    experiment_tier: experiment.experiment_tier,
    config_file: file,
    config: effective,
    requested_replicates_per_cell: experiment.design.replicates_per_cell,
    effective_replicates_per_cell: requested,
    run_seed_override: options.seed ?? null,
    experiment_rng_seed: experiment.design.seed,
    started_at: startedAt.toISOString(),
    duration_ms: Math.round(performance.now() - startedMono),
    runs,
    pairs,
    arms,
    strata,
    bootstrap,
    guardrails,
    decision,
    summary_file: summaryFile,
    report_file: reportFile,
    runs_file: runsFile,
  };
  await writeFile(runsFile, JSON.stringify(runs, null, 2));
  await writeFile(summaryFile, JSON.stringify(summary, null, 2));
  await writeFile(reportFile, renderExperimentReport({
    experiment: effective,
    config_file: file,
    effective_replicates: requested,
    requested_replicates: experiment.design.replicates_per_cell,
    runs,
    pairs,
    arms,
    strata,
    bootstrap,
    guardrails,
    decision,
    started_at: summary.started_at,
    duration_ms: summary.duration_ms,
  }));
  return summary;
}
