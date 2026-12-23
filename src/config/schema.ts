import { z } from "zod";

export const ModelConfigSchema = z.object({
  provider: z.string().min(1),
  api: z.string().min(1).default("openai-completions"),
  base_url: z.string().min(1),
  api_key: z.string().min(1),
  model_id: z.string().min(1),
  snapshot: z.string().min(1),
  temperature: z.number(),
  top_p: z.number(),
  max_tokens: z.number().int().positive(),
  seed: z.union([z.number().int(), z.null()]),
  context_window: z.number().int().positive(),
  reasoning: z.boolean().default(false),
  cost_usd_per_mtok: z.object({ input: z.number(), output: z.number() }),
  judge: z.object({
    enabled: z.boolean(),
    prompt_version: z.string().min(1),
    model: z.string().min(1),
    /**
     * Optional独立 judge 模型（最好与被测 agent 不同家族）。全部留空时由 agent 自己复核，
     * run.json 会标记 `judge.same_family`，校准报告也会把这种自我复核单独统计。
     * 只写 model_id 时沿用 agent 的网关与鉴权；换家族网关时再补 provider / base_url / api_key。
     */
    provider: z.string().min(1).optional(),
    api: z.string().min(1).optional(),
    base_url: z.string().min(1).optional(),
    api_key: z.string().min(1).optional(),
    model_id: z.string().min(1).optional(),
    snapshot: z.string().min(1).optional(),
    temperature: z.number().optional(),
    max_tokens: z.number().int().positive().optional(),
    context_window: z.number().int().positive().optional(),
  }),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

/**
 * One named model profile. Every field is optional because a profile only states how it
 * differs from `defaults` — switching models usually means changing `model_id` alone.
 */
export const ModelProfileSchema = ModelConfigSchema.partial();
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/**
 * model.yaml shape: shared `defaults`, named `profiles`, and `active` (the default selection).
 * A legacy file with the model fields at the top level still parses (see shapeModelFile).
 */
export const ModelFileSchema = z
  .object({
    defaults: ModelProfileSchema.optional(),
    profiles: z.record(z.string(), ModelProfileSchema).optional(),
    active: z.string().min(1).optional(),
  })
  .passthrough();

/** Regex sources are validated at load time so a bad pattern is a config error, not a run error. */
const RegexSource = z.string().min(1).refine(
  (value) => {
    try {
      new RegExp(value);
      return true;
    } catch {
      return false;
    }
  },
  { message: "invalid regular expression" },
);

/**
 * Locator shared by element_absent / element_state. Fields are ANDed; `text` is a substring
 * match on an element's name/value, while `name` and `role` are exact.
 * `automationId` is desktop-only; the web layer has no stable automation id in its snapshot.
 */
export const LocatorSchema = z
  .object({
    automationId: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
  })
  .refine((value) => Boolean(value.automationId || value.role || value.name || value.text), {
    message: "locator needs at least one of automationId / role / name / text",
  });
export type Locator = z.infer<typeof LocatorSchema>;

export const ExpectSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("element_text"),
    by: z.object({ automationId: z.string().min(1) }),
    matches: z.string().min(1),
  }),
  z.object({
    type: z.literal("http_check"),
    method: z.string().min(1),
    url: z.string().min(1),
    json_path: z.string().min(1),
    gte: z.number(),
    /** Exact value when the functional rule is "must equal", e.g. duplicate must not create a second order. */
    eq: z.number().optional(),
  }),
  z.object({
    type: z.literal("web_text"),
    /** Matched against the final page URL, visible text and element names. */
    matches: z.string().min(1),
  }),
  z.object({
    type: z.literal("element_absent"),
    by: LocatorSchema,
  }),
  z.object({
    type: z.literal("element_state"),
    by: LocatorSchema,
    /**
     * visible/hidden mean "present in the interactive snapshot"; the web snapshot omits
     * invisible nodes, so this is not a CSS visibility check. checked/unchecked are web-only.
     */
    state: z.enum(["visible", "hidden", "enabled", "disabled", "checked", "unchecked"]),
    /** Optional regex over the element's value (falling back to its name). */
    value_matches: RegexSource.optional(),
  }),
  z.object({
    type: z.literal("url_matches"),
    matches: RegexSource,
  }),
  z.object({
    type: z.literal("http_status"),
    method: z.string().min(1),
    url: z.string().min(1),
    /** One accepted status, or a list when several are valid (e.g. 200/204). */
    status: z.union([z.number().int(), z.array(z.number().int()).min(1)]),
  }),
  z
    .object({
      type: z.literal("http_json"),
      method: z.string().min(1),
      url: z.string().min(1),
      json_path: z.string().min(1),
      /** Primitive equality; objects/arrays compare by JSON text. */
      eq: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
      gte: z.number().optional(),
      lte: z.number().optional(),
      /** Array/string length, or the numeric field already selected by json_path. */
      length_eq: z.number().int().nonnegative().optional(),
      exists: z.boolean().optional(),
    })
    .refine(
      (value) => value.eq !== undefined || value.gte !== undefined || value.lte !== undefined
        || value.length_eq !== undefined || value.exists !== undefined,
      { message: "http_json needs at least one of eq / gte / lte / length_eq / exists" },
    ),
  z.object({
    type: z.literal("console_no_error"),
    /** Console/page errors matching any of these regexes are ignored (known third-party noise). */
    ignore: z.array(RegexSource).default([]),
  }),
  /**
   * Backend/harness signals captured at the end of the run, e.g. `dropped_total`
   * (characters the product silently swallowed) or `attempts_seen` (submissions the
   * backend saw). Some defects never surface in the UI, so the run's own signal is
   * the only hard oracle available for them.
   */
  z
    .object({
      type: z.literal("signal"),
      key: z.string().min(1),
      eq: z.number().optional(),
      gte: z.number().optional(),
      lte: z.number().optional(),
    })
    .refine(
      (value) => value.eq !== undefined || value.gte !== undefined || value.lte !== undefined,
      { message: "signal needs at least one of eq / gte / lte" },
    ),
  /**
   * Relative-count assertion. The baseline is captured after fixtures and before the agent,
   * so `eq: 1` means "exactly one order was created by this run" even on a dirty external app.
   */
  z
    .object({
      type: z.literal("http_delta"),
      method: z.string().min(1),
      url: z.string().min(1),
      json_path: z.string().min(1),
      eq: z.number().optional(),
      gte: z.number().optional(),
      lte: z.number().optional(),
    })
    .refine(
      (value) => value.eq !== undefined || value.gte !== undefined || value.lte !== undefined,
      { message: "http_delta needs at least one of eq / gte / lte" },
    ),
]);
export type Expect = z.infer<typeof ExpectSchema>;

