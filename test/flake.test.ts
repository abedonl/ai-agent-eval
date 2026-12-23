import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildFlakeReport,
  classifyBatch,
  groupBatches,
  renderFlakeMarkdown,
  shouldQuarantine,
  summarizeDurations,
  writeFlakeReport,
  type FlakeRunInput,
} from "../src/flake/pool.ts";

const NOW = new Date("2026-11-27T12:00:00.000Z");

function run(overrides: Partial<FlakeRunInput> = {}): FlakeRunInput {
  return {
    run_id: "run-1",
    scenario_id: "desktop-order-create",
    app: "demo-desktop",
    platform: "desktop",
    source: "runs/batch-a",
    batch_id: "batch-a",
    started_at: "2026-11-27T08:00:00.000Z",
    product_verdict: "pass",
    harness_status: "completed",
    repeat_total: 3,
    duration_ms: 20_000,
    harness_version: "harness-v1",
    ...overrides,
  };
}

/** Three attempts of one scenario; `verdicts` drives the batch class. */
function batch(id: string, verdicts: Array<"pass" | "fail" | "unknown">, startedAt = "2026-11-27T08:00:00.000Z"): FlakeRunInput[] {
  return verdicts.map((verdict, index) => run({
    run_id: `${id}-r${index + 1}`,
    batch_id: id,
    source: `runs/${id}`,
    started_at: new Date(Date.parse(startedAt) + index * 60_000).toISOString(),
    product_verdict: verdict,
    repeat_total: verdicts.length,
  }));
}

describe("batch grouping", () => {
  it("collapses a repeat batch into one row and keeps single runs apart", () => {
    const batches = groupBatches([
      ...batch("b1", ["pass", "fail"]),
      run({ run_id: "solo", batch_id: "solo", repeat_total: 1 }),
    ]);
    expect(batches).toHaveLength(2);
    const b1 = batches.find((item) => item.batch_id === "b1")!;
    expect(b1.found).toBe(2);
    expect(b1.declared).toBe(2);
    expect(b1.run_ids).toEqual(["b1-r1", "b1-r2"]);
    expect(batches.find((item) => item.batch_id === "solo")!.flake_class).toBe("single");
  });

  it("classifies from the attempts rather than the stamp written into run.json", () => {
    // A stale `stable_pass` stamp must never survive a mixed batch.
    const batches = groupBatches(batch("b1", ["pass", "fail", "pass"]));
    expect(batches[0]!.flake_class).toBe("flaky");
    expect(batches[0]!.judged).toBe(true);
  });

  it("treats a partially written batch as pending, not as a pass or a fail", () => {
    const batches = groupBatches([run({ run_id: "b1-r1", batch_id: "b1", repeat_total: 3 })]);
    expect(batches[0]!.flake_class).toBe("pending");
    expect(batches[0]!.complete).toBe(false);
    expect(batches[0]!.judged).toBe(false);
  });

  it("lets a harness failure win over any pass/fail split", () => {
    const runs = batch("b1", ["pass", "fail"]);
    runs[1] = { ...runs[1]!, harness_status: "error" };
    expect(classifyBatch(runs)).toBe("inconclusive");
    expect(groupBatches(runs)[0]!.flake_class).toBe("inconclusive");
  });

  it("keeps an unknown verdict out of the flaky bucket", () => {
    expect(classifyBatch(batch("b1", ["pass", "unknown"]))).toBe("inconclusive");
  });
});

