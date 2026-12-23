import path from "node:path";
import { ROOT } from "../config/load.ts";

/**
 * Pure translation from a console job request to CLI arguments. Kept separate from the server
 * so the routing rules can be tested without spawning a process.
 */

export class JobArgError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface JobScenario {
  id: string;
  app: string;
  mode: string;
  platform?: string;
}

export interface JobArgsInput {
  scenario: JobScenario;
  /** Test target selected in the console. Required for generic scenarios. */
  app?: string;
  /** Platform of the chosen target; must agree with the scenario's platform. */
  targetPlatform?: string;
  seed?: number | null;
  /** Re-run a single node of an existing coverage tree. */
  retestNodeId?: string;
  /** Show the browser window so a human can watch or take over (login, captcha). */
  headed?: boolean;
}

export interface JobArgs {
  command: "run" | "fulltest" | "repro" | "verify" | "experiment" | "ablation" | "discover";
  args: string[];
}

/**
 * Pins a model profile for one job.
 *
 * `cli.ts` reads `--model-profile` before it touches model.yaml and exports it as
 * PI_EVAL_MODEL_PROFILE, so every run an experiment or full suite spawns inherits it. The
 * name is checked here as well as against model.yaml: a typo must not reach the child.
 */
export function withModelProfile(args: string[], profile?: string | null): string[] {
  const name = (profile ?? "").trim();
  if (!name) return args;
  // Must start alphanumeric: a leading dash would be re-read as a flag, not as this flag's value.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new JobArgError(`无效的模型档案名：${name}`);
  return [...args, "--model-profile", name];
}

export function buildJobArgs(input: JobArgsInput): JobArgs {
  const { scenario, app, seed, retestNodeId } = input;
  const target = app && app !== "*" ? app : undefined;
  const full = scenario.mode === "full";

  if (!target && (full || scenario.app === "*")) {
    throw new JobArgError(full ? "全量测试需要选择测试对象" : "通用场景需要选择测试对象");
  }
  if (scenario.platform && input.targetPlatform && scenario.platform !== input.targetPlatform) {
    const label = (value: string): string => (value === "web" ? "网站" : value === "desktop" ? "桌面程序" : value);
    throw new JobArgError(
      `场景平台（${label(scenario.platform)}）与测试对象平台（${label(input.targetPlatform)}）不一致`,
    );
  }

  const args = ["--scenario", scenario.id];
  if (target) args.push("--app", target);

  if (full) {
    if (retestNodeId && !/^task:[A-Za-z0-9_-]+:\d+$/.test(retestNodeId)) {
      throw new JobArgError("无效的节点 id");
    }
    if (retestNodeId) args.push("--retest-node", retestNodeId);
    if (input.headed) args.push("--headed");
    return { command: "fulltest", args };
  }

  // A console run is one attempt with a visible trajectory; flake batches belong on the CLI.
  args.push("--repeat", "1");
  if (typeof seed === "number" && Number.isFinite(seed)) args.push("--seed", String(seed));
  if (input.headed) args.push("--headed");
  return { command: "run", args };
}

/** Replay one recorded run with its original scenario/persona/seed source. */
export function buildReproArgs(input: { runDir?: string }): JobArgs {
  if (!input.runDir) throw new JobArgError("缺少要复现的运行目录");
  return { command: "repro", args: ["--run-dir", input.runDir] };
}

/** Re-run a red-node finding against a pre-registered criterion. */
export function buildVerifyArgs(input: { findingsFile?: string; findingId?: string; n?: number }): JobArgs {
  if (!input.findingsFile || !input.findingId) throw new JobArgError("缺少发现文件或 finding id");
  const n = Math.min(Math.max(Math.floor(input.n ?? 3) || 3, 1), 10);
  return {
    command: "verify",
    args: ["--findings", input.findingsFile, "--finding", input.findingId, "--n", String(n)],
  };
}

/**
 * Smart target onboarding: a bare URL or exe path is resolved into an ad-hoc app by the
 * discover CLI itself, so the console only forwards the raw pointer and limits the crawl.
 */
