import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  activateModelProfile,
  deleteModelProfile,
  dotenvValue,
  envRefName,
  getSettings,
  saveGatewaySettings,
  saveLimitSettings,
  saveModelProfile,
  SettingsError,
  upsertDotenv,
} from "../src/admin/settings.ts";
import { applyModelOverrides, readModelOverrides, type ModelFileShape } from "../src/config/load.ts";
import { setSectionScalars } from "../src/config/yaml-edit.ts";

/**
 * The settings page is the one place where a browser click rewrites config files. These tests
 * run against a scratch project root, so a broken writer shows up here instead of in the real
 * `eval/config` directory.
 */

const MODEL_YAML = `defaults:
  provider: test-gateway
  api: openai-completions
  base_url: "$TEST_BASE_URL"
  api_key: "$TEST_API_KEY"
  temperature: 0
  top_p: 1
  max_tokens: 8192
  seed: null
  context_window: 128000
  reasoning: false
  cost_usd_per_mtok:
    input: 0
    output: 0
  judge:
    enabled: false
    prompt_version: none
    model: same_as_agent
    model_id: judge-model
    snapshot: judge-model@2026-01-01

profiles:
  main:
    model_id: "$TEST_MODEL"
    snapshot: "$TEST_MODEL_SNAPSHOT"

active: main
`;

const SAFETY_YAML = `version: 1
# 成本熔断：注释必须保留
cost:
  # 这一行也是说明
  max_cost_usd: 1.0
  max_tokens: 1200000
  on_exceed: abort
`;

const ENV_FILE = `# 网关
TEST_BASE_URL=https://gateway.example.com
TEST_API_KEY=sk-secret-value-1234567890
TEST_MODEL=agent-model
TEST_MODEL_SNAPSHOT=agent-model@2026-01-01
PI_EVAL_GATEWAY_ATTEMPTS=3
`;

let root: string;

async function seed(): Promise<void> {
  root = await mkdtemp(path.join(tmpdir(), "admin-settings-"));
  const configDir = path.join(root, "eval", "config");
  await mkdir(configDir, { recursive: true });
  await writeFile(path.join(configDir, "model.yaml"), MODEL_YAML, "utf8");
  await writeFile(path.join(configDir, "safety.yaml"), SAFETY_YAML, "utf8");
  await writeFile(path.join(root, ".env"), ENV_FILE, "utf8");
}

beforeEach(seed);
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ENV = {
  TEST_BASE_URL: "https://gateway.example.com",
  TEST_API_KEY: "sk-secret-value-1234567890",
  TEST_MODEL: "agent-model",
  TEST_MODEL_SNAPSHOT: "agent-model@2026-01-01",
} as NodeJS.ProcessEnv;

describe("dotenv helpers", () => {
  it("replaces one key and leaves every other line intact", () => {
    const result = upsertDotenv(ENV_FILE, "TEST_BASE_URL", "https://other.example.com");
    expect(result.action).toBe("changed");
    expect(result.text).toContain("# 网关");
    expect(result.text).toContain("TEST_API_KEY=sk-secret-value-1234567890");
    expect(result.text).toContain("TEST_BASE_URL=https://other.example.com");
    expect(result.text).not.toContain("gateway.example.com");
  });

  it("appends a missing key once, without trailing blank-line growth", () => {
    const once = upsertDotenv(ENV_FILE, "NEW_KEY", "1");
    expect(once.action).toBe("added");
    const twice = upsertDotenv(once.text, "NEW_KEY", "2");
    expect(twice.action).toBe("changed");
    expect(twice.text.match(/^NEW_KEY=/gm)).toHaveLength(1);
    expect(twice.text).toContain("NEW_KEY=2");
  });

  it("reads quoted and exported values", () => {
    const text = 'export A="x y"\nB=\'z\'\nC=plain\n';
    expect(dotenvValue(text, "A")).toBe("x y");
    expect(dotenvValue(text, "B")).toBe("z");
    expect(dotenvValue(text, "C")).toBe("plain");
    expect(dotenvValue(text, "D")).toBeNull();
  });

  it("recognises an env reference but not a literal", () => {
    expect(envRefName("$PI_EVAL_BASE_URL")).toBe("PI_EVAL_BASE_URL");
    expect(envRefName("${OPENAI_API_KEY}")).toBe("OPENAI_API_KEY");
    expect(envRefName("https://example.com")).toBeNull();
  });
});

