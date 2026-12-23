import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  adoptLatestPage,
  clickRef,
  currentEnvironment,
  currentPage,
  DEFAULT_WEB_ENVIRONMENT,
  navigate,
  openWeb,
  pressKey,
  renderSnapshot,
  snapshot,
  typeRef,
  waitMs,
  type WebSnapshot,
} from "./browser.ts";
import { detectLoginWall } from "./login-wall.ts";
import { awaitHumanLogin } from "./login-wait.ts";
import { openLoginWindow, type LoginWindowReason } from "./login-window.ts";

/** The harness enables this extension per run; desktop runs must not see web tools. */
function enabled(): boolean {
  return process.env.PI_EVAL_WEB === "1";
}

/** A run may legitimately hit more than one gate (login → captcha); never loop forever. */
const MAX_LOGIN_WAITS = 2;
/** Keyed by control dir: one process can host several runs (matrix cells, repeats). */
const loginWaits = new Map<string, number>();
const loginHintDirs = new Set<string>();

/**
 * Without a visible window nobody can take over, so pausing would just burn the budget.
 * Report the gate instead: the console turns this into a hint with the two ways out.
 */
async function recordLoginHint(dir: string, evidence: string, url: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "login-blocked.json"),
      JSON.stringify({
        evidence,
        url,
        reason: "headless",
        detected_at: new Date().toISOString(),
      }),
      "utf8",
    );
  } catch {
    // Best-effort: the verdict still records the wall in run.json.
  }
}

/** Why the login window gave up, in words the console can show next to the evidence. */
function windowFailure(reason: LoginWindowReason): string {
  switch (reason) {
    case "timeout":
      return "登录窗口等待超时已关闭";
    case "window_closed":
      return "登录窗口被关闭，未捕获登录态";
    case "launch_failed":
      return "无法打开登录窗口";
    default:
      return "登录窗口未捕获到登录态";
  }
}

/**
 * When an action lands on a login/captcha gate and a human can see the window, stop here
 * instead of letting the agent flail. Blocking inside the tool is deliberate: the tool result
 * is what the agent waits on, so the run is paused for real, not just annotated.
 */
async function observeGate(value: WebSnapshot): Promise<WebSnapshot> {
  const evidence = detectLoginWall(value);
  if (!evidence) return value;
  const dir = process.env.PI_EVAL_LOGIN_DIR;
  const authFile = process.env.PI_EVAL_AUTH_FILE;

  // Headless: no window to type into, so open a separate one, capture the login, close it,
  // and replay the session into this run's context before letting the agent continue.
  if (process.env.PI_EVAL_HEADED !== "1") {
    const waits = dir ? (loginWaits.get(dir) ?? 0) : MAX_LOGIN_WAITS;
    if (dir && authFile && waits < MAX_LOGIN_WAITS) {
      loginWaits.set(dir, waits + 1);
      const outcome = await openLoginWindow({
        url: value.url,
        dir,
        evidence,
        authFile,
        environment: currentEnvironment() ?? DEFAULT_WEB_ENVIRONMENT,
        storageState: authFile,
        timeoutMs: Number(process.env.PI_EVAL_LOGIN_TIMEOUT_MS) || undefined,
      });
      if (!outcome.resumed) {
        await recordLoginHint(dir, `${evidence}（${windowFailure(outcome.reason)}）`, value.url);
        return value;
      }
      const environment = currentEnvironment() ?? DEFAULT_WEB_ENVIRONMENT;
      // Same URL, new context: a fresh context is the only way to apply a rewritten state file.
      await openWeb(value.url, environment, { storageState: authFile, freshContext: true });
      return await snapshot();
    }
    if (dir && !loginHintDirs.has(dir)) {
      loginHintDirs.add(dir);
      await recordLoginHint(dir, evidence, value.url);
      console.log(`[login] 需要登录：${evidence}（未配置登录态文件，无法打开登录窗口；按「需要登录」归因）`);
    }
    return value;
  }

  if (!dir) return value;
  const waits = loginWaits.get(dir) ?? 0;
  if (waits >= MAX_LOGIN_WAITS) return value;
  loginWaits.set(dir, waits + 1);
  const outcome = await awaitHumanLogin(currentPage(), {
    dir,
    evidence,
    url: value.url,
    authFile: process.env.PI_EVAL_AUTH_FILE,
  });
  if (!outcome.resumed) return value;
  // The login may have finished in a popup tab; follow it before observing.
  adoptLatestPage();
  return await snapshot();
}

function result(value: WebSnapshot) {
  return {
    content: [{ type: "text" as const, text: renderSnapshot(value) }],
    details: { snapshot: value },
  };
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `web 工具失败：${message}` }],
    // Keep the details shape stable: a failed action still reports a (empty) observation.
    details: { snapshot: { url: "", title: "", elements: [], text: "", alerts: [] } as WebSnapshot },
    isError: true,
  };
}

/** web_* tools mirror computer_*: one observation returns refs, actions return a fresh observation. */
export default async function webUse(pi: ExtensionAPI): Promise<void> {
  if (!enabled()) return;

  pi.registerTool({
    name: "web_navigate",
    label: "Web navigate",
    description: "用浏览器打开一个 URL，并返回页面的可交互元素（带 ref）与页面文本。",
    parameters: Type.Object({
      url: Type.String({ description: "完整 URL，例如 http://127.0.0.1:8501" }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async execute(_id, params) {
      try {
        return result(await observeGate(await navigate(params.url)));
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: "web_snapshot",
    label: "Web snapshot",
    description:
      "观察当前页面：返回 URL、可交互元素（ref/role/name/当前值）和可见文本。任何操作后都应先看返回的新快照；ref 每次观察都会重新编号。",
    parameters: Type.Object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute() {
      try {
        return result(await snapshot());
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: "web_click",
    label: "Web click",
    description: "点击快照里的一个元素（ref 形如 e3），然后返回新的页面快照。",
    parameters: Type.Object({
      ref: Type.String({ description: "快照中的元素 ref，例如 e3" }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_id, params) {
      try {
        return result(await observeGate(await clickRef(params.ref)));
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: "web_type",
    label: "Web type",
    description:
      "向输入框（ref）写入文本，整段写入而不是逐字敲。submit=true 时输完按回车提交（聊天框、搜索框常用）。返回新的页面快照。",
    parameters: Type.Object({
      ref: Type.String({ description: "输入框的 ref，例如 e2" }),
      text: Type.String({ description: "要写入的完整文本" }),
      submit: Type.Optional(Type.Boolean({ description: "写入后是否按回车提交，默认 false" })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_id, params) {
      try {
        return result(await observeGate(await typeRef(params.ref, params.text, params.submit ?? false)));
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: "web_press",
    label: "Web press",
    description: "向当前聚焦的元素发送按键，例如 Enter、Escape、Tab。返回新的页面快照。",
    parameters: Type.Object({
      key: Type.String({ description: "Playwright 键名，例如 Enter" }),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_id, params) {
      try {
        return result(await observeGate(await pressKey(params.key)));
      } catch (error) {
        return failure(error);
      }
    },
  });

  pi.registerTool({
    name: "web_wait",
    label: "Web wait",
    description:
      "等待指定毫秒后重新观察页面。问答/生成类页面需要等结果时用它，不要重复提交同一个问题。",
    parameters: Type.Object({
      ms: Type.Integer({ minimum: 0, maximum: 60000, description: "等待毫秒数" }),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_id, params) {
      try {
        return result(await waitMs(params.ms));
      } catch (error) {
        return failure(error);
      }
    },
  });
}
