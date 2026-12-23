import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { awaitHumanLogin, readLoginWait } from "../src/web/login-wait.ts";

let dir = "";
/** The wait only touches the page to settle after a resume; a stub is enough. */
const fakePage = { waitForTimeout: async () => undefined } as unknown as Page;

const exists = async (file: string): Promise<boolean> => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "eval-login-wait-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("awaitHumanLogin", () => {
  it("publishes the request and resumes when the console writes the continue file", async () => {
    const pending = awaitHumanLogin(fakePage, {
      dir,
      evidence: "页面出现「请先登录」",
      url: "https://t.bilibili.com/",
      timeoutMs: 5000,
    });
    // Give the request a moment to land, then act like the console's button.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await exists(path.join(dir, "login-required.json"))).toBe(true);
    const request = JSON.parse(await readFile(path.join(dir, "login-required.json"), "utf8"));
    expect(request.evidence).toContain("请先登录");
    await writeFile(path.join(dir, "login-continue"), new Date().toISOString(), "utf8");

    const result = await pending;
    expect(result.resumed).toBe(true);
    expect(result.waited_ms).toBeGreaterThanOrEqual(400);
    expect(await exists(path.join(dir, "login-required.json"))).toBe(false);
    expect(await exists(path.join(dir, "login-continue"))).toBe(false);
  });

  it("gives up after the timeout instead of hanging the run", async () => {
    const result = await awaitHumanLogin(fakePage, {
      dir,
      evidence: "安全验证",
      url: "https://example.com/",
      timeoutMs: 200,
    });
    expect(result.resumed).toBe(false);
    expect(result.waited_ms).toBeGreaterThanOrEqual(180);
    const resolved = JSON.parse(await readFile(path.join(dir, "login-resolved.json"), "utf8"));
    expect(resolved.resumed).toBe(false);
  });

  it("does not throw when the session cannot be saved (headless/no browser state)", async () => {
    const pending = awaitHumanLogin(fakePage, {
      dir,
      evidence: "请先登录",
      url: "https://example.com/",
      authFile: path.join(dir, "auth.json"),
      timeoutMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await writeFile(path.join(dir, "login-continue"), "go", "utf8");
    const result = await pending;
    expect(result.resumed).toBe(true);
    expect(result.saved).toBeUndefined();
  });
});

describe("readLoginWait", () => {
  it("reads the recorded outcome", async () => {
    await writeFile(
      path.join(dir, "login-resolved.json"),
      JSON.stringify({ resumed: true, waited_ms: 1234, saved: "/tmp/a.json" }),
      "utf8",
    );
    expect(await readLoginWait(dir)).toMatchObject({ resumed: true, waited_ms: 1234 });
  });

  it("returns null when no wait happened", async () => {
    expect(await readLoginWait(dir)).toBeNull();
  });
});
