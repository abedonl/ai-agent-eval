import { describe, expect, it } from "vitest";
import { computeSuiteMetrics, percentile, type RunSample } from "../src/metrics/suite.ts";
import { computeTrend } from "../src/metrics/trend.ts";

const base = (over: Partial<RunSample> = {}): RunSample => ({
  run_id: "r1",
  scenario: "s1",
  app: "demo",
  batch: null,
  repeat_index: 0,
  repeat_total: 1,
  product_verdict: "pass",
  harness_status: "completed",
  outcome: "achieved",
  started_at: "2026-12-01T10:00:00.000Z",
  duration_ms: 1000,
  tokens: null,
  ...over,
});

describe("percentile", () => {
  it("returns null for an empty sample instead of 0", () => {
    expect(percentile([], 95)).toBeNull();
  });

  it("uses nearest rank", () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
  });
});

describe("pass rate", () => {
  it("excludes unknown runs from the denominator but states how many", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a" }),
      base({ run_id: "b", product_verdict: "fail" }),
      base({ run_id: "c", product_verdict: "unknown" }),
      base({ run_id: "d", harness_status: "error" }),
    ]);
    expect(metrics.pass_rate).toEqual({ value: 0.5, denominator: 2, excluded_unknown: 2 });
  });

  it("is null, not 0, when nothing was judgeable", () => {
    const metrics = computeSuiteMetrics([base({ product_verdict: "unknown" })]);
    expect(metrics.pass_rate.value).toBeNull();
    expect(metrics.pass_rate.denominator).toBe(0);
  });

  it("also reports the overview's achieved rate with unknown runs in the denominator", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a" }),
      base({ run_id: "b", product_verdict: "fail" }),
      base({ run_id: "c", product_verdict: "unknown" }),
    ]);
    expect(metrics.achieved_rate).toEqual({ value: 0.3333, numerator: 1, denominator: 3, ignored_unknown: 1 });
    expect(metrics.pass_rate).toEqual({ value: 0.5, denominator: 2, excluded_unknown: 1 });
  });
});

describe("pass@k", () => {
  it("does not count k=1 runs as pass@k evidence", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", batch: "b1" }),
      base({ run_id: "b", batch: "b2" }),
    ]);
    expect(metrics.pass_at_k.groups).toBe(0);
    expect(metrics.notes.join()).toContain("没有任何 repeat>=2 的批次");
    expect(metrics.per_scenario[0]!.pass_at_k).toBeNull();
  });

  it("counts a batch as passed when at least one trial passes", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", batch: "b1", repeat_total: 3, repeat_index: 0, product_verdict: "fail" }),
      base({ run_id: "b", batch: "b1", repeat_total: 3, repeat_index: 1 }),
      base({ run_id: "c", batch: "b1", repeat_total: 3, repeat_index: 2, product_verdict: "fail" }),
    ]);
    expect(metrics.pass_at_k.groups).toBe(1);
    expect(metrics.pass_at_k.passed).toBe(1);
    expect(metrics.pass_at_k.k_values).toEqual([3]);
  });
});

describe("flake", () => {
  it("flags a batch with both pass and fail", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", batch: "b1", repeat_total: 2 }),
      base({ run_id: "b", batch: "b1", repeat_total: 2, product_verdict: "fail" }),
    ]);
    expect(metrics.flake.flaky).toBe(1);
    expect(metrics.flake.rate).toBe(1);
    expect(metrics.flake.scenarios).toEqual(["s1"]);
    expect(metrics.per_scenario[0]!.flaky).toBe(true);
  });

  it("flags a stable batch as not flaky", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", batch: "b1", repeat_total: 2 }),
      base({ run_id: "b", batch: "b1", repeat_total: 2 }),
    ]);
    expect(metrics.flake.flaky).toBe(0);
    expect(metrics.flake.rate).toBe(0);
  });

  it("does not call an all-unknown batch flaky", () => {
    // All-unknown is a harness problem, not instability of the product.
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", batch: "b1", repeat_total: 2, product_verdict: "unknown" }),
      base({ run_id: "b", batch: "b1", repeat_total: 2, product_verdict: "unknown" }),
    ]);
    expect(metrics.flake.flaky).toBe(0);
  });

  it("does not compare runs from different batches", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", batch: "b1", repeat_total: 2 }),
      base({ run_id: "b", batch: "b2", repeat_total: 2 }),
      base({ run_id: "c", batch: "b2", repeat_total: 2, product_verdict: "fail" }),
    ]);
    expect(metrics.flake.scenarios).toEqual(["s1"]);
    // One clean batch and one flaky batch.
    expect(metrics.flake.groups).toBe(2);
    expect(metrics.flake.rate).toBe(0.5);
  });
});

