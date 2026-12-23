import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { AppConfigSchema, AppsConfigSchema, type AppConfig } from "../config/schema.ts";
import { CONFIG_DIR, ROOT, saveAdhocApp, saveAdhocApps } from "../config/load.ts";
import { pathExists } from "../util/async.ts";

/**
 * Test targets are first-class objects. The curated file is handwritten; targets added from
 * the admin form (or `discover --url/--exe`) live in apps.adhoc.yaml so the curated config
 * stays reviewable and an ad-hoc target remains reproducible for the runs it generated.
 */

export const CURATED_APPS_FILE = "apps.yaml";
export const ADHOC_APPS_FILE = "apps.adhoc.yaml";
export const GENERATED_SCENARIO_DIR = path.join(ROOT, "eval", "scenarios", "generated");

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export type TargetOrigin = "curated" | "adhoc";

export interface TargetRecord {
  id: string;
  kind: "web" | "winforms";
  platform: "web" | "desktop";
  url: string | null;
  executable: string | null;
  api_base_url: string;
  feature: string;
  has_login: boolean;
  login_provision: "api" | "static" | null;
  /** Username prefix is safe to show; passwords are never returned to the console. */
  login_username: string | null;
  window_title: string | null;
  process_name: string | null;
  managed_env: boolean;
  /** Coarse visual grouping: hostname for web, window title / exe name for desktop. */
  group: string;
  /** True when the target has an auth.storage_state configured for login reuse. */
  auth_configured: boolean;
  origin: TargetOrigin;
  config_file: string;
  /** ISO time the console added this target; null for hand-written apps.yaml entries. */
  added_at: string | null;
  /** All targets are editable; curated ones are edited via an override in apps.adhoc.yaml. */
  editable: boolean;
}

export interface CreateTargetInput {
  id?: string;
  kind?: "web" | "winforms";
  url?: string;
  api_base_url?: string;
  executable?: string;
  process_name?: string;
  window_title?: string;
  username?: string;
  password?: string;
  provision?: "api" | "static";
  register_path?: string;
  feature?: string;
  managed_env?: boolean;
  /** Generate a runnable smoke scenario into eval/scenarios/generated/. Defaults to true. */
  generate_scenario?: boolean;
}

export interface CreateTargetResult {
  target: TargetRecord;
  file: string;
  scenario_id: string | null;
  scenario_file: string | null;
}

export interface SmokeScenarioDraft {
  id: string;
  file: string;
  yaml: string;
}

class TargetError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function fail(message: string, status = 400): never {
  throw new TargetError(message, status);
}

function slugify(value: string, fallback: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || fallback;
}

function requireHttpUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return fail(`${label} 需要完整地址（含 http/https）：${value}`);
  }
  if (!/^https?:$/.test(parsed.protocol)) fail(`${label} 只支持 http/https：${value}`);
  return parsed;
}

async function readApps(file: string): Promise<AppConfig[]> {
  try {
    const raw = YAML.parse(await readFile(path.join(CONFIG_DIR, file), "utf8")) as unknown;
    return AppsConfigSchema.parse(raw).apps;
  } catch {
    // A missing or empty adhoc file is normal; curated files are validated by the harness.
    return [];
  }
}

function targetGroup(app: AppConfig): string {
  if (app.kind === "web") {
    try {
      return new URL(app.url ?? "").hostname.replace(/^www\./, "");
    } catch {
      return "网站";
    }
  }
  const fromTitle = app.window_title?.trim();
  if (fromTitle) return fromTitle;
  if (app.executable) return path.basename(app.executable, path.extname(app.executable));
  return "桌面程序";
}

