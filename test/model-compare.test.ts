import { describe, expect, it } from "vitest";
import { compareModels, modelComparisonMarkdown } from "../src/admin/aggregate/models.ts";
import type { RunSummary } from "../src/admin/model/run.ts";

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "r",
    run_id: "r",
    scenario_id: "desktop-order-create",
    app: "demo-desktop",
    state: "achieved",
    product_verdict: "pass",
    harness_status: "completed",
    model_profile: "main",
    duration_ms: 60_000,
    started_at: "2026-12-06T10:00:00.000Z",
    ...overrides,
  } as unknown as RunSummary;
}

/** `profile` × `states` on the same scenario and app. */
function batch(profile: string, states: Array<"achieved" | "not_achieved">, scenario = "desktop-order-create") {
  return states.map((state, index) => run({
    id: `${profile}-${scenario}-${index}`,
    model_profile: profile,
    state,
    product_verdict: state === "achieved" ? "pass" : "fail",
    scenario_id: scenario,
  }));
}

describe("model comparison", () => {
  it("refuses to compare when no run recorded a profile", () => {
    const result = compareModels([run({ model_profile: null }), run({ model_profile: null })]);
    expect(result.comparable).toBe(false);
    expect(result.reason).toContain("没有任何运行记录了模型档案");
    expect(result.groups[0]?.profile).toBe("未记录");
  });

  it("refuses to compare with only one profile", () => {
    const result = compareModels([...batch("main", ["achieved", "achieved"])]);
    expect(result.comparable).toBe(false);
    expect(result.reason).toContain("只有一个模型档案");
  });

  it("refuses to compare without equally repeated cells", () => {
    const result = compareModels([
      ...batch("main", ["achieved", "achieved"]),
      ...batch("fast", ["not_achieved"]),
    ]);
    expect(result.comparable).toBe(false);
    expect(result.reason).toContain("各 ≥ 3 次");
  });

  it("computes a paired delta when both profiles ran the same cells", () => {
    const result = compareModels([
      ...batch("main", ["achieved", "achieved", "achieved"]),
      ...batch("fast", ["not_achieved", "achieved", "not_achieved"]),
    ]);
    expect(result.comparable).toBe(true);
    expect(result.baseline).toBe("main");
    expect(result.target).toBe("fast");
    expect(result.delta).toBeCloseTo(-0.667, 2);
    expect(result.pairs[0]).toMatchObject({ baseline_rate: 1, target_rate: 0.333, delta: -0.667 });
    expect(result.reason).toContain("下降");
    expect(modelComparisonMarkdown(result)).toContain("同场景配对");
  });

  it("honours an explicit baseline and ignores unrecorded runs in pairing", () => {
    const result = compareModels([
      ...batch("main", ["achieved", "achieved", "achieved"]),
      ...batch("fast", ["not_achieved", "not_achieved", "not_achieved"]),
      run({ model_profile: null }),
    ], { baseline: "fast" });
    expect(result.baseline).toBe("fast");
    expect(result.target).toBe("main");
    expect(result.delta).toBeCloseTo(1, 2);
    expect(result.groups.find((group) => group.profile === "未记录")?.runs).toBe(1);
    expect(result.pairs.every((pair) => pair.baseline_runs === 3)).toBe(true);
  });

  it("weights paired cells by the smaller arm so one big batch cannot dominate", () => {
    const result = compareModels([
      ...batch("main", ["achieved", "achieved", "achieved"]),
      ...batch("fast", ["not_achieved", "not_achieved", "not_achieved"]),
      ...batch("main", ["achieved", "achieved", "achieved"], "desktop-order-debounce"),
      ...batch("fast", ["achieved", "achieved", "achieved"], "desktop-order-debounce"),
    ], { minRuns: 1 });
    expect(result.pairs).toHaveLength(2);
    expect(result.delta).toBeCloseTo(-0.5, 2);
  });
});
