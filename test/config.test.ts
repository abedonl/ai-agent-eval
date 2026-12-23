import { describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { loadAppConfig, loadAppsConfig, loadDenyRules, loadFeaturesConfig, loadModelConfig, loadScenario, listModelProfiles, mergeModelProfile, resolveProfileName, shapeModelFile, ROOT } from "../src/config/load.ts";

const COMPLETE_ENV = {
  PI_EVAL_BASE_URL: "https://gateway.example.com/v1",
  OPENAI_API_KEY: "sk-test",
  PI_EVAL_MODEL: "test-model",
  PI_EVAL_MODEL_SNAPSHOT: "test-model-2026-11-01",
} as NodeJS.ProcessEnv;

describe("model.yaml", () => {
  it("resolves env placeholders and locks sampling to temperature 0", async () => {
    const { config, unresolved } = await loadModelConfig(COMPLETE_ENV);
    expect(unresolved).toEqual([]);
    expect(config.temperature).toBe(0);
    expect(config.top_p).toBe(1);
    expect(config.judge.enabled).toBe(false);
    expect(config.judge.prompt_version).toBe("none");
    expect(config.model_id).toBe("test-model");
  });

  it("reports unresolved env instead of silently keeping placeholders", async () => {
    const { unresolved } = await loadModelConfig({} as NodeJS.ProcessEnv);
    expect(unresolved).toEqual(
      expect.arrayContaining(["PI_EVAL_BASE_URL", "OPENAI_API_KEY", "PI_EVAL_MODEL", "PI_EVAL_MODEL_SNAPSHOT"]),
    );
  });
});

describe("model profiles", () => {
  const DEFAULTS = {
    provider: "gw",
    api: "anthropic-messages",
    base_url: "https://gw.example.com/v1",
    api_key: "sk-x",
    temperature: 0,
    top_p: 1,
    max_tokens: 8192,
    seed: null,
    context_window: 128000,
    reasoning: false,
    cost_usd_per_mtok: { input: 0, output: 0 },
    judge: { enabled: false, prompt_version: "none", model: "same_as_agent" },
  };

  it("keeps a legacy single-model file loadable as the default profile", () => {
    const legacy = { ...DEFAULTS, model_id: "m1", snapshot: "s1" };
    const shaped = shapeModelFile(legacy);
    expect(shaped.active).toBe("default");
    expect(shaped.profiles.default).toEqual(legacy);
    expect(shaped.defaults).toEqual({});
  });

  it("merges a profile over the shared defaults", () => {
    const shaped = shapeModelFile({
      defaults: { ...DEFAULTS, model_id: "unused", snapshot: "unused" },
      profiles: {
        main: { model_id: "m1", snapshot: "s1" },
        fast: { model_id: "m2", snapshot: "s2", temperature: 0.7 },
      },
      active: "main",
    });
    const fast = mergeModelProfile(shaped, "fast");
    expect(fast.model_id).toBe("m2");
    expect(fast.temperature).toBe(0.7);
    // base_url is inherited instead of restated per profile.
    expect(fast.base_url).toBe("https://gw.example.com/v1");
  });

  it("picks explicit profile, then env, then active", () => {
    const shaped = shapeModelFile({ defaults: DEFAULTS, profiles: { a: {}, b: {}, c: {} }, active: "a" });
    expect(resolveProfileName(shaped, undefined, {} as NodeJS.ProcessEnv)).toBe("a");
    expect(resolveProfileName(shaped, undefined, { PI_EVAL_MODEL_PROFILE: "b" } as NodeJS.ProcessEnv)).toBe("b");
    expect(resolveProfileName(shaped, "c", { PI_EVAL_MODEL_PROFILE: "b" } as NodeJS.ProcessEnv)).toBe("c");
  });

  it("loads the active profile from the real file and reports its name", async () => {
    const { config, profile, available, unresolved } = await loadModelConfig(COMPLETE_ENV);
    expect(unresolved).toEqual([]);
    expect(profile).toBe("main");
    expect(available).toContain("main");
    expect(config.model_id).toBe("test-model");
  });

  it("rejects an unknown profile and names the available ones", async () => {
    await expect(loadModelConfig(COMPLETE_ENV, { profile: "ghost" })).rejects.toThrow(/未知模型档案 .*ghost/);
  });

  it("lists every profile with its resolution status", async () => {
    const rows = await listModelProfiles({ ...COMPLETE_ENV, PI_EVAL_MODEL_PROFILE: "main" } as NodeJS.ProcessEnv);
    const main = rows.find((row) => row.name === "main")!;
    expect(main.active).toBe(true);
    expect(main.unresolved).toEqual([]);
    expect(main.error).toBeNull();
    expect(main.model_id).toBe("test-model");
  });
});

describe("apps.yaml / deny-rules.yaml / features.yaml", () => {
  it("loads the demo app with a ready_uia admission target", async () => {
    const apps = await loadAppsConfig();
    expect(apps.desktop_strategy).toBe("human");
    const app = await loadAppConfig("demo-desktop");
    expect(app.admission_target).toBe("ready_uia");
    expect(app.expect.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects unknown app ids", async () => {
    await expect(loadAppConfig("nope")).rejects.toThrow(/Unknown app/);
  });

  it("loads deny rules covering destructive clicks", async () => {
    const rules = await loadDenyRules();
    expect(rules.rules.some((rule) => rule.match.actions.includes("click"))).toBe(true);
  });

  it("loads features", async () => {
    const features = await loadFeaturesConfig();
    expect(features.features.some((feature) => feature.id === "order.create")).toBe(true);
  });
});

describe("loadScenario batch plan files", () => {
  it("finds a scenario inside a per-app discover plan file", async () => {
    const planDir = path.join(ROOT, "eval", "scenarios", "generated");
    await mkdir(planDir, { recursive: true });
    const planFile = path.join(planDir, "discover-test-batch-plan.yaml");
    const before = await import("node:fs/promises").then((m) =>
      m.access(planFile).then(() => true).catch(() => false));
    const scenarios = [
      { id: "discover-test-batch-x", app: "test-batch", feature: "test-batch.discover", platform: "web" as const, mode: "explore" as const, persona_refs: ["p-lowtech-lowpatience-search"], seed: 1, goal: "在测试批文件场景 x 完成主流程", action_mode: "physical" as const, oracle: "goal_judge" as const, goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" }, tags: ["discover"] },
      { id: "discover-test-batch-y", app: "test-batch", feature: "test-batch.discover", platform: "web" as const, mode: "explore" as const, persona_refs: ["p-lowtech-lowpatience-search"], seed: 1, goal: "在测试批文件场景 y 完成主流程", action_mode: "physical" as const, oracle: "goal_judge" as const, goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" }, tags: ["discover"] },
    ];
    await writeFile(planFile, YAML.stringify({ version: 1, scenarios }), "utf8");
    try {
      // Both scenarios live in one file; each is reachable by id.
      const x = await loadScenario("discover-test-batch-x");
      expect(x.id).toBe("discover-test-batch-x");
      const y = await loadScenario("discover-test-batch-y");
      expect(y.goal).toContain("场景 y");
    } finally {
      if (!before) await rm(planFile).catch(() => undefined);
    }
  });

  it("still resolves an archived per-scenario file from generated/legacy", async () => {
    const { readdir } = await import("node:fs/promises");
    const legacy = path.join(ROOT, "eval", "scenarios", "generated", "legacy");
    const ids = await readdir(legacy).then((names) => names.filter((n) => n.endsWith(".yaml")));
    if (!ids.length) return;
    const first = ids[0];
    if (!first) return;
    // Pick the first archived single-scenario file and load it by its inner id.
    const Y = await import("yaml");
    const file = path.join(legacy, first);
    const raw = Y.default.parse(await import("node:fs/promises").then((m) => m.readFile(file, "utf8")));
    const inner = raw.scenarios?.[0]?.id;
    if (!inner) return;
    const loaded = await loadScenario(inner);
    expect(loaded.id).toBe(inner);
  });
});
