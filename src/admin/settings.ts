import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import {
  ADHOC_MODEL_FILE,
  loadModelShape,
  mergeModelProfile,
  readModelOverrides,
  resolveEnvDeep,
  ROOT,
  type ModelFileShape,
  type ModelOverrides,
} from "../config/load.ts";
import { ModelConfigSchema, SafetyConfigSchema } from "../config/schema.ts";
import { setSectionScalars } from "../config/yaml-edit.ts";
import { JUDGE_PROMPT_VERSION } from "../oracle/judge.ts";

/**
 * Settings the console may change: which model runs, how the gateway is reached, and how much a
 * run is allowed to cost.
 *
 * Three deliberate rules:
 *  - Credentials never travel to the browser. The view reports "set / not set" plus a masked
 *    hint; a submitted key goes straight into `.env` and is never echoed back.
 *  - Handwritten config stays handwritten. Model edits are written to `model.adhoc.yaml` and
 *    layered over `model.yaml`; cost edits rewrite only the scalar lines they own, so every
 *    explanatory comment in `safety.yaml` survives.
 *  - Everything is validated against the same zod schemas the runner uses, so the page cannot
 *    save a profile that fails at run time.
 */

export class SettingsError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** API dialects the bundled model client actually implements. */
export const SUPPORTED_APIS = [
  { id: "openai-completions", label: "OpenAI 兼容（/chat/completions）" },
  { id: "anthropic-messages", label: "Anthropic 兼容（/v1/messages）" },
  { id: "openai-responses", label: "OpenAI Responses（/responses）" },
] as const;

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_ATTEMPTS = 5;

export interface GatewaySettingsView {
  base_url: string | null;
  base_url_ref: string | null;
  base_url_env: string | null;
  api: string;
  api_key_env: string | null;
  api_key_set: boolean;
  /** Masked for display only: prefix + last 4, never the whole secret. */
  api_key_hint: string | null;
  timeout_ms: number;
  attempts: number;
  supported_apis: Array<{ id: string; label: string }>;
  env_file: string;
  env_file_exists: boolean;
}

export interface ModelRowView {
  name: string;
  source: "file" | "console";
  /** A console entry is shadowing the same name in the handwritten file. */
  overridden: boolean;
  active: boolean;
  model_id: string | null;
  snapshot: string | null;
  provider: string | null;
  api: string | null;
  base_url: string | null;
  temperature: number | null;
  top_p: number | null;
  max_tokens: number | null;
  context_window: number | null;
  /** Unit price used to turn tokens into dollars; both 0 means cost is never estimated. */
  cost_usd_per_mtok: { input: number; output: number } | null;
  judge: { enabled: boolean; prompt_version: string; model_id: string | null; same_as_agent: boolean } | null;
  usable: boolean;
  note: string | null;
  deletable: boolean;
}

export interface LimitsView {
  max_cost_usd: number | null;
  max_tokens: number | null;
  on_exceed: "abort" | "record";
  file: string;
}

export interface SettingsView {
  gateway: GatewaySettingsView;
  models: { active: string; rows: ModelRowView[] };
  limits: LimitsView;
  judge_prompt_version: string;
  /** Written for the reader: where each edit lands, so nothing looks like it changed in place. */
  files: { model: string; model_overrides: string; env: string; safety: string };
}

/* ------------------------------ read side ------------------------------ */

/** `"$PI_EVAL_BASE_URL"` → `PI_EVAL_BASE_URL`; a literal value → null. */
export function envRefName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = /^\$\{?([A-Z0-9_]+)\}?$/.exec(raw.trim());
  return match ? match[1]! : null;
}