function toRecord(app: AppConfig, origin: TargetOrigin, file: string): TargetRecord {
  return {
    id: app.id,
    kind: app.kind,
    platform: app.kind === "web" ? "web" : "desktop",
    url: app.url ?? null,
    executable: app.executable ?? null,
    api_base_url: app.api_base_url,
    feature: app.feature,
    has_login: Boolean(app.login),
    login_provision: app.login?.provision ?? null,
    login_username: app.login?.username_prefix ?? null,
    window_title: app.window_title ?? null,
    process_name: app.process_name ?? null,
    managed_env: app.managed_env,
    group: targetGroup(app),
    auth_configured: Boolean(app.auth),
    origin,
    config_file: `eval/config/${file}`,
    added_at: app.added_at ?? null,
    editable: true,
  };
}

/**
 * Pure merge of the two config files, so the console's "what is a target" rule can be tested
 * without touching disk. A hidden ad-hoc entry is a tombstone: it never becomes a target and
 * never shows the curated record underneath it.
 */
export function mergeTargets(curated: AppConfig[], adhoc: AppConfig[]): TargetRecord[] {
  const curatedIds = new Set(curated.map((app) => app.id));
  const overrides = new Map(adhoc.map((app) => [app.id, app]));
  return [
    ...curated.flatMap((app) => {
      const override = overrides.get(app.id);
      if (override?.hidden) return [];
      return [override
        ? toRecord(override, "adhoc", ADHOC_APPS_FILE)
        : toRecord(app, "curated", CURATED_APPS_FILE)];
    }),
    ...adhoc
      .filter((app) => !app.hidden && !curatedIds.has(app.id))
      .map((app) => toRecord(app, "adhoc", ADHOC_APPS_FILE)),
  ];
}

export async function listTargets(): Promise<TargetRecord[]> {
  const [curated, adhoc] = await Promise.all([readApps(CURATED_APPS_FILE), readApps(ADHOC_APPS_FILE)]);
  return mergeTargets(curated, adhoc);
}

export async function findTarget(id: string): Promise<TargetRecord | null> {
  return (await listTargets()).find((target) => target.id === id) ?? null;
}

/** Effective config for an id, including an ad-hoc override of a curated target. */
async function findTargetConfig(id: string): Promise<{ app: AppConfig; origin: TargetOrigin } | null> {
  const [curated, adhoc] = await Promise.all([readApps(CURATED_APPS_FILE), readApps(ADHOC_APPS_FILE)]);
  const override = adhoc.find((app) => app.id === id);
  if (override) return { app: override, origin: "adhoc" };
  const base = curated.find((app) => app.id === id);
  return base ? { app: base, origin: "curated" } : null;
}

function inferId(input: CreateTargetInput): string {
  if (input.id) return input.id.trim().toLowerCase();
  if (input.url) {
    const parsed = requireHttpUrl(input.url, "url");
    return `web-${slugify(parsed.hostname, "site")}${parsed.port ? `-${parsed.port}` : ""}`;
  }
  if (input.executable) {
    return `desktop-${slugify(path.basename(input.executable, path.extname(input.executable)), "app")}`;
  }
  return fail("需要 url（网站）或 executable（桌面程序）");
}

function smokeGoal(app: AppConfig): string {
  if (app.kind === "web") {
    return `打开 ${app.url}，确认页面正常加载并能看到主要界面元素；不需要完成业务操作，只要确认站点可访问、没有报错或空白页。`;
  }
  return `启动 ${app.executable} 并停留在主界面，确认窗口正常打开、主要控件可见；不需要完成业务操作。`;
}

/** Pure: the draft is validated by ScenariosConfigSchema in tests before anything is written. */
export function buildSmokeScenario(app: AppConfig): SmokeScenarioDraft {
  const id = `${app.id}-smoke`;
  const yaml = YAML.stringify({
    version: 1,
    scenarios: [{
      id,
      app: app.id,
      feature: app.feature,
      platform: app.kind === "web" ? "web" : "desktop",
      mode: "explore",
      persona_refs: ["p-lowtech-lowpatience-search"],
      seed: 20261127,
      goal: smokeGoal(app),
      action_mode: "physical",
      // No hard expects for an unknown target; goal_judge decides, so the schema's
      // "hard needs expect" rule is satisfied via resolveOracle -> goal_judge.
      goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
      tags: ["smoke", "generated", "target"],
    }],
  });
  return {
    id,
    file: path.relative(ROOT, path.join(GENERATED_SCENARIO_DIR, `${id}.yaml`)).replace(/\\/g, "/"),
    yaml,
  };
}

