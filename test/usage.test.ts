import { describe, expect, it } from "vitest";
import { combineUsage, emptyUsage, sumUsages, usageSummaryOf } from "../src/metrics/usage.ts";

const message = (input: number, output: number, cost: number) => ({
  role: "assistant" as const,
  content: [],
  api: "openai-completions" as const,
  provider: "test",
  model: "m",
  stopReason: "stop" as const,
  timestamp: 0,
  usage: {
    input,
    output,
    cacheRead: 10,
    cacheWrite: 2,
    totalTokens: input + output + 12,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  },
});

describe("usage accounting", () => {
  it("sums per-message usage into one segment total", () => {
    const total = sumUsages([message(100, 20, 0.01), message(50, 10, 0.005)]);
    expect(total.input).toBe(150);
    expect(total.output).toBe(30);
    expect(total.cache_read).toBe(20);
    expect(total.cache_write).toBe(4);
    expect(total.total_tokens).toBe(100 + 20 + 12 + 50 + 10 + 12);
    expect(total.cost_usd).toBeCloseTo(0.015, 5);
    expect(total.messages).toBe(2);
  });

  it("skips messages without usage and rounds the estimate", () => {
    const total = sumUsages([null, undefined, message(10, 5, 0.0000123456)]);
    expect(total.messages).toBe(1);
    expect(total.cost_usd).toBe(0.0);
  });

  it("combines already-aggregated summaries", () => {
    const total = combineUsage([
      sumUsages([message(100, 20, 0.01)]),
      null,
      sumUsages([message(1, 1, 0.001)]),
    ]);
    expect(total.input).toBe(101);
    // Per-message totalTokens = input + output + cache(12): (100+20+12) + (1+1+12) = 146.
    expect(total.total_tokens).toBe(146);
    expect(total.messages).toBe(2);
  });

  it("reads persisted summaries leniently and returns null for anything else", () => {
    expect(usageSummaryOf({ input: 1, output: 2, cache_read: 0, cache_write: 0, total_tokens: 3, cost_usd: 0.01, messages: 1 }))
      .toEqual({ input: 1, output: 2, cache_read: 0, cache_write: 0, total_tokens: 3, cost_usd: 0.01, messages: 1 });
    // A crashed run that only wrote partial fields still parses, with zeros for the rest.
    expect(usageSummaryOf({ input: 7, total_tokens: 9 })).toMatchObject({ input: 7, total_tokens: 9, output: 0, cost_usd: 0 });
    expect(usageSummaryOf(undefined)).toBeNull();
    expect(usageSummaryOf("123")).toBeNull();
    expect(usageSummaryOf({ input: Number.NaN })).toEqual(emptyUsage());
  });
});