/**
 * A deterministic HTTP step run by the harness, never by the agent. `url` is joined to the
 * app's api_base_url unless absolute. Fixtures are the P0-4 isolation protocol: `reset`
 * establishes a known state, `seed` adds per-run data, `teardown` cleans up after the run.
 * Every step's status/body-less result is recorded in run.json as evidence.
 */
export const FixtureStepSchema = z.object({
  /** Evidence label; defaults to `phase #index`. */
  id: z.string().min(1).optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("POST"),
  url: z.string().min(1),
  body: z.unknown().optional(),
  /** Accepted HTTP statuses; anything else fails the step. */
  expect_status: z.array(z.number().int()).min(1).default([200, 201, 202, 204]),
  timeout_ms: z.number().int().positive().default(15_000),
});
export type FixtureStep = z.infer<typeof FixtureStepSchema>;

export const FixturesSchema = z.object({
  reset: z.array(FixtureStepSchema).default([]),
  seed: z.array(FixtureStepSchema).default([]),
  teardown: z.array(FixtureStepSchema).default([]),
});
export type Fixtures = z.infer<typeof FixturesSchema>;

/**
 * Web compatibility matrix. Optional: an app without `web_matrix` keeps the legacy single
 * environment (chromium, 1440x1000). A matrix is a cartesian product of browsers x viewports;
 * each cell runs as an ordinary scenario with the environment injected into the browser launch.
 */
export const WebMatrixSchema = z.object({
  browsers: z.array(z.enum(["chromium", "firefox", "webkit"])).min(1),
  viewports: z
    .array(
      z.object({
        name: z.string().min(1),
        width: z.number().int().min(320).max(3840),
        height: z.number().int().min(240).max(2160),
      }),
    )
    .min(1),
});
export type WebMatrix = z.infer<typeof WebMatrixSchema>;