describe("flake report", () => {
  it("uses only complete repeated batches as the flake-rate denominator", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"]),
      ...batch("b2", ["pass", "pass"]),
      run({ run_id: "solo", batch_id: "solo", repeat_total: 1 }),
      run({ run_id: "old", batch_id: "old", repeat_total: 1, scenario_id: "desktop-order-create" }),
    ], { now: NOW, windowDays: 7 });
    expect(report.totals.batches).toBe(4);
    expect(report.totals.single).toBe(2);
    expect(report.totals.judged).toBe(2);
    expect(report.totals.flaky).toBe(1);
    expect(report.totals.flake_rate).toBeCloseTo(0.5);
  });

  it("keeps flaky out of the effective pass rate but shows the unexcluded rate", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"]),
      ...batch("b2", ["pass", "pass"]),
      ...batch("b3", ["fail", "fail"]),
    ], { now: NOW, windowDays: 7 });
    expect(report.totals.effective_pass_rate).toBeCloseTo(1 / 2);
    expect(report.totals.raw_pass_rate).toBeCloseTo(1 / 3);
  });

  it("flags a scenario that flipped twice and keeps a one-off out of quarantine", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"], "2026-11-26T08:00:00.000Z"),
      ...batch("b2", ["pass", "fail"], "2026-11-27T08:00:00.000Z"),
      ...batch("c1", ["pass", "fail", "pass"], "2026-11-27T09:00:00.000Z"),
      ...batch("c2", ["pass", "pass", "pass"], "2026-11-27T10:00:00.000Z"),
      ...batch("c3", ["pass", "pass", "pass"], "2026-11-27T11:00:00.000Z"),
    ].map((item) => ({ ...item, scenario_id: item.batch_id.startsWith("b") ? "flips-twice" : "flips-once" })), { now: NOW, windowDays: 7 });
    const twice = report.scenarios.find((row) => row.scenario_id === "flips-twice")!;
    const once = report.scenarios.find((row) => row.scenario_id === "flips-once")!;
    expect(twice.quarantined).toBe(true);
    expect(twice.owner).toBe("");
    expect(once.quarantined).toBe(false);
    expect(once.flake_rate).toBeCloseTo(1 / 3);
    expect(report.quarantined.map((row) => row.scenario_id)).toEqual(["flips-twice"]);
    expect(report.unstable[0]!.scenario_id).toBe("flips-twice");
  });

  it("never quarantines a stable failure — that is a defect, not noise", () => {
    expect(shouldQuarantine({ flaky_batches: 0, judged: 5, flake_rate: 0 })).toBe(false);
  });

  it("aggregates a scenario across batches and remembers the last flip", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"], "2026-11-24T08:00:00.000Z"),
      ...batch("b2", ["pass", "pass"], "2026-11-26T08:00:00.000Z"),
    ], { now: NOW, windowDays: 7 });
    const row = report.scenarios[0]!;
    expect(row.batches).toBe(2);
    expect(row.judged).toBe(2);
    expect(row.pass_runs).toBe(3);
    expect(row.fail_runs).toBe(1);
    expect(row.last_flake_at).toBe("2026-11-24T08:01:00.000Z");
    expect(row.last_seen).toBe("2026-11-26T08:01:00.000Z");
  });

  it("drops batches older than the window", () => {
    const report = buildFlakeReport([
      ...batch("old", ["pass", "fail"], "2026-11-01T08:00:00.000Z"),
      ...batch("new", ["pass", "pass"], "2026-11-27T08:00:00.000Z"),
    ], { now: NOW, windowDays: 7 });
    expect(report.totals.batches).toBe(1);
    expect(report.flaky_batches).toHaveLength(0);
  });

  it("buckets the trend per day and fills empty days", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"], "2026-11-26T08:00:00.000Z"),
      ...batch("b2", ["pass", "pass"], "2026-11-27T08:00:00.000Z"),
    ], { now: NOW, windowDays: 3 });
    expect(report.days.map((day) => day.date)).toEqual(["2026-11-25", "2026-11-26", "2026-11-27"]);
    expect(report.days[1]).toMatchObject({ batches: 1, judged: 1, flaky: 1, flake_rate: 1 });
    expect(report.days[2]).toMatchObject({ batches: 1, judged: 1, flaky: 0, flake_rate: 0 });
    expect(report.days[0]).toMatchObject({ batches: 0, flake_rate: 0 });
  });

  it("carries owners into rows and reports repeat coverage", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"]),
      run({ run_id: "solo", batch_id: "solo", repeat_total: 1 }),
    ], { now: NOW, windowDays: 7, owners: { "desktop-order-create": "team-order" } });
    expect(report.scenarios[0]!.owner).toBe("team-order");
    expect(report.totals.repeat_coverage).toBeCloseTo(0.5);
  });

  it("renders a markdown report with the sections the CLI promises", () => {
    const report = buildFlakeReport(batch("b1", ["pass", "fail"]), { now: NOW, windowDays: 7 });
    const md = renderFlakeMarkdown(report);
    expect(md).toContain("# 跨批次 flake 汇总");
    expect(md).toContain("## 最不稳定场景");
    expect(md).toContain("## flaky 批次明细");
    expect(md).toContain("desktop-order-create");
    expect(md).toContain("flake rate 100.0%");
  });
});

