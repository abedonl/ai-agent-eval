import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { DEFAULT_WEB_ENVIRONMENT, type WebEnvironment } from "./browser.ts";
import { detectLoginWall, type LoginWallSnapshot } from "./login-wall.ts";
import { LOGIN_CONTINUE_FILE, LOGIN_REQUEST_FILE, LOGIN_RESOLVED_FILE } from "./login-wait.ts";
import { delay, pathExists } from "../util/async.ts";

/**
 * A login window for headless runs.
 *
 * A headless run cannot pause for a human: there is no window to type into. Instead of failing
 * the goal (or silently continuing as an anonymous visitor), the run opens a *separate* visible
 * browser at the page that raised the gate, lets the human log in there, then closes that
 * window and replays the captured session into the run's own context.
 *
 * The window closes itself: login is detected by the gate disappearing (with a second
 * confirmation poll) or by new cookies/localStorage appearing. The console's "继续" button and
 * Enter in a terminal stay available as manual overrides.
 */

export interface LoginWindowInput {
  /** The page that raised the gate; the human starts here, not on a blank tab. */
  url: string;
  /** Control directory the console polls for `login-required.json`. */
  dir: string;
  evidence: string;
  /** Where the captured session is written for the run to replay. */
  authFile: string;
  environment?: WebEnvironment;
  /** Existing captured session, so a half-logged-in state is not thrown away. */
  storageState?: string;
  timeoutMs?: number;
  pollMs?: number;
  /** Off only in tests: the flow is identical, there is just no window to look at. */
  headed?: boolean;
}

export type LoginWindowReason = "logged_in" | "manual" | "timeout" | "window_closed" | "launch_failed";

export interface LoginWindowResult {
  resumed: boolean;
  reason: LoginWindowReason;
  saved?: string;
  waited_ms: number;
  /** Launch error text; the caller falls back to the "hint" path when present. */
  error?: string;
}

export const DEFAULT_LOGIN_WINDOW_MS = 5 * 60_000;

