import { describe, expect, it } from "vitest";
import { checkRedGate } from "../src/ci/gate.ts";
import { deriveRunVerdict } from "../src/run/verdict.ts";

/**
 * Enforced non-assertion checks: performance budget, visual gate, per-step invariants.
 *
 * All three mean the same thing — "the goal was reached, but not under the terms the team set" —
 * so they share one direction: they harden a `pass` into a `fail` and never touch anything else.
 * A run the harness could not judge has no opinion to harden, and a run that already failed does
 * not need a second reason invented for it.
 */

const base = {
  oracle: "hard" as const,
  hardOk: true,
  timedOut: false,
  finalText: "已完成",
};

describe("enforced checks in the run verdict", () => {
  it("keeps a clean pass when nothing is enforced", () => {
    expect(deriveRunVerdict({ ...base })).toMatchObject({ product_verdict: "pass", outcome: "achieved" });
  });

  it("fails a passing run whose visual gate blocked, and says which shot", () => {
    const verdict = deriveRunVerdict({ ...base, visualGateBreach: "final(diff 3.20%)" });
    expect(verdict.product_verdict).toBe("fail");
    expect(verdict.outcome).toBe("false_success");
    expect(verdict.product_reason).toContain("视觉门禁未过");
    expect(verdict.product_reason).toContain("final(diff 3.20%)");
    // The harness itself finished: this is a product answer, not an outage.
    expect(verdict.harness_status).toBe("completed");
  });

  it("fails a passing run whose per-step invariant was broken", () => {
    const verdict = deriveRunVerdict({ ...base, invariantBreach: "不变量 one-order 在第 4 步被破坏：orders_total=2" });
    expect(verdict.product_verdict).toBe("fail");
    expect(verdict.product_reason).toContain("第 4 步");
  });

  it("collects every enforced reason into one line instead of overwriting", () => {
    const verdict = deriveRunVerdict({
      ...base,
      perfBudgetBreach: "lcp_ms 20 > 1",
      visualGateBreach: "final(diff 3.20%)",
      invariantBreach: "不变量 a 在第 2 步被破坏：x",
    });
    expect(verdict.product_reason?.split("；")).toHaveLength(3);
    expect(verdict.product_reason).toContain("性能预算未达");
  });

  it("cannot rescue a failure, and cannot manufacture one out of an unjudged run", () => {
    const failed = deriveRunVerdict({ ...base, hardOk: false, visualGateBreach: "final(diff)" });
    expect(failed.product_verdict).toBe("fail");
    expect(failed.product_reason).toBeUndefined();

    const unjudged = deriveRunVerdict({ ...base, oracle: "goal_judge", invariantBreach: "不变量 a 在第 2 步被破坏" });
    expect(unjudged.product_verdict).toBe("unknown");
    expect(unjudged.product_reason).toBeUndefined();
  });

  it("does not fire when the harness was abandoned mid-run", () => {
    const verdict = deriveRunVerdict({ ...base, timedOut: true, visualGateBreach: "final(diff)" });
    expect(verdict.harness_status).toBe("abandoned");
    expect(verdict.product_verdict).toBe("unknown");
  });
});

describe("red gate labels", () => {
  it("names the new red nodes when the caller knows their labels", () => {
    const result = checkRedGate({
      baseline_red_ids: [],
      current_red_ids: ["n1", "n2"],
      labels: { n1: "结果：false_success", n2: "视觉门禁：final(diff 3.2%)" },
    });
    expect(result.passed).toBe(false);
    expect(result.added_labels).toEqual(["结果：false_success", "视觉门禁：final(diff 3.2%)"]);
  });

  it("stays silent about labels it does not have", () => {
    const result = checkRedGate({ baseline_red_ids: [], current_red_ids: ["n1"] });
    expect(result.added_labels).toEqual([]);
  });
});

/**
 * Abandonment is "the run did not finish", not "nothing was observed".
 *
 * The default stays: an unmet goal at the token/step ceiling proves nothing, because the goal may
 * simply not have been reached yet. But an invariant broken at step N, or a counter already past
 * its ceiling, is a past event — and the canary that caught `debounce-drops-keys` only reported
 * "inconclusive" because the accounting event erased that observation.
 */
describe("irreversible failure under an abandoned run", () => {
  const abandonedBase = { ...base, hardOk: false, budgetExceeded: "token 超过上限：407356 ≥ 400000" };

  it("leaves an unmet goal unknown: it may only mean the budget ran out", () => {
    const verdict = deriveRunVerdict(abandonedBase);
    expect(verdict.product_verdict).toBe("unknown");
    expect(verdict.harness_status).toBe("abandoned");
    expect(verdict.outcome).toBe("abandoned");
  });

  it("keeps a counter past its ceiling as a product failure", () => {
    const verdict = deriveRunVerdict({
      ...abandonedBase,
      irreversibleFailure: "signal dropped_total=30 已越过上限 0，超出的部分是中止前已经发生的事实",
    });
    expect(verdict.product_verdict).toBe("fail");
    expect(verdict.product_reason).toContain("不可逆失败");
    expect(verdict.product_reason).toContain("dropped_total=30");
    // Both facts stay true and both are reported.
    expect(verdict.harness_status).toBe("abandoned");
    expect(verdict.harness_reason).toContain("token 超过上限");
  });

  it("does not reward an unfinished run with false_success", () => {
    const verdict = deriveRunVerdict({
      ...abandonedBase,
      irreversibleFailure: "不变量 one-order 在第 4 步被破坏：orders_total=2",
    });
    expect(verdict.outcome).toBe("abandoned");
    expect(verdict.agent_claim).toBe("success");
  });

  it("is not erased by a login wall: the wall cannot have dropped characters", () => {
    const verdict = deriveRunVerdict({
      ...abandonedBase,
      loginWall: { detected: true, evidence: "请先登录", steps: [3] },
      irreversibleFailure: "signal dropped_total=30 已越过上限 0",
    });
    expect(verdict.product_verdict).toBe("fail");
  });

  it("is not erased by a policy block for the same reason", () => {
    const verdict = deriveRunVerdict({
      ...abandonedBase,
      policyBlocked: { rule_id: "delete-all", reason: "批量删除不可逆" },
      irreversibleFailure: "signal orders_total=2 已越过上限 1",
    });
    expect(verdict.product_verdict).toBe("fail");
  });
});
