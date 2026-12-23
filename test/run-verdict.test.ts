import { describe, expect, it } from "vitest";
import {
  classifyRepeats,
  detectHarnessBlockers,
  deriveRunVerdict,
  type HarnessStatus,
  type ProductVerdict,
} from "../src/run/explore.ts";
import type { JudgeResult } from "../src/oracle/judge.ts";

const judge = (achieved: boolean, error?: string): JudgeResult => ({
  achieved,
  reasons: [],
  evidence: [],
  model_id: "judge-model",
  prompt_version: "judge-test",
  ...(error ? { error } : {}),
});

const base = {
  oracle: "hard" as const,
  hardOk: true,
  timedOut: false,
  finalText: "已完成",
};

describe("deriveRunVerdict", () => {
  it("keeps a clean pass as achieved", () => {
    const verdict = deriveRunVerdict({ ...base });
    expect(verdict).toMatchObject({
      product_verdict: "pass",
      agent_claim: "success",
      harness_status: "completed",
      outcome: "achieved",
    });
  });

  it("separates a product failure from the agent's success claim", () => {
    const verdict = deriveRunVerdict({ ...base, hardOk: false });
    expect(verdict).toMatchObject({
      product_verdict: "fail",
      agent_claim: "success",
      harness_status: "completed",
      outcome: "false_success",
    });
  });

  it("downgrades a failure when the page itself reported a captcha gate", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
      gateEvidence: ["点击投币后弹出登录框，随后出现图形验证码，投币数仍为 3"],
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "error",
      outcome: "error",
    });
    expect(verdict.harness_reason).toContain("验证码");
  });

  it("downgrades a failure when the page is stuck loading behind script/request failures", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
      loadingGate: { evidence: "页面停在加载态「正在搜索」且脚本/请求异常：pageerror: $ is not defined" },
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "error",
      outcome: "error",
    });
    expect(verdict.harness_reason).toContain("页面持续加载");
  });

  it("keeps a pass even when the loading gate is present", () => {
    const verdict = deriveRunVerdict({
      ...base,
      loadingGate: { evidence: "页面停在加载态「加载中」且脚本/请求异常：http 412" },
    });
    expect(verdict).toMatchObject({
      product_verdict: "pass",
      harness_status: "completed",
      outcome: "achieved",
    });
  });

  it("keeps the product verdict when the evidence only says a login entry is missing", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
      gateEvidence: ["页面没有登录入口，注册按钮不存在"],
    });
    expect(verdict).toMatchObject({ product_verdict: "fail", harness_status: "completed" });
  });

  it("does not downgrade a failure for persistent header marketing copy", () => {
    // "登录后你可以…" sits in Bilibili's global header; it is not evidence of a login gate.
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
      gateEvidence: ["页面顶部显示 登录后你可以：免费看高清视频 登录后即可同步收藏"],
    });
    expect(verdict).toMatchObject({ product_verdict: "fail", harness_status: "completed" });
  });

  it("downgrades a failure when a mature site answers with a risk-control page", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
      gateEvidence: ["点击搜索后页面显示 内容太火爆了，请稍后再试"],
    });
    expect(verdict).toMatchObject({ product_verdict: "unknown", harness_status: "error", outcome: "error" });
    expect(verdict.harness_reason).toContain("请稍后再试");
  });

  it("recognizes an explicit failure claim instead of treating any final text as success", () => {
    const verdict = deriveRunVerdict({ ...base, hardOk: false, finalText: "未能完成下单，按钮一直是禁用状态" });
    expect(verdict.agent_claim).toBe("failure");
    expect(verdict.outcome).toBe("abandoned");
  });

  it("does not call a failed run false_success when the agent said nothing", () => {
    const verdict = deriveRunVerdict({ ...base, hardOk: false, finalText: "" });
    expect(verdict).toMatchObject({
      product_verdict: "fail",
      agent_claim: "none",
      outcome: "abandoned",
    });
  });

  it("uses the judge verdict for goal_judge scenarios", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
    });
    expect(verdict.product_verdict).toBe("fail");
    expect(verdict.outcome).toBe("false_success");
  });

  it("treats a judge outage as a harness error, not a product failure", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false, "timeout"),
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "error",
      outcome: "error",
    });
    expect(verdict.error).toContain("goal_judge failed");
  });

  it("keeps a hard failure for `both` even when the judge is down", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "both",
      hardOk: false,
      judge: judge(false, "timeout"),
    });
    expect(verdict).toMatchObject({
      product_verdict: "fail",
      harness_status: "completed",
      outcome: "false_success",
    });
  });

  it("reports a judge outage for `both` when hard asserts passed", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "both",
      hardOk: true,
      judge: judge(false, "timeout"),
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "error",
      outcome: "error",
    });
  });

  it("marks timeouts and step budgets as abandoned with an unknown product verdict", () => {
    const timedOut = deriveRunVerdict({ ...base, timedOut: true });
    const stepLimit = deriveRunVerdict({ ...base, budgetExceeded: "max_steps" });
    expect(timedOut).toMatchObject({
      product_verdict: "unknown",
      harness_status: "abandoned",
      outcome: "abandoned",
    });
    expect(timedOut.harness_reason).toBe("max_minutes");
    expect(stepLimit.harness_reason).toBe("max_steps");
  });

  it("keeps a settled hard failure when the agent detoured by URL — the note is recorded, not a downgrade", () => {
    // A hard assertion measures an end-state fact a URL shortcut cannot fake, and the judge
    // prompt already ignores *how* the result was reached. So a `fail` stays a `fail`; the
    // note only makes the run attributable. This is what keeps canary detection alive.
    const verdict = deriveRunVerdict({
      ...base,
      hardOk: false,
      blockers: [
        { kind: "url_only_navigation", severity: "note", detail: "绕 URL：3 次 web_navigate 均未改变页面标识" },
      ],
    });
    expect(verdict).toMatchObject({
      product_verdict: "fail",
      harness_status: "completed",
      outcome: "false_success",
    });
    expect(verdict.harness_notes).toHaveLength(1);
    expect(verdict.harness_notes[0]).toContain("绕 URL");
  });

  it("records the harness note on an unknown verdict without erasing it", () => {
    // When the product verdict is genuinely `unknown` (the judge never produced a call), the
    // note is recorded for attribution; the verdict stays `unknown`, not cleared.
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      blockers: [
        { kind: "input_blocked", severity: "note", detail: "输入被阻塞：4 次输入被引用失效规则拒绝" },
      ],
    });
    expect(verdict.product_verdict).toBe("unknown");
    expect(verdict.harness_status).toBe("completed");
    expect(verdict.harness_notes).toHaveLength(1);
    expect(verdict.harness_notes[0]).toContain("输入被阻塞");
  });

  it("keeps a clean product pass even when the agent detoured by URL", () => {
    const verdict = deriveRunVerdict({
      ...base,
      blockers: [
        { kind: "url_only_navigation", severity: "note", detail: "绕 URL：3 次 web_navigate 均未改变页面标识" },
      ],
    });
    expect(verdict).toMatchObject({
      product_verdict: "pass",
      harness_status: "completed",
      outcome: "achieved",
    });
  });

  it("treats a hard browser-launch blocker as a harness error, not a product failure", () => {
    const verdict = deriveRunVerdict({
      ...base,
      oracle: "goal_judge",
      judge: judge(false),
      blockers: [
        { kind: "browser_launch", severity: "error", detail: "浏览器未启动：12 次工具调用在页面存在之前就被拒绝" },
      ],
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "error",
      outcome: "error",
    });
    expect(verdict.error).toContain("浏览器未启动");
  });

  it("appends note blockers to an existing budget-abandonment reason instead of dropping it", () => {
    const verdict = deriveRunVerdict({
      ...base,
      budgetExceeded: "max_steps",
      blockers: [
        { kind: "input_blocked", severity: "note", detail: "输入被阻塞：4 次输入被引用失效规则拒绝" },
      ],
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "abandoned",
      outcome: "abandoned",
    });
    expect(verdict.harness_reason).toContain("max_steps");
    expect(verdict.harness_reason).toContain("输入被阻塞");
  });

  it("refuses to blame the product when a login wall blocked the goal", () => {
    const verdict = deriveRunVerdict({
      ...base,
      hardOk: false,
      loginWall: { detected: true, evidence: "页面出现「请先登录」", steps: [5] },
    });
    expect(verdict).toMatchObject({
      product_verdict: "unknown",
      harness_status: "error",
      outcome: "error",
    });
    expect(verdict.harness_reason).toContain("需要登录");
    expect(verdict.harness_reason).toContain("不判产品缺陷");
  });

  it("keeps a reached goal when the gate appeared only afterwards", () => {
    const verdict = deriveRunVerdict({
      ...base,
      hardOk: true,
      loginWall: { detected: true, evidence: "页面出现「请先登录」", steps: [8] },
    });
    expect(verdict).toMatchObject({
      product_verdict: "pass",
      harness_status: "completed",
      outcome: "achieved",
    });
  });

  it("leaves a failure alone when no gate was detected", () => {
    const verdict = deriveRunVerdict({
      ...base,
      hardOk: false,
      loginWall: { detected: false, evidence: "", steps: [] },
    });
    expect(verdict.product_verdict).toBe("fail");
    expect(verdict.outcome).toBe("false_success");
  });
});

