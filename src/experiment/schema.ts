import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

/** Product-variant A/B config (plan §4.5 / §6.7). Harness ablations live in src/ablation/. */

const VariantSchema = z
  .object({
    /** App id from eval/config/apps.yaml; this is the product variant's build under test. */
    app: z.string().min(1),
    app_version: z.string().optional(),
    build_hash: z.string().optional(),
    config: z.string().optional(),
  })
  .passthrough();

const ThresholdPairSchema = z.object({
  pilot: z.number().min(0).max(1),
  confirmatory: z.number().min(0).max(1),
});

export const ExperimentSchema = z
  .object({
    id: z.string().min(1),
    variant_kind: z.literal("app"),
    experiment_tier: z.enum(["pilot", "confirmatory"]),
    hypothesis: z.string().min(1),
    hypothesis_direction: z.enum(["A_better", "B_better", "two_sided"]),
    primary_metric: z.literal("not_achieved_rate"),
    guardrail_metrics: z.array(z.string()).default([]),
    variants: z.object({ A: VariantSchema, B: VariantSchema }).passthrough(),
    population: z.object({
      personas: z.array(z.string().min(1)).min(1),
      scenarios: z.array(z.string().min(1)).min(1),
    }).passthrough(),
    design: z
      .object({
        assignment: z.literal("paired"),
        replicates_per_cell: z.number().int().positive(),
        max_replicates_per_cell: z.number().int().positive().optional(),
        order: z.literal("ABBA"),
        pacing: z.enum(["human", "fast"]).default("human"),
        action_mode: z.enum(["physical", "semantic"]).default("physical"),
        path_memory: z.literal("none").default("none"),
        cold_session_per_run: z.literal(true),
        srm_check: z.literal("between_only").default("between_only"),
        complete_pairs_only_for_mcnemar: z.literal(true).default(true),
        sensitivity_analysis: z.string().min(1).default("all_executed_error_as_failure"),
        /** Experiment RNG seed: ABBA odd-replicate tie-break + bootstrap. Not a run_seed override. */
        seed: z.number().int().nonnegative().default(20261127),
        run_constraints_override: z
          .object({ enabled: z.boolean(), max_minutes: z.number().positive(), basis: z.string().min(1) })
          .passthrough()
          .optional(),
      })
      .passthrough(),
    analysis: z
      .object({
        alpha: z.number().min(0).max(1).default(0.05),
        correction: z.literal("holm").default("holm"),
        bootstrap_iters: z.number().int().positive().default(10000),
        minimum_detectable_effect: z.number().min(0).max(1).default(0.1),
        power: z.number().min(0).max(1).default(0.8),
        combined_method: z.literal("stratified_bootstrap").default("stratified_bootstrap"),
        bootstrap_unit: z.literal("pair").default("pair"),
        heterogeneity: z.literal("cochran_q").default("cochran_q"),
      })
      .passthrough(),
    decision_policy: z
      .object({
        metric_direction: z.literal("lower_is_better").default("lower_is_better"),
        evaluation_order: z.array(z.string()).default([]),
        two_sided_policy: z.literal("no_ship").default("no_ship"),
      })
      .passthrough(),
    guardrails: z
      .object({
        min_valid_yield_on_design: ThresholdPairSchema,
        max_both_error_rate: ThresholdPairSchema,
        min_complete_pair_rate: ThresholdPairSchema,
        max_incomplete_pair_rate: ThresholdPairSchema,
        max_ci_half_width: z.number().min(0).max(1).default(0.1),
        max_cost_usd: z.number().nonnegative().default(120),
        max_wall_clock_hours: z.number().positive().default(16),
        repeated_submit_abs_increase_pp: z.number().min(0).max(100).default(5),
        false_success_abs_increase_pp: z.number().min(0).max(100).default(5),
        abandon_timeout_abs_increase_pp: z.number().min(0).max(100).default(5),
        crash_rate_max: z.number().min(0).max(1).default(0.01),
        hard_violation_count_max: z.number().int().nonnegative().default(0),
      })
      .passthrough(),
  })
  .passthrough();

export type Experiment = z.infer<typeof ExperimentSchema>;
export type ExperimentVariant = z.infer<typeof VariantSchema>;
export type ArmLabel = "A" | "B";

export async function loadExperiment(file: string): Promise<{ experiment: Experiment; file: string }> {
  const absolute = path.resolve(file);
  const raw = YAML.parse(await readFile(absolute, "utf8"));
  return { experiment: ExperimentSchema.parse(raw), file: absolute };
}