async function writeSmokeScenario(app: AppConfig, force = false): Promise<SmokeScenarioDraft> {
  const draft = buildSmokeScenario(app);
  const full = path.join(ROOT, draft.file);
  if (!force && await pathExists(full)) return draft;
  await mkdir(GENERATED_SCENARIO_DIR, { recursive: true });
  if (force) {
    const tmp = `${full}.${process.pid}.tmp`;
    await writeFile(tmp, draft.yaml, "utf8");
    await rename(tmp, full);
    return draft;
  }
  try {
    await writeFile(full, draft.yaml, { encoding: "utf8", flag: "wx" });
  } catch {
    // Another writer created it first; the existing draft is still valid.
    return draft;
  }
  return draft;
}

/**
 * Pure validation + construction, so the form's rules can be tested without touching the
 * config files. File-existence checks stay in createTarget (they need the filesystem).
 */
export function buildTargetApp(
  input: CreateTargetInput,
  existing: { curated: AppConfig[]; adhoc: AppConfig[] },
  options?: { allowId?: string },
): AppConfig {
  const kind = input.kind ?? (input.url ? "web" : "winforms");
  const id = inferId(input);
  if (!ID_RE.test(id)) fail("id 只能用小写字母、数字、下划线和连字符，长度 2–64，且以字母或数字开头");
  if (id !== options?.allowId && existing.curated.some((app) => app.id === id)) {
    fail(`id「${id}」已被 eval/config/apps.yaml 占用，请换一个（手工配置请直接编辑）`, 409);
  }
  if (id !== options?.allowId && existing.adhoc.some((app) => app.id === id)) {
    fail(`id「${id}」已存在，请换一个或直接编辑`, 409);
  }

  const hasCredentials = Boolean(input.username?.trim() && input.password);
  let raw: Record<string, unknown>;

  if (kind === "web") {
    if (!input.url) fail("网站目标需要 url");
    const page = requireHttpUrl(input.url, "url");
    const api = input.api_base_url?.trim()
      ? requireHttpUrl(input.api_base_url, "api_base_url")
      : new URL(page.origin);
    const login = hasCredentials
      ? {
          username_prefix: input.username!.trim(),
          password: input.password!,
          provision: input.provision ?? "static",
          register_path: input.register_path?.trim() || (input.provision === "api" ? "/v1/auth/register" : "/"),
        }
      : undefined;
    raw = {
      id,
      kind: "web",
      url: page.toString(),
      api_base_url: api.toString().replace(/\/$/, ""),
      ...(login ? { login } : {}),
      feature: input.feature?.trim() || "discover",
      action_mode: "physical",
      admission_target: "hybrid",
      validation_delay_ms: 0,
      // An externally hosted site must never be started or reset by the harness.
      managed_env: input.managed_env ?? false,
      app_env: {},
      ui_labels: {},
      expect: [],
    };
  } else {
    if (!input.executable) fail("桌面目标需要 executable（可执行文件绝对路径）");
    const executable = path.isAbsolute(input.executable)
      ? path.resolve(input.executable)
      : path.resolve(ROOT, input.executable);
    if (!input.window_title?.trim()) fail("桌面目标需要 window_title（窗口标题片段，用于定位窗口）");
    const api = input.api_base_url?.trim()
      ? requireHttpUrl(input.api_base_url, "api_base_url")
      : new URL("http://127.0.0.1:1");
    raw = {
      id,
      kind: "winforms",
      executable,
      process_name: input.process_name?.trim() || path.basename(executable, path.extname(executable)),
      window_title: input.window_title.trim(),
      api_base_url: api.toString().replace(/\/$/, ""),
      feature: input.feature?.trim() || "discover",
      action_mode: "physical",
      admission_target: "ready_uia",
      validation_delay_ms: 0,
      managed_env: input.managed_env ?? false,
      app_env: {},
      ui_labels: {},
      expect: [],
    };
  }

  const parsed = AppConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail(`配置校验失败：${[issue?.path.join("."), issue?.message].filter(Boolean).join(" ")}`, 400);
  }
  return parsed.data;
}