describe("detectHarnessBlockers", () => {
  const clean = {
    browserLaunchErrors: 0,
    navigations: 0,
    routeChanges: 0,
    inputRefBlocked: 0,
    inputSuccesses: 0,
  };

  it("finds no blockers on a clean run", () => {
    expect(detectHarnessBlockers({ ...clean })).toEqual([]);
  });

  it("flags a repeated URL detour that never changes the page", () => {
    const blockers = detectHarnessBlockers({ ...clean, navigations: 5, routeChanges: 0 });
    expect(blockers.map((b) => b.kind)).toEqual(["url_only_navigation"]);
    expect(blockers[0]?.severity).toBe("note");
  });

  it("does not flag a navigation that actually moved between pages", () => {
    expect(detectHarnessBlockers({ ...clean, navigations: 5, routeChanges: 2 })).toEqual([]);
  });

  it("flags a browser that never came up as a fatal blocker", () => {
    const blockers = detectHarnessBlockers({ ...clean, browserLaunchErrors: 3 });
    expect(blockers.map((b) => b.kind)).toEqual(["browser_launch"]);
    expect(blockers[0]?.severity).toBe("error");
  });

  it("flags input that the adapter's ref bookkeeping blocked out of proportion to landed inputs", () => {
    const blockers = detectHarnessBlockers({ ...clean, inputRefBlocked: 4, inputSuccesses: 1 });
    expect(blockers.map((b) => b.kind)).toEqual(["input_blocked"]);
  });

  it("does not flag input failures when most inputs still landed", () => {
    expect(detectHarnessBlockers({ ...clean, inputRefBlocked: 2, inputSuccesses: 20 })).toEqual([]);
  });

  it("combines independent blockers on the same run", () => {
    const blockers = detectHarnessBlockers({
      ...clean,
      browserLaunchErrors: 3,
      navigations: 4,
      inputRefBlocked: 5,
      inputSuccesses: 1,
    });
    const kinds = blockers.map((b) => b.kind);
    expect(kinds).toContain("browser_launch");
    expect(kinds).toContain("url_only_navigation");
    expect(kinds).toContain("input_blocked");
  });
});


describe("classifyRepeats", () => {
  const run = (harness_status: HarnessStatus, product_verdict: ProductVerdict) => ({
    harness_status,
    product_verdict,
  });

  it("returns single for one run", () => {
    expect(classifyRepeats([run("completed", "pass")])).toBe("single");
  });

  it("returns stable_pass when every run passed", () => {
    expect(classifyRepeats([
      run("completed", "pass"),
      run("completed", "pass"),
      run("completed", "pass"),
    ])).toBe("stable_pass");
  });

  it("returns stable_fail when every run failed", () => {
    expect(classifyRepeats([
      run("completed", "fail"),
      run("completed", "fail"),
    ])).toBe("stable_fail");
  });

  it("returns flaky when passes and failures are mixed", () => {
    expect(classifyRepeats([
      run("completed", "pass"),
      run("completed", "fail"),
      run("completed", "pass"),
    ])).toBe("flaky");
  });

  it("returns inconclusive when the harness or the product verdict is unknown", () => {
    expect(classifyRepeats([
      run("completed", "pass"),
      run("abandoned", "unknown"),
    ])).toBe("inconclusive");
    expect(classifyRepeats([
      run("completed", "pass"),
      run("completed", "unknown"),
    ])).toBe("inconclusive");
  });
});