function maskSecret(value: string | undefined): string | null {
  if (!value) return null;
  const visible = 4;
  if (value.length <= visible + 3) return "已设置";
  return `${value.slice(0, 3)}…${value.slice(-visible)}（${value.length} 字符）`;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Every read/write takes a root so tests can point the whole page at a scratch project. */
export function settingsConfigDir(root: string = ROOT): string {
  return path.join(root, "eval", "config");
}

export function dotenvPath(root: string = ROOT): string {
  return path.join(root, ".env");
}

async function readDotenv(root: string): Promise<{ text: string; exists: boolean }> {
  const text = await readText(dotenvPath(root));
  return { text: text ?? "", exists: text !== null };
}

/** Reads one key out of a dotenv body without calling `process.loadEnvFile` again. */
export function dotenvValue(text: string, key: string): string | null {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`, "m");
  const match = pattern.exec(text);
  if (!match) return null;
  const raw = (match[1] ?? "").trim();
  const unquoted = /^(['"])(.*)\1$/.exec(raw);
  return (unquoted ? unquoted[2] : raw) || null;
}

/** Rewrites one key in place, appends it when missing, and never touches the other lines. */
export function upsertDotenv(text: string, key: string, value: string): { text: string; action: "changed" | "added" } {
  const lines = text.split(/\r?\n/);
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  let found = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (!pattern.test(lines[index] ?? "")) continue;
    lines[index] = `${key}=${value}`;
    found = true;
    break;
  }
  if (!found) {
    // Drop a single trailing empty line so repeated saves do not grow the file.
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(`${key}=${value}`, "");
  }
  return { text: lines.join("\n"), action: found ? "changed" : "added" };
}

function buildRows(
  shaped: ModelFileShape,
  env: NodeJS.ProcessEnv,
  options: { fileProfiles: string[]; overrides: ModelOverrides; active: string },
): ModelRowView[] {
  return Object.keys(shaped.profiles).map((name) => {
    const raw = mergeModelProfile(shaped, name);
    const { value, unresolved } = resolveEnvDeep(raw, env);
    const parsed = ModelConfigSchema.safeParse(value);
    const judgeRaw = (raw.judge ?? {}) as Record<string, unknown>;
    const agentModel = typeof raw.model_id === "string" ? raw.model_id : null;
    const judgeModel = typeof judgeRaw.model_id === "string" ? judgeRaw.model_id : null;
    const source: "file" | "console" = options.fileProfiles.includes(name) ? "file" : "console";
    return {
      name,
      source,
      // A console entry with the same name as a handwritten one shadows it; deleting the
      // console entry is then "revert", not "remove".
      overridden: Object.hasOwn(options.overrides.profiles, name),
      active: name === options.active,
      model_id: parsed.success ? parsed.data.model_id : agentModel,
      // Prefer the resolved value: `$PI_EVAL_MODEL_SNAPSHOT` is not something a reader can judge.
      snapshot: parsed.success ? parsed.data.snapshot : typeof raw.snapshot === "string" ? raw.snapshot : null,
      provider: typeof raw.provider === "string" ? raw.provider : null,
      api: typeof raw.api === "string" ? raw.api : null,
      base_url: typeof raw.base_url === "string" && !envRefName(raw.base_url) ? raw.base_url : null,
      temperature: typeof raw.temperature === "number" ? raw.temperature : null,
      top_p: typeof raw.top_p === "number" ? raw.top_p : null,
      max_tokens: typeof raw.max_tokens === "number" ? raw.max_tokens : null,
      context_window: typeof raw.context_window === "number" ? raw.context_window : null,
      cost_usd_per_mtok: parsed.success ? { ...parsed.data.cost_usd_per_mtok } : null,
      judge: typeof judgeRaw.enabled === "boolean"
        ? {
          enabled: judgeRaw.enabled,
          prompt_version: typeof judgeRaw.prompt_version === "string" ? judgeRaw.prompt_version : "none",
          model_id: judgeModel,
          // No judge model at all means the agent reviews itself.
          same_as_agent: !judgeModel || judgeModel === agentModel,
        }
        : null,
      usable: !unresolved.length && parsed.success,
      note: parsed.success
        ? unresolved.length ? `缺少环境变量 ${unresolved.join("、")}` : null
        : parsed.error.issues.map((issue) => `${issue.path.join(".") || "配置"}: ${issue.message}`).join("；"),
      deletable: Object.hasOwn(options.overrides.profiles, name) && name !== options.active,
    };
  });
}

export interface PricingView {
  input: number;
  output: number;
  /** False when both unit prices are 0: every run reports cost 0 and `max_cost_usd` cannot fire. */
  configured: boolean;
}

/**
 * Unit price of the active model profile, so the console can label cost as "not priced" instead
 * of printing `$0.00` as if the run were free. Null when the model file cannot be parsed.
 */
export async function getPricingView(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): Promise<PricingView | null> {
  try {
    const loaded = await loadModelShape(settingsConfigDir(root));
    const raw = mergeModelProfile(loaded.shaped, loaded.shaped.active);
    const { value } = resolveEnvDeep(raw, env);
    const parsed = ModelConfigSchema.safeParse(value);
    if (!parsed.success) return null;
    const price = parsed.data.cost_usd_per_mtok;
    return { input: price.input, output: price.output, configured: price.input > 0 || price.output > 0 };
  } catch {
    return null;
  }
}

export async function getSettings(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): Promise<SettingsView> {
  const loaded = await loadModelShape(settingsConfigDir(root));
  const { text: dotenv, exists } = await readDotenv(root);
  const baseUrlRef = loaded.shaped.defaults.base_url;
  const baseUrlEnv = envRefName(baseUrlRef);
  const apiKeyRef = loaded.shaped.defaults.api_key;
  const apiKeyEnv = envRefName(apiKeyRef);
  const apiKeyValue = apiKeyEnv
    ? env[apiKeyEnv] ?? dotenvValue(dotenv, apiKeyEnv) ?? undefined
    : typeof apiKeyRef === "string" ? apiKeyRef : undefined;
  const active = loaded.shaped.active;
  const limits = await readLimitSettings(root);

  return {
    gateway: {
      base_url: baseUrlEnv ? env[baseUrlEnv] ?? dotenvValue(dotenv, baseUrlEnv) : typeof baseUrlRef === "string" ? baseUrlRef : null,
      base_url_ref: typeof baseUrlRef === "string" ? baseUrlRef : null,
      base_url_env: baseUrlEnv,
      api: typeof loaded.shaped.defaults.api === "string" ? loaded.shaped.defaults.api : "openai-completions",
      api_key_env: apiKeyEnv,
      api_key_set: Boolean(apiKeyValue),
      api_key_hint: maskSecret(apiKeyValue),
      timeout_ms: Number(env.PI_EVAL_GATEWAY_TIMEOUT_MS ?? dotenvValue(dotenv, "PI_EVAL_GATEWAY_TIMEOUT_MS") ?? DEFAULT_TIMEOUT_MS),
      attempts: Number(env.PI_EVAL_GATEWAY_ATTEMPTS ?? dotenvValue(dotenv, "PI_EVAL_GATEWAY_ATTEMPTS") ?? DEFAULT_ATTEMPTS),
      supported_apis: SUPPORTED_APIS.map((entry) => ({ ...entry })),
      env_file: ".env",
      env_file_exists: exists,
    },
    models: {
      active,
      rows: buildRows(loaded.shaped, env, {
        fileProfiles: loaded.fileProfiles,
        overrides: loaded.overrides,
        active,
      }),
    },
    limits,
    judge_prompt_version: JUDGE_PROMPT_VERSION,
    files: {
      model: "eval/config/model.yaml",
      model_overrides: `eval/config/${ADHOC_MODEL_FILE}`,
      env: ".env",
      safety: "eval/config/safety.yaml",
    },
  };
}

async function readLimitSettings(root: string): Promise<LimitsView> {
  const file = path.join(settingsConfigDir(root), "safety.yaml");
  const text = await readText(file);
  const parsed = text ? YAML.parse(text) as Record<string, unknown> : {};
  const cost = (parsed.cost ?? {}) as Record<string, unknown>;
  const safety = SafetyConfigSchema.parse({ version: 1, ...parsed });
  return {
    max_cost_usd: typeof cost.max_cost_usd === "number" ? cost.max_cost_usd : safety.cost.max_cost_usd ?? null,
    max_tokens: typeof cost.max_tokens === "number" ? cost.max_tokens : safety.cost.max_tokens ?? null,
    on_exceed: safety.cost.on_exceed,
    file: "eval/config/safety.yaml",
  };
}

/* ------------------------------ write side ------------------------------ */

const GatewayInput = z.object({
  base_url: z.string().min(1),
  api: z.string().min(1),
  api_key: z.string().min(8).optional(),
  timeout_ms: z.number().int().min(1_000).max(900_000).optional(),
  attempts: z.number().int().min(1).max(10).optional(),
});

export type GatewayInput = z.infer<typeof GatewayInput>;

export interface WriteResult {
  changed: string[];
  files: string[];
}

/**
 * Gateway edits land in `.env` only. The model file keeps its `$VAR` references, so pointing the
 * whole harness at another provider stays a one-line change and no secret ever enters YAML.
 */
export async function saveGatewaySettings(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
  root: string = ROOT,
): Promise<WriteResult> {
  const parsed = GatewayInput.safeParse(input);
  if (!parsed.success) {
    throw new SettingsError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "参数"}: ${issue.message}`).join("；"));
  }
  const value = parsed.data;
  const url = (() => {
    try {
      return new URL(value.base_url);
    } catch {
      throw new SettingsError(`网关地址不是合法 URL：${value.base_url}`);
    }
  })();
  if (!/^https?:$/.test(url.protocol)) throw new SettingsError("网关地址必须是 http:// 或 https://");
  if (!SUPPORTED_APIS.some((entry) => entry.id === value.api)) {
    throw new SettingsError(`不支持的接口格式 ${value.api}；可选：${SUPPORTED_APIS.map((entry) => entry.id).join(", ")}`);
  }

  const loaded = await loadModelShape(settingsConfigDir(root));
  const baseUrlEnv = envRefName(loaded.shaped.defaults.base_url);
  const apiKeyEnv = envRefName(loaded.shaped.defaults.api_key);
  if (!baseUrlEnv) {
    throw new SettingsError("model.yaml 的 defaults.base_url 是写死的地址，控制台只改环境变量；请先把它改成 $PI_EVAL_BASE_URL 之类的引用", 409);
  }
  if (value.api_key && !apiKeyEnv) {
    throw new SettingsError("model.yaml 的 defaults.api_key 是写死的值，控制台无法替换；请先改成环境变量引用", 409);
  }

  const current = await readDotenv(root);
  let text = current.text;
  const changed: string[] = [];
  const writes: Array<[string, string]> = [[baseUrlEnv, value.base_url.replace(/\/$/, "")]];
  if (value.timeout_ms !== undefined) writes.push(["PI_EVAL_GATEWAY_TIMEOUT_MS", String(value.timeout_ms)]);
  if (value.attempts !== undefined) writes.push(["PI_EVAL_GATEWAY_ATTEMPTS", String(value.attempts)]);
  if (value.api_key && apiKeyEnv) writes.push([apiKeyEnv, value.api_key]);

  for (const [key, next] of writes) {
    const result = upsertDotenv(text, key, next);
    text = result.text;
    changed.push(key);
  }

  const file = dotenvPath(root);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text.endsWith("\n") ? text : `${text}\n`, "utf8");
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, text, "utf8");
    await rm(tmp, { force: true }).catch(() => undefined);
  }

  // The admin process already loaded .env at startup; keep its own copy in sync so a job it
  // spawns right after the save inherits the new gateway instead of the old one.
  for (const [key, next] of writes) env[key] = next;

  const files = [".env"];
  // The API dialect is a model-file field, not an env var. Persist it in the override layer;
  // otherwise the picker would report success and show the old value after a reload.
  const currentApi = typeof loaded.shaped.defaults.api === "string" ? loaded.shaped.defaults.api : "openai-completions";
  if (value.api !== currentApi) {
    const defaults = { ...(loaded.overrides.defaults ?? {}) };
    if (value.api === loaded.baseDefaults.api) delete defaults.api;
    else defaults.api = value.api;
    await writeModelOverrides({
      ...loaded.overrides,
      defaults: Object.keys(defaults).length ? defaults : undefined,
    }, root);
    changed.push("api");
    files.push(`eval/config/${ADHOC_MODEL_FILE}`);
  }

  return { changed, files };
}

