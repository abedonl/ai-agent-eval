import { afterAll, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeWeb, currentPage, openWeb } from "../src/web/browser.ts";
import { awaitHumanLogin } from "../src/web/login-wait.ts";

afterAll(async () => {
  await closeWeb().catch(() => undefined);
});

it("saves the session after a human resumes, so the next run can replay it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "eval-login-browser-"));
  const authFile = path.join(dir, "auth.json");
  await openWeb("data:text/html,<h1>login gate</h1>");

  const pending = awaitHumanLogin(currentPage(), {
    dir,
    evidence: "页面出现「请先登录」",
    url: "data:text/html,<h1>login gate</h1>",
    authFile,
    timeoutMs: 8000,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await writeFile(path.join(dir, "login-continue"), "go", "utf8");

  const result = await pending;
  expect(result.resumed).toBe(true);
  expect(result.saved).toBe(authFile);
  // Playwright owns the contents; the contract is that a valid storageState file exists.
  const state = JSON.parse(await readFile(authFile, "utf8")) as { cookies?: unknown; origins?: unknown };
  expect(Array.isArray(state.cookies)).toBe(true);
  expect(Array.isArray(state.origins)).toBe(true);
}, 30_000);
