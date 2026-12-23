import { describe, expect, it } from "vitest";
import type { Expect } from "../src/config/schema.ts";
import type { ExpectResult } from "../src/oracle/hard.ts";
import { irreversibleFailure } from "../src/run/irreversible.ts";

/**
 * Which failures survive an abandoned run.
 *
 * The rule is asymmetric on purpose: a counter *past* its ceiling is a past event (characters
 * were swallowed, a duplicate order was written), while a counter *below* its floor may merely
 * mean the budget ran out before the goal. Treating the two the same is what turned a detected
 * canary defect into "inconclusive".
 */

const failed = (type: Expect["type"]): ExpectResult => ({ type, ok: false, detail: "failed" });
const passed = (type: Expect["type"]): ExpectResult => ({ type, ok: true, detail: "ok" });

describe("irreversibleFailure", () => {
  it("treats a counter above its ceiling as already-happened evidence", () => {
    const detail = irreversibleFailure({
      expects: [{ type: "signal", key: "dropped_total", eq: 0 } as Expect],
      results: [failed("signal")],
      signals: { dropped_total: 30 },
    });
    expect(detail).toContain("dropped_total=30");
    expect(detail).toContain("已超过目标值 0");
  });

  it("reads an lte breach as an overshoot", () => {
    const detail = irreversibleFailure({
      expects: [{ type: "signal", key: "orders_total", lte: 1 } as Expect],
      results: [failed("signal")],
      signals: { orders_total: 2 },
    });
    expect(detail).toContain("已越过上限 1");
  });

  it("does not treat a counter below its floor as evidence: more time could fix it", () => {
    expect(
      irreversibleFailure({
        expects: [{ type: "signal", key: "orders_total", gte: 1 } as Expect],
        results: [failed("signal")],
        signals: { orders_total: 0 },
      }),
    ).toBeNull();
  });

  it("does not treat a short eq as evidence either", () => {
    expect(
      irreversibleFailure({
        expects: [{ type: "signal", key: "orders_total", eq: 1 } as Expect],
        results: [failed("signal")],
        signals: { orders_total: 0 },
      }),
    ).toBeNull();
  });

  it("never reads an unmeasured signal as a defect", () => {
    expect(
      irreversibleFailure({
        expects: [{ type: "signal", key: "dropped_total", eq: 0 } as Expect],
        results: [failed("signal")],
        signals: {},
      }),
    ).toBeNull();
  });

  it("ignores assertions that passed, however high the counter is", () => {
    expect(
      irreversibleFailure({
        expects: [{ type: "signal", key: "orders_total", gte: 1 } as Expect],
        results: [passed("signal")],
        signals: { orders_total: 5 },
      }),
    ).toBeNull();
  });

  it("ignores non-signal failures: an unmet goal is not a past event", () => {
    expect(
      irreversibleFailure({
        expects: [{ type: "http_check", method: "GET", url: "/api/orders", json_path: "$.total", gte: 1 } as Expect],
        results: [failed("http_check")],
        signals: { orders_total: 0 },
      }),
    ).toBeNull();
  });

  it("passes an invariant breach through unchanged: it is already phrased and already happened", () => {
    const detail = irreversibleFailure({
      expects: [],
      results: [],
      invariantBreach: "不变量 one-order 在第 4 步被破坏：orders_total=2",
    });
    expect(detail).toBe("不变量 one-order 在第 4 步被破坏：orders_total=2");
  });
});
