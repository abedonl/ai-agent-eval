import { describe, expect, it } from "vitest";
import { judgePhysicalReadback, type PhysicalReadbackInput } from "../src/probe/ui.ts";

const base: PhysicalReadbackInput = {
  focused: true,
  type_delivered: true,
  phone_received: "13800138000",
  keys_seen: 11,
  expected: "13800138000",
  orders: 1,
  order_no: "ORD-1001",
};

describe("judgePhysicalReadback", () => {
  it("passes only when keys, submitted value and the order all agree", () => {
    expect(judgePhysicalReadback(base).pass).toBe(true);
  });

  it("fails when the field never took focus — the measured 12-07 failure", () => {
    // Background type_text into a never-focused KeyInput is delivered with 0 keys reaching the app.
    const verdict = judgePhysicalReadback({ ...base, focused: false, type_delivered: true, phone_received: "", keys_seen: 0, orders: 0, order_no: "" });
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toContain("焦点");
  });

  it("fails when the app submitted a different value even though keys moved", () => {
    // A leftover value from a previous probe turns typing into an append: 22 keys, 22-char value.
    const verdict = judgePhysicalReadback({ ...base, phone_received: "1380013800013800138000", keys_seen: 22 });
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toContain("不是");
  });

  it("fails when keys were dropped mid-typing (debounce defect)", () => {
    const verdict = judgePhysicalReadback({ ...base, phone_received: "138001300", keys_seen: 9 });
    expect(verdict.pass).toBe(false);
  });

  it("fails when the app accepted a value the backend did not record", () => {
    const verdict = judgePhysicalReadback({ ...base, orders: 0, order_no: null });
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toContain("订单");
  });

  it("fails when the order number never reached the window", () => {
    const verdict = judgePhysicalReadback({ ...base, order_no: "" });
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toContain("订单号");
  });

  it("fails on a refused or blocked dispatch regardless of everything else", () => {
    const verdict = judgePhysicalReadback({ ...base, type_delivered: false });
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toContain("投递");
  });
});