const ProfileInput = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, "档案名只能用字母、数字、点、下划线、连字符"),
  model_id: z.string().min(1),
  snapshot: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  base_url: z.string().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().max(200_000).optional(),
  context_window: z.number().int().positive().max(2_000_000).optional(),
  judge_enabled: z.boolean().optional(),
  judge_model_id: z.string().min(1).optional(),
  judge_snapshot: z.string().min(1).optional(),
  judge_prompt_version: z.string().min(1).optional(),
  activate: z.boolean().optional(),
});

export type ProfileInput = z.infer<typeof ProfileInput>;

function defaultSnapshot(modelId: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `${modelId}@${day}`;
}

/**
 * Cheap structural check before writing: resolve with placeholders for missing env vars, so a
 * profile can still be saved when `.env` is incomplete, but a wrong shape is rejected here
 * instead of at the first run.
 */
function validateMergedProfile(shaped: ModelFileShape, name: string): string[] {
  const merged = mergeModelProfile(shaped, name);
  const probe = resolveEnvDeep(merged, process.env);
  const fill = Object.fromEntries(probe.unresolved.map((key) => [key, "placeholder"]));
  const { value } = resolveEnvDeep(merged, { ...process.env, ...fill });
  const parsed = ModelConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new SettingsError(
      `档案校验失败：${parsed.error.issues.map((issue) => `${issue.path.join(".") || "配置"}: ${issue.message}`).join("；")}`,
    );
  }
  return probe.unresolved;
}