describe("yaml-edit", () => {
  it("rewrites values in place and keeps the trailing comment", () => {
    const text = "cost:\n  max_tokens: 1000  # 调大要先算钱\n  on_exceed: abort\n";
    const result = setSectionScalars(text, "cost", { max_tokens: 2000 });
    expect(result.changed).toEqual(["max_tokens"]);
    expect(result.text).toContain("max_tokens: 2000  # 调大要先算钱");
    expect(result.text).toContain("on_exceed: abort");
  });

  it("appends a key that is missing and does not touch the next section", () => {
    const text = "cost:\n  max_tokens: 1000\n\nnext: 1\n";
    const result = setSectionScalars(text, "cost", { max_cost_usd: 2 });
    expect(result.added).toEqual(["max_cost_usd"]);
    expect(YAML.parse(result.text)).toEqual({ cost: { max_tokens: 1000, max_cost_usd: 2 }, next: 1 });
  });

  it("fails loudly when the section does not exist", () => {
    expect(() => setSectionScalars("other: 1\n", "cost", { max_tokens: 1 })).toThrow(/cost/);
  });
});

describe("model overrides", () => {
  const base: ModelFileShape = {
    defaults: { api: "openai-completions" },
    profiles: { main: { model_id: "a" }, legacy: { model_id: "b" } },
    active: "main",
  };

  it("lets a console profile shadow a file profile and switch the active one", () => {
    const merged = applyModelOverrides(base, {
      version: 1,
      active: "extra",
      profiles: { main: { model_id: "a2" }, extra: { model_id: "c" } },
      removed: [],
    });
    expect(merged.profiles.main).toEqual({ model_id: "a2" });
    expect(merged.profiles.extra).toEqual({ model_id: "c" });
    expect(merged.active).toBe("extra");
  });

  it("drops removed profiles and falls back when the active one disappears", () => {
    const merged = applyModelOverrides(base, { version: 1, active: "gone", profiles: {}, removed: ["main"] });
    expect(merged.profiles.main).toBeUndefined();
    expect(merged.active).toBe("legacy");
  });

  it("treats a missing override file as no overrides", async () => {
    expect(await readModelOverrides(path.join(root, "eval", "config"))).toEqual({
      version: 1,
      active: undefined,
      defaults: undefined,
      profiles: {},
      removed: [],
    });
  });
});

describe("getSettings", () => {
  it("never sends the api key to the browser", async () => {
    const view = await getSettings(ENV, root);
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("sk-secret-value-1234567890");
    expect(view.gateway.api_key_set).toBe(true);
    expect(view.gateway.api_key_hint).toContain("sk-");
    expect(view.gateway.base_url).toBe("https://gateway.example.com");
    expect(view.gateway.base_url_env).toBe("TEST_BASE_URL");
    expect(view.gateway.attempts).toBe(3);
  });

  it("lists file profiles with their judge relationship", async () => {
    const view = await getSettings(ENV, root);
    const main = view.models.rows.find((row) => row.name === "main");
    expect(main?.source).toBe("file");
    expect(main?.active).toBe(true);
    expect(main?.model_id).toBe("agent-model");
    // The judge model in `defaults` differs from the agent model, so it is a separate judge.
    expect(main?.judge?.model_id).toBe("judge-model");
    expect(main?.judge?.same_as_agent).toBe(false);
  });
});

