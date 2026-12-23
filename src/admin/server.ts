import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { listModelProfiles, ROOT } from "../config/load.ts";
import {
  deleteScenario,
  EVAL_DIR,
  getDiscovery,
  getExperiment,
  getOverview,
  getRunDetail,
  getScenarioDetail,
  getStability,
  getJudgeQuality,
  listDiscoveries,
  listExperimentConfigs,
  listExperiments,
  listFeedback,
  listScenarios,
  listTrees,
  loadRunIndex,
  setFeedbackGroupStatus,
  setFlakeOwner,
  updateScenario,
  type RunSummary,
} from "./data.ts";
import { buildServiceTree, listServices } from "../tree/service.ts";
import {
  activateModelProfile,
  deleteModelProfile,
  getPricingView,
  getSettings,
  saveGatewaySettings,
  saveLimitSettings,
  saveModelProfile,
  SettingsError,
} from "./settings.ts";
import { getTargetCatalog, getTargetDetail } from "../targets/catalog.ts";
import { createTarget, deleteTarget, findTarget, TargetError, updateTarget } from "../targets/registry.ts";
import { buildCustomScenario, scenarioYaml, ScenarioInputError } from "../scenarios/custom.ts";
import {
  buildAblationArgs,
  buildDiscoverArgs,
  buildExperimentArgs,
  buildJobArgs,
  buildReproArgs,
  buildVerifyArgs,
  withModelProfile,
  type JobArgs,
} from "./job-args.ts";
import {
  compareRunToBaseline,
  listFindings,
  resolveFindingsFile,
  saveBaselineForRun,
  setFindingStatus,
  WorkflowError,
} from "./workflow.ts";
import { listBaselines } from "../baseline/baseline.ts";
import { buildRunReport, buildTargetReport, runsToCsv } from "../report/test-report.ts";
import {
  exitStatusFor,
  isProcessAlive,
  JOBS_DIR,
  pruneJobs,
  readJobs,
  recoverJob,
  saveJob,
  START_TOLERANCE_MS,
  type JobRecord,
} from "./jobs.ts";
import { describeQueue, WorkerPool } from "./scheduler.ts";
import { resourceKeysFor } from "./resources.ts";

/**
 * Local admin console. Read-only over eval outputs, plus one controlled write action:
 * starting a scenario run (the same CLI a human would use). Bound to 127.0.0.1 by default.
 */

export interface AdminServerOptions {
  port?: number;
  host?: string;
}

interface Job extends JobRecord {
  child?: ChildProcess;
  /** CLI arguments kept in memory so a queued job can be launched once its locks clear. */
  pending?: string[];
}

const jobs = new Map<string, Job>();
const saveTimers = new Map<string, NodeJS.Timeout>();
const MAX_LOG = 12_000;
const MAX_CONCURRENT = 2;
/** Upper bound on the waiting list so a stuck resource cannot grow the ledger without limit. */
const MAX_QUEUED = 32;
const workerPool = new WorkerPool(MAX_CONCURRENT);
const PUBLIC_DIR = path.join(ROOT, "src", "admin", "public");
/**
 * `/files` is a convenience viewer for eval outputs, not a general file server. These
 * directories hold browser storage state, plaintext credentials and job control files;
 * exposing them would turn a localhost console into a credential source for any page
 * that can reach 127.0.0.1.
 */
const SENSITIVE_EVAL_PREFIXES = [
  "auth/",
  "config/",
  "admin/jobs/",
  "scenarios/custom/",
];
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(payload);
}

function sendText(response: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  response.end(body);
}

/** Markdown/CSV downloads: the console links here with `download`, browsers save the file. */
function sendDownload(response: ServerResponse, type: string, filename: string, body: string): void {
  response.writeHead(200, {
    "content-type": type,
    "content-disposition": `attachment; filename="${filename.replace(/[^\w.-]+/g, "-")}"`,
    "cache-control": "no-store",
  });
  response.end(body);
}

/**
 * Ranges are relative to "now" and expressed in the same units the console offers, so a
 * bookmarked `?range=7d` always means "the last seven days", not a frozen date window.
 */
const RANGE_HOURS: Record<string, number> = { "24h": 24, "7d": 168, "30d": 720, "90d": 2160 };

function rangeCutoff(range: string): number | null {
  const hours = RANGE_HOURS[range];
  return hours ? Date.now() - hours * 3_600_000 : null;
}

/** Shared by the runs table, its CSV export, and anything else that mirrors the list filters. */
const RUN_STATES = new Set(["achieved", "false_success", "not_achieved", "blocked", "unknown", "error"]);
/** Who owns a failure: the product, the harness, or the environment. See src/run/attribution.ts. */
const ATTRIBUTIONS = new Set(["pass", "product", "harness", "environment", "unknown"]);

/**
 * `state` filters on the canonical terminal state; `outcome` is the pre-state query key and is
 * still accepted so old bookmarked URLs keep working. `abandoned` only ever meant "harness did
 * not finish" in links, which is `blocked` now.
 */
function stateFilter(params: URLSearchParams): string {
  const raw = params.get("state") ?? params.get("outcome") ?? "";
  const value = raw === "abandoned" ? "blocked" : raw;
  return RUN_STATES.has(value) ? value : "";
}

