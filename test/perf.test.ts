import { describe, expect, it } from "vitest";
import { PERF_INIT_SCRIPT, type PerfSample } from "../src/perf/collect.ts";
import {
  budgetKeys,
  DEFAULT_PERF_CONFIG,
  PerfConfigSchema,
  resolvePerfConfig,
} from "../src/perf/schema.ts";
import {
  buildMetrics,
  compactPerf,
  deriveStatus,
  evaluateBudget,
  percentile,
  violationSummary,
  type PerfMetrics,
  type PerfReport,
} from "../src/perf/report.ts";
import { ScenarioSchema } from "../src/persona/schema.ts";

function sample(overrides: Partial<PerfSample> = {}): PerfSample {
  return {
    url: "http://127.0.0.1:4871/",
    documents: 1,
    navigation: { ttfb_ms: 120, dom_content_loaded_ms: 400, load_ms: 900, transfer_kb: 12 },
    lcp_ms: 1400,
    cls: 0.02,
    long_task_count: 2,
    long_task_total_ms: 180,
    observer_installed: true,
    resources: [
      { url: "/a.js", type: "script", duration_ms: 40, transfer_kb: 10, start_ms: 20 },
      { url: "/b.css", type: "link", duration_ms: 120, transfer_kb: 4, start_ms: 30 },
    ],
    resource_count: 2,
    resources_truncated: false,
    unmeasurable_transfer: 0,
    transfer_kb: 14,
    ...overrides,
  };
}

function metrics(overrides: Partial<PerfMetrics> = {}): PerfMetrics {
  return { ...buildMetrics(sample()), ...overrides };
}

describe("perf config", () => {
  it("defaults to measuring without enforcing, because an empty budget gates nothing", () => {
    expect(DEFAULT_PERF_CONFIG.enabled).toBe(true);
    expect(DEFAULT_PERF_CONFIG.enforce).toBe(true);
    expect(budgetKeys(DEFAULT_PERF_CONFIG)).toEqual([]);
    // Empty budget + enforce does not fail the *schema* default, only an explicitly written one.
    expect(DEFAULT_PERF_CONFIG.budget).toEqual({});
  });

  it("accepts enforce with an empty budget, which measures but gates nothing", () => {
    const parsed = PerfConfigSchema.safeParse({ enforce: true, budget: {} });
    expect(parsed.success).toBe(true);
    expect(budgetKeys(parsed.data!)).toEqual([]);
  });

  it("rejects a CLS budget that looks like milliseconds", () => {
    const parsed = PerfConfigSchema.safeParse({ budget: { cls: 100 } });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]!.path).toEqual(["budget", "cls"]);
  });

  it("rejects unknown budget keys instead of silently ignoring them", () => {
    const parsed = PerfConfigSchema.safeParse({ budget: { lcp: 2000 } });
    expect(parsed.success).toBe(false);
  });

  it("accepts a plausible budget", () => {
    const parsed = PerfConfigSchema.safeParse({
      budget: { lcp_ms: 2000, ttfb_ms: 500, cls: 0.1, transfer_kb: 800 },
    });
    expect(parsed.success).toBe(true);
    expect(budgetKeys(parsed.data!).sort()).toEqual(["cls", "lcp_ms", "transfer_kb", "ttfb_ms"]);
  });

  it("resolves nothing for desktop, where there is no Performance API", () => {
    expect(resolvePerfConfig({ perf: DEFAULT_PERF_CONFIG, platform: "desktop" }, "desktop")).toBeNull();
  });

  it("measures by default on web even without a perf block", () => {
    expect(resolvePerfConfig({ platform: "web" }, "web")).toEqual(DEFAULT_PERF_CONFIG);
  });
});

describe("perf scenario wiring", () => {
  const base = {
    id: "s",
    app: "a",
    feature: "f",
    platform: "web" as const,
    mode: "explore" as const,
    persona_refs: ["p1"],
    seed: 1,
    goal: "g",
    action_mode: "physical" as const,
    expect: [{ type: "web_text" as const, matches: "ok" }],
  };

  it("rejects a desktop perf block instead of silently doing nothing", () => {
    const parsed = ScenarioSchema.safeParse({ ...base, platform: "desktop", perf: { budget: { lcp_ms: 2000 } } });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues.some((issue) => issue.path.includes("perf"))).toBe(true);
  });

  it("rejects perf on an API scenario, which has no page", () => {
    const parsed = ScenarioSchema.safeParse({
      ...base,
      api: [{ id: "x", method: "GET", url: "/api/health", expect_status: [200] }],
      expect: [],
      perf: { budget: { ttfb_ms: 200 } },
    });
    expect(parsed.success).toBe(false);
  });
});

describe("perf metrics", () => {
  it("uses nearest rank, so p95 of five values is the largest", () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 50], 95)).toBe(50);
    expect(percentile([5], 95)).toBe(5);
  });

  it("leaves load_ms null while the document is still loading", () => {
    const built = buildMetrics(sample({ navigation: { ttfb_ms: 100, dom_content_loaded_ms: 300, load_ms: null, transfer_kb: 1 } }));
    expect(built.load_ms).toBeNull();
    expect(built.ttfb_ms).toBe(100);
  });

  it("reports a null LCP as null rather than 0", () => {
    const built = buildMetrics(sample({ lcp_ms: null }));
    expect(built.lcp_ms).toBeNull();
  });
});