describe("saveGatewaySettings", () => {
  it("writes .env and leaves the model file untouched", async () => {
    const before = await readFile(path.join(root, "eval", "config", "model.yaml"), "utf8");
    const env = { ...ENV } as NodeJS.ProcessEnv;
    const result = await saveGatewaySettings(
      { base_url: "https://next.example.com/", api: "openai-completions", api_key: "sk-new-key-987654321", timeout_ms: 30000, attempts: 7 },
      env,
      root,
    );
    expect(result.changed).toEqual(["TEST_BASE_URL", "PI_EVAL_GATEWAY_TIMEOUT_MS", "PI_EVAL_GATEWAY_ATTEMPTS", "TEST_API_KEY"]);
    const dotenv = await readFile(path.join(root, ".env"), "utf8");
    expect(dotenv).toContain("TEST_BASE_URL=https://next.example.com");
    expect(dotenv).toContain("TEST_API_KEY=sk-new-key-987654321");
    expect(dotenv).toContain("PI_EVAL_GATEWAY_TIMEOUT_MS=30000");
    expect(dotenv).toContain("PI_EVAL_GATEWAY_ATTEMPTS=7");
    // The spawned process inherits the new values without re-reading the file.
    expect(env.TEST_BASE_URL).toBe("https://next.example.com");
    expect(await readFile(path.join(root, "eval", "config", "model.yaml"), "utf8")).toBe(before);
  });

  it("persists a changed api dialect in the override layer, not in the handwritten file", async () => {
    const before = await readFile(path.join(root, "eval", "config", "model.yaml"), "utf8");
    const result = await saveGatewaySettings(
      { base_url: "https://gateway.example.com", api: "anthropic-messages" },
      { ...ENV } as NodeJS.ProcessEnv,
      root,
    );
    expect(result.changed).toContain("api");
    expect(result.files).toContain("eval/config/model.adhoc.yaml");
    expect((await getSettings(ENV, root)).gateway.api).toBe("anthropic-messages");
    // Switching back to the handwritten value removes the override instead of freezing it.
    await saveGatewaySettings({ base_url: "https://gateway.example.com", api: "openai-completions" }, { ...ENV } as NodeJS.ProcessEnv, root);
    expect((await getSettings(ENV, root)).gateway.api).toBe("openai-completions");
    await expect(stat(path.join(root, "eval", "config", "model.adhoc.yaml"))).rejects.toThrow();
    expect(await readFile(path.join(root, "eval", "config", "model.yaml"), "utf8")).toBe(before);
  });

  it("rejects a non-http endpoint and an unknown api dialect", async () => {
    await expect(saveGatewaySettings({ base_url: "ftp://x", api: "openai-completions" }, ENV, root))
      .rejects.toThrow(SettingsError);
    await expect(saveGatewaySettings({ base_url: "https://x.example.com", api: "soap" }, ENV, root))
      .rejects.toThrow(/不支持的接口格式/);
  });

  it("refuses to guess when the model file hardcodes the gateway", async () => {
    const configDir = path.join(root, "eval", "config");
    await writeFile(path.join(configDir, "model.yaml"), MODEL_YAML.replace('"$TEST_BASE_URL"', '"https://hard.coded"'), "utf8");
    await expect(saveGatewaySettings({ base_url: "https://x.example.com", api: "openai-completions" }, ENV, root))
      .rejects.toThrow(/写死的地址/);
  });
});

describe("saveModelProfile", () => {
  it("adds a console profile, activates it, and keeps the file untouched", async () => {
    const before = await readFile(path.join(root, "eval", "config", "model.yaml"), "utf8");
    const result = await saveModelProfile({
      name: "fast",
      model_id: "fast-model",
      judge_enabled: true,
      judge_model_id: "fast-judge",
      activate: true,
    }, root);
    expect(result.changed).toEqual(["fast"]);

    const overrides = await readModelOverrides(path.join(root, "eval", "config"));
    expect(overrides.active).toBe("fast");
    expect(overrides.profiles.fast?.model_id).toBe("fast-model");

    const view = await getSettings(ENV, root);
    expect(view.models.active).toBe("fast");
    const row = view.models.rows.find((entry) => entry.name === "fast");
    expect(row?.source).toBe("console");
    expect(row?.judge?.model_id).toBe("fast-judge");
    expect(row?.judge?.same_as_agent).toBe(false);
    expect(await readFile(path.join(root, "eval", "config", "model.yaml"), "utf8")).toBe(before);
  });

  it("inherits the judge model when only the agent model is edited", async () => {
    await saveModelProfile({ name: "main", model_id: "agent-model-v2" }, root);
    const view = await getSettings(ENV, root);
    const row = view.models.rows.find((entry) => entry.name === "main");
    // `defaults.judge.model_id` must survive a profile edit, otherwise a model tweak would
    // silently turn the independent judge back into self-review.
    expect(row?.judge?.model_id).toBe("judge-model");
    expect(row?.overridden).toBe(true);
    expect(row?.source).toBe("file");
  });

  it("rejects a name that is not a safe profile id", async () => {
    await expect(saveModelProfile({ name: "bad name!", model_id: "m" }, root)).rejects.toThrow(SettingsError);
  });

  it("rejects a profile that cannot parse", async () => {
    await expect(saveModelProfile({ name: "broken", model_id: "" }, root)).rejects.toThrow(SettingsError);
  });
});