/**
 * `active: main` is what model.yaml already says; writing it again would leave an override file
 * behind after the last console profile is deleted, which looks like configuration but says
 * nothing. Dropping the redundant key lets the file disappear instead.
 */
function normalizeActive(next: ModelOverrides, baseActive: string): ModelOverrides {
  return next.active === baseActive ? { ...next, active: undefined } : next;
}

async function writeModelOverrides(next: ModelOverrides, root: string): Promise<string> {
  const file = path.join(settingsConfigDir(root), ADHOC_MODEL_FILE);
  // Nothing left to say → remove the file, so a "delete everything" does not leave an empty
  // document behind that looks like a configured override layer.
  const empty = !Object.keys(next.profiles).length && !next.removed.length && !next.active
    && !(next.defaults && Object.keys(next.defaults).length);
  if (empty) {
    await rm(file, { force: true });
    return `eval/config/${ADHOC_MODEL_FILE}`;
  }
  const document: Record<string, unknown> = { version: 1 };
  if (next.active) document.active = next.active;
  if (next.defaults && Object.keys(next.defaults).length) document.defaults = next.defaults;
  if (next.removed.length) document.removed = next.removed;
  document.profiles = next.profiles;
  const header = [
    "# 由后台「设置」页写入，请优先在页面上改；手写也行，格式与 model.yaml 的 profiles 一致。",
    "# 这里的档案会覆盖 model.yaml 里的同名档案；model.yaml 原件保持不变。",
    "",
  ].join("\n");
  const payload = `${header}${YAML.stringify(document)}`;
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, payload, "utf8");
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, payload, "utf8");
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return `eval/config/${ADHOC_MODEL_FILE}`;
}