export const AppConfigSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["winforms", "web"]),
    /** Desktop only. */
    executable: z.string().min(1).optional(),
    process_name: z.string().min(1).optional(),
    window_title: z.string().min(1).optional(),
    /** Web only: the page under test. */
    url: z.string().url().optional(),
    api_base_url: z.string().url(),
    /** Web only: a test account the harness creates before the agent logs in. */
    login: z
      .object({
        /** Username prefix; the run id is appended so runs never collide. */
        username_prefix: z.string().min(1).default("qa"),
        password: z.string().min(1),
        /**
         * api: the harness registers a fresh account through the backend before the run.
         * static: the account already exists on a third-party site, use the name verbatim.
         */
        provision: z.enum(["api", "static"]).default("api"),
        register_path: z.string().min(1).default("/v1/auth/register"),
        /**
         * Optional fixture seeding for apps that gate features behind onboarding data.
         * The SQL gets three positional params: username, template file contents, ISO timestamp.
         */
        seed_sqlite: z
          .object({
            path: z.string().min(1),
            template: z.string().min(1),
            sql: z.string().min(1),
          })
          .optional(),
      })
      .optional(),
    /**
     * Web only: a login state captured once by a human.
     *
     * Third-party sites (B站 and the like) cannot be provisioned through an API and their
     * login is gated by a captcha / SMS / QR code, so the only unattended option is to replay
     * a captured browser session. Distinct from `login`, which creates an account the harness
     * owns and can reset.
     */
    auth: z
      .object({
        /** storageState JSON path, relative to the repo root or absolute. */
        storage_state: z.string().min(1),
        /** Warn when the capture is older than this; sessions usually expire in days. */
        max_age_hours: z.number().positive().optional(),
      })
      .optional(),
    feature: z.string().min(1),
    action_mode: z.enum(["physical", "semantic"]),
    admission_target: z.enum(["ready_uia", "hybrid"]),
    validation_delay_ms: z.number().int().nonnegative(),
    /**
     * true: the harness owns the app's API/database and resets it before each run.
     * false: an externally installed app; never start or reset anything behind its back.
     */
    managed_env: z.boolean().default(true),
    /**
     * Deterministic HTTP setup/cleanup around a run. Absent or empty means the legacy
     * behaviour: managed desktop apps call `/api/reset`, managed web apps provision an account.
     * Any declared phase runs for every app kind, including `managed_env: false` targets.
     */
    fixtures: FixturesSchema.default({ reset: [], seed: [], teardown: [] }),
    /** Extra environment for the desktop process; scenario-specific defects live here. */
    app_env: z.record(z.string(), z.string()).default({}),
    /**
     * Extra environment for the managed API process. Fault-injection builds (canaries)
     * live here so a known-bad backend can be started without touching the client.
     */
    api_env: z.record(z.string(), z.string()).default({}),
    /** Element slot -> business label, so traces and trees speak product language. */
    ui_labels: z.record(z.string(), z.string()).default({}),
    /** App-level default expects; scenarios may override. Empty when only goal_judge decides. */
    expect: z.array(ExpectSchema).default([]),
    /** Web only: compatibility matrix. Absent means the legacy single environment. */
    web_matrix: WebMatrixSchema.optional(),
    /**
     * Tombstone written by the console into apps.adhoc.yaml when a target from the handwritten
     * apps.yaml is removed. The curated file stays untouched, but every reader (runtime and
     * catalog) skips a hidden app, so the removal is effective without editing curated config.
     */
    hidden: z.boolean().optional(),
    /** Console bookkeeping: when this target was added, so a new one can sort to the top. */
    added_at: z.string().optional(),
  })
  .superRefine((app, ctx) => {
    if (app.web_matrix && app.kind !== "web") {
      ctx.addIssue({ code: "custom", path: ["web_matrix"], message: "web_matrix is only valid for web apps" });
    }
    if (app.auth && app.kind !== "web") {
      ctx.addIssue({ code: "custom", path: ["auth"], message: "auth.storage_state is only valid for web apps" });
    }
    if (app.kind === "winforms") {
      for (const field of ["executable", "process_name", "window_title"] as const) {
        if (!app[field]) ctx.addIssue({ code: "custom", path: [field], message: `winforms app needs ${field}` });
      }
    }
    if (app.kind === "web" && !app.url) {
      ctx.addIssue({ code: "custom", path: ["url"], message: "web app needs url" });
    }
  });
export type AppConfig = z.infer<typeof AppConfigSchema>;

export const AppsConfigSchema = z.object({
  version: z.literal(1),
  desktop_strategy: z.enum(["human", "sandbox", "remote-vm"]),
  apps: z.array(AppConfigSchema).min(1),
});

