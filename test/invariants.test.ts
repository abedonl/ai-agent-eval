import { describe, expect, it } from "vitest";
import {
  createInvariantState,
  dueRules,
  invariantVerdict,
  InvariantsConfigSchema,
  sweepInvariants,
} from "../src/run/invariants.ts";
import { ScenarioSchema } from "../src/persona/schema.ts";
import type { ExpectResult } from "../src/oracle/hard.ts";

/**
 * Per-step invariants (P1-5 后半). The interesting behaviour is not "an assertion ran" but the
 * three ways this can quietly lie: never checking anything, checking the same step twice, or
 * reporting a probe crash as a pass.
 */

const config = (rules: Array<Record<string, unknown>>, maxChecks = 80) =>
  InvariantsConfigSchema.parse({ max_checks: maxChecks, rules });

const pass = (detail = "ok"): ExpectResult => ({ type: "web_text", ok: true, detail });
const fail = (detail = "bad"): ExpectResult => ({ type: "web_text", ok: false, detail });

describe("invariant cadence", () => {
  it("anchors the cadence on from_step, so 3/2 checks 3, 5, 7 — not 4, 6, 8", () => {
    const cfg = config([{ id: "a", expect: { type: "web_text", matches: "x" }, from_step: 3, every: 2 }]);
    const steps = [1, 2, 3, 4, 5, 6, 7].filter((step) => dueRules(cfg, step, 0).due.length > 0);
    expect(steps).toEqual([3, 5, 7]);
  });

  it("honours the max_checks cap and reports it as exhaustion, not as clean", () => {
    const cfg = config([{ id: "a", expect: { type: "web_text", matches: "x" } }], 2);
    expect(dueRules(cfg, 1, 0).due).toHaveLength(1);
    expect(dueRules(cfg, 2, 2)).toEqual({ due: [], exhausted: true });
  });

  it("treats a truncated sweep as exhaustion too", () => {
    const cfg = config(
      [
        { id: "a", expect: { type: "web_text", matches: "a" } },
        { id: "b", expect: { type: "web_text", matches: "b" } },
      ],
      1,
    );
    const result = dueRules(cfg, 1, 0);
    expect(result.due.map((rule) => rule.id)).toEqual(["a"]);
    expect(result.exhausted).toBe(true);
  });
});

describe("invariant sweep", () => {
  it("records the first violation once and counts the repeats", async () => {
    const state = createInvariantState(config([{ id: "no-error", expect: { type: "web_text", matches: "x" } }]));
    for (const step of [1, 2, 3]) await sweepInvariants(state, step, async () => fail(`boom ${step}`));
    expect(state.report.violations).toHaveLength(1);
    expect(state.report.violations[0]).toMatchObject({ id: "no-error", step: 1, repeats: 2 });
    expect(state.report.violation_count).toBe(3);
    expect(state.report.checks).toBe(3);
    expect(state.report.evaluated).toBe(1);
  });

  it("does not re-check a step that was already swept", async () => {
    const state = createInvariantState(config([{ id: "a", expect: { type: "web_text", matches: "x" } }]));
    let probes = 0;
    const probe = async () => {
      probes += 1;
      return pass();
    };
    await sweepInvariants(state, 1, probe);
    await sweepInvariants(state, 1, probe);
    expect(probes).toBe(1);
  });

  it("records a probe crash as an error, never as a clean result", async () => {
    const state = createInvariantState(config([{ id: "a", expect: { type: "web_text", matches: "x" } }]));
    await sweepInvariants(state, 1, async () => {
      throw new Error("页面已关闭");
    });
    expect(state.report.error).toContain("页面已关闭");
    expect(state.report.violations).toHaveLength(0);
    const verdict = invariantVerdict(state.report);
    expect(verdict.breach).toBeUndefined();
    // Not a breach, but also not silence: the note is what keeps "0 violations" honest.
    expect(verdict.notes.join(" ")).toContain("无法评估");
  });

  it("says a declared invariant proved nothing when the run never acted", () => {
    const state = createInvariantState(config([{ id: "a", expect: { type: "web_text", matches: "x" } }]));
    const verdict = invariantVerdict(state.report);
    expect(verdict.breach).toBeUndefined();
    expect(verdict.notes.join(" ")).toContain("一次都没校验");
  });

  it("names a rule that never came due", async () => {
    const state = createInvariantState(
      config([
        { id: "early", expect: { type: "web_text", matches: "x" } },
        { id: "late", expect: { type: "web_text", matches: "x" }, from_step: 9 },
      ]),
    );
    await sweepInvariants(state, 1, async () => pass());
    expect(invariantVerdict(state.report).notes.join(" ")).toContain("1 条不变量一次都没轮到");
  });
});