/** Validates a form submission and persists it as an ad-hoc app. */
export async function createTarget(input: CreateTargetInput): Promise<CreateTargetResult> {
  const [curated, adhoc] = await Promise.all([readApps(CURATED_APPS_FILE), readApps(ADHOC_APPS_FILE)]);
  const kind = input.kind ?? (input.url ? "web" : "winforms");
  if (kind === "winforms" && input.executable) {
    const executable = path.isAbsolute(input.executable)
      ? path.resolve(input.executable)
      : path.resolve(ROOT, input.executable);
    if (!(await pathExists(executable))) fail(`找不到可执行文件：${executable}`);
  }
  const app = buildTargetApp(input, { curated, adhoc });
  const stamped: AppConfig = { ...app, added_at: new Date().toISOString() };
  const file = await saveAdhocApp(stamped);
  const scenario = input.generate_scenario === false ? null : await writeSmokeScenario(stamped);
  return {
    target: toRecord(stamped, "adhoc", ADHOC_APPS_FILE),
    file: path.relative(ROOT, file).replace(/\\/g, "/"),
    scenario_id: scenario?.id ?? null,
    scenario_file: scenario?.file ?? null,
  };
}

export type UpdateTargetInput = Partial<CreateTargetInput>;

function inputFromApp(app: AppConfig): CreateTargetInput {
  return {
    id: app.id,
    kind: app.kind,
    url: app.url,
    executable: app.executable,
    process_name: app.process_name,
    window_title: app.window_title,
    api_base_url: app.api_base_url,
    feature: app.feature,
    managed_env: app.managed_env,
    username: app.login?.username_prefix,
    password: app.login?.password,
    provision: app.login?.provision,
    register_path: app.login?.register_path,
    generate_scenario: false,
  };
}

/** Rebuild from validated form values, but keep harness-owned fields the form does not expose. */
export function mergeTargetApp(
  base: AppConfig,
  input: UpdateTargetInput,
  existing: { curated: AppConfig[]; adhoc: AppConfig[] },
): AppConfig {
  const built = buildTargetApp({ ...inputFromApp(base), ...input, id: base.id }, existing, { allowId: base.id });
  const merged: AppConfig = {
    ...base,
    ...built,
    // These belong to the harness, not the target form: canaries, fixtures and custom oracles.
    managed_env: base.managed_env,
    action_mode: base.action_mode,
    admission_target: base.admission_target,
    validation_delay_ms: base.validation_delay_ms,
    app_env: base.app_env,
    api_env: base.api_env,
    ui_labels: base.ui_labels,
    expect: base.expect,
  };
  if (built.kind === "web") {
    delete merged.executable;
    delete merged.process_name;
    delete merged.window_title;
  } else {
    delete merged.url;
    delete merged.login;
  }
  // Editing a tombstoned curated target brings it back: the form is the only way to reach it.
  delete merged.hidden;
  if (built.login) {
    merged.login = {
      ...built.login,
      ...(base.login?.seed_sqlite ? { seed_sqlite: base.login.seed_sqlite } : {}),
    };
  }
  return merged;
}

