import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import {
  AppsConfigSchema,
  DenyRulesSchema,
  FeaturesConfigSchema,
  ModelConfigSchema,
  SafetyConfigSchema,
  type AppConfig,
  type ModelConfig,
  type SafetyConfig,
} from "./schema.ts";
import { PersonasConfigSchema, ScenariosConfigSchema, type Persona, type Scenario } from "../persona/schema.ts";
import { RequirementsConfigSchema, type RequirementsConfig } from "../reqs/schema.ts";
import type { RetentionPolicy } from "../runtime/retention.ts";
import type { SuitesConfig } from "../suites/plan.ts";

export const ROOT = process.cwd();
export const CONFIG_DIR = path.join(ROOT, "eval", "config");
/** Suites live here; exported so the regression generator can extend the same file. */
export const SUITES_FILE = path.join(CONFIG_DIR, "suites.yaml");

const ENV_REF = /\$\{([A-Z0-9_]+)\}|\$([A-Z0-9_]+)/g;
const ADHOC_APPS_FILE = "apps.adhoc.yaml";
/**
 * Console-managed model profiles. `model.yaml` stays handwritten and reviewable; entries added,
 * edited or selected in the settings page live here and are layered on top of it.
 */
export const ADHOC_MODEL_FILE = "model.adhoc.yaml";

export interface ResolvedValue<T> {
  value: T;
  unresolved: string[];
}

/** Interpolates $VAR / ${VAR} from env; unresolved refs are reported, not silently kept. */
export function resolveEnvDeep(input: unknown, env: NodeJS.ProcessEnv = process.env): ResolvedValue<unknown> {
  const unresolved = new Set<string>();
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(ENV_REF, (raw, braced?: string, bare?: string) => {
        const name = (braced ?? bare)!;
        const found = env[name];
        if (found === undefined || found === "") {
          unresolved.add(name);
          return raw;
        }
        return found;
      });
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) out[key] = walk(inner);
      return out;
    }
    return value;
  };
  return { value: walk(input), unresolved: [...unresolved] };
}

async function readYaml(relative: string, dir: string = CONFIG_DIR): Promise<unknown> {
  return YAML.parse(await readFile(path.join(dir, relative), "utf8"));
}

export interface LoadedModelConfig {
  config: ModelConfig;
  unresolved: string[];
  /** Name of the profile that produced this config; recorded in run facts for traceability. */
  profile: string;
  /** Every profile name the file declares, in file order. */
  available: string[];
}

export interface ModelFileShape {
  defaults: Record<string, unknown>;
  profiles: Record<string, Record<string, unknown>>;
  active: string;
}

/** The console's layer over `model.yaml`. Never contains credentials — only model choices. */
export interface ModelOverrides {
  version: 1;
  active?: string;
  defaults?: Record<string, unknown>;
  profiles: Record<string, Record<string, unknown>>;
  /** Names of file-declared profiles the console hid. Kept so a removal survives a reload. */
  removed: string[];
}

export const EMPTY_MODEL_OVERRIDES: ModelOverrides = { version: 1, profiles: {}, removed: [] };

/**
 * Reads `model.adhoc.yaml`. A missing file is the normal case (nothing was edited in the console
 * yet). A malformed one is an error rather than a silent reset, because ignoring it would make
 * every saved profile disappear without telling anyone who saved it.
 */