describe("invariant verdict", () => {
  it("turns a blocking violation into the product reason, with the step that broke it", async () => {
    const state = createInvariantState(
      config([{ id: "one-order", expect: { type: "web_text", matches: "x" }, on_fail: "fail" }]),
    );
    await sweepInvariants(state, 4, async () => fail("orders_total=2"));
    const verdict = invariantVerdict(state.report);
    expect(verdict.breach).toContain("one-order");
    expect(verdict.breach).toContain("第 4 步");
    expect(verdict.breach).toContain("orders_total=2");
  });

  it("keeps a warn-only violation out of the verdict", async () => {
    const state = createInvariantState(
      config([{ id: "slow", expect: { type: "web_text", matches: "x" }, on_fail: "warn" }]),
    );
    await sweepInvariants(state, 2, async () => fail("首屏提示还在"));
    const verdict = invariantVerdict(state.report);
    expect(verdict.breach).toBeUndefined();
    expect(verdict.notes.join(" ")).toContain("slow");
  });
});

describe("invariant config", () => {
  it("refuses duplicate ids", () => {
    expect(() =>
      config([
        { id: "a", expect: { type: "web_text", matches: "x" } },
        { id: "a", expect: { type: "web_text", matches: "y" } },
      ]),
    ).toThrow(/id 重复/);
  });

  it("refuses a signal assertion, which only exists after the run ends", () => {
    expect(() =>
      config([{ id: "drops", expect: { type: "signal", key: "dropped_total", eq: 0 } }]),
    ).toThrow(/signal/);
  });

  const scenario = (overrides: Record<string, unknown>) =>
    ScenarioSchema.parse({
      id: "s",
      app: "demo",
      feature: "f",
      platform: "web",
      mode: "explore",
      persona_refs: ["p"],
      seed: 1,
      goal: "g",
      action_mode: "semantic",
      ...overrides,
    });

  it("accepts an invariant that reads the page", () => {
    const parsed = scenario({
      expect: [{ type: "web_text", matches: "订单已提交" }],
      invariants: { rules: [{ id: "no-error", expect: { type: "web_text", matches: "^(?![\\s\\S]*Internal Server Error)" } }] },
    });
    expect(parsed.invariants?.rules[0]?.every).toBe(1);
    expect(parsed.invariants?.rules[0]?.on_fail).toBe("fail");
    expect(parsed.invariants?.max_checks).toBe(80);
  });

  it("rejects invariants on an API scenario, where no step is ever observed", () => {
    expect(() =>
      scenario({
        mode: "api",
        oracle: "hard",
        api: [{ id: "c", request: { method: "GET", url: "/api/orders" }, expect: { status: 200 } }],
        invariants: { rules: [{ id: "a", expect: { type: "web_text", matches: "x" } }] },
      }),
    ).toThrow(/API 契约场景没有逐步界面状态/);
  });

  it("rejects a DOM-only invariant on a desktop scenario", () => {
    expect(() =>
      scenario({
        platform: "desktop",
        expect: [{ type: "element_text", by: { automationId: "OrderCount" }, matches: "^1$" }],
        invariants: { rules: [{ id: "no-error", expect: { type: "console_no_error" } }] },
      }),
    ).toThrow(/桌面窗口没有 DOM/);
  });
});
