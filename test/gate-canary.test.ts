import { describe, expect, it } from "vitest";
import { checkCanaryGate } from "../src/ci/gate.ts";
import type { CanaryReport, CanaryResult, CanaryVerdict } from "../src/ci/canary.ts";

function canary(overrides: Partial<CanaryResult> = {}): CanaryResult {
  return {
    id: "c1",
    title: "t",
    defect: "d",
    scenario: "s",
    app: "bad",
    control_app: "good",
    runs: 1,
    detected: 1,
    required: 1,
    detection_rate: 1,
    signal_hits: 1,
    control: { runs: 1, passed: 1, ok: true },
    verdict: "detected",
    reason: "ok",
    evidence: [],
    ...overrides,
  };
}

function report(overrides: Partial<CanaryReport> = {}): CanaryReport {
  const canaries = overrides.canaries ?? [canary()];
  const count = (verdict: CanaryVerdict) => canaries.filter((item) => item.verdict === verdict).length;
  return {
    generated_at: new Date().toISOString(),
    out_dir: "eval/canary/runs",
    harness_versions: ["fp-1"],
    harness_fingerprints: ["fp-1"],
    totals: {
      total: canaries.length,
      detected: count("detected"),
      missed: count("missed"),
      invalid: count("invalid"),
      inconclusive: count("inconclusive"),
      skipped: count("skipped"),
    },
    passed: count("missed") + count("invalid") + count("inconclusive") === 0,
    canaries,
    ...overrides,
  };
}

describe("canary gate", () => {
  it("passes a fresh report where every canary was detected", () => {
    const result = checkCanaryGate({ report: report(), expected_harness_fingerprint: "fp-1" });
    expect(result.passed).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.totals?.detected).toBe(1);
  });

  it("fails when there is no canary evidence at all", () => {
    const result = checkCanaryGate({ report: null });
    expect(result.passed).toBe(false);
    expect(result.present).toBe(false);
    expect(result.reasons[0]).toContain("没有 canary 报告");
  });

  it("fails on a missed canary and names it", () => {
    const result = checkCanaryGate({
      report: report({ canaries: [canary({ id: "blind", verdict: "missed", reason: "套件盲区" })] }),
    });
    expect(result.passed).toBe(false);
    expect(result.blocking).toEqual([{ id: "blind", verdict: "missed", reason: "套件盲区" }]);
    expect(result.reasons.join()).toContain("1 missed");
  });

  it("fails on invalid and inconclusive canaries too", () => {
    for (const verdict of ["invalid", "inconclusive"] as CanaryVerdict[]) {
      const result = checkCanaryGate({ report: report({ canaries: [canary({ verdict })] }) });
      expect(result.passed).toBe(false);
      expect(result.blocking[0]?.verdict).toBe(verdict);
    }
  });

  it("ignores disabled canaries", () => {
    const result = checkCanaryGate({ report: report({ canaries: [canary({ verdict: "skipped", detected: 0 })] }) });
    expect(result.passed).toBe(true);
    expect(result.blocking).toEqual([]);
  });

  it("fails when the report was produced by another build", () => {
    const result = checkCanaryGate({ report: report({ harness_fingerprints: ["fp-old"] }), expected_harness_fingerprint: "fp-new" });
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain("fp-old");
  });

  it("fails when the report cannot be tied to any build", () => {
    const result = checkCanaryGate({ report: report({ harness_fingerprints: [] }), expected_harness_fingerprint: "fp-1" });
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain("没有记录 harness fingerprint");
  });

  it("fails when canaries ran on mixed builds", () => {
    const result = checkCanaryGate({ report: report({ harness_fingerprints: ["fp-1", "fp-2"] }), expected_harness_fingerprint: "fp-1" });
    expect(result.passed).toBe(false);
    expect(result.reasons[0]).toContain("不一致");
  });

  it("skips the version check when no version is expected", () => {
    const result = checkCanaryGate({ report: report({ harness_fingerprints: [] }) });
    expect(result.passed).toBe(true);
  });

  it("fails a stale report and reports its age", () => {
    const generated = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const result = checkCanaryGate({ report: report({ generated_at: generated }) });
    expect(result.passed).toBe(false);
    expect(result.age_hours).toBeCloseTo(30, 0);
    expect(result.reasons[0]).toContain("已过期");
  });

  it("allows an old report when the freshness check is disabled", () => {
    const generated = new Date(Date.now() - 30 * 3_600_000).toISOString();
    expect(checkCanaryGate({ report: report({ generated_at: generated }), max_age_hours: 0 }).passed).toBe(true);
  });

  it("fails an empty report: no canaries is not a pass", () => {
    const result = checkCanaryGate({ report: report({ canaries: [] }) });
    expect(result.passed).toBe(false);
    expect(result.reasons).toContain("canary 报告里没有条目，不能当作通过");
  });
});