describe("duration spread", () => {
  it("computes min/p50/p95/max with nearest-rank percentiles", () => {
    const stats = summarizeDurations([40_000, 10_000, 100_000, 20_000, 30_000]);
    expect(stats).toMatchObject({ n: 5, min_ms: 10_000, p50_ms: 30_000, p95_ms: 100_000, max_ms: 100_000 });
    expect(stats.spread).toBe(10);
  });

  it("drops 0ms and missing durations so a failed start cannot fake a fast attempt", () => {
    expect(summarizeDurations([0, 15_000, null, undefined, Number.NaN, -1]).n).toBe(1);
    expect(summarizeDurations([0, 15_000]).min_ms).toBe(15_000);
    expect(summarizeDurations([])).toEqual({ n: 0, min_ms: 0, p50_ms: 0, p95_ms: 0, max_ms: 0, spread: 0 });
  });

  it("keeps a single attempt at spread 1 instead of dividing by zero", () => {
    expect(summarizeDurations([20_000])).toMatchObject({ n: 1, min_ms: 20_000, p95_ms: 20_000, spread: 1 });
  });

  it("carries per-batch, per-scenario and overall duration stats", () => {
    const runs = [
      run({ run_id: "b1-r1", batch_id: "b1", duration_ms: 15_000 }),
      run({ run_id: "b1-r2", batch_id: "b1", duration_ms: 60_000 }),
      run({ run_id: "solo", batch_id: "solo", repeat_total: 1, duration_ms: 30_000 }),
    ];
    const report = buildFlakeReport(runs, { now: NOW, windowDays: 7 });
    const b1 = report.batches.find((item) => item.batch_id === "b1")!;
    expect(b1.duration_stats).toMatchObject({ n: 2, min_ms: 15_000, max_ms: 60_000, spread: 4 });
    expect(b1.duration_ms).toBe(75_000);
    expect(report.scenarios[0]!.duration_stats).toMatchObject({ n: 3, p50_ms: 30_000, max_ms: 60_000 });
    expect(report.totals.duration_stats.n).toBe(3);
  });

  it("sorts the slowest scenarios by p95, not by total cost", () => {
    const many = (id: string, durations: number[]): FlakeRunInput[] => durations.map((duration, index) => run({
      run_id: `${id}-r${index + 1}`,
      batch_id: id,
      scenario_id: id,
      duration_ms: duration,
    }));
    const report = buildFlakeReport([
      // 3 x 30s = 90s total, worst case 30s
      ...many("frequent", [30_000, 30_000, 30_000]),
      // one slow outlier: p95 100s even though the total is smaller
      ...many("spiky", [10_000, 10_000, 100_000]),
    ], { now: NOW, windowDays: 7 });
    expect(report.slowest.map((row) => row.scenario_id)).toEqual(["spiky", "frequent"]);
    expect(report.slowest[0]!.duration_stats.spread).toBe(10);
  });

  it("splits the wall clock into env and agent medians", () => {
    const report = buildFlakeReport([
      run({ run_id: "b1-r1", batch_id: "b1", duration_ms: 30_000, env_ms: 5_000, agent_ms: 25_000 }),
      run({ run_id: "b1-r2", batch_id: "b1", duration_ms: 20_000, env_ms: 3_000, agent_ms: 17_000 }),
      run({ run_id: "b1-r3", batch_id: "b1", duration_ms: 10_000, env_ms: 1_000, agent_ms: 9_000 }),
    ], { now: NOW, windowDays: 7 });
    expect(report.scenarios[0]!.duration_split).toEqual({
      n: 3, env_p50_ms: 3_000, agent_p50_ms: 17_000, env_share: 0.15,
    });
    expect(report.totals.duration_split.n).toBe(3);
  });

  it("ignores runs that predate the split instead of calling their env free", () => {
    const report = buildFlakeReport([
      run({ run_id: "old", batch_id: "old", duration_ms: 30_000 }),
      run({ run_id: "new", batch_id: "new", duration_ms: 10_000, env_ms: 2_000, agent_ms: 8_000 }),
    ], { now: NOW, windowDays: 7 });
    expect(report.totals.duration_split).toMatchObject({ n: 1, env_p50_ms: 2_000, agent_p50_ms: 8_000, env_share: 0.2 });
    expect(report.scenarios.every((row) => row.duration_split.n <= 1)).toBe(true);
  });

  it("renders env and agent columns in the duration section", () => {
    const md = renderFlakeMarkdown(buildFlakeReport([
      run({ run_id: "b1-r1", batch_id: "b1", duration_ms: 30_000, env_ms: 5_000, agent_ms: 25_000 }),
    ], { now: NOW, windowDays: 7 }));
    expect(md).toContain("| 场景 | 运行数 | min | p50 | p95 | max | max÷min | env p50 | agent p50 |");
    expect(md).toContain("5.0s (17%, 1/1)");
    expect(md).toContain("25.0s");
  });

  it("renders the duration section and flags a 3x spread in markdown", () => {
    const md = renderFlakeMarkdown(buildFlakeReport([
      run({ run_id: "b1-r1", batch_id: "b1", duration_ms: 15_875 }),
      run({ run_id: "b1-r2", batch_id: "b1", duration_ms: 68_050 }),
    ], { now: NOW, windowDays: 7 }));
    expect(md).toContain("## 耗时分布");
    expect(md).toContain("| 场景 | 运行数 | min | p50 | p95 | max | max÷min |");
    expect(md).toContain("15.9s");
    expect(md).toContain("4.29× ⚠️");
  });
});