export function buildDiscoverArgs(input: {
  url?: string;
  executable?: string;
  windowTitle?: string;
  processName?: string;
  username?: string;
  password?: string;
  maxSurfaces?: number | null;
  budgetMs?: number | null;
  run?: boolean;
}): JobArgs {
  const url = (input.url ?? "").trim();
  const executable = (input.executable ?? "").trim();
  if (!url && !executable) throw new JobArgError("请填写页面 URL 或桌面程序路径");
  if (url && executable) throw new JobArgError("网站与桌面程序只能填一个");

  const args: string[] = [];
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new JobArgError("URL 需要包含 http:// 或 https://");
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new JobArgError("只支持 http/https 地址");
    args.push("--url", url);
    if (input.username) args.push("--username", input.username);
    if (input.password) args.push("--password", input.password);
  } else {
    if (!path.isAbsolute(executable)) throw new JobArgError("桌面程序需要绝对路径");
    const windowTitle = (input.windowTitle ?? "").trim();
    if (!windowTitle) throw new JobArgError("桌面程序需要窗口标题片段");
    args.push("--exe", executable, "--window", windowTitle);
    if (input.processName) args.push("--process", input.processName);
  }

  if (input.maxSurfaces !== null && input.maxSurfaces !== undefined) {
    if (!Number.isInteger(input.maxSurfaces) || input.maxSurfaces < 1 || input.maxSurfaces > 64) {
      throw new JobArgError("最多界面数需为 1~64 的整数");
    }
    args.push("--max-surfaces", String(input.maxSurfaces));
  }
  if (input.budgetMs !== null && input.budgetMs !== undefined) {
    if (!Number.isInteger(input.budgetMs) || input.budgetMs < 10_000 || input.budgetMs > 600_000) {
      throw new JobArgError("扫描预算需为 10~600 秒");
    }
    args.push("--budget-ms", String(input.budgetMs));
  }
  // Planning scenarios is the default; executing them costs a model call per task and is opt-in.
  if (input.run === true) args.push("--run");
  return { command: "discover", args };
}

const ID_RE = /^[A-Za-z0-9_-]+$/;

/** Product-variant A/B experiment. The config must be a pre-registered YAML under eval/experiments/. */
export function buildExperimentArgs(input: {
  config?: string;
  replicates?: number | null;
  bootstrapIters?: number | null;
  seed?: number | null;
}): JobArgs {
  const raw = (input.config ?? "").trim();
  if (!raw) throw new JobArgError("缺少实验配置");
  const config = path.resolve(ROOT, raw);
  const root = path.join(ROOT, "eval", "experiments");
  if (config !== root && !config.startsWith(root + path.sep)) {
    throw new JobArgError("实验配置必须位于 eval/experiments/ 下");
  }
  const args = ["--config", path.relative(ROOT, config).replace(/\\/g, "/")];
  if (input.replicates) {
    if (!Number.isInteger(input.replicates) || input.replicates < 1 || input.replicates > 40) {
      throw new JobArgError("重复次数必须是 1~40 的整数");
    }
    args.push("--replicates", String(input.replicates));
  }
  if (input.bootstrapIters && (!Number.isInteger(input.bootstrapIters) || input.bootstrapIters < 1)) {
    throw new JobArgError("bootstrap 次数必须是正整数");
  }
  if (input.bootstrapIters) args.push("--bootstrap-iters", String(input.bootstrapIters));
  if (input.seed !== null && input.seed !== undefined) {
    if (!Number.isInteger(input.seed) || input.seed < 0) throw new JobArgError("seed 必须是非负整数");
    args.push("--seed", String(input.seed));
  }
  return { command: "experiment", args };
}

/** Harness pacing ablation. Only the input path/timing differs; it never produces a ship label. */
export function buildAblationArgs(input: {
  app?: string;
  scenario?: string;
  n?: number | null;
  arms?: string[] | null;
  seed?: number | null;
}): JobArgs {
  const app = (input.app ?? "").trim();
  const scenario = (input.scenario ?? "").trim();
  if (!ID_RE.test(app)) throw new JobArgError("消融需要合法的测试对象 id");
  if (!ID_RE.test(scenario)) throw new JobArgError("消融需要合法的场景 id");
  const n = Math.min(Math.max(Math.floor(input.n ?? 5) || 5, 1), 20);
  const args = ["--app", app, "--scenario", scenario, "--n", String(n)];
  const arms = (input.arms ?? []).filter((arm) => ["human", "fast", "semantic"].includes(arm));
  if (arms.length) args.push("--arms", arms.join(","));
  if (input.seed !== null && input.seed !== undefined) {
    if (!Number.isInteger(input.seed) || input.seed < 0) throw new JobArgError("seed 必须是非负整数");
    args.push("--seed", String(input.seed));
  }
  return { command: "ablation", args };
}
