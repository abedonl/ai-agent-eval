import { describe, expect, it } from "vitest";
import { parseSteps, readSteps, stepLabel } from "../src/scenarios/steps.ts";
import { runFixedSteps, type StepWebDriver } from "../src/run/steps.ts";
import { deriveRunVerdict } from "../src/run/explore.ts";
import { runStateOf } from "../src/run/state.ts";
import type { WebElement, WebSnapshot } from "../src/web/browser.ts";

const elements: WebElement[] = [
  { ref: "e1", role: "textbox", name: "用户名", tag: "input", value: "" },
  { ref: "e2", role: "button", name: "登录", tag: "button" },
];
const basePage: WebSnapshot = {
  url: "http://127.0.0.1:3000/login",
  title: "登录",
  elements,
  text: "请输入账号密码",
  alerts: [],
};

function fakeWeb(initial: WebSnapshot = basePage) {
  let current = initial;
  const calls: string[] = [];
  const driver: StepWebDriver = {
    async navigate(url) { calls.push(`goto:${url}`); current = { ...current, url, text: "登录成功" }; return current; },
    async click(ref) { calls.push(`click:${ref}`); current = { ...current, text: "登录成功" }; return current; },
    async type(ref, text) { calls.push(`type:${ref}:${text}`); return current; },
    async wait(ms) { calls.push(`wait:${ms}`); return current; },
    async snapshot() { return current; },
  };
  return { driver, calls, get page() { return current; } };
}

describe("StepSchema / parseSteps", () => {
  it("accepts the five supported actions and keeps them schema-shaped", () => {
    const steps = parseSteps([
      { action: "goto", url: "http://127.0.0.1:3000/login" },
      { action: "fill", by: { role: "textbox", name: "用户名" }, value: "qa_1" },
      { action: "click", by: { name: "登录" } },
      { action: "waitFor", ms: 800 },
      { action: "assert", expect: { type: "web_text", matches: "登录成功" } },
    ]);
    expect(steps.map((step) => step.action)).toEqual(["goto", "fill", "click", "waitFor", "assert"]);
    expect(steps[1]).toEqual({ action: "fill", by: { role: "textbox", name: "用户名" }, value: "qa_1" });
  });

  it("names the row and field a reader has to fix", () => {
    expect(() => parseSteps([{ action: "click", by: { name: "登录" } }, { action: "goto" }]))
      .toThrow("第 2 步（地址）：不能为空");
    expect(() => parseSteps([{ action: "waitFor", ms: -1 }]))
      .toThrow("第 1 步（等待毫秒）");
  });

  it("refuses a locator with no field and an unknown action", () => {
    expect(() => parseSteps([{ action: "click", by: {} }]))
      .toThrow("至少要填 automationId / role / name / text 之一");
    expect(() => parseSteps([{ action: "hover", by: { name: "登录" } }])).toThrow(Error);
  });

  it("rejects a script long enough to be a program", () => {
    expect(() => parseSteps(Array.from({ length: 101 }, () => ({ action: "waitFor", ms: 0 }))))
      .toThrow("最多 100 步");
  });

  it("hand-written rows the editor cannot show are filtered, not fatal", () => {
    expect(readSteps([{ action: "click", by: { name: "登录" } }, { action: "magic" }]))
      .toEqual([{ action: "click", by: { name: "登录" } }]);
  });

  it("labels a step in the reader's language", () => {
    expect(stepLabel({ action: "fill", by: { name: "用户名" }, value: "qa_1" }))
      .toBe("在 name=用户名 输入「qa_1」");
  });
});

describe("runFixedSteps", () => {
  it("resolves locators against the latest snapshot and keeps the script order", async () => {
    const web = fakeWeb();
    const steps = parseSteps([
      { action: "fill", by: { role: "textbox", name: "用户名" }, value: "qa_1" },
      { action: "click", by: { name: "登录" } },
      { action: "waitFor", ms: 500 },
      { action: "assert", expect: { type: "web_text", matches: "登录成功" } },
    ]);
    const run = await runFixedSteps({ platform: "web", steps, base: "http://127.0.0.1:3000", web: web.driver, initialPage: basePage });
    expect(run.ok).toBe(true);
    expect(web.calls).toEqual(["type:e1:qa_1", "click:e2", "wait:500"]);
    expect(run.results.map((row) => row.status)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(run.results[3]?.detail).toContain("通过");
  });

  it("stops on the first failed step and marks the rest skipped without touching the driver", async () => {
    const web = fakeWeb();
    const steps = parseSteps([
      { action: "click", by: { name: "不存在的按钮" } },
      { action: "fill", by: { name: "用户名" }, value: "qa_1" },
      { action: "assert", expect: { type: "web_text", matches: "登录成功" } },
    ]);
    const run = await runFixedSteps({ platform: "web", steps, base: "http://127.0.0.1:3000", web: web.driver, initialPage: basePage });
    expect(run.ok).toBe(false);
    expect(web.calls).toEqual([]);
    expect(run.results.map((row) => row.status)).toEqual(["fail", "skipped", "skipped"]);
    expect(run.results[0]?.detail).toContain("没找到元素");
    expect(run.results[1]?.detail).toBe("前一步失败，未执行");
  });

  it("reports a failed assertion as a step failure, not a harness error", async () => {
    const web = fakeWeb();
    const run = await runFixedSteps({
      platform: "web",
      steps: parseSteps([{ action: "assert", expect: { type: "web_text", matches: "订单已提交" } }]),
      base: "http://127.0.0.1:3000",
      web: web.driver,
      initialPage: basePage,
    });
    expect(run.ok).toBe(false);
    expect(run.results[0]?.status).toBe("fail");
    expect(run.results[0]?.detail).toContain("page =~");
  });

  it("records each step in the trace, including skipped rows", async () => {
    const web = fakeWeb();
    const events: Array<Record<string, unknown>> = [];
    const run = await runFixedSteps({
      platform: "web",
      steps: parseSteps([
        { action: "click", by: { name: "缺失" } },
        { action: "waitFor", ms: 10 },
      ]),
      base: "http://127.0.0.1:3000",
      web: web.driver,
      initialPage: basePage,
      trace: async (event) => { events.push(event as Record<string, unknown>); },
    });
    expect(run.results).toHaveLength(2);
    expect(events.filter((event) => event.type === "step")).toHaveLength(1);
    expect(events.filter((event) => event.type === "receipt")).toHaveLength(1);
  });

  it("maps a failed step to not_achieved and a clean script to achieved", () => {
    const base = { oracle: "hard" as const, timedOut: false, finalText: "" };
    const failed = deriveRunVerdict({ ...base, hardOk: false });
    const passed = deriveRunVerdict({ ...base, hardOk: true });
    expect(runStateOf(failed)).toBe("not_achieved");
    expect(runStateOf(passed)).toBe("achieved");
    expect(failed.harness_status).toBe("completed");
  });

  it("refuses goto on a desktop scenario instead of pretending it navigated", async () => {
    const run = await runFixedSteps({
      platform: "desktop",
      steps: parseSteps([{ action: "goto", url: "http://127.0.0.1:3000" }]),
      base: "http://127.0.0.1:3000",
    });
    expect(run.results[0]?.status).toBe("fail");
    expect(run.results[0]?.detail).toContain("只支持网站场景");
  });
});
