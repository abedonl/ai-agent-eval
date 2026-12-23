import { afterAll, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EVAL_DIR } from "../src/admin/data.ts";
import { clickRef, closeWeb, openWeb, pressKey, snapshot, typeRef } from "../src/web/browser.ts";

const dir = path.join(EVAL_DIR, "browser-popup-test");
const indexFile = path.join(dir, "index.html");
const secondFile = path.join(dir, "second.html");

afterAll(async () => {
  await closeWeb().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

async function writeSecond(): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(secondFile, "<!doctype html><title>第二页</title><h1>second page</h1>", "utf8");
  return pathToFileURL(secondFile).href;
}

describe("web click with a new tab", () => {
  it("follows a target=_blank link instead of staying on the old page", async () => {
    const secondUrl = await writeSecond();
    await writeFile(indexFile, `<!doctype html><title>首页</title><a href="${secondUrl}" target="_blank">打开新页</a>`, "utf8");

    const before = await openWeb(pathToFileURL(indexFile).href);
    const link = before.elements.find((element) => element.role === "link" && element.name.includes("新页"));
    expect(link).toBeDefined();
    const after = await clickRef(link!.ref);
    expect(after.url).toContain("second.html");
    expect(after.title).toBe("第二页");
    expect((await snapshot()).url).toContain("second.html");
  }, 30_000);

  it("follows a JS window.open button (no anchor, no target=_blank)", async () => {
    const secondUrl = await writeSecond();
    await writeFile(
      indexFile,
      `<!doctype html><title>首页</title><button id="go">搜索</button>
       <script>document.getElementById("go").addEventListener("click", () => window.open(${JSON.stringify(secondUrl)}));</script>`,
      "utf8",
    );

    const before = await openWeb(pathToFileURL(indexFile).href);
    const button = before.elements.find((element) => element.role === "button" && element.name.includes("搜索"));
    expect(button).toBeDefined();
    const after = await clickRef(button!.ref);
    expect(after.url).toContain("second.html");
  }, 30_000);
});

describe("web type/press with a new tab", () => {
  it("follows the new tab when Enter submits into window.open", async () => {
    const secondUrl = await writeSecond();
    await writeFile(
      indexFile,
      `<!doctype html><title>首页</title><input id="q" aria-label="搜索框">
       <script>document.getElementById("q").addEventListener("keydown", (e) => {
         if (e.key === "Enter") window.open(${JSON.stringify(secondUrl)} + "?q=" + encodeURIComponent(e.target.value));
       });</script>`,
      "utf8",
    );

    const before = await openWeb(pathToFileURL(indexFile).href);
    const input = before.elements.find((element) => element.role === "textbox" || element.role.includes("search"));
    expect(input).toBeDefined();
    const after = await typeRef(input!.ref, "罗小黑", true);
    expect(after.url).toContain("second.html");
    expect(after.url).toContain("%E7%BD%97%E5%B0%8F%E9%BB%91");
  }, 30_000);

  it("follows the new tab opened by a bare Enter press", async () => {
    const secondUrl = await writeSecond();
    await writeFile(
      indexFile,
      `<!doctype html><title>首页</title><input id="q" aria-label="搜索框">
       <script>document.addEventListener("keydown", (e) => {
         if (e.key === "Enter") window.open(${JSON.stringify(secondUrl)});
       });</script>`,
      "utf8",
    );

    await openWeb(pathToFileURL(indexFile).href);
    const after = await pressKey("Enter");
    expect(after.url).toContain("second.html");
  }, 30_000);

  it("throws instead of silently losing typed text swallowed by a rerender", async () => {
    await writeFile(
      indexFile,
      `<!doctype html><title>首页</title><input id="q" aria-label="搜索框">
       <script>document.getElementById("q").addEventListener("input", (e) => { e.target.value = ""; });</script>`,
      "utf8",
    );

    const before = await openWeb(pathToFileURL(indexFile).href);
    const input = before.elements.find((element) => element.role === "textbox" || element.role.includes("search"));
    expect(input).toBeDefined();
    await expect(typeRef(input!.ref, "罗小黑", false)).rejects.toThrow(/输入未生效/);
  }, 30_000);
});

describe("styled entries", () => {
  it("gives a div-based entry a ref so the agent can click it", async () => {
    // Sites like bilibili render the login entry as <div class="login-btn">; without a ref the
    // agent cannot click it and resorts to typing the URL, which reads as a product defect.
    await writeFile(
      indexFile,
      `<!doctype html><title>首页</title>
       <style>.login-btn { cursor: pointer; display:inline-block; padding:4px 8px; }</style>
       <div class="login-btn">立即登录</div>
       <span class="muted">普通文本</span>`,
      "utf8",
    );

    const page = await openWeb(pathToFileURL(indexFile).href);
    const entry = page.elements.find((element) => element.name === "立即登录");
    expect(entry).toBeDefined();
    expect(entry!.role).toBe("button");
    // Plain text is not an entry point and must not get a ref.
    expect(page.elements.some((element) => element.name === "普通文本")).toBe(false);
  }, 30_000);

  it("clicks a div-based entry", async () => {
    await writeFile(
      indexFile,
      `<!doctype html><title>首页</title>
       <style>.login-btn { cursor: pointer; display:inline-block; padding:4px 8px; }</style>
       <div class="login-btn" onclick="document.title='已打开'">立即登录</div>`,
      "utf8",
    );

    const page = await openWeb(pathToFileURL(indexFile).href);
    const entry = page.elements.find((element) => element.name === "立即登录");
    expect(entry).toBeDefined();
    const after = await clickRef(entry!.ref);
    expect(after.title).toBe("已打开");
  }, 30_000);
});