function filterRuns(runs: RunSummary[], params: URLSearchParams): RunSummary[] {
  const source = params.get("source") ?? "";
  const state = stateFilter(params);
  const rawAttribution = params.get("attribution") ?? "";
  const attribution = ATTRIBUTIONS.has(rawAttribution) ? rawAttribution : "";
  const model = params.get("model") ?? "";
  const range = params.get("range") ?? "";
  const query = (params.get("q") ?? "").toLowerCase();
  const cutoff = rangeCutoff(range);
  return runs.filter((run) => {
    if (source && run.source !== source) return false;
    if (state && run.state !== state) return false;
    if (attribution && run.attribution !== attribution) return false;
    // "__none__" reaches the runs written before a model profile was recorded, so old history
    // stays filterable instead of hiding behind an option that can never match.
    if (model === "__none__" ? run.model_profile !== null : model && run.model_profile !== model) return false;
    if (cutoff !== null) {
      const started = Date.parse(run.started_at);
      // An unparsable timestamp cannot be proven recent, so it drops out of a dated view.
      if (Number.isNaN(started) || started < cutoff) return false;
    }
    if (query && !`${run.scenario_id} ${run.app} ${run.id} ${run.feature} ${run.goal}`.toLowerCase().includes(query)) return false;
    return true;
  });
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error("请求体过大");
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text) as unknown;
}

function jobView(job: Job): Omit<Job, "child" | "pending"> {
  const { child, pending, ...rest } = job;
  return rest;
}

/** Where a run publishes "I am waiting for a human to log in". Job-scoped, next to the ledger. */
const LOGIN_CONTROL_DIR = path.join(JOBS_DIR, "control");

interface LoginRequest {
  evidence?: string;
  url?: string;
  requested_at?: string;
  timeout_ms?: number;
  /** `window` = a separate login window was opened (headless run); absent = in-place pause. */
  mode?: string;
}

async function loginRequestOf(jobId: string): Promise<LoginRequest | null> {
  try {
    return JSON.parse(
      await readFile(path.join(LOGIN_CONTROL_DIR, jobId, "login-required.json"), "utf8"),
    ) as LoginRequest;
  } catch {
    return null;
  }
}

/** A headless run cannot be taken over, so it records the gate instead of pausing. */
interface LoginHint {
  evidence?: string;
  url?: string;
  reason?: string;
  detected_at?: string;
}

async function loginHintOf(jobId: string): Promise<LoginHint | null> {
  try {
    return JSON.parse(
      await readFile(path.join(LOGIN_CONTROL_DIR, jobId, "login-blocked.json"), "utf8"),
    ) as LoginHint;
  } catch {
    return null;
  }
}

/** A running job may be blocked on a captcha; the console needs that without reading run dirs. */
async function jobViewWithLogin(
  job: Job,
): Promise<Omit<Job, "child"> & { login_required: LoginRequest | null; login_hint: LoginHint | null }> {
  const base = jobView(job);
  return {
    ...base,
    login_required: job.status === "running" ? await loginRequestOf(job.id) : null,
    login_hint: await loginHintOf(job.id),
  };
}

function recordOf(job: Job): JobRecord {
  const { child, pending, ...rest } = job;
  void child;
  void pending;
  return rest;
}

/**
 * Log chunks arrive every few hundred milliseconds; writing each one would thrash the disk.
 * A trailing write is scheduled instead, and every status change persists immediately.
 */
function persist(job: Job, immediate = false): void {
  const pending = saveTimers.get(job.id);
  if (pending) {
    clearTimeout(pending);
    saveTimers.delete(job.id);
  }
  if (immediate) {
    void saveJob(recordOf(job)).catch(() => undefined);
    return;
  }
  const timer = setTimeout(() => {
    saveTimers.delete(job.id);
    void saveJob(recordOf(job)).catch(() => undefined);
  }, 800);
  timer.unref?.();
  saveTimers.set(job.id, timer);
}

function appendLog(job: Job, chunk: Buffer): void {
  job.log = `${job.log}${chunk.toString("utf8")}`.slice(-MAX_LOG);
  persist(job);
}

interface StartJobInput {
  kind?: "run" | "case" | "full" | "repro" | "verify" | "experiment" | "ablation" | "discover";
  scenario_id?: string;
  seed?: number | null;
  app?: string;
  run_id?: string;
  finding_id?: string;
  findings_file?: string;
  n?: number;
  replicates?: number | null;
  bootstrap_iters?: number | null;
  config?: string;
  arms?: string[];
  retest_node_id?: string;
  /** Smart onboarding: a bare URL or executable that discover resolves into a target. */
  url?: string;
  executable?: string;
  window_title?: string;
  process_name?: string;
  username?: string;
  password?: string;
  max_surfaces?: number | null;
  budget_ms?: number | null;
  run?: boolean;
  /** Open a visible browser window for this job (human watch / manual login). */
  headed?: boolean;
  /** Model profile for this job only; omitted = the profile the console itself runs on. */
  model_profile?: string;
}

const JOB_KINDS = new Set(["run", "case", "full", "repro", "verify", "experiment", "ablation", "discover"]);

/**
 * Validates a per-job model profile before a slot is spent on it.
 *
 * The CLI reads `--model-profile` before any command touches the config, so an unknown name
 * would otherwise fail inside the child process: the job burns its worker slot and leaves an
 * empty run directory. Missing env vars are rejected here for the same reason — a profile
 * that cannot resolve is a configuration error, not a test result.
 */
async function checkedModelProfile(requested: string | undefined): Promise<string | undefined> {
  const name = (requested ?? "").trim();
  if (!name) return undefined;
  const profiles = await listModelProfiles();
  const found = profiles.find((entry) => entry.name === name);
  if (!found) {
    throw Object.assign(
      new Error(`未知模型档案：${name}（可选：${profiles.map((entry) => entry.name).join(", ")}）`),
      { status: 400 },
    );
  }
  if (found.error || found.unresolved.length) {
    throw Object.assign(
      new Error(`模型档案 ${name} 不可用：${found.error ?? `缺少环境变量 ${found.unresolved.join(", ")}`}`),
      { status: 400 },
    );
  }
  return name;
}