export const DenyRuleSchema = z.object({
  id: z.string().min(1),
  match: z.object({
    process_names: z.array(z.string()).min(1),
    element_automation_ids: z.array(z.string()).min(1),
    actions: z.array(z.enum(["click", "press", "type", "drag"])).min(1),
  }),
  reason: z.string().min(1),
});
export const DenyRulesSchema = z.object({
  version: z.literal(1),
  rules: z.array(DenyRuleSchema).min(1),
});
export type DenyRules = z.infer<typeof DenyRulesSchema>;

/**
 * Safety policy (eval/config/safety.yaml). Four independent guardrails, each with its own
 * switch so a target can tighten one without loosening the others:
 *  - actions: grade an interaction before it is dispatched (read / write / destructive);
 *  - injection: treat page text as data, never as instructions, and record attempts;
 *  - pii: redact what the harness persists and what it sends to the judge;
 *  - cost: stop a run that is burning budget instead of finishing.
 */
export const ActionLevelSchema = z.enum(["read", "write", "destructive"]);
export type ActionLevel = z.infer<typeof ActionLevelSchema>;

export const ActionRuleSchema = z
  .object({
    id: z.string().min(1),
    level: ActionLevelSchema,
    /**
     * Absolute rules are the legacy deny-rules.yaml contract: never executed, not even with
     * `--allow-irreversible`. Use them for "a human must do this", not for "this is risky".
     */
    absolute: z.boolean().default(false),
    match: z
      .object({
        tools: z.array(z.string().min(1)).min(1).optional(),
        process_names: z.array(z.string().min(1)).min(1).optional(),
        element_automation_ids: z.array(z.string().min(1)).min(1).optional(),
        /** Substring match on the target element's visible name / role. */
        element_names: z.array(z.string().min(1)).min(1).optional(),
        /** Substring match on what is being typed or clicked, in the app's own words. */
        text_matches: z.array(z.string().min(1)).min(1).optional(),
        url_matches: z.array(RegexSource).min(1).optional(),
      })
      .refine((value) => Object.values(value).some((item) => item !== undefined), {
        message: "a safety rule needs at least one match condition",
      }),
    reason: z.string().min(1),
  })
  .refine((rule) => rule.absolute ? rule.level === "destructive" : true, {
    message: "absolute rules must be destructive",
  });
export type ActionRule = z.infer<typeof ActionRuleSchema>;

export const SafetyConfigSchema = z.object({
  version: z.literal(1),
  actions: z
    .object({
      default_level: ActionLevelSchema.default("write"),
      /** What an unmatched destructive action does: deny / confirm (needs a human) / allow. */
      destructive: z.enum(["deny", "confirm", "allow"]).default("deny"),
      /** Rule ids that may run unattended; `--allow-irreversible` widens this to every rule. */
      allow_rules: z.array(z.string().min(1)).default([]),
      rules: z.array(ActionRuleSchema).default([]),
    })
    .default({ default_level: "write", destructive: "deny", allow_rules: [], rules: [] }),
  injection: z
    .object({
      /** record: scan and report. block: an attempt invalidates the verdict (page is untrusted). */
      policy: z.enum(["record", "block"]).default("record"),
      extra_patterns: z.array(RegexSource).default([]),
    })
    .default({ policy: "record", extra_patterns: [] }),
  pii: z
    .object({
      /** mask keeps artifacts debuggable; hash removes the value entirely; off disables. */
      mode: z.enum(["mask", "hash", "off"]).default("mask"),
      /** Extra literals to redact, e.g. a fixed third-party test account name. */
      extra_literals: z.array(z.string().min(1)).default([]),
    })
    .default({ mode: "mask", extra_literals: [] }),
  cost: z
    .object({
      max_cost_usd: z.number().positive().optional(),
      max_tokens: z.number().int().positive().optional(),
      /** abort stops the run (unknown verdict); record only writes the numbers down. */
      on_exceed: z.enum(["abort", "record"]).default("abort"),
    })
    .default({ on_exceed: "abort" }),
});
export type SafetyConfig = z.infer<typeof SafetyConfigSchema>;

export const FeaturesConfigSchema = z.object({
  version: z.literal(1),
  /** Plan §6.5: a coverage report must carry the list version and its update date. */
  list_version: z.string().min(1).optional(),
  updated_at: z.string().min(1).optional(),
  features: z
    .array(
      z.object({
        id: z.string(),
        app: z.string(),
        name: z.string(),
        owner: z.string(),
        scenario_ids: z.array(z.string()).default([]),
      }),
    )
    .min(1),
});
