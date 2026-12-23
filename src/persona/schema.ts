import { z } from "zod";
import { ExpectSchema } from "../config/schema.ts";
import { StepSchema } from "../scenarios/steps.ts";
import { ApiCaseSchema, duplicateCaseIds } from "../api/schema.ts";
import { FaultsSchema } from "../faults/schema.ts";
import { PerfConfigSchema } from "../perf/schema.ts";
import { RequirementIdSchema } from "../reqs/schema.ts";
import { WEB_ONLY_EXPECT_TYPES, InvariantsConfigSchema } from "../run/invariants.ts";
import { VisualConfigSchema } from "../visual/schema.ts";
import { A11yConfigSchema } from "../a11y/schema.ts";

/** Persona config (plan §4.1). Compiles to a user-message block; never enters the framework prompt. */
export const PersonaSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  cognitive: z.object({
    testing_mindset: z.enum(["opportunistic", "systematic", "exploratory"]),
    exploration_strategy: z.enum(["search_first", "menu_first", "random"]),
    reading_style: z.enum(["skim", "read", "scan"]),
    error_handling: z.enum(["refill", "retry_same", "give_up", "seek_help"]),
    patience_threshold: z.number().int().nonnegative(),
    give_up_conditions: z.array(z.string()).default([]),
    knowledge_boundary: z.array(z.string()).default([]),
  }),
  motor: z.object({
    typing_speed_cpm: z.number().int().positive(),
    key_pause_ms: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
    backspace_rate: z.number().min(0).max(1),
    mouse_speed: z.enum(["slow", "normal", "fast"]),
    click_scatter_px: z.number().nonnegative(),
    hesitation_ms: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
    reading_pause_per_100_chars_ms: z.number().nonnegative(),
  }),
  capability: z.object({
    technical_comfort: z.number().int().min(1).max(5),
    domain_knowledge: z.enum(["novice", "intermediate", "expert"]),
    language: z.string().min(1),
  }),
  data: z.object({
    seed: z.number().int(),
    generator: z.string().min(1),
    edge_inputs: z.array(z.string()).default([]),
  }),
  constraints: z.object({
    deny_actions: z.array(z.string()).default([]),
    max_steps: z.number().int().positive(),
    max_minutes: z.number().positive(),
    max_cost_usd: z.number().nonnegative(),
    cost_scope: z.literal("llm_tokens"),
  }),
});
export type Persona = z.infer<typeof PersonaSchema>;

export const PersonasConfigSchema = z.object({
  version: z.literal(1),
  personas: z.array(PersonaSchema).min(1),
});
export type PersonasConfig = z.infer<typeof PersonasConfigSchema>;

/**
 * Which oracle decides the run. `hard` = only declared expects, `goal_judge` = only the model
 * judge, `both` = expects must pass and the judge must agree. Omitted: inferred from the inputs.
 */
export const OracleSchema = z.enum(["hard", "goal_judge", "both"]);
export type Oracle = z.infer<typeof OracleSchema>;