/** Model profiles the console may pin per job, plus which one a plain job would inherit. */
async function modelCatalog(): Promise<{
  active: string | null;
  profiles: Array<{ name: string; model_id: string | null; active: boolean; usable: boolean; note: string | null }>;
}> {
  const profiles = await listModelProfiles();
  return {
    active: profiles.find((entry) => entry.active)?.name ?? null,
    profiles: profiles.map((entry) => ({
      name: entry.name,
      model_id: entry.model_id,
      active: entry.active,
      // Shown but not selectable: a profile with unresolved env vars fails mid-run otherwise.
      usable: !entry.error && entry.unresolved.length === 0,
      note: entry.error ?? (entry.unresolved.length ? `缺少环境变量 ${entry.unresolved.join(", ")}` : null),
    })),
  };
}

async function startJob(input: StartJobInput): Promise<Job> {
  if (input.kind !== undefined && !JOB_KINDS.has(input.kind)) {
    throw Object.assign(new Error(`未知任务类型：${input.kind}`), { status: 400 });
  }
  let built: JobArgs;
  let scenarioId = "";
  let kind: NonNullable<Job["kind"]>;
  let label: string | undefined;
  let runId: string | undefined;
  let app: string | undefined;
  /** Target metadata for lock derivation; filled where the branch already looked it up. */
  let targetPlatform: "web" | "desktop" | undefined;
  let apiBaseUrl: string | undefined;

  if (input.kind === "discover") {
    built = buildDiscoverArgs({
      url: input.url,
      executable: input.executable,
      windowTitle: input.window_title,
      processName: input.process_name,
      username: input.username,
      password: input.password,
      maxSurfaces: input.max_surfaces,
      budgetMs: input.budget_ms,
      run: input.run,
    });
    scenarioId = "discover";
    kind = "discover";
    label = `智能发现 ${input.url || input.executable || ""}`;
  } else if (input.kind === "experiment") {
    const config = (input.config ?? "").trim();
    built = buildExperimentArgs({
      config,
      replicates: input.replicates,
      bootstrapIters: input.bootstrap_iters,
      seed: input.seed,
    });
    scenarioId = path.basename(path.dirname(path.resolve(ROOT, config))) || "experiment";
    kind = "experiment";
    label = `实验 ${scenarioId}`;
  } else if (input.kind === "ablation") {
    const appId = (input.app ?? "").trim();
    const scenario = (input.scenario_id ?? "").trim();
    if (!appId) throw Object.assign(new Error("消融需要指定测试对象"), { status: 400 });
    if (!scenario) throw Object.assign(new Error("消融需要指定场景"), { status: 400 });
    // Without this the CLI only reports the missing scenario after spawning, which burns a job
    // slot and leaves an empty eval/ab/<app>-<ts> directory behind.
    if (!(await listScenarios(true)).some((entry) => entry.id === scenario)) {
      throw Object.assign(new Error(`未知场景：${scenario}`), { status: 404 });
    }
    if (!(await findTarget(appId))) {
      throw Object.assign(new Error(`测试对象不存在：${appId}`), { status: 404 });
    }
    built = buildAblationArgs({ app: appId, scenario, n: input.n, arms: input.arms, seed: input.seed });
    scenarioId = scenario;
    app = appId;
    const ablationTarget = await findTarget(appId);
    targetPlatform = ablationTarget?.platform;
    apiBaseUrl = ablationTarget?.api_base_url;
    kind = "ablation";
    label = `消融 ${appId} · ${scenario}`;
  } else if (input.kind === "repro") {
    const detail = await getRunDetail(input.run_id ?? "").catch(() => null);
    if (!detail) throw Object.assign(new Error(`未知运行：${input.run_id ?? ""}`), { status: 404 });
    const runDir = path.join(ROOT, detail.summary.dir);
    built = buildReproArgs({ runDir });
    scenarioId = detail.summary.scenario_id;
    app = detail.summary.app || undefined;
    kind = "repro";
    runId = detail.summary.run_id || detail.summary.id;
    label = `复现 ${runId}`;
  } else if (input.kind === "verify") {
    const findingsFile = await resolveFindingsFile(input.findings_file ?? "");
    const rel = path.relative(ROOT, findingsFile).replace(/\\/g, "/");
    const found = (await listFindings()).find((item) => item.file === rel && item.finding_id === input.finding_id);
    if (!found) throw Object.assign(new Error(`该 findings 中没有 ${input.finding_id ?? ""}`), { status: 404 });
    built = buildVerifyArgs({ findingsFile, findingId: input.finding_id, n: input.n });
    scenarioId = found.scenario_id;
    app = found.app || undefined;
    kind = "verify";
    label = `确认 ${input.finding_id}`;
  } else {
    const scenarioIdArg = input.scenario_id ?? "";
    const scenarios = await listScenarios(true);
    const scenario = scenarios.find((entry) => entry.id === scenarioIdArg);
    if (!scenario) throw Object.assign(new Error(`未知场景：${scenarioIdArg}`), { status: 404 });
    scenarioId = scenarioIdArg;
    app = input.app && input.app !== "*" ? input.app : undefined;
    const target = app ? await findTarget(app) : null;
    if (app && !target) throw Object.assign(new Error(`测试对象不存在：${app}`), { status: 404 });
    targetPlatform = target?.platform;
    apiBaseUrl = target?.api_base_url;
    built = buildJobArgs({
      scenario,
      app,
      targetPlatform: target?.platform,
      seed: input.seed,
      retestNodeId: input.retest_node_id,
      headed: input.headed,
    });
    kind = scenario.mode === "full" ? "full" : "case";
  }

  // Pinned per job: the CLI reads --model-profile before touching model.yaml and exports it as
  // PI_EVAL_MODEL_PROFILE, so two queued jobs can run different models without a restart.
  const modelProfile = await checkedModelProfile(input.model_profile);
  built.args = withModelProfile(built.args, modelProfile);

  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const args = [tsx, path.join(ROOT, "src", "cli.ts"), built.command, ...built.args];
  const resourceKeys = resourceKeysFor({
    kind,
    app,
    scenarioId,
    url: input.url,
    executable: input.executable,
    platform: targetPlatform,
    apiBaseUrl,
  });
  const now = new Date().toISOString();
  const job: Job = {
    id,
    type: "run",
    scenario_id: scenarioId,
    label,
    app,
    run_id: runId,
    kind,
    retest_node_id: input.retest_node_id,
    seed: input.seed ?? null,
    model_profile: modelProfile ?? null,
    status: "queued",
    resource_keys: resourceKeys,
    queued_at: now,
    started_at: now,
    ended_at: null,
    exit_code: null,
    pid: null,
    log: "",
    pending: args,
  };
  jobs.set(id, job);

  const decision = workerPool.submit(id, resourceKeys);
  if (decision.status === "running") {
    launchJob(job);
  } else {
    if (workerPool.queuedIds.length > MAX_QUEUED) {
      workerPool.cancel(id);
      jobs.delete(id);
      throw Object.assign(new Error(`等待队列已满（${MAX_QUEUED}），请稍后再试`), { status: 429 });
    }
    job.queue_reason = describeQueue(decision, MAX_CONCURRENT);
    persist(job, true);
  }
  return job;
}