export async function saveModelProfile(
  input: unknown,
  root: string = ROOT,
): Promise<WriteResult & { unresolved: string[] }> {
  const parsed = ProfileInput.safeParse(input);
  if (!parsed.success) {
    throw new SettingsError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "参数"}: ${issue.message}`).join("；"));
  }
  const value = parsed.data;
  const overrides = await readModelOverrides(settingsConfigDir(root));
  const base = await loadModelShape(settingsConfigDir(root));
  // Base the untouched fields on the *merged* profile: writing a console override for `main`
  // must not drop the judge model that lives in `defaults`.
  const inherited = (() => {
    try {
      return mergeModelProfile(base.shaped, value.name) as Record<string, unknown>;
    } catch {
      return {} as Record<string, unknown>;
    }
  })();
  const inheritedJudge = (inherited.judge ?? {}) as Record<string, unknown>;
  const judgeEnabled = value.judge_enabled ?? inheritedJudge.enabled === true;
  const judgeModelId = value.judge_model_id
    ?? (typeof inheritedJudge.model_id === "string" ? inheritedJudge.model_id : undefined);

  const profile: Record<string, unknown> = {
    model_id: value.model_id,
    snapshot: value.snapshot ?? defaultSnapshot(value.model_id),
    temperature: value.temperature ?? (typeof inherited.temperature === "number" ? inherited.temperature : 0),
    top_p: value.top_p ?? (typeof inherited.top_p === "number" ? inherited.top_p : 1),
    max_tokens: value.max_tokens ?? (typeof inherited.max_tokens === "number" ? inherited.max_tokens : 8192),
    context_window: value.context_window ?? (typeof inherited.context_window === "number" ? inherited.context_window : 128_000),
  };
  if (value.provider) profile.provider = value.provider;
  if (value.base_url) profile.base_url = value.base_url;
  profile.judge = {
    enabled: judgeEnabled,
    prompt_version: judgeEnabled
      ? value.judge_prompt_version
        ?? (typeof inheritedJudge.prompt_version === "string" ? inheritedJudge.prompt_version : JUDGE_PROMPT_VERSION)
      : "none",
    model: "same_as_agent",
    ...(judgeModelId
      ? { model_id: judgeModelId, snapshot: value.judge_snapshot ?? defaultSnapshot(judgeModelId) }
      : {}),
  };

  const next: ModelOverrides = {
    ...overrides,
    profiles: { ...overrides.profiles, [value.name]: profile },
    removed: overrides.removed.filter((name) => name !== value.name),
  };
  if (value.activate) next.active = value.name;

  const probeShape: ModelFileShape = {
    defaults: base.shaped.defaults,
    profiles: { ...base.shaped.profiles, [value.name]: profile },
    active: next.active ?? base.shaped.active,
  };
  const unresolved = validateMergedProfile(probeShape, value.name);

  const file = await writeModelOverrides(normalizeActive(next, base.baseActive), root);
  const writes: string[] = [file];
  if (value.activate) writes.push("eval/config/model.yaml（active 由覆盖层接管，原件不改）");
  return { changed: [value.name], files: writes, unresolved };
}

export async function activateModelProfile(name: string, root: string = ROOT): Promise<WriteResult> {
  if (!name) throw new SettingsError("缺少档案名");
  const loaded = await loadModelShape(settingsConfigDir(root));
  if (!loaded.shaped.profiles[name]) throw new SettingsError(`没有名为 ${name} 的模型档案`, 404);
  const next = normalizeActive({ ...loaded.overrides, active: name }, loaded.baseActive);
  const file = await writeModelOverrides(next, root);
  return { changed: [name], files: [file] };
}

/**
 * Deleting a console profile removes the whole entry. Deleting the override of a file profile
 * reverts to the handwritten definition instead. The active profile is never removed in place:
 * a run silently switching models is worse than an explicit switch first.
 */
export async function deleteModelProfile(name: string, root: string = ROOT): Promise<WriteResult> {
  const { shaped, fileProfiles, baseActive } = await loadModelShape(settingsConfigDir(root));
  const overrides = await readModelOverrides(settingsConfigDir(root));
  if (!Object.hasOwn(overrides.profiles, name)) {
    // Report the real reason first: "nothing to delete here" is more useful than "it is active".
    throw new SettingsError(
      fileProfiles.includes(name)
        ? `${name} 写在手写的 model.yaml 里，控制台没有它的覆盖层；请直接改文件`
        : `没有名为 ${name} 的控制台档案`,
      404,
    );
  }
  if (shaped.active === name) throw new SettingsError("当前生效的档案不能删除，请先把别的档案设为生效", 409);
  const profiles = { ...overrides.profiles };
  delete profiles[name];
  const file = await writeModelOverrides(normalizeActive({ ...overrides, profiles }, baseActive), root);
  return { changed: [name], files: [file] };
}

const LimitsInput = z.object({
  max_cost_usd: z.number().min(0).max(1_000).nullable().optional(),
  max_tokens: z.number().int().min(1_000).max(10_000_000).nullable().optional(),
  on_exceed: z.enum(["abort", "record"]).optional(),
});

export type LimitsInput = z.infer<typeof LimitsInput>;

/**
 * Cost limits are edited line by line in `safety.yaml`. The file's comments are the manual for
 * these knobs, so a parse/stringify round trip would quietly delete the documentation.
 */
export async function saveLimitSettings(input: unknown, root: string = ROOT): Promise<WriteResult> {
  const parsed = LimitsInput.safeParse(input);
  if (!parsed.success) {
    throw new SettingsError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "参数"}: ${issue.message}`).join("；"));
  }
  const value = parsed.data;
  const file = path.join(settingsConfigDir(root), "safety.yaml");
  const text = await readText(file);
  if (text === null) throw new SettingsError("找不到 eval/config/safety.yaml", 404);

  const values: Record<string, string | number> = {};
  if (value.max_cost_usd !== undefined) {
    // `null` means "no money cap"; the key is removed rather than written as an empty value.
    if (value.max_cost_usd === null) {
      throw new SettingsError("取消费用上限请直接改 safety.yaml 删除该行：控制台只改数值，避免误删注释");
    }
    values.max_cost_usd = value.max_cost_usd;
  }
  if (value.max_tokens !== undefined) {
    if (value.max_tokens === null) throw new SettingsError("取消 token 上限请直接改 safety.yaml 删除该行");
    values.max_tokens = value.max_tokens;
  }
  if (value.on_exceed !== undefined) values.on_exceed = value.on_exceed;
  if (!Object.keys(values).length) throw new SettingsError("没有要保存的字段");

  const result = setSectionScalars(text, "cost", values);
  const forCheck = YAML.parse(result.text) as Record<string, unknown>;
  SafetyConfigSchema.parse({ version: 1, ...forCheck });

  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, result.text.endsWith("\n") ? result.text : `${result.text}\n`, "utf8");
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, result.text, "utf8");
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return { changed: [...result.changed, ...result.added], files: ["eval/config/safety.yaml"] };
}