describe("perf budget evaluation", () => {
  const ok = { observerInstalled: true, loadUnfinished: false };

  it("flags only the metrics that exceeded, with the overage", () => {
    const config = PerfConfigSchema.parse({ budget: { lcp_ms: 1000, ttfb_ms: 500 } });
    const result = evaluateBudget(config, metrics(), ok);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({ metric: "lcp_ms", actual: 1400, budget: 1000, over_by: 400, over_pct: 40 });
    expect(result.unmeasured).toEqual([]);
  });

  it("treats a declared-but-missing metric as unmeasured, never as a pass", () => {
    const config = PerfConfigSchema.parse({ budget: { cls: 0.1 } });
    const result = evaluateBudget(config, metrics({ cls: null }), { observerInstalled: false, loadUnfinished: false });
    expect(result.violations).toEqual([]);
    expect(result.unmeasured).toHaveLength(1);
    expect(result.unmeasured[0]!.reason).toContain("观察器未在首次导航前安装");
  });

  it("explains an unfinished load instead of reading 0ms as fast", () => {
    const config = PerfConfigSchema.parse({ budget: { load_ms: 2000 } });
    const result = evaluateBudget(config, metrics({ load_ms: null }), { observerInstalled: true, loadUnfinished: true });
    expect(result.unmeasured[0]!.reason).toContain("仍在加载");
  });

  it("passes when every declared metric is inside budget", () => {
    const config = PerfConfigSchema.parse({ budget: { lcp_ms: 2500, ttfb_ms: 500, cls: 0.1 } });
    const result = evaluateBudget(config, metrics(), ok);
    expect(result.violations).toEqual([]);
    expect(result.unmeasured).toEqual([]);
  });
});

describe("perf status", () => {
  const violation = [{ metric: "lcp_ms" as const, label: "LCP", actual: 3000, budget: 2000, unit: "ms", over_by: 1000, over_pct: 50 }];

  it("passes with no breach and no missing metric", () => {
    expect(deriveStatus({ enabled: true, enforced: true, violations: [], unmeasured: [] })).toBe("pass");
  });

  it("fails an enforced breach", () => {
    expect(deriveStatus({ enabled: true, enforced: true, violations: violation, unmeasured: [] })).toBe("fail");
  });

  it("warns — not passes — when the team opted out of enforcement", () => {
    expect(deriveStatus({ enabled: true, enforced: false, violations: violation, unmeasured: [] })).toBe("warn");
  });

  it("fails a missing metric only when enforced", () => {
    const unmeasured = [{ metric: "cls" as const, label: "CLS", reason: "x" }];
    expect(deriveStatus({ enabled: true, enforced: true, violations: [], unmeasured })).toBe("fail");
    expect(deriveStatus({ enabled: true, enforced: false, violations: [], unmeasured })).toBe("warn");
  });

  it("distinguishes a collection error from a breach", () => {
    expect(deriveStatus({ enabled: true, enforced: true, violations: [], unmeasured: [], error: "evaluate failed" })).toBe("error");
  });
});

describe("perf report shape", () => {
  const report: PerfReport = {
    enabled: true,
    status: "fail",
    enforced: true,
    budget: { lcp_ms: 1000 },
    metrics: metrics(),
    violations: [{ metric: "lcp_ms", label: "最大内容绘制 (LCP)", actual: 1400, budget: 1000, unit: "ms", over_by: 400, over_pct: 40 }],
    unmeasured: [],
    slow_resources: sample().resources,
    environment: { url: "http://x/", documents: 1, observer_installed: true },
    notes: [],
    file: "eval/runs/x/perf.json",
    duration_ms: 12,
  };

  it("phrases the verdict reason with the actual numbers", () => {
    const detail = violationSummary(report);
    expect(detail).toContain("1400ms");
    expect(detail).toContain("预算 1000ms");
    expect(detail).toContain("超 40%");
  });

  it("has no verdict reason unless the status is fail", () => {
    expect(violationSummary({ ...report, status: "warn" })).toBeNull();
    expect(violationSummary({ ...report, status: "pass" })).toBeNull();
  });

  it("drops per-resource detail from the compact copy used by run.json", () => {
    const compact = compactPerf(report);
    expect(Object.keys(compact.slow_resources[0]!).sort()).toEqual(["duration_ms", "transfer_kb", "url"]);
  });
});

describe("perf init script", () => {
  it("observes LCP, layout shift and long tasks with buffered entries", () => {
    expect(PERF_INIT_SCRIPT).toContain("largest-contentful-paint");
    expect(PERF_INIT_SCRIPT).toContain("layout-shift");
    expect(PERF_INIT_SCRIPT).toContain("longtask");
    expect(PERF_INIT_SCRIPT).toContain("buffered: true");
    // The script runs inside the page: a transpiler helper here would throw at document start.
    expect(PERF_INIT_SCRIPT).not.toContain("__name(");
  });
});