/**
 * Spawn a job that owns a worker slot. The job must already be registered in `jobs` and
 * admitted by the pool. On exit the slot is released and waiting jobs are reconsidered.
 */
function launchJob(job: Job): void {
  const args = job.pending;
  if (!args) return;
  delete job.pending;
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      NO_PROXY: process.env.NO_PROXY ?? "localhost,127.0.0.1",
      // The run publishes login-wait state under this id so the console can resume it.
      PI_EVAL_JOB_ID: job.id,
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  job.status = "running";
  job.queue_reason = undefined;
  job.started_at = new Date().toISOString();
  job.pid = child.pid ?? null;
  job.child = child;
  persist(job, true);
  child.stdout?.on("data", (chunk: Buffer) => appendLog(job, chunk));
  child.stderr?.on("data", (chunk: Buffer) => appendLog(job, chunk));
  child.on("error", (error) => {
    appendLog(job, Buffer.from(`\n启动失败：${error.message}\n`));
    job.status = "failed";
    job.ended_at = new Date().toISOString();
    delete job.child;
    persist(job, true);
    releaseAndDrain(job);
  });
  child.on("close", async (code) => {
    job.exit_code = code;
    if (job.status !== "cancelled") {
      job.status = exitStatusFor(job.kind, code);
      if (job.status === "failed" && (code === 1 || code === null)) {
        job.note = "进程异常退出，控制台上方日志末尾有错误堆栈，可据此定位原因";
      }
    }
    job.ended_at = new Date().toISOString();
    delete job.child;
    persist(job, true);
    // The new run must show up on the next poll, not after the cache window.
    runCacheInvalidate();
    // Smart onboarding writes a new app + generated scenario plan; make both visible now.
    if (job.kind === "discover" && job.status === "succeeded") {
      await listScenarios(true).catch(() => []);
    }
    releaseAndDrain(job);
  });
}

/** Release this job's locks, then start every queued job that became eligible. */
function releaseAndDrain(job: Job): void {
  for (const id of workerPool.finish(job.id)) {
    const next = jobs.get(id);
    if (next?.status === "queued") launchJob(next);
  }
}

/**
 * Restore the ledger after a restart. Records that were still "running" are resolved from
 * evidence: a live pid keeps them running, a run artifact proves they finished, and the rest
 * are marked interrupted so nobody mistakes a lost job for a passing one.
 */
export async function restoreJobs(): Promise<number> {
  // Rebuilding from disk is the authoritative reset of the in-memory scheduling state.
  workerPool.reset();
  const records = await readJobs().catch(() => [] as JobRecord[]);
  if (!records.length) return 0;
  runIndexSnapshot = await loadRunIndex(true).catch(() => null);
  let restored = 0;
  for (const record of records) {
    const job = recoverJob(record, {
      alive: (pid) => isProcessAlive(pid),
      findRunAfter: (scenarioId, startedAt) => findRunAfterCache(scenarioId, startedAt),
    }) as Job;
    jobs.set(job.id, job);
    if (job.status !== record.status || job.recovered) {
      await saveJob(recordOf(job)).catch(() => undefined);
    }
    if (job.status === "running") {
      // An adopted child still holds its desktop/port/app locks; reserve them again so new
      // jobs cannot collide with a process the console no longer has a handle for.
      const keys = job.resource_keys ?? resourceKeysFor({
        kind: job.kind,
        app: job.app,
        scenarioId: job.scenario_id,
      });
      job.resource_keys = keys;
      workerPool.adopt(job.id, keys);
      restored += 1;
      watchAdopted(job);
    }
  }
  await pruneJobs();
  return restored;
}

let runIndexSnapshot: Awaited<ReturnType<typeof loadRunIndex>> | null = null;

