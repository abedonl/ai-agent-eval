import { describe, expect, it } from "vitest";
import { isDuplicateSubmitDefect } from "../src/tree/duplicate.ts";

describe("isDuplicateSubmitDefect (tree 红节点判据)", () => {
  it("F3 真缺陷：多次尝试 + 多笔订单 + 硬断言失败/undefined achieved → 报", () => {
    expect(
      isDuplicateSubmitDefect({
        attempts_seen: 2,
        orders_total: 2,
        expect_ok: [true, false],
        outcome: "false_success",
      }),
    ).toBe(true);
  });

  it("仅 outcome 为 false_success 也足以确认（无硬断言场景）", () => {
    expect(isDuplicateSubmitDefect({ attempts_seen: 2, orders_total: 2, outcome: "false_success" })).toBe(true);
  });

  it("误报样本：被拒输入重试 attempts>1 但订单仍 1 笔 → 不报", () => {
    expect(
      isDuplicateSubmitDefect({
        attempts_seen: 2,
        orders_total: 1,
        expect_ok: [true, true],
        outcome: "achieved",
      }),
    ).toBe(false);
    expect(isDuplicateSubmitDefect({ attempts_seen: 3, orders_total: 1, outcome: "achieved" })).toBe(false);
  });

  it("F4 合法两笔：订单 2 笔但断言全过、outcome=achieved → 不报", () => {
    expect(
      isDuplicateSubmitDefect({
        attempts_seen: 2,
        orders_total: 2,
        expect_ok: [true, true],
        outcome: "achieved",
      }),
    ).toBe(false);
  });

  it("重复尝试但无订单落地 → 不报", () => {
    expect(isDuplicateSubmitDefect({ attempts_seen: 3, orders_total: 0, outcome: "false_success" })).toBe(false);
  });

  it("缺失字段安全降级为不报", () => {
    expect(isDuplicateSubmitDefect({})).toBe(false);
    expect(isDuplicateSubmitDefect({ attempts_seen: 2 })).toBe(false);
  });
});
