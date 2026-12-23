import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import type { Page } from "playwright";
import { saveStorageState } from "./browser.ts";
import { delay, pathExists } from "../util/async.ts";

/**
 * Human-in-the-loop for a login the agent cannot pass.
 *
 * The run stops *inside the tool call* that hit the gate, so the agent's turn is genuinely
 * paused: it cannot take another step while a human works in the visible window. Two ways to
 * resume, because the two entry points have different channels:
 * - the console (stdin is not a tty) writes `login-continue` into the job's control dir;
 * - the CLI (stdin is a tty) accepts Enter.
 *
 * The wait is bounded: a forgotten prompt must not burn the whole run budget. When the human
 * resumes, the session is saved so the next run does not need this at all.
 */

/** Control-channel file names, shared with the separate login window (login-window.ts). */
export const LOGIN_REQUEST_FILE = "login-required.json";
export const LOGIN_CONTINUE_FILE = "login-continue";
export const LOGIN_RESOLVED_FILE = "login-resolved.json";

const REQUEST = LOGIN_REQUEST_FILE;
const CONTINUE = LOGIN_CONTINUE_FILE;
const RESOLVED = LOGIN_RESOLVED_FILE;

export interface LoginWaitInput {
  /** Control directory (job-scoped in the console, the run directory on the CLI). */
  dir: string;
  /** Why the run stopped, shown to the human and recorded for audit. */
  evidence: string;
  url: string;
  /** Where to persist the session after the human logs in. */
  authFile?: string;
  /** Default 5 minutes: enough for a captcha + SMS, short enough to fail visibly. */
  timeoutMs?: number;
}

export interface LoginWaitResult {
  resumed: boolean;
  waited_ms: number;
  /** Present when the session was captured after a successful resume. */
  saved?: string;
}

export const DEFAULT_LOGIN_WAIT_MS = 5 * 60_000;

/**
 * Pause the run until a human finishes logging in.
 * Never throws: a broken control channel degrades to "no wait" rather than killing the run.
 */
export async function awaitHumanLogin(
  page: Page,
  input: LoginWaitInput,
): Promise<LoginWaitResult> {
  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_LOGIN_WAIT_MS;
  const requestFile = path.join(input.dir, REQUEST);
  const continueFile = path.join(input.dir, CONTINUE);
  const resolvedFile = path.join(input.dir, RESOLVED);

  try {
    await mkdir(input.dir, { recursive: true });
    await writeFile(
      requestFile,
      JSON.stringify({
        evidence: input.evidence,
        url: input.url,
        requested_at: new Date().toISOString(),
        timeout_ms: timeoutMs,
      }),
      "utf8",
    );
  } catch {
    // Without a control dir the console cannot resume us; Enter still can.
  }

  console.log(
    `[login] 需要登录：${input.evidence}\n[login] 浏览器窗口已暂停。请在窗口中完成登录（含验证码），然后${process.stdin.isTTY ? "回到终端按回车" : "在后台点「我已完成登录，继续」"}。`,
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

  let resumed = false;
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    if (enter || await pathExists(continueFile)) {
      resumed = true;
      break;
    }
    await delay(500);
  }
  rl?.close();

  // Let the page settle after the login redirect/modal dismissal before the agent looks again.
  if (resumed) {
    await page.waitForTimeout(1500).catch(() => undefined);
  }

  let saved: string | undefined;
  if (resumed && input.authFile) {
    try {
      await saveStorageState(input.authFile);
      saved = input.authFile;
      console.log(`[login] 已保存登录态：${input.authFile}（后续运行可直接复用）`);
    } catch (error) {
      console.warn(`[login] 登录态保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!resumed) {
    console.warn(`[login] 等待超时（${Math.round(timeoutMs / 1000)}s），继续执行；本次仍按「需要登录」归因`);
  }

  const waited_ms = Date.now() - started;
  try {
    await writeFile(resolvedFile, JSON.stringify({ resumed, waited_ms, saved: saved ?? null }, null, 2), "utf8");
    await rm(requestFile, { force: true });
    await rm(continueFile, { force: true });
  } catch {
    // Audit files are best-effort.
  }
  return { resumed, waited_ms, saved };
}

/** Read the outcome for run.json; null when no wait happened. */
export async function readLoginWait(dir: string): Promise<LoginWaitResult | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, RESOLVED), "utf8")) as LoginWaitResult;
    return typeof raw?.waited_ms === "number"
      ? { resumed: Boolean(raw.resumed), waited_ms: raw.waited_ms, saved: raw.saved }
      : null;
  } catch {
    return null;
  }
}