/** Scenario (plan §4.2). timing_hypothesis is optional; without it no timing assertion is made. */
export const ScenarioSchema = z.object({
  id: z.string().min(1),
  /** `*` marks a generic scenario: the test target is chosen at run time, not baked into the file. */
  app: z.string().min(1),
  feature: z.string().min(1),
  platform: z.enum(["desktop", "web"]),
  /** `full` = autonomous full-suite pass (scan + plan + execute + coverage tree). */
  mode: z.enum(["explore", "regress", "ab", "diagnostic", "full", "api"]),
  persona_refs: z.array(z.string().min(1)).min(1),
  seed: z.number().int(),
  goal: z.string().min(1),
  /** Optional web entry override: start the run on the discovered surface instead of the app home. */
  start_url: z.string().url().optional(),
  action_mode: z.enum(["physical", "semantic"]),
  timing_hypothesis: z
    .object({
      defect: z.string().min(1),
      mechanism: z.string().min(1),
      required_intervals_ms: z.tuple([z.number(), z.number()]),
      expected_signals: z.array(z.string()).min(1),
      pacing_profiles: z.array(z.string()).min(1),
      signal_capture: z.object({
        mode: z.literal("event_stream"),
        source: z.enum(["uia_event", "backend_attempts", "high_freq_read"]),
        poll_interval_ms: z.number().int().positive(),
        burst_ms: z.number().int().positive(),
      }),
      require_backend_non_idempotent: z.boolean(),
      /** Arm the hypothesis expects to trigger the defect; drives the verdict direction. */
      expected_trigger_arm: z.enum(["human", "fast"]).default("human"),
      /** Arm whose intervals must land in required_intervals_ms for the alignment gate. */
      alignment_arm: z.enum(["human", "fast"]).default("human"),
      /** Which observed timing the window applies to. */
      alignment_source: z.enum(["inter_click", "typing"]).default("inter_click"),
      /** Pre-registered trigger counter for the verdict. */
      trigger_metric: z.enum(["duplicate_submits", "rejected_runs", "input_drops"]).default("duplicate_submits"),
    })
    .optional(),
  /** Scenario-level fixed input overriding the persona-generated value. */
  data_override: z.object({ phone: z.string().min(1), username: z.string().min(1) }).partial().optional(),
  /** Optional when goal_judge decides the run; hard expects stay as extra evidence. */
  expect: z.array(ExpectSchema).default([]),
  /**
   * Optional deterministic script. When present the harness executes these steps in order and
   * does not hand the task to the model; omitting it keeps the exploratory run untouched.
   */
  steps: z.array(StepSchema).default([]),
  /**
   * Optional API contract cases. When present the harness sends these HTTP requests in order
   * and never starts a browser, a session or a model: each case decides itself, and the run's
   * verdict is the conjunction of them. `steps` and `api` are mutually exclusive — one scenario
   * is one kind of evidence, not two.
   */
  api: z.array(ApiCaseSchema).default([]),
  /**
   * Optional visual regression. A shot is compared with a baseline stored per app/scenario/
   * viewport; the outcome is evidence on the run, never a product verdict.
   */
  visual: VisualConfigSchema.optional(),
  /**
   * Optional accessibility scan (axe-core + keyboard traversal). Omitted means "scan by
   * default on web": the scan costs no model calls and about a second, and evidence nobody
   * collects is evidence that does not exist. Set `enabled: false` to opt out.
   */
  a11y: A11yConfigSchema.optional(),
  /**
   * Optional performance budget. Web runs always measure; only a declared budget can fail a run
   * (`enforce: true`, the default). A budget with no metric collected is a failure, not a pass.
   */
  perf: PerfConfigSchema.optional(),
  /**
   * Optional routes-level faults for web runs: delay / status / abort / offline on matching
   * requests. A rule that never matched is reported, so an injection that did nothing is visible.
   */
  faults: FaultsSchema,
  /**
   * Optional per-step invariants (testing-gaps P1-5): assertions re-evaluated after actions, not
   * only at the end. They catch the defect that heals itself before the final snapshot — the
   * intermediate screen a user would have seen.
   */
  invariants: InvariantsConfigSchema.optional(),
  oracle: OracleSchema.optional(),
  goal_judge: z
    .object({
      enabled: z.boolean(),
      prompt_version: z.union([z.number().int(), z.literal("none")]),
      model: z.string().min(1),
      /** Optional model id when the judge runs on a different model than the agent. */
      model_id: z.string().min(1).optional(),
      /** Pilot: run goal_judge for diagnostics only; hard expect stays authoritative. */
      diagnostic_only: z.boolean().default(false),
      /**
       * `double` judges the same end state twice from differently ordered payloads and turns a
       * disagreement into an undecided verdict. Costs one extra judge call per run; `single`
       * keeps the old one-call behaviour.
       */
      consistency: z.enum(["single", "double"]).default("single"),
    })
    .default({ enabled: false, prompt_version: "none", model: "same_as_agent", diagnostic_only: false, consistency: "single" }),
  tags: z.array(z.string()).default([]),
  /**
   * Requirement ids this scenario is evidence for (testing-gaps P1-6). An unregistered id is
   * reported by `npm run reqs` rather than rejected here: the scenario is still valid evidence,
   * it just is not visible in the coverage matrix yet.
   */
  requirements: z.array(RequirementIdSchema).default([]),
  /**
   * Provenance of an auto-drafted regression case: the defect this scenario exists to keep
   * fixed. Absent means a human wrote the scenario; present means it was generated from a
   * finding and its expect block is evidence, not something to edit by hand.
   */
  source_finding: z
    .object({
      stable_id: z.string().min(1),
      finding_id: z.string().min(1).optional(),
      title: z.string().min(1).optional(),
      severity: z.string().min(1).optional(),
      seen_runs: z.number().int().nonnegative().optional(),
      first_seen: z.string().min(1).optional(),
      source_scenario: z.string().min(1).optional(),
      generated_at: z.string().min(1),
    })
    .optional(),
}).superRefine((scenario, ctx) => {
  const oracle = resolveOracle(scenario);
  // A fixed-step scenario has its own asserts; it does not need a final-state expect to decide.
  if ((oracle === "hard" || oracle === "both") && scenario.expect.length === 0 && scenario.steps.length === 0 && scenario.api.length === 0) {
    ctx.addIssue({ code: "custom", path: ["expect"], message: "hard oracle needs at least one expect" });
  }
  if (scenario.api.length > 0 && scenario.steps.length > 0) {
    ctx.addIssue({ code: "custom", path: ["api"], message: "一条场景不能同时声明 api 用例与固定步骤" });
  }
  if (scenario.api.length > 0 && scenario.goal_judge.enabled) {
    ctx.addIssue({ code: "custom", path: ["goal_judge", "enabled"], message: "API 契约场景没有界面终态可复核，请关闭 goal_judge" });
  }
  if (scenario.api.length > 0 && scenario.visual?.enabled) {
    // An API run opens no browser: asking it for a screenshot can only produce a silent no-op,
    // and a silent no-op is indistinguishable from "the UI looked fine".
    ctx.addIssue({ code: "custom", path: ["visual"], message: "API 契约场景没有界面可截图，请去掉 visual" });
  }
  if (scenario.visual?.enabled && scenario.platform === "desktop") {
    ctx.addIssue({
      code: "custom",
      path: ["visual"],
      message: "桌面视觉回归尚未接入：窗口截图会被缩放并可能带标注，需要先固定截图设置与 DPI 分桶",
    });
  }
  if (scenario.a11y?.enabled && scenario.api.length > 0) {
    ctx.addIssue({ code: "custom", path: ["a11y"], message: "API 契约场景不打开页面，没有可扫描的 DOM，请去掉 a11y" });
  }
  if (scenario.a11y?.enabled && scenario.platform === "desktop") {
    ctx.addIssue({ code: "custom", path: ["a11y"], message: "桌面程序没有 DOM，axe 无法扫描；可访问性目前只覆盖网站" });
  }
  if (scenario.perf && scenario.platform === "desktop") {
    ctx.addIssue({ code: "custom", path: ["perf"], message: "桌面性能预算尚未接入（需要操作到可见反馈的计时），目前只覆盖网站" });
  }
  if (scenario.perf && scenario.api.length > 0) {
    ctx.addIssue({ code: "custom", path: ["perf"], message: "API 契约场景不打开页面，没有 Performance API 可读；接口耗时请用 http_check 的 max_ms" });
  }
  if (scenario.faults.length > 0 && scenario.platform === "desktop") {
    ctx.addIssue({ code: "custom", path: ["faults"], message: "桌面程序没有可拦截的 HTTP 路由；故障注入目前只覆盖网站" });
  }
  if (scenario.faults.length > 0 && scenario.api.length > 0) {
    ctx.addIssue({ code: "custom", path: ["faults"], message: "API 契约场景不发页面请求，faults 不会命中；契约层请用 api_env 或专用的坏构建" });
  }
  if (new Set(scenario.requirements).size !== scenario.requirements.length) {
    ctx.addIssue({ code: "custom", path: ["requirements"], message: "requirements 有重复 id" });
  }
  // No browser, no fixed script loop: an invariant would never be evaluated. Saying so at load
  // time is the only way to keep "0 violations" from being read as "the invariant held".
  if (scenario.invariants && scenario.api.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["invariants"],
      message: "API 契约场景没有逐步界面状态，不变量无处校验；契约层请用 api 用例的 checks",
    });
  }
  if (scenario.invariants && scenario.platform === "desktop") {
    for (const rule of scenario.invariants.rules) {
      if (WEB_ONLY_EXPECT_TYPES.has(rule.expect.type)) {
        ctx.addIssue({
          code: "custom",
          path: ["invariants"],
          message: `不变量 ${rule.id} 用了 ${rule.expect.type}：桌面窗口没有 DOM / URL / console，请改用 element_text 或 element_state`,
        });
      }
    }
  }
  const duplicated = duplicateCaseIds(scenario.api);
  if (duplicated.length > 0) {
    ctx.addIssue({ code: "custom", path: ["api"], message: `API 用例 id 重复：${duplicated.join(", ")}` });
  }
  if ((oracle === "goal_judge" || oracle === "both") && !scenario.goal_judge.enabled) {
    ctx.addIssue({ code: "custom", path: ["goal_judge", "enabled"], message: "goal_judge oracle requires goal_judge.enabled" });
  }
});
export type Scenario = z.infer<typeof ScenarioSchema>;

/** Generic scenarios (`app: *`) carry no target; callers must supply one when running them. */
export function scenarioApp(scenario: { app: string }, appId?: string): string | undefined {
  if (appId && appId !== "*") return appId;
  return scenario.app === "*" ? undefined : scenario.app;
}

/** Effective oracle: explicit `oracle`, else inferred from expect/goal_judge presence. */
export function resolveOracle(scenario: {
  oracle?: Oracle;
  expect: unknown[];
  goal_judge: { enabled: boolean };
}): Oracle {
  if (scenario.oracle) return scenario.oracle;
  if (!scenario.goal_judge.enabled) return "hard";
  return scenario.expect.length ? "both" : "goal_judge";
}

export const ScenariosConfigSchema = z.object({
  version: z.literal(1),
  scenarios: z.array(ScenarioSchema).min(1),
});