describe("flaky.json", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "flaky-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("persists owners so the next aggregation keeps the assignment", async () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "fail"], "2026-11-26T08:00:00.000Z"),
      ...batch("b2", ["pass", "fail"], "2026-11-27T08:00:00.000Z"),
    ], { now: NOW, windowDays: 7, owners: { other: "team-x" } });
    const files = await writeFlakeReport(report, { dir, owners: { other: "team-x" } });
    const saved = JSON.parse(await readFile(files.json, "utf8")) as { owners: Record<string, string>; totals: { flaky: number } };
    expect(saved.owners).toEqual({ other: "team-x", "desktop-order-create": "" });
    expect(saved.totals.flaky).toBe(2);
    expect(await readFile(files.markdown, "utf8")).toContain("flaky 批次明细");
  });

  it("keeps an explicitly assigned owner instead of resetting it to empty", async () => {
    const report = buildFlakeReport(batch("b1", ["pass", "fail"]), {
      now: NOW,
      windowDays: 7,
      owners: { "desktop-order-create": "team-order" },
    });
    const files = await writeFlakeReport(report, { dir, owners: { "desktop-order-create": "team-order" } });
    const saved = JSON.parse(await readFile(files.json, "utf8")) as { owners: Record<string, string> };
    expect(saved.owners["desktop-order-create"]).toBe("team-order");
  });
});