describe("activate / delete", () => {
  it("switches the active profile", async () => {
    await saveModelProfile({ name: "fast", model_id: "fast-model" }, root);
    await activateModelProfile("fast", root);
    expect((await getSettings(ENV, root)).models.active).toBe("fast");
  });

  it("refuses to delete the active profile", async () => {
    await saveModelProfile({ name: "fast", model_id: "fast-model", activate: true }, root);
    await expect(deleteModelProfile("fast", root)).rejects.toThrow(/生效的档案不能删除/);
  });

  it("deletes a console profile, or reverts a console override of a file profile", async () => {
    await saveModelProfile({ name: "fast", model_id: "fast-model" }, root);
    await deleteModelProfile("fast", root);
    expect((await getSettings(ENV, root)).models.rows.some((row) => row.name === "fast")).toBe(false);

    await saveModelProfile({ name: "main", model_id: "agent-model-v2" }, root);
    // An override of the active profile is only removable once another profile is active:
    // deleting it silently would swap the model under the next run.
    await expect(deleteModelProfile("main", root)).rejects.toThrow(/生效的档案不能删除/);
    await saveModelProfile({ name: "backup", model_id: "backup-model", activate: true }, root);
    await deleteModelProfile("main", root);
    const view = await getSettings(ENV, root);
    const main = view.models.rows.find((row) => row.name === "main");
    expect(main?.overridden).toBe(false);
    expect(main?.model_id).toBe("agent-model");
  });

  it("removes the override file once nothing is left to override", async () => {
    const adhoc = path.join(root, "eval", "config", "model.adhoc.yaml");
    await saveModelProfile({ name: "fast", model_id: "fast-model", activate: true }, root);
    expect((await stat(adhoc)).isFile()).toBe(true);
    // Switching back to the handwritten active profile is not an override: it is what the file
    // already says, so the entry must not be rewritten as `active: main`.
    await activateModelProfile("main", root);
    await deleteModelProfile("fast", root);
    await expect(stat(adhoc)).rejects.toThrow();
    expect((await getSettings(ENV, root)).models.active).toBe("main");
  });

  it("explains why a handwritten profile cannot be deleted", async () => {
    await expect(deleteModelProfile("main", root)).rejects.toThrow(/model.yaml/);
  });
});

describe("saveLimitSettings", () => {
  it("changes only the named scalars and keeps the comments", async () => {
    await saveLimitSettings({ max_tokens: 900000, on_exceed: "record" }, root);
    const text = await readFile(path.join(root, "eval", "config", "safety.yaml"), "utf8");
    expect(text).toContain("# 成本熔断：注释必须保留");
    expect(text).toContain("# 这一行也是说明");
    expect(text).toContain("max_cost_usd: 1.0");
    expect(text).toContain("max_tokens: 900000");
    expect(text).toContain("on_exceed: record");
    expect(YAML.parse(text)).toEqual({
      version: 1,
      cost: { max_cost_usd: 1, max_tokens: 900000, on_exceed: "record" },
    });
  });

  it("refuses to remove a cap from the page", async () => {
    await expect(saveLimitSettings({ max_tokens: null }, root)).rejects.toThrow(/safety.yaml/);
  });

  it("rejects values the runner would refuse", async () => {
    await expect(saveLimitSettings({ max_tokens: 10 }, root)).rejects.toThrow(SettingsError);
    await expect(saveLimitSettings({ on_exceed: "panic" }, root)).rejects.toThrow(SettingsError);
  });
});