function findRunAfterCache(scenarioId: string, startedAt: string): { id: string; outcome: string } | undefined {
  const runs = runIndexSnapshot?.runs ?? [];
  const since = Date.parse(startedAt) - START_TOLERANCE_MS;
  const match = runs
    .filter((run) => run.scenario_id === scenarioId && Date.parse(run.started_at) >= since)
    .sort((a, b) => a.started_at.localeCompare(b.started_at))[0];
  return match ? { id: match.id, outcome: match.outcome } : undefined;
}

/**
 * A job adopted after a restart has no exit event to listen to, so its pid is polled instead.
 * Once the process is gone the outcome is read back from the run artifacts.
 */
function watchAdopted(job: Job): void {
  const timer = setInterval(() => {
    if (job.status !== "running") {
      clearInterval(timer);
      return;
    }
    if (isProcessAlive(job.pid)) return;
    clearInterval(timer);
    void (async () => {
      runIndexSnapshot = await loadRunIndex(true).catch(() => null);
      const resolved = recoverJob(job, {
        alive: () => false,
        findRunAfter: (scenarioId, startedAt) => findRunAfterCache(scenarioId, startedAt),
      }) as Job;
      Object.assign(job, resolved);
      persist(job, true);
      runCacheInvalidate();
      releaseAndDrain(job);
    })();
  }, 3_000);
  timer.unref?.();
}

function runCacheInvalidate(): void {
  // loadRunIndex reads a module-level cache; force=true is exposed through a fresh reload.
  void loadRunIndex(true).catch(() => undefined);
}

async function serveStatic(response: ServerResponse, pathname: string): Promise<void> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return sendText(response, 403, "forbidden");
  try {
    const content = await readFile(file);
    response.writeHead(200, {
      "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
      // The console is served from disk while we edit it locally. A stale app.js/styles.css
      // makes a refresh look like the fix did not land, so never let a browser keep a copy.
      "cache-control": "no-store",
    });
    response.end(content);
  } catch {
    sendText(response, 404, "not found");
  }
}