describe("duration trend and verdict cross-tab", () => {
  it("summarizes each day's wall clock from runs, not just batches", () => {
    const report = buildFlakeReport([
      ...batch("b1", ["pass", "pass"], "2026-11-26T08:00:00.000Z"),
      run({
        run_id: "solo", batch_id: "solo", source: "runs/solo", repeat_total: 1,
        started_at: "2026-11-27T09:00:00.000Z", duration_ms: 90_000,
      }),
    ], { now: NOW, windowDays: 7 });
    const day26 = report.days.find((day) => day.date === "2026-11-26")!;
    const day27 = report.days.find((day) => day.date === "2026-11-27")!;
    expect(day26.duration_stats.n).toBe(2);
    expect(day26.duration_stats.p50_ms).toBe(20_000);
    expect(day27.duration_stats.n).toBe(1);
    expect(day27.duration_stats.p50_ms).toBe(90_000);
    expect(report.days.find((day) => day.date === "2026-11-25")!.duration_stats.n).toBe(0);
  });

  it("compares pass vs fail durations and reports the ratio", () => {
    const report = buildFlakeReport([
      run({ run_id: "p1", batch_id: "b1", repeat_total: 2, product_verdict: "pass", duration_ms: 10_000 }),
      run({ run_id: "f1", batch_id: "b1", repeat_total: 2, product_verdict: "fail", duration_ms: 40_000 }),
    ], { now: NOW, windowDays: 7 });
    expect(report.totals.duration_by_verdict.pass.p50_ms).toBe(10_000);
    expect(report.totals.duration_by_verdict.fail.p50_ms).toBe(40_000);
    expect(report.totals.slow_failure_ratio).toBe(4);
  });

  it("reports no association when either side lacks samples", () => {
    const report = buildFlakeReport(batch("b1", ["pass", "pass"]), { now: NOW, windowDays: 7 });
    expect(report.totals.duration_by_verdict.fail.n).toBe(0);
    expect(report.totals.slow_failure_ratio).toBe(0);
  });

  it("tracks tool-breakdown coverage without treating old runs as covered", () => {
    const report = buildFlakeReport([
      run({ run_id: "new", batch_id: "b1", repeat_total: 2, product_verdict: "pass", tool_total_ms: 2_000, tool_share: 0.15 }),
      run({ run_id: "old", batch_id: "b1", repeat_total: 2, product_verdict: "pass" }),
    ], { now: NOW, windowDays: 7 });
    expect(report.totals.tool_duration).toEqual({ runs: 1, coverage: 0.5, share_p50: 0.15 });
  });

  it("splits the trend by target without mixing another app's batches", () => {
    const report = buildFlakeReport([
      ...batch("flaky-batch", ["pass", "fail"], "2026-11-27T08:00:00.000Z"),
      ...batch("steady-batch", ["pass", "pass"], "2026-11-26T08:00:00.000Z"),
      ...batch("other-batch", ["pass", "pass"], "2026-11-27T08:00:00.000Z").map((item) => ({ ...item, app: "rag-web" })),
    ], { now: NOW, windowDays: 3 });
    const desktop = report.by_app.find((row) => row.app === "demo-desktop")!;
    const web = report.by_app.find((row) => row.app === "rag-web")!;

    expect(desktop.days).toHaveLength(3);
    expect(desktop.days.reduce((sum, day) => sum + day.judged, 0)).toBe(2);
    expect(desktop.days.some((day) => day.flaky === 1)).toBe(true);
    expect(web.days).toHaveLength(3);
    expect(web.days.reduce((sum, day) => sum + day.judged, 0)).toBe(1);
    expect(web.days.some((day) => day.flaky > 0)).toBe(false);
  });

  it("renders the cross-tab section and per-day p50 in markdown", () => {
    const report = buildFlakeReport([
      run({ run_id: "p1", batch_id: "b1", repeat_total: 2, product_verdict: "pass", duration_ms: 10_000 }),
      run({ run_id: "f1", batch_id: "b1", repeat_total: 2, product_verdict: "fail", duration_ms: 30_000 }),
    ], { now: NOW, windowDays: 7 });
    const md = renderFlakeMarkdown(report);
    expect(md).toContain("## 耗时与判定交叉");
    expect(md).toContain("fail p50 / pass p50 = 3×");
    expect(md).toContain("| 2026-11-27 |");
  });
});