/** Headed chromium is the only build that can show a window; keep the same fallbacks as browser.ts. */
async function launchWindow(): Promise<Browser> {
  const attempts: Array<() => Promise<Browser>> = [
    () => chromium.launch({ headless: false }),
    () => chromium.launch({ headless: false, channel: "chromium" }),
    () => chromium.launch({ headless: false, channel: "chrome" }),
  ];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `无法打开登录窗口，请执行 npx playwright install chromium：${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/** Visible text of the top-most page: enough for the same wall detector the run uses. */
async function readPage(page: Page | undefined): Promise<LoginWallSnapshot | null> {
  if (!page || page.isClosed()) return null;
  try {
    return (await page.evaluate(`(() => ({
      url: location.href,
      title: document.title,
      text: (document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").slice(0, 8000),
    }))()`)) as LoginWallSnapshot;
  } catch {
    return null;
  }
}

function topPage(context: BrowserContext): Page | undefined {
  return context.pages().filter((page) => !page.isClosed()).at(-1);
}

/** Cookie *names* only: a login adds a session cookie, and we never copy values around. */
async function cookieSignature(context: BrowserContext): Promise<string> {
  const cookies = await context.cookies().catch(() => []);
  return `${cookies.length}:${cookies.map((cookie) => cookie.name).sort().join(",")}`;
}

export async function openLoginWindow(input: LoginWindowInput): Promise<LoginWindowResult> {
  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_LOGIN_WINDOW_MS;
  const pollMs = input.pollMs ?? 1000;
  const environment = input.environment ?? DEFAULT_WEB_ENVIRONMENT;
  const requestFile = path.join(input.dir, LOGIN_REQUEST_FILE);
  const continueFile = path.join(input.dir, LOGIN_CONTINUE_FILE);
  const resolvedFile = path.join(input.dir, LOGIN_RESOLVED_FILE);

  let headlessBrowser: Browser | undefined;
  if (input.headed === false) headlessBrowser = await chromium.launch({ headless: true });
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;

  try {
    browser = headlessBrowser ?? (await launchWindow());
    await mkdir(input.dir, { recursive: true });
    await mkdir(path.dirname(input.authFile), { recursive: true });
    const seeded = input.storageState && (await pathExists(input.storageState)) ? input.storageState : undefined;
    context = await browser.newContext({
      viewport: { width: environment.width, height: environment.height },
      locale: "zh-CN",
      ...(seeded ? { storageState: seeded } : {}),
    });
    const first = await context.newPage();
    await first.goto(input.url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    await first.waitForTimeout(1200).catch(() => {});

    await writeFile(
      requestFile,
      JSON.stringify({
        evidence: input.evidence,
        url: input.url,
        mode: "window",
        requested_at: new Date().toISOString(),
        timeout_ms: timeoutMs,
      }),
      "utf8",
    ).catch(() => undefined);
    console.log(
      `[login] 需要登录：${input.evidence}\n[login] 已打开登录窗口，登录完成后会自动关闭并继续（也可以回到${
        process.stdin.isTTY ? "终端按回车" : "后台点「我已完成登录，继续」"
      }）。`,
    );

    let enter = false;
    let rl: ReturnType<typeof createInterface> | undefined;
    if (process.stdin.isTTY) {
      rl = createInterface({ input: process.stdin, output: process.stdout });
      void rl
        .question("登录完成后按回车继续：")
        .then(() => {
          enter = true;
        })
        .catch(() => undefined);
    }

    let reason: LoginWindowReason = "timeout";
    let sawWall = false;
    let clearStreak = 0;
    const initialCookies = await cookieSignature(context);
    while (Date.now() < started + timeoutMs) {
      if (enter || (await pathExists(continueFile))) {
        reason = "manual";
        break;
      }
      if (!topPage(context)) {
        // The human closed the window: there is nothing left to capture.
        reason = "window_closed";
        break;
      }
      const snapshot = await readPage(topPage(context));
      const wall = detectLoginWall(snapshot ?? undefined);
      if (wall) {
        sawWall = true;
        clearStreak = 0;
      } else if (snapshot) {
        clearStreak += 1;
        // Two quiet polls avoid resuming on an intermediate redirect page; a cookie change
        // covers sites that never showed the gate on this URL (OAuth hops).
        const cookiesChanged = (await cookieSignature(context)) !== initialCookies;
        if (clearStreak >= 2 && (sawWall || cookiesChanged)) {
          reason = "logged_in";
          break;
        }
      }
      await delay(pollMs);
    }
    rl?.close();

    let saved: string | undefined;
    if (reason !== "timeout" && reason !== "window_closed" && context) {
      try {
        await context.storageState({ path: input.authFile });
        saved = input.authFile;
        console.log(`[login] 登录成功，已保存登录态：${input.authFile}（窗口关闭，运行继续）`);
      } catch (error) {
        console.warn(`[login] 登录态保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (reason === "timeout") {
      console.warn(`[login] 等待超时（${Math.round(timeoutMs / 1000)}s），关闭登录窗口；本次仍按「需要登录」归因`);
    } else {
      console.warn("[login] 登录窗口被关闭，未捕获到登录态；本次仍按「需要登录」归因");
    }

    const waited_ms = Date.now() - started;
    await writeFile(
      resolvedFile,
      JSON.stringify({ resumed: Boolean(saved), reason, waited_ms, saved: saved ?? null }, null, 2),
      "utf8",
    ).catch(() => undefined);
    await rm(requestFile, { force: true }).catch(() => undefined);
    await rm(continueFile, { force: true }).catch(() => undefined);
    return { resumed: Boolean(saved), reason, saved, waited_ms };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await rm(requestFile, { force: true }).catch(() => undefined);
    return { resumed: false, reason: "launch_failed", waited_ms: Date.now() - started, error: message };
  } finally {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}

/** Read the window outcome for run.json; null when no window was used. */
export async function readLoginWindow(dir: string): Promise<LoginWindowResult | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, LOGIN_RESOLVED_FILE), "utf8")) as LoginWindowResult;
    return typeof raw?.waited_ms === "number" ? raw : null;
  } catch {
    return null;
  }
}