describe("cost", () => {
  it("reports how many runs had no token data instead of averaging them as zero", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", tokens: { total_tokens: 100, cost_usd: 0.5 } }),
      base({ run_id: "b" }),
    ]);
    expect(metrics.cost.total_usd).toBe(0.5);
    expect(metrics.cost.runs_with_cost).toBe(1);
    expect(metrics.cost.runs_without_cost).toBe(1);
    expect(metrics.cost.per_run_usd).toBe(0.5);
    expect(metrics.cost.per_pass_usd).toBe(0.5);
    expect(metrics.notes.join()).toContain("没有 token 记录");
  });

  it("leaves per-pass cost null when nothing passed", () => {
    const metrics = computeSuiteMetrics([base({ product_verdict: "fail", tokens: { total_tokens: 10, cost_usd: 0.1 } })]);
    expect(metrics.cost.per_pass_usd).toBeNull();
  });
});

describe("totals", () => {
  it("counts scenarios and apps", () => {
    const metrics = computeSuiteMetrics([
      base({ run_id: "a", scenario: "s1", app: "demo" }),
      base({ run_id: "b", scenario: "s2", app: "demo" }),
      base({ run_id: "c", scenario: "s2", app: "other" }),
    ]);
    expect(metrics.totals).toMatchObject({ runs: 3, scenarios: 2, apps: 2 });
    expect(metrics.per_scenario).toHaveLength(2);
  });
});

describe("trend", () => {
  const sample = (day: string, over: Partial<RunSample> = {}) =>
    base({ run_id: `r-${day}-${over.run_id ?? "x"}`, started_at: `${day}T08:00:00.000Z`, ...over });

  it("keeps empty days as gaps instead of compressing the series", () => {
    const trend = computeTrend([
      sample("2026-12-01"),
      sample("2026-12-04"),
    ], { windowDays: 4, today: "2026-12-04" });
    expect(trend.points.map((point) => point.date)).toEqual([
      "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04",
    ]);
    expect(trend.points[1]!.runs).toBe(0);
    expect(trend.points[1]!.pass_rate).toBeNull();
    expect(trend.notes.join()).toContain("空跑");
  });

  it("does not render a day of unknown runs as a 0% pass rate", () => {
    const trend = computeTrend([sample("2026-12-02", { product_verdict: "unknown" })], { windowDays: 1, today: "2026-12-02" });
    expect(trend.points[0]!.pass_rate).toBeNull();
    expect(trend.points[0]!.unknown).toBe(1);
  });

  it("clips to the window and reports the totals for it", () => {
    const trend = computeTrend([
      sample("2026-11-01", { run_id: "old", product_verdict: "fail" }),
      sample("2026-12-02", { run_id: "new" }),
    ], { windowDays: 2, today: "2026-12-02" });
    expect(trend.totals.runs).toBe(1);
    expect(trend.totals.pass_rate).toBe(1);
    expect(trend.points).toHaveLength(2);
  });

  it("says so when the window is empty", () => {
    const trend = computeTrend([sample("2026-11-01")], { windowDays: 3, today: "2026-12-02" });
    expect(trend.totals.runs).toBe(0);
    expect(trend.notes.join()).toContain("没有运行记录");
  });

  it("notes runs whose started_at cannot be parsed", () => {
    const trend = computeTrend([base({ started_at: "not-a-date" }), sample("2026-12-02")], { today: "2026-12-02", windowDays: 2 });
    expect(trend.notes.join()).toContain("缺少可解析的 started_at");
  });

  it("returns an empty series when nothing is dated", () => {
    const trend = computeTrend([base({ started_at: "" })], { windowDays: 3 });
    expect(trend.days).toBe(0);
    expect(trend.notes.join()).toContain("趋势为空");
  });
});
