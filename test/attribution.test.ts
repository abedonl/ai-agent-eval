import { describe, expect, it } from "vitest";
import { attributeRun } from "../src/run/attribution.ts";

describe("attributeRun", () => {
  it("labels a passed run as pass and never asks who failed", () => {
    const result = attributeRun({ state: "achieved", outcome: "achieved", tool_errors: 9 });
    expect(result.kind).toBe("pass");
  });

  it("calls a clean completed failure a product defect", () => {
    const result = attributeRun({
      state: "not_achieved",
      outcome: "not_achieved",
      harness_status: "completed",
      product_verdict: "fail",
      tool_errors: 0,
      steps: 7,
    });
    expect(result.kind).toBe("product");
    expect(result.reason).toContain("产品");
  });

  it("puts a harness error on the harness even when the verdict says fail", () => {
    const result = attributeRun({
      state: "error",
      harness_status: "error",
      harness_reason: "Unknown or closed window reference",
      product_verdict: "unknown",
    });
    expect(result.kind).toBe("harness");
  });

  it("treats a max_steps stop as a harness problem", () => {
    const result = attributeRun({
      state: "blocked",
      harness_status: "abandoned",
      harness_reason: "max_steps",
      product_verdict: "unknown",
      steps: 41,
    });
    expect(result.kind).toBe("harness");
  });

  it("prefers the login wall over the harness error it caused", () => {
    const result = attributeRun({
      state: "error",
      harness_status: "error",
      harness_reason: "需要登录：页面出现「登录后你可以」",
      login_wall: { detected: true, evidence: "页面出现「登录后你可以」" },
    });
    expect(result.kind).toBe("environment");
  });

  it("recovers a gate the login-wall detector missed from the judge's evidence", () => {
    const result = attributeRun({
      state: "not_achieved",
      harness_status: "completed",
      product_verdict: "fail",
      judge_reasons: ["点击投币后只弹出登录框，登录又因图形验证码受阻，投币数仍为 3"],
    });
    expect(result.kind).toBe("environment");
  });

  it("does not mistake a missing login entry for a gate", () => {
    const result = attributeRun({
      state: "not_achieved",
      harness_status: "completed",
      product_verdict: "fail",
      judge_reasons: ["页面没有登录入口，无法完成注册"],
    });
    expect(result.kind).toBe("product");
  });

  it("flags a failure that happened under heavy tool noise as needing a re-run", () => {
    const result = attributeRun({
      state: "not_achieved",
      harness_status: "completed",
      product_verdict: "fail",
      tool_errors: 10,
      steps: 41,
    });
    expect(result.kind).toBe("unknown");
    expect(result.reason).toContain("复跑");
  });

  it("reads a legacy error record as a harness stop", () => {
    expect(attributeRun({ outcome: "error" }).kind).toBe("harness");
  });

  it("reads a legacy abandoned record with tool noise as a harness stop", () => {
    expect(attributeRun({ outcome: "abandoned", tool_errors: 10 }).kind).toBe("harness");
  });

  it("refuses to guess when a legacy record carries no signal", () => {
    expect(attributeRun({ outcome: "abandoned" }).kind).toBe("unknown");
  });

  it("keeps a legacy product failure when the run was clean", () => {
    expect(attributeRun({ outcome: "false_success", tool_errors: 1, steps: 9 }).kind).toBe("product");
  });
});