/** Edit any target; the result is an override in apps.adhoc.yaml, never a rewrite of apps.yaml. */
export async function updateTarget(id: string, patch: UpdateTargetInput): Promise<CreateTargetResult> {
  const found = await findTargetConfig(id);
  if (!found) fail(`测试对象不存在：${id}`, 404);
  const [curated, adhoc] = await Promise.all([readApps(CURATED_APPS_FILE), readApps(ADHOC_APPS_FILE)]);
  const changes = { ...patch };
  for (const [key, value] of Object.entries(changes)) {
    // A blank form field means "keep the current value"; booleans and zero stay intact.
    if (value === undefined || value === "") delete (changes as Record<string, unknown>)[key];
  }
  const merged = mergeTargetApp(found.app, changes, { curated, adhoc });
  if (merged.kind === "winforms" && merged.executable) {
    const executable = path.isAbsolute(merged.executable)
      ? path.resolve(merged.executable)
      : path.resolve(ROOT, merged.executable);
    if (!(await pathExists(executable))) fail(`找不到可执行文件：${executable}`);
  }
  const file = await saveAdhocApp(merged);
  // The generated smoke scenario points at the entry URL, so it must follow an edit.
  const scenario = await writeSmokeScenario(merged, true);
  return {
    target: toRecord(merged, "adhoc", ADHOC_APPS_FILE),
    file: path.relative(ROOT, file).replace(/\\/g, "/"),
    scenario_id: scenario.id,
    scenario_file: scenario.file,
  };
}

export interface DeleteTargetResult {
  id: string;
  /** deleted = the only record lived in apps.adhoc.yaml and is gone; hidden = curated entry tombstoned. */
  mode: "deleted" | "hidden";
  file: string;
  smoke_scenario_removed: boolean;
}

export interface TargetRemovalPlan {
  mode: DeleteTargetResult["mode"];
  /** The ad-hoc file contents after removal. */
  adhoc: AppConfig[];
  /** Curated targets are tombstoned with `hidden: true`; null for a plain deletion. */
  tombstone: AppConfig | null;
}

/** Pure removal plan: what apps.adhoc.yaml must look like after the console deletes `app`. */
export function planTargetRemoval(app: AppConfig, files: { curated: AppConfig[]; adhoc: AppConfig[] }): TargetRemovalPlan {
  const rest = files.adhoc.filter((entry) => entry.id !== app.id);
  if (files.curated.some((entry) => entry.id === app.id)) {
    return { mode: "hidden", adhoc: rest, tombstone: { ...app, hidden: true } };
  }
  return { mode: "deleted", adhoc: rest, tombstone: null };
}

/**
 * Removes a target from the console.
 *
 * apps.yaml is handwritten and reviewable, so a curated entry is never rewritten: the console
 * writes a `hidden: true` override into apps.adhoc.yaml and every reader skips it. An ad-hoc
 * target simply disappears from its own file. Run history is never deleted — those runs stay
 * readable and resurface in the catalog's "unregistered" notice.
 */
export async function deleteTarget(id: string): Promise<DeleteTargetResult> {
  const found = await findTargetConfig(id);
  if (!found) fail(`测试对象不存在：${id}`, 404);
  const [curated, adhoc] = await Promise.all([readApps(CURATED_APPS_FILE), readApps(ADHOC_APPS_FILE)]);
  const plan = planTargetRemoval(found.app, { curated, adhoc });
  const file = plan.tombstone
    ? await saveAdhocApp(plan.tombstone)
    : await saveAdhocApps(plan.adhoc);
  // The smoke scenario is derived from the target; keeping it would leave a scenario whose
  // app no longer resolves. Runs it produced are untouched.
  const smoke = path.join(GENERATED_SCENARIO_DIR, `${id}-smoke.yaml`);
  let smokeRemoved = false;
  if (await pathExists(smoke)) {
    await rm(smoke, { force: true });
    smokeRemoved = true;
  }
  return {
    id,
    mode: plan.mode,
    file: path.relative(ROOT, file).replace(/\\/g, "/"),
    smoke_scenario_removed: smokeRemoved,
  };
}

export { TargetError };
