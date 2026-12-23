import path from "node:path";
import { AppConfigSchema, type AppConfig } from "../config/schema.ts";
import { loadAdhocApps, loadAppsConfig, loadAppConfig, ROOT, saveAdhocApp } from "../config/load.ts";
import { slugify } from "./nav.ts";
import { pathExists } from "../util/async.ts";
import type { DiscoveryReport } from "./types.ts";

/**
 * Turns whatever the user pointed at into an app config the rest of the harness can run.
 * A configured app is used as-is; a bare URL or executable becomes an ad-hoc entry persisted
 * to apps.adhoc.yaml so generated scenarios stay reproducible.
 */

export interface TargetInput {
  appId?: string;
  url?: string;
  /** Custom id for a new target; without it the id is derived from the URL or executable. */
  id?: string;
  executable?: string;
  windowTitle?: string;
  processName?: string;
  username?: string;
  password?: string;
}

export interface DiscoverTarget {
  app: AppConfig;
  platform: "web" | "desktop";
  /** Human-facing name used in reports. */
  name: string;
  credentials?: { username: string; password: string };
  adhoc: boolean;
}

function idFromUrl(url: string): string {
  const parsed = new URL(url);
  const port = parsed.port ? `-${parsed.port}` : "";
  return `web-${slugify(parsed.hostname, "site")}${port}`;
}

function idFromExe(executable: string): string {
  return `desktop-${slugify(path.basename(executable, path.extname(executable)), "app")}`;
}

function requireUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`--url 需要完整地址（含 http/https）：${value}`);
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error(`只支持 http/https：${value}`);
  return parsed;
}

/** A custom id becomes a file name and a scenario tag, so keep it to one readable token. */
function requireId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`--id 只能用字母、数字、点、下划线和短横线，且不能以符号开头：${value}`);
  }
  return value;
}

export async function resolveTarget(input: TargetInput): Promise<DiscoverTarget> {
  if (input.appId && (input.url || input.executable)) {
    // A configured target keeps its own address; a one-off staging address is a new target.
    throw new Error("--app 与 --url/--exe 只能选一个；换地址请用 --url 加 --id 新建一个对象");
  }
  if (input.url && input.executable) {
    throw new Error("--url 与 --exe 只能选一个");
  }
  if (input.id && !input.url && !input.executable) {
    throw new Error("--id 需要配合 --url 或 --exe；已有对象请直接用 --app <id>");
  }
  if (!input.appId && !input.url && !input.executable) {
    throw new Error("需要指定测试目标：--app <id>、--url <地址> 或 --exe <程序路径>");
  }

  if (input.appId) {
    const app = await loadAppConfig(input.appId);
    const credentials = app.login
      ? {
          username: app.login.provision === "static"
            ? app.login.username_prefix
            : `${app.login.username_prefix}discover`,
          password: app.login.password,
        }
      : input.username && input.password
        ? { username: input.username, password: input.password }
        : undefined;
    return {
      app,
      platform: app.kind === "web" ? "web" : "desktop",
      name: app.id,
      credentials,
      adhoc: false,
    };
  }

  if (input.url) {
    const parsed = requireUrl(input.url);
    const id = input.id ? requireId(input.id) : idFromUrl(input.url);
    // An ad-hoc entry with a curated app's id would override that app in the merged config:
    // a discover command would silently rewrite a target someone maintains by hand.
    if (input.id) {
      const [adhoc, curated] = await Promise.all([loadAdhocApps(), loadAppsConfig()]);
      const isAdhoc = adhoc.some((app) => app.id === id);
      const isCurated = curated.apps.some((app) => app.id === id);
      if (!isAdhoc && isCurated) {
        throw new Error(`--id ${id} 已被 eval/config/apps.yaml 里的对象占用；换一个 id，或直接 --app ${id} 跑已有配置`);
      }
    }
    const login = input.username && input.password
      ? {
          username_prefix: input.username,
          password: input.password,
          provision: "static" as const,
          register_path: "/",
        }
      : undefined;
    const raw = {
      id,
      kind: "web" as const,
      url: parsed.toString(),
      api_base_url: parsed.origin,
      ...(login ? { login } : {}),
      feature: "discover",
      action_mode: "physical" as const,
      admission_target: "hybrid" as const,
      validation_delay_ms: 0,
      managed_env: false,
      ui_labels: {},
      expect: [],
    };
    const app = AppConfigSchema.parse(raw);
    await saveAdhocApp(app);
    return {
      app,
      platform: "web",
      name: parsed.host,
      credentials: login ? { username: login.username_prefix, password: login.password } : undefined,
      adhoc: true,
    };
  }

  const executable = path.isAbsolute(input.executable!) ? input.executable! : path.join(ROOT, input.executable!);
  if (!(await pathExists(executable))) throw new Error(`找不到可执行文件：${executable}`);
  if (!input.windowTitle) {
    throw new Error("--exe 需要配合 --window <窗口标题片段>，否则无法定位被测窗口");
  }
  const id = input.id ? requireId(input.id) : idFromExe(executable);
  const app = AppConfigSchema.parse({
    id,
    kind: "winforms",
    executable,
    process_name: input.processName ?? path.basename(executable, path.extname(executable)),
    window_title: input.windowTitle,
    api_base_url: "http://127.0.0.1:1",
    feature: "discover",
    action_mode: "physical",
    admission_target: "ready_uia",
    validation_delay_ms: 0,
    managed_env: false,
    app_env: {},
    ui_labels: {},
    expect: [],
  });
  await saveAdhocApp(app);
  return { app, platform: "desktop", name: app.id, adhoc: true };
}

/** Entry point used by the pipeline to scan whatever the target describes. */
export async function scanTarget(target: DiscoverTarget, options: {
  changeTimeoutMs?: number;
  maxSurfaces?: number;
  budgetMs?: number;
  launch?: boolean;
} = {}): Promise<DiscoveryReport> {
  if (target.platform === "web") {
    const { scanWeb } = await import("./scan.ts");
    return scanWeb(target, options);
  }
  const { scanDesktop } = await import("./desktop.ts");
  return scanDesktop(target, options);
}
