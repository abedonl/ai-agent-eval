import { describe, expect, it } from "vitest";
import { evaluateCanary, loadCanarySpecs, type CanaryRunRef, type CanarySpec } from "../src/ci/canary.ts";

function spec(overrides: Partial<CanarySpec> = {}): CanarySpec {
  return {
    id: "c1",
    title: "t",
    defect: "d",
    scenario: "desktop-order-debounce",
    app: "demo-desktop-debounce",
    control_app: "demo-desktop",
    pacing: "fast",
    repeat: 1,
    fail_on: ["signal"],
    enabled: true,
    ...overrides,
  } as CanarySpec;
}

function run(overrides: Partial<CanaryRunRef> = {}): CanaryRunRef {
  return {
    run_id: "r",
    dir: "eval/canary/runs/c1/bad-1",
    product_verdict: "fail",
    harness_status: "completed",
    harness_version: "hv-test",
    harness_fingerprint: "fp-test",
    failed_types: ["signal"],
    signals: { dropped_total: 12 },
    duration_ms: 40_000,
    ...overrides,
  };
}

describe("canary evaluation", () => {
  it("counts a failing bad build as detected", () => {
    const result = evaluateCanary(
      spec({ signal: { key: "dropped_total", gt: 0 } }),
      [run()],
      [run({ run_id: "c", dir: "control", product_verdict: "pass", failed_types: [], signals: { dropped_total: 0 } })],
    );
    expect(result.verdict).toBe("detected");
    expect(result.detected).toBe(1);
    expect(result.control?.ok).toBe(true);
  });

  it("does not count a failure caused by the wrong assertion", () => {
    // The run failed, but not on the assertion that represents the defect.
    const result = evaluateCanary(
      spec({ signal: { key: "dropped_total", gt: 0 } }),
      [run({ failed_types: ["http_check"], signals: { dropped_total: 0 } })],
      [run({ dir: "control", product_verdict: "pass", failed_types: [], signals: {} })],
    );
    expect(result.verdict).toBe("missed");
    expect(result.detected).toBe(0);
  });

  it("reports a blind spot when the defect happened but the suite passed", () => {
    const result = evaluateCanary(
      spec({ signal: { key: "dropped_total", gt: 0 } }),
      [run({ product_verdict: "pass", failed_types: [], signals: { dropped_total: 30 } })],
      [run({ dir: "control", product_verdict: "pass", failed_types: [], signals: { dropped_total: 0 } })],
    );
    expect(result.verdict).toBe("missed");
    expect(result.signal_hits).toBe(1);
    expect(result.reason).toContain("盲区");
  });

  it("invalidates the canary when the healthy build also fails", () => {
    const result = evaluateCanary(
      spec(),
      [run()],
      [run({ dir: "control", product_verdict: "fail" })],
    );
    expect(result.verdict).toBe("invalid");
    expect(result.reason).toContain("对照构建");
  });

  it("invalidates the canary when the harness itself fails", () => {
    const result = evaluateCanary(
      spec(),
      [run({ harness_status: "error", product_verdict: "unknown", error: "browser crashed" })],
      [run({ dir: "control", product_verdict: "pass" })],
    );
    expect(result.verdict).toBe("invalid");
    expect(result.reason).toContain("harness");
  });

  it("honours require_detection for known-flaky canaries", () => {
    const flaky = spec({ repeat: 2, require_detection: 1, fail_on: ["http_check"], signal: { key: "orders_total", gt: 1 } });
    const runs = [
      run({ product_verdict: "fail", failed_types: ["http_check"], signals: { orders_total: 2 } }),
      run({ product_verdict: "pass", failed_types: [], signals: { orders_total: 1 } }),
    ];
    expect(evaluateCanary(flaky, runs, [run({ dir: "control", product_verdict: "pass", failed_types: [], signals: {} })]).verdict).toBe("detected");
    expect(evaluateCanary({ ...flaky, require_detection: 2 }, runs, [run({ dir: "control", product_verdict: "pass", failed_types: [], signals: {} })]).verdict).toBe("missed");
  });

  it("does not sell an abandoned run as detection", () => {
    const result = evaluateCanary(
      spec({ fail_on: ["http_check"], signal: { key: "orders_total", eq: 0 } }),
      [run({ product_verdict: "unknown", harness_status: "abandoned", failed_types: ["http_check"], signals: { orders_total: 0 } })],
      [run({ dir: "control", product_verdict: "pass", failed_types: [], signals: { orders_total: 1 } })],
    );
    expect(result.verdict).toBe("inconclusive");
    expect(result.reason).toContain("不收敛");
  });

  it("skips disabled canaries without failing the suite", () => {
    const result = evaluateCanary(spec({ enabled: false }), []);
    expect(result.verdict).toBe("skipped");
  });

  it("parses the checked-in canary catalogue", async () => {
    const specs = await loadCanarySpecs();
    expect(specs.length).toBeGreaterThanOrEqual(3);
    const ids = specs.map((item) => item.id);
    expect(ids).toContain("debounce-drops-keys");
    // Every enabled canary must declare a control, otherwise detection is unverifiable.
    for (const item of specs.filter((entry) => entry.enabled)) {
      expect(item.control_app, `${item.id} needs control_app`).toBeTruthy();
    }
  });
});
