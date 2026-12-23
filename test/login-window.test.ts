import { afterAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { closeWeb, openWeb } from "../src/web/browser.ts";
import { openLoginWindow, readLoginWindow } from "../src/web/login-window.ts";

/**
 * The window itself cannot be asserted from a test, so these exercise the same code path with
 * `headed: false` and a page that "logs in" by itself. What matters is the contract: resume on
 * a cleared gate, capture the cookies, clean up the control files, and never hang.
 */

let server: Server;
let base = "";
let dir = "";

/** Clicking "登录" adds a session cookie and leaves the gate page, like a human would. */
const LOGIN_PAGE = `<!doctype html><html><head><title>登录</title></head><body>
<p>请先登录后继续</p><button id="go">登录</button>
<script>
  document.getElementById("go").addEventListener("click", function () {
    document.cookie = "sid=abc123; path=/";
    document.title = "首页";
    history.replaceState({}, "", "/home");
    document.body.innerHTML = "<p>已登录</p>";
  });
  // Late enough that the window opens on the gate: the real human takes at least this long.
  setTimeout(function () { document.getElementById("go").click(); }, 3000);
</script></body></html>`;

/** A gate that never yields: the run must time out instead of waiting forever. */
const STUCK_PAGE = `<!doctype html><html><head><title>登录</title></head><body>
<p>请先登录后继续</p></body></html>`;

/** The product page: served logged-in only when the session cookie is present. */
const GATED_PAGE = `<!doctype html><html><head><title>首页</title></head><body>
<p>请先登录后继续</p></body></html>`;
const HOME_PAGE = `<!doctype html><html><head><title>首页</title></head><body>
<p>已登录</p><p>投币成功</p></body></html>`;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "eval-login-window-"));
  server = createServer((request, response) => {
    const loggedIn = (request.headers.cookie ?? "").includes("sid=");
    const url = request.url ?? "/";
    let body = LOGIN_PAGE;
    if (url.startsWith("/stuck")) body = STUCK_PAGE;
    else if (url.startsWith("/app")) body = loggedIn ? HOME_PAGE : GATED_PAGE;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  // Nothing global to release: every window owns its own browser.
});

const exists = async (file: string): Promise<boolean> => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

describe("openLoginWindow", () => {
  it("resumes when the gate clears and saves the session for the run to replay", async () => {
    const authFile = path.join(dir, "auth.json");
    const result = await openLoginWindow({
      url: `${base}/login`,
      dir,
      evidence: "页面出现「请先登录」",
      authFile,
      headed: false,
      pollMs: 200,
      timeoutMs: 20_000,
    });

    expect(result.reason).toBe("logged_in");
    expect(result.resumed).toBe(true);
    expect(result.saved).toBe(authFile);
    expect(await exists(authFile)).toBe(true);
    const state = JSON.parse(await readFile(authFile, "utf8")) as {
      cookies: Array<{ name: string }>;
    };
    expect(state.cookies.map((cookie) => cookie.name)).toContain("sid");

    // Control files are cleaned up so the console stops showing a wait.
    expect(await exists(path.join(dir, "login-required.json"))).toBe(false);
    expect(await exists(path.join(dir, "login-continue"))).toBe(false);

    const recorded = await readLoginWindow(dir);
    expect(recorded?.reason).toBe("logged_in");
    expect(recorded?.saved).toBe(authFile);
  }, 40_000);

  it("gives up on a gate that never clears and saves nothing", async () => {
    const authFile = path.join(dir, "auth.json");
    const result = await openLoginWindow({
      url: `${base}/stuck`,
      dir,
      evidence: "页面出现「请先登录」",
      authFile,
      headed: false,
      pollMs: 150,
      timeoutMs: 1200,
    });

    expect(result.reason).toBe("timeout");
    expect(result.resumed).toBe(false);
    expect(await exists(authFile)).toBe(false);
    expect(await exists(path.join(dir, "login-required.json"))).toBe(false);
    const recorded = await readLoginWindow(dir);
    expect(recorded?.reason).toBe("timeout");
  }, 40_000);

  it("replays the captured session into the run's own context", async () => {
    const authFile = path.join(dir, "auth.json");
    const environment = { browser: "chromium" as const, width: 1200, height: 800 };

    const before = await openWeb(`${base}/app`, environment);
    expect(before.text).toContain("请先登录");

    const captured = await openLoginWindow({
      url: `${base}/login`,
      dir,
      evidence: "页面出现「请先登录」",
      authFile,
      environment,
      headed: false,
      pollMs: 200,
      timeoutMs: 20_000,
    });
    expect(captured.resumed).toBe(true);

    // Same URL, rebuilt context: this is what the run does after the window closes.
    const after = await openWeb(`${base}/app`, environment, {
      storageState: authFile,
      freshContext: true,
    });
    expect(after.text).toContain("已登录");
    await closeWeb();
  }, 60_000);
});