export async function readModelOverrides(dir: string = CONFIG_DIR): Promise<ModelOverrides> {
  let raw: unknown;
  try {
    raw = YAML.parse(await readFile(path.join(dir, ADHOC_MODEL_FILE), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY_MODEL_OVERRIDES };
    throw new Error(`${ADHOC_MODEL_FILE} 无法解析：${(error as Error).message}`);
  }
  const doc = (raw ?? {}) as Record<string, unknown>;
  const profiles: Record<string, Record<string, unknown>> = {};
  const rawProfiles = doc.profiles;
  if (rawProfiles && typeof rawProfiles === "object" && !Array.isArray(rawProfiles)) {
    for (const [name, value] of Object.entries(rawProfiles as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${ADHOC_MODEL_FILE} 里的档案 "${name}" 不是一个对象`);
      }
      profiles[name] = value as Record<string, unknown>;
    }
  }
  const removed = Array.isArray(doc.removed) ? doc.removed.filter((item): item is string => typeof item === "string") : [];
  return {
    version: 1,
    active: typeof doc.active === "string" && doc.active ? doc.active : undefined,
    defaults: doc.defaults && typeof doc.defaults === "object" && !Array.isArray(doc.defaults)
      ? (doc.defaults as Record<string, unknown>)
      : undefined,
    profiles,
    removed,
  };
}

/** Pure merge: file profiles first, then console profiles replace them by name. */
export function applyModelOverrides(shaped: ModelFileShape, overrides: ModelOverrides): ModelFileShape {
  const profiles: Record<string, Record<string, unknown>> = { ...shaped.profiles };
  for (const name of overrides.removed) delete profiles[name];
  for (const [name, profile] of Object.entries(overrides.profiles)) profiles[name] = profile;
  const names = Object.keys(profiles);
  const requested = overrides.active ?? shaped.active;
  return {
    defaults: { ...shaped.defaults, ...(overrides.defaults ?? {}) },
    profiles,
    active: profiles[requested] ? requested : names[0] ?? "default",
  };
}

export interface LoadedModelShape {
  shaped: ModelFileShape;
  overrides: ModelOverrides;
  /** The handwritten file's own `defaults`, before the console layer is applied. */
  baseDefaults: Record<string, unknown>;
  /** The handwritten file's own `active`, before the console layer is applied. */
  baseActive: string;
  /** Profile names declared by the handwritten file (not editable/deletable in the console). */
  fileProfiles: string[];
  /** Profile names that only exist because the console wrote them. */
  consoleProfiles: string[];
}

export async function loadModelShape(dir: string = CONFIG_DIR): Promise<LoadedModelShape> {
  const base = shapeModelFile(await readYaml("model.yaml", dir));
  const overrides = await readModelOverrides(dir);
  const fileProfiles = Object.keys(base.profiles);
  const shaped = applyModelOverrides(base, overrides);
  return {
    shaped,
    overrides,
    baseDefaults: base.defaults,
    baseActive: base.active,
    fileProfiles,
    consoleProfiles: Object.keys(overrides.profiles).filter((name) => !fileProfiles.includes(name)),
  };
}


/**
 * Splits model.yaml into shared defaults + named profiles.
 *
 * A file written before profiles existed keeps its model fields at the top level; that whole
 * document becomes the single profile `default`, so old checkouts and tests still load.
 */
export function shapeModelFile(raw: unknown): ModelFileShape {
  const doc = (raw ?? {}) as Record<string, unknown>;
  const profiles = doc.profiles;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) {
    return { defaults: {}, profiles: { default: doc }, active: "default" };
  }
  const named = profiles as Record<string, Record<string, unknown>>;
  const names = Object.keys(named);
  const active = typeof doc.active === "string" && doc.active ? doc.active : names[0] ?? "default";
  return {
    defaults: (doc.defaults as Record<string, unknown> | undefined) ?? {},
    profiles: names.length ? named : { default: {} },
    active: names.includes(active) ? active : names[0] ?? "default",
  };
}

/**
 * Which profile a call should use: explicit argument > PI_EVAL_MODEL_PROFILE > `active`.
 * Environment sits between them so a spawned run can be pinned without rewriting the file.
 */
export function resolveProfileName(shaped: ModelFileShape, requested?: string, env: NodeJS.ProcessEnv = process.env): string {
  return requested || env.PI_EVAL_MODEL_PROFILE || shaped.active;
}

/** Profile values win over defaults; a profile only lists what differs. */
export function mergeModelProfile(shaped: ModelFileShape, name: string): Record<string, unknown> {
  const profile = shaped.profiles[name];
  if (!profile) {
    throw new Error(
      `未知模型档案 "${name}"；可选：${Object.keys(shaped.profiles).join(", ")}（在 eval/config/model.yaml 的 profiles 下添加）`,
    );
  }
  // Profile values win over defaults; a profile only lists what differs. `judge` merges one
  // level deep so a profile can flip `judge.enabled` without restating the judge model.
  const merged = { ...shaped.defaults, ...profile };
  const defaultsJudge = shaped.defaults.judge;
  const profileJudge = profile.judge;
  if (
    defaultsJudge && typeof defaultsJudge === "object" && !Array.isArray(defaultsJudge) &&
    profileJudge && typeof profileJudge === "object" && !Array.isArray(profileJudge)
  ) {
    merged.judge = { ...(defaultsJudge as Record<string, unknown>), ...(profileJudge as Record<string, unknown>) };
  }
  return merged;
}

export async function loadModelConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { profile?: string } = {},
): Promise<LoadedModelConfig> {
  // Console-added profiles are layered in here, so every command (run, canary, judge-calibrate)
  // sees the same set the settings page shows.
  const { shaped } = await loadModelShape();
  const available = Object.keys(shaped.profiles);
  const profile = resolveProfileName(shaped, options.profile, env);
  const { value, unresolved } = resolveEnvDeep(mergeModelProfile(shaped, profile), env);
  return { config: ModelConfigSchema.parse(value), unresolved, profile, available };
}

/**
 * Resolution status of every profile, for `model --list` and for spotting a profile whose
 * env vars are missing before it is selected by a run.
 */
export async function listModelProfiles(env: NodeJS.ProcessEnv = process.env): Promise<
  Array<{ name: string; active: boolean; source: "file" | "console"; unresolved: string[]; model_id: string | null; error: string | null }>
> {
  const { shaped, consoleProfiles } = await loadModelShape();
  const chosen = resolveProfileName(shaped, undefined, env);
  return Object.keys(shaped.profiles).map((name) => {
    const { value, unresolved } = resolveEnvDeep(mergeModelProfile(shaped, name), env);
    const parsed = ModelConfigSchema.safeParse(value);
    return {
      name,
      active: name === chosen,
      source: consoleProfiles.includes(name) ? "console" as const : "file" as const,
      unresolved,
      model_id: parsed.success ? parsed.data.model_id : null,
      error: parsed.success ? null : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    };
  });
}

export async function loadAppsConfig() {
  const base = AppsConfigSchema.parse(await readYaml("apps.yaml"));
  const adhoc = await loadAdhocApps();
  if (!adhoc.length) return base;
  const known = new Set(base.apps.map((app) => app.id));
  const overrides = new Map(adhoc.map((app) => [app.id, app]));
  // An admin edit to a curated target is stored as an override in apps.adhoc.yaml, so the
  // handwritten file stays reviewable while the runtime sees the edited values. A hidden
  // override is a tombstone: the curated entry stays in apps.yaml but stops being a target.
  const merged = [
    ...base.apps.map((app) => overrides.get(app.id) ?? app),
    ...adhoc.filter((app) => !known.has(app.id)),
  ].filter((app) => !app.hidden);
  return { ...base, apps: merged };
}

/**
 * Ad-hoc targets (discover --url / --exe) live in their own file: curated app config stays
 * handwritten, while a discovered target is reproducible for the runs it generated.
 */
export async function loadAdhocApps(): Promise<AppConfig[]> {
  try {
    const parsed = AppsConfigSchema.parse(await readYaml(ADHOC_APPS_FILE));
    return parsed.apps;
  } catch {
    return [];
  }
}

export async function saveAdhocApp(app: AppConfig): Promise<string> {
  const existing = await loadAdhocApps();
  return saveAdhocApps([...existing.filter((entry) => entry.id !== app.id), app]);
}

/**
 * Rewrites apps.adhoc.yaml as a whole. Used by the console when a target is removed: the file
 * is deleted once the last ad-hoc entry is gone, so no empty (schema-invalid) document is left.
 */
export async function saveAdhocApps(apps: AppConfig[]): Promise<string> {
  const file = path.join(CONFIG_DIR, ADHOC_APPS_FILE);
  if (!apps.length) {
    await rm(file, { force: true });
    return file;
  }
  // The admin form and `discover --url` may write the same file from different processes.
  // Build the whole document, then swap it in with a rename so a reader never sees a
  // half-written YAML; fall back to a plain write if the platform refuses an overwrite.
  const payload = YAML.stringify({ version: 1, desktop_strategy: "human", apps });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, payload, "utf8");
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, payload, "utf8");
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return file;
}

export async function loadAppConfig(appId: string): Promise<AppConfig> {
  const apps = await loadAppsConfig();
  const app = apps.apps.find((entry) => entry.id === appId);
  if (!app) throw new Error(`Unknown app "${appId}". Known: ${apps.apps.map((a) => a.id).join(", ")}`);
  return app;
}

export async function loadDenyRules() {
  return DenyRulesSchema.parse(await readYaml("deny-rules.yaml"));
}

/** No safety.yaml means the built-in defaults: everything risky is denied, not silently allowed. */
export async function loadSafetyConfig(): Promise<SafetyConfig> {
  try {
    return SafetyConfigSchema.parse(await readYaml("safety.yaml"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return SafetyConfigSchema.parse({ version: 1 });
    throw error;
  }
}

/** Suite definitions (P1-9). Missing file means nothing is promised to run on a cadence. */
export async function loadSuitesConfig(): Promise<SuitesConfig> {
  const { SuitesConfigSchema } = await import("../suites/plan.ts");
  try {
    return SuitesConfigSchema.parse(await readYaml("suites.yaml"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return SuitesConfigSchema.parse({ version: 1 });
    throw error;
  }
}

/** Retention policy (P1-12). Missing file falls back to the built-in 90/30/14 day policy. */
export async function loadRetentionConfig(): Promise<RetentionPolicy> {
  const { RetentionPolicySchema, DEFAULT_RETENTION_POLICY } = await import("../runtime/retention.ts");
  try {
    return RetentionPolicySchema.parse(await readYaml("retention.yaml"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_RETENTION_POLICY;
    throw error;
  }
}

/** Requirement register (P1-6). Missing file is not an error: it just means nothing is mapped. */
export async function loadRequirementsConfig(): Promise<RequirementsConfig> {
  try {
    return RequirementsConfigSchema.parse(await readYaml("requirements.yaml"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return RequirementsConfigSchema.parse({ version: 1 });
    throw error;
  }
}

export async function loadFeaturesConfig() {
  return FeaturesConfigSchema.parse(await readYaml("features.yaml"));
}

const PERSONA_DIR = path.join(ROOT, "eval", "personas");
const SCENARIO_DIR = path.join(ROOT, "eval", "scenarios");

/** Personas and scenarios live outside eval/config: they are experiment inputs, not harness config. */
async function readInputYaml(dir: string, id: string): Promise<unknown> {
  const file = path.join(dir, `${id}.yaml`);
  return YAML.parse(await readFile(file, "utf8"));
}

export async function loadPersona(personaId: string): Promise<Persona> {
  const raw = await readInputYaml(PERSONA_DIR, personaId);
  const parsed = PersonasConfigSchema.parse(raw);
  const persona = parsed.personas.find((entry) => entry.id === personaId);
  if (!persona) throw new Error(`Persona "${personaId}" missing from ${personaId}.yaml`);
  return persona;
}

export async function loadScenario(scenarioId: string): Promise<Scenario> {
  // Curated (generic + hand-written) and console-created scenarios are one file each, named
  // `<id>.yaml`. Discover scenarios live in a per-app batch plan file, so fall back to
  // scanning those. A generated draft stays runnable before it is ever promoted.
  for (const dir of [SCENARIO_DIR, path.join(SCENARIO_DIR, "custom"), path.join(SCENARIO_DIR, "regress")]) {
    try {
      const raw = await readInputYaml(dir, scenarioId);
      const { value } = resolveEnvDeep(raw);
      const scenario = extractScenario(scenarioId, value);
      if (scenario) return scenario;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const dir of [path.join(SCENARIO_DIR, "generated"), path.join(SCENARIO_DIR, "generated", "legacy")]) {
    const found = await findScenarioInBatch(dir, scenarioId);
    if (found) return found;
  }
  throw new Error(`Scenario "${scenarioId}" not found in ${SCENARIO_DIR}`);
}

/** The file's `scenarios[]` may hold many; a hit is only a real one when the id matches. */
function extractScenario(id: string, raw: unknown): Scenario | null {
  const parsed = ScenariosConfigSchema.parse(raw);
  return parsed.scenarios.find((entry) => entry.id === id) ?? null;
}

/** Scan a directory of `*.yaml` batch files for the scenario with the given id. */
async function findScenarioInBatch(dir: string, scenarioId: string): Promise<Scenario | null> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"));
  } catch {
    return null;
  }
  for (const name of names) {
    let raw: unknown;
    try {
      raw = YAML.parse(await readFile(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    const { value } = resolveEnvDeep(raw);
    const hit = extractScenario(scenarioId, value);
    if (hit) return hit;
  }
  return null;
}