async function serveEvalFile(response: ServerResponse, rel: string, download = false): Promise<void> {
  // Accept both `eval/runs/...` and `runs/...`; compare with forward slashes on Windows too.
  const normalized = rel.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^eval\//, "");
  if (SENSITIVE_EVAL_PREFIXES.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix))) {
    return sendText(response, 403, "forbidden");
  }
  let resolved: string;
  try {
    const requested = path.resolve(ROOT, rel);
    const [real, realRoot] = await Promise.all([realpath(requested), realpath(EVAL_DIR)]);
    if (!real.startsWith(realRoot + path.sep)) return sendText(response, 403, "forbidden");
    resolved = real;
  } catch {
    return sendText(response, 404, "not found");
  }
  try {
    const info = await stat(resolved);
    if (!info.isFile()) return sendText(response, 404, "not found");
    const content = await readFile(resolved);
    const headers: Record<string, string> = {
      "content-type": CONTENT_TYPES[path.extname(resolved)] ?? "application/octet-stream",
      "cache-control": "no-store",
    };
    if (download) {
      // `filename` keeps old clients happy, `filename*` preserves non-ASCII report names.
      const name = path.basename(resolved);
      headers["content-disposition"] = `attachment; filename="${name.replace(/[^\w.-]+/g, "-")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    response.writeHead(200, headers);
    response.end(content);
  } catch {
    sendText(response, 404, "not found");
  }
}

export function createAdminServer(): Server {
  return createServer(async (request, response) => {
    // The server listens on loopback only. Rejecting foreign Host headers stops a
    // malicious site from using DNS rebinding to read localhost JSON as same-origin.
    const host = request.headers.host ?? "";
    if (host && !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) {
      return sendText(response, 403, "forbidden host");
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      // A malformed percent escape must not escape the handler and kill the process.
      return sendJson(response, 400, { error: "malformed path" });
    }
    // One global test-target filter applies to every read endpoint; the console injects it
    // into all /api calls so switching target reclassifies every page at once.
    const appFilter = url.searchParams.get("app") ?? "";

    try {
      if (pathname === "/api/targets") {
        if (request.method === "POST") {
          const body = (await readBody(request)) as Record<string, unknown>;
          try {
            const result = await createTarget(body as Parameters<typeof createTarget>[0]);
            // A generated smoke scenario must be visible in the scenario library immediately.
            await listScenarios(true).catch(() => []);
            return sendJson(response, 201, result);
          } catch (error) {
            const status = error instanceof TargetError ? error.status : 400;
            return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        return sendJson(response, 200, await getTargetCatalog());
      }
      if (pathname.startsWith("/api/targets/")) {
        const id = pathname.slice("/api/targets/".length);
        if (request.method === "DELETE") {
          try {
            const result = await deleteTarget(id);
            // Deleting a target also removes its generated smoke scenario from the library.
            await listScenarios(true).catch(() => []);
            return sendJson(response, 200, result);
          } catch (error) {
            const status = error instanceof TargetError ? error.status : 400;
            return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (request.method === "PATCH" || request.method === "PUT") {
          try {
            const body = (await readBody(request)) as Record<string, unknown>;
            const result = await updateTarget(id, body as Parameters<typeof updateTarget>[1]);
            await listScenarios(true).catch(() => []);
            return sendJson(response, 200, result);
          } catch (error) {
            const status = error instanceof TargetError ? error.status : 400;
            return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        const detail = await getTargetDetail(id);
        return detail ? sendJson(response, 200, detail) : sendJson(response, 404, { error: "测试对象不存在" });
      }
      if (pathname === "/api/overview") {
        const [overview, pricing] = await Promise.all([getOverview(appFilter), getPricingView()]);
        return sendJson(response, 200, { ...overview, pricing });
      }
      if (pathname === "/api/models") {
        return sendJson(response, 200, await modelCatalog());
      }
      if (pathname === "/api/settings") {
        return sendJson(response, 200, await getSettings());
      }
      if (pathname === "/api/settings/gateway" && (request.method === "POST" || request.method === "PUT")) {
        try {
          const result = await saveGatewaySettings(await readBody(request));
          // Return the fresh view: the caller re-renders from server truth, never from its form.
          return sendJson(response, 200, { ...result, settings: await getSettings() });
        } catch (error) {
          const status = error instanceof SettingsError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/settings/models/active" && request.method === "POST") {
        try {
          const body = (await readBody(request)) as Record<string, unknown>;
          const result = await activateModelProfile(String(body.name ?? ""));
          return sendJson(response, 200, { ...result, settings: await getSettings() });
        } catch (error) {
          const status = error instanceof SettingsError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/settings/models" && request.method === "POST") {
        try {
          const result = await saveModelProfile(await readBody(request));
          return sendJson(response, 200, { ...result, settings: await getSettings() });
        } catch (error) {
          const status = error instanceof SettingsError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname.startsWith("/api/settings/models/") && request.method === "DELETE") {
        try {
          const name = decodeURIComponent(pathname.slice("/api/settings/models/".length));
          const result = await deleteModelProfile(name);
          return sendJson(response, 200, { ...result, settings: await getSettings() });
        } catch (error) {
          const status = error instanceof SettingsError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/settings/limits" && (request.method === "POST" || request.method === "PUT")) {
        try {
          const result = await saveLimitSettings(await readBody(request));
          return sendJson(response, 200, { ...result, settings: await getSettings() });
        } catch (error) {
          const status = error instanceof SettingsError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/runs") {
        const { runs } = await loadRunIndex();
        const scoped = appFilter ? runs.filter((run) => run.app === appFilter) : runs;
        // A negative `limit` used to reach Array.slice(0, -1) and silently drop the last run.
        const requestedLimit = Number(url.searchParams.get("limit") ?? 100);
        const limit = Number.isFinite(requestedLimit) && requestedLimit >= 1
          ? Math.min(Math.trunc(requestedLimit), 500)
          : 100;
        const requestedOffset = Number(url.searchParams.get("offset") ?? 0);
        const offset = Number.isFinite(requestedOffset) ? Math.max(Math.trunc(requestedOffset), 0) : 0;
        const filtered = filterRuns(scoped, url.searchParams);
        // Terminal-state mix for the *filtered* set, so the bar above the table always explains
        // the rows the reader is looking at instead of the whole archive.
        const states: Record<string, number> = {};
        for (const run of filtered) states[run.state] = (states[run.state] ?? 0) + 1;
        const attributions: Record<string, number> = {};
        for (const run of filtered) attributions[run.attribution] = (attributions[run.attribution] ?? 0) + 1;
        // Facet counts: what each option *would* show if it were picked. Counting on the fully
        // filtered set collapsed every other option to zero as soon as one filter was active,
        // so the dropdown looked like it had lost its numbers.
        const facet = (drop: string) => {
          const counts: Record<string, number> = {};
          const params = new URLSearchParams(url.searchParams);
          params.delete(drop);
          for (const run of filterRuns(scoped, params)) {
            const key = drop === "state" ? run.state : drop === "attribution" ? run.attribution : run.model_profile ?? "__none__";
            counts[key] = (counts[key] ?? 0) + 1;
          }
          return counts;
        };
        return sendJson(response, 200, {
          total: filtered.length,
          total_all: scoped.length,
          states,
          attributions,
          facets: {
            states: facet("state"),
            attributions: facet("attribution"),
            models: facet("model"),
          },
          models: [...new Set(scoped.map((run) => run.model_profile).filter((name): name is string => Boolean(name)))].sort(),
          sources: [...new Set(scoped.map((run) => run.source))].sort(),
          apps: [...new Set(runs.map((run) => run.app).filter(Boolean))].sort(),
          rows: filtered.slice(offset, offset + limit),
        });
      }
      if (pathname === "/api/runs/export.csv") {
        const { runs } = await loadRunIndex();
        const scoped = appFilter ? runs.filter((run) => run.app === appFilter) : runs;
        const filtered = filterRuns(scoped, url.searchParams);
        const stamp = new Date().toISOString().slice(0, 10);
        return sendDownload(response, "text/csv; charset=utf-8", `runs-${stamp}.csv`, runsToCsv(filtered));
      }
      if (pathname.startsWith("/api/reports/run/")) {
        const raw = pathname.slice("/api/reports/run/".length);
        const wantFile = raw.endsWith(".md");
        const id = wantFile ? raw.slice(0, -".md".length) : raw;
        const report = await buildRunReport(id);
        if (!report) return sendJson(response, 404, { error: "运行不存在" });
        return wantFile
          ? sendDownload(response, "text/markdown; charset=utf-8", report.filename, report.markdown)
          : sendJson(response, 200, report);
      }
      if (pathname.startsWith("/api/reports/target/")) {
        const raw = pathname.slice("/api/reports/target/".length);
        const wantFile = raw.endsWith(".md");
        const id = wantFile ? raw.slice(0, -".md".length) : raw;
        const report = await buildTargetReport(id);
        if (!report) return sendJson(response, 404, { error: "测试对象不存在" });
        return wantFile
          ? sendDownload(response, "text/markdown; charset=utf-8", report.filename, report.markdown)
          : sendJson(response, 200, report);
      }
      if (pathname.startsWith("/api/runs/")) {
        const id = pathname.slice("/api/runs/".length);
        const detail = await getRunDetail(id);
        if (!detail) return sendJson(response, 404, { error: "run 不存在" });
        return sendJson(response, 200, { ...detail, pricing: await getPricingView() });
      }
      if (pathname === "/api/experiment-configs") {
        return sendJson(response, 200, await listExperimentConfigs());
      }
      if (pathname === "/api/experiments") {
        const experiments = await listExperiments();
        return sendJson(response, 200, appFilter ? experiments.filter((entry) => entry.app === appFilter) : experiments);
      }
      if (pathname.startsWith("/api/experiments/")) {
        const id = pathname.slice("/api/experiments/".length);
        const detail = await getExperiment(id);
        return detail ? sendJson(response, 200, detail) : sendJson(response, 404, { error: "实验不存在" });
      }
      if (pathname === "/api/behavior") {
        const target = url.searchParams.get("app") ?? appFilter ?? "";
        if (!/^[A-Za-z0-9_-]+$/.test(target)) {
          return sendJson(response, 400, { error: "缺少合法的 app 参数" });
        }
        const { getLiveBehavior } = await import("../tree/live.ts");
        const behavior = await getLiveBehavior(target, url.searchParams.get("run") ?? undefined);
        return sendJson(response, 200, behavior);
      }
      if (pathname === "/api/coverage") {
        const target = url.searchParams.get("app") ?? appFilter ?? "";
        if (!target || !/^[A-Za-z0-9_-]+$/.test(target)) {
          return sendJson(response, 400, { error: "缺少合法的 app 参数" });
        }
        const { loadCoverageTree } = await import("../tree/coverage.ts");
        const tree = await loadCoverageTree(path.join(EVAL_DIR, "discover", target, "coverage.json"));
        return sendJson(response, 200, tree ?? { app: target, status: "none", nodes: [], totals: { tasks: 0, pending: 0, running: 0, pass: 0, fail: 0, error: 0 } });
      }
      if (pathname === "/api/discoveries") {
        const discoveries = await listDiscoveries();
        return sendJson(response, 200, appFilter ? discoveries.filter((entry) => entry.app === appFilter) : discoveries);
      }
      if (pathname.startsWith("/api/discoveries/")) {
        const id = pathname.slice("/api/discoveries/".length);
        const detail = await getDiscovery(id);
        return detail ? sendJson(response, 200, detail) : sendJson(response, 404, { error: "发现记录不存在" });
      }
      if (pathname === "/api/feedback/status" && request.method === "POST") {
        try {
          const body = (await readBody(request)) as { feedback_id?: string; status?: string };
          return sendJson(response, 200, await setFeedbackGroupStatus(body.feedback_id ?? "", body.status ?? ""));
        } catch (error) {
          const status = (error as { status?: number }).status ?? 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/feedback") {
        return sendJson(response, 200, await listFeedback(url.searchParams.has("refresh"), appFilter));
      }
      if (pathname === "/api/stability/owner" && request.method === "POST") {
        const body = (await readBody(request)) as { scenario_id?: string; owner?: string };
        if (!body.scenario_id) return sendJson(response, 400, { error: "缺少 scenario_id" });
        const owners = await setFlakeOwner(body.scenario_id, String(body.owner ?? ""));
        return sendJson(response, 200, { scenario_id: body.scenario_id, owners });
      }
      if (pathname === "/api/stability") {
        const days = Number(url.searchParams.get("days") ?? 14) || 14;
        return sendJson(response, 200, await getStability(days, url.searchParams.has("refresh"), appFilter));
      }
      if (pathname === "/api/judge") {
        return sendJson(response, 200, await getJudgeQuality({ refresh: url.searchParams.has("refresh") }));
      }
      if (pathname === "/api/scenarios") {
        if (request.method === "POST") {
          try {
            const scenario = buildCustomScenario((await readBody(request)) as Record<string, unknown>);
            const dir = path.join(EVAL_DIR, "scenarios", "custom");
            await mkdir(dir, { recursive: true });
            const file = path.join(dir, `${scenario.id}.yaml`);
            const exists = await access(file).then(() => true).catch(() => false);
            if (exists) throw new ScenarioInputError(`场景 id 已存在：${scenario.id}`, 409);
            const tmp = `${file}.${process.pid}.tmp`;
            await writeFile(tmp, scenarioYaml(scenario), "utf8");
            await rename(tmp, file);
            const scenarios = await listScenarios(true);
            return sendJson(response, 201, { id: scenario.id, file: path.relative(ROOT, file).replace(/\\/g, "/"), total: scenarios.length });
          } catch (error) {
            const status = error instanceof ScenarioInputError ? error.status : 500;
            return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
          }
        }
        const scenarios = await listScenarios(url.searchParams.has("refresh"));
        const filtered = appFilter
          ? scenarios.filter((entry) => entry.app === appFilter || entry.app === "*")
          : scenarios;
        return sendJson(response, 200, filtered);
      }
      if (pathname.startsWith("/api/scenarios/") && (request.method === "PUT" || request.method === "DELETE" || request.method === "GET")) {
        try {
          const id = decodeURIComponent(pathname.slice("/api/scenarios/".length));
          if (request.method === "GET") {
            return sendJson(response, 200, await getScenarioDetail(id));
          }
          if (request.method === "DELETE") {
            const removed = await deleteScenario(id);
            return sendJson(response, 200, removed);
          }
          const body = (await readBody(request)) as Record<string, unknown>;
          // Fields the caller omits stay as they are; the assertion list is replaced wholesale
          // when present, which is what an editor that shows every row implies.
          const updated = await updateScenario(id, {
            goal: body.goal,
            expect: body.expect,
            steps: body.steps,
            oracle: body.oracle,
          });
          return sendJson(response, 200, updated);
        } catch (error) {
          const status = error instanceof ScenarioInputError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/trees") {
        const trees = await listTrees();
        const filtered = appFilter
          ? trees.filter((tree) => tree.name === `service-${appFilter}.html`
            || tree.group === `discover/${appFilter}` || tree.group.startsWith(`discover/${appFilter}/`))
          : trees;
        return sendJson(response, 200, filtered);
      }
      if (pathname === "/api/services") {
        const services = await listServices();
        return sendJson(response, 200, appFilter ? services.filter((entry) => entry.app === appFilter) : services);
      }
      if (pathname.startsWith("/api/services/") && pathname.endsWith("/tree") && request.method === "POST") {
        const app = pathname.slice("/api/services/".length, -"/tree".length);
        try {
          // Every tested service gets a tree; rebuilding is cheap (all runs are local files).
          const result = await buildServiceTree(app);
          return sendJson(response, 200, result);
        } catch (error) {
          const status = (error as { status?: number }).status ?? 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/baselines" && request.method === "GET") {
        const key = url.searchParams.get("key") ?? undefined;
        return sendJson(response, 200, { records: await listBaselines(ROOT, key) });
      }
      if (pathname === "/api/baselines" && request.method === "POST") {
        try {
          const body = (await readBody(request)) as { run_id?: string };
          return sendJson(response, 201, await saveBaselineForRun(body.run_id ?? ""));
        } catch (error) {
          const status = error instanceof WorkflowError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/regress" && request.method === "POST") {
        try {
          const body = (await readBody(request)) as { run_id?: string; key?: string };
          return sendJson(response, 200, await compareRunToBaseline(body.run_id ?? "", body.key));
        } catch (error) {
          const status = error instanceof WorkflowError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/findings" && request.method === "GET") {
        return sendJson(response, 200, await listFindings());
      }
      if (pathname === "/api/findings/status" && request.method === "POST") {
        try {
          const body = (await readBody(request)) as { file?: string; finding_id?: string; status?: string };
          return sendJson(response, 200, await setFindingStatus(body.file ?? "", body.finding_id ?? "", body.status ?? ""));
        } catch (error) {
          const status = error instanceof WorkflowError ? error.status : 500;
          return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (pathname === "/api/jobs") {
        if (request.method === "GET") {
          const list = [...jobs.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
          const views = await Promise.all(list.map((job) => jobViewWithLogin(job)));
          return sendJson(response, 200, views);
        }
        if (request.method === "POST") {
          const body = (await readBody(request)) as StartJobInput;
          try {
            const job = await startJob(body);
            return sendJson(response, 201, jobView(job));
          } catch (error) {
            const status = (error as { status?: number }).status ?? 500;
            return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      // Resume a run that is paused inside a web tool, waiting for a human to finish logging in.
      if (pathname.startsWith("/api/jobs/") && pathname.endsWith("/login-continue") && request.method === "POST") {
        const id = pathname.slice("/api/jobs/".length, -"/login-continue".length);
        const job = jobs.get(id);
        if (!job) return sendJson(response, 404, { error: "任务不存在" });
        if (job.status !== "running") return sendJson(response, 409, { error: "任务已结束" });
        if (!(await loginRequestOf(id))) return sendJson(response, 409, { error: "该任务当前不在等待登录" });
        const dir = path.join(LOGIN_CONTROL_DIR, id);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "login-continue"), new Date().toISOString(), "utf8");
        return sendJson(response, 200, { ok: true });
      }
      if (pathname.startsWith("/api/jobs/") && pathname.endsWith("/cancel") && request.method === "POST") {
        const id = pathname.slice("/api/jobs/".length, -"/cancel".length);
        const job = jobs.get(id);
        if (!job) return sendJson(response, 404, { error: "任务不存在" });
        if (job.status === "queued") {
          workerPool.cancel(id);
          job.status = "cancelled";
          job.queue_reason = undefined;
          job.ended_at = new Date().toISOString();
          persist(job, true);
          return sendJson(response, 200, jobView(job));
        }
        if (job.status !== "running") return sendJson(response, 409, { error: "任务已结束" });
        job.status = "cancelled";
        job.ended_at = new Date().toISOString();
        // A job adopted after a restart has no child handle left; the pid is the only way out.
        if (job.child) job.child.kill();
        else if (job.pid && isProcessAlive(job.pid)) {
          try {
            process.kill(job.pid);
          } catch {
            job.note = "进程已无法终止，可能已自行退出";
          }
        }
        persist(job, true);
        return sendJson(response, 200, jobView(job));
      }
      if (pathname === "/files") {
        const rel = url.searchParams.get("path") ?? "";
        return serveEvalFile(response, rel, url.searchParams.has("download"));
      }
      if (pathname.startsWith("/files/")) {
        return serveEvalFile(response, pathname.slice("/files/".length), url.searchParams.has("download"));
      }
      if (pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "not found" });
      }
      return serveStatic(response, pathname);
    } catch (error) {
      return sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

export async function startAdminServer(options: AdminServerOptions = {}): Promise<{ url: string; server: Server }> {
  const port = options.port ?? Number(process.env.ADMIN_PORT ?? 4700);
  const host = options.host ?? "127.0.0.1";
  const server = createAdminServer();
  // Rebuild the job ledger before the first request so the panel is never blank after a restart.
  await restoreJobs().catch(() => 0);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return { url: `http://${host}:${actualPort}`, server };
}
