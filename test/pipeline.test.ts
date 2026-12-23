import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanaryReport, CanaryResult, RunCanariesOptions } from "../src/ci/canary.ts";
import type { SmokeReport } from "../src/ci/smoke.ts";
import { pipelineMarkdown, runPipeline, type PipelineDeps } from "../src/ci/pipeline.ts";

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
  const missed = canaries.filter((item) => item.verdict === "missed").length;
  return {
    generated_at: new Date().toISOString(),
    out_dir: "eval/canary/runs",
    harness_versions: ["hv-1"],
    harness_fingerprints: ["fp-1"],
    totals: {
      total: canaries.length,
      detected: canaries.filter((item) => item.verdict === "detected").length,
      missed,
      invalid: 0,
      inconclusive: 0,
      skipped: 0,
    },
    passed: missed === 0,
    canaries,
    ...overrides,
  };
}

function smokeReport(overrides: Partial<SmokeReport> = {}): SmokeReport {
  return {
    generated_at: new Date().toISOString(),
    out_dir: "eval/gate-smoke/runs",
    passed: true,
    total: 1,
    passed_count: 1,
    failed_count: 0,
    skipped_count: 0,
    cases: [{
      id: "order-create",
      title: "",
      scenario: "desktop-order-create",
      app: "demo-desktop",
      outcome: "achieved",
      product_verdict: "pass",
      harness_status: "completed",
      harness_fingerprint: "fp-1",
      failed_expects: [],
      duration_ms: 1000,
      dir: "eval/gate-smoke/runs/order-create",
      passed: true,
      reason: "达成目标",
    }],
    ...overrides,
  };
}

const tmpDirs: string[] = [];

async function tmpOut(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pipeline-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  tmpDirs.length = 0;
  vi.restoreAllMocks();
});

function fakeDeps(overrides: Partial<PipelineDeps> = {}) {
  const canary = vi.fn(async (_options: RunCanariesOptions) => report());
  const smoke = vi.fn(async (_options: unknown) => smokeReport());
  const junit = vi.fn(async (_roots: string[], out: string) => ({
    file: out,
    counts: { tests: 3, failures: 1, errors: 0, skipped: 0 },
  }));
  const redGate = vi.fn(async () => ({ reason: "no baseline" }));
  const currentFingerprint = vi.fn(async () => "fp-1");
  const deps: Partial<PipelineDeps> = { canary, smoke, junit, redGate, currentFingerprint, ...overrides };
  // Return the merged one: an override must be the spy the test asserts on.
  return {
    deps,
    canary,
    smoke,
    junit,
    redGate,
    currentFingerprint: deps.currentFingerprint as unknown as typeof currentFingerprint,
  };
}

describe("pipeline", () => {
  it("runs canary then smoke then junit then gate and passes", async () => {
    const out = await tmpOut();
    const { deps, canary, smoke, junit } = fakeDeps();
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);

    expect(result.stages.map((item) => item.name)).toEqual(["canary", "smoke", "junit", "gate"]);
    expect(result.stages.map((item) => item.status)).toEqual(["passed", "passed", "passed", "passed"]);
    expect(result.passed).toBe(true);
    expect(canary).toHaveBeenCalledTimes(1);
    expect(smoke).toHaveBeenCalledTimes(1);
    expect((canary.mock.calls[0]![0] as RunCanariesOptions).reportOnly).toBe(false);
    // JUnit must see both evidence sets.
    expect((junit.mock.calls[0]![0] as string[])[0]).toContain("canary");
    expect((junit.mock.calls[0]![0] as string[])[1]).toContain("gate-smoke");
  });

  it("binds canary evidence to the current build with no run under judgement", async () => {
    const out = await tmpOut();
    const { deps, currentFingerprint } = fakeDeps({ currentFingerprint: vi.fn(async () => "fp-2") });
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);

    // The report was produced by the previous model (fp-1); a release gate must not accept it.
    expect(currentFingerprint).toHaveBeenCalledTimes(1);
    expect(result.passed).toBe(false);
    expect(result.stages[3]?.status).toBe("failed");
    expect(result.gate?.canary?.reasons.join()).toContain("fingerprint");
  });

  it("does not re-derive the fingerprint when one is passed explicitly", async () => {
    const out = await tmpOut();
    const { deps, currentFingerprint } = fakeDeps();
    const result = await runPipeline({ outDir: out, fingerprint: "fp-1", junitOut: path.join(out, "junit.xml") }, deps);
    expect(currentFingerprint).not.toHaveBeenCalled();
    expect(result.passed).toBe(true);
  });

  it("fails the gate when the current build identity cannot be read", async () => {
    const out = await tmpOut();
    const { deps } = fakeDeps({
      currentFingerprint: vi.fn(async () => {
        throw new Error("PI_EVAL_MODEL missing");
      }),
    });
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);
    expect(result.passed).toBe(false);
    expect(result.stages[3]?.detail).toContain("无法确定当前构建指纹");
    expect(result.stages[3]?.detail).toContain("PI_EVAL_MODEL missing");
  });

  it("writes pipeline.json and pipeline.md", async () => {
    const out = await tmpOut();
    const { deps } = fakeDeps();
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);
    const json = JSON.parse(await readFile(path.join(out, "pipeline.json"), "utf8")) as typeof result;
    expect(json.passed).toBe(true);
    expect(json.canary?.verdicts.c1).toBe("detected");
    expect(await readFile(path.join(out, "pipeline.md"), "utf8")).toContain("Pipeline 报告");
  });

  it("fails the pipeline when a canary is missed, and the gate repeats why", async () => {
    const out = await tmpOut();
    const { deps } = fakeDeps({
      canary: vi.fn(async () => report({ canaries: [canary({ id: "blind", verdict: "missed" })], passed: false })),
    });
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);

    expect(result.passed).toBe(false);
    expect(result.stages[0]?.status).toBe("failed");
    expect(result.stages[0]?.detail).toContain("blind(missed)");
    expect(result.stages[3]?.status).toBe("failed");
    expect(result.gate?.canary?.blocking[0]?.id).toBe("blind");
  });

  it("replays existing runs when --reuse-canary is set", async () => {
    const out = await tmpOut();
    const { deps, canary } = fakeDeps();
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml"), reuseCanary: true }, deps);
    expect((canary.mock.calls[0]![0] as RunCanariesOptions).reportOnly).toBe(true);
    expect(result.stages[0]?.detail).toContain("复用已有运行");
  });

  it("turns a canary crash into a failed stage, not a pass", async () => {
    const out = await tmpOut();
    const { deps } = fakeDeps({
      canary: vi.fn(async () => {
        throw new Error("model gateway down");
      }),
      readCanaryReport: vi.fn(async () => null),
    });
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);
    expect(result.passed).toBe(false);
    expect(result.stages[0]?.detail).toContain("model gateway down");
    expect(result.stages[3]?.status).toBe("failed");
  });

  it("refuses to pass when every check was skipped", async () => {
    const out = await tmpOut();
    const { deps, canary, smoke, junit } = fakeDeps();
    const result = await runPipeline(
      { outDir: out, skipCanary: true, skipSmoke: true, junitDirs: ["eval/runs"], junitOut: path.join(out, "junit.xml") },
      deps,
    );
    expect(canary).not.toHaveBeenCalled();
    expect(smoke).not.toHaveBeenCalled();
    expect(result.stages.map((item) => item.status)).toEqual(["skipped", "skipped", "passed", "failed"]);
    expect((junit.mock.calls[0]![0] as string[])).toEqual(["eval/runs"]);
    expect(result.stages[3]?.detail).toContain("没有任何检查");
    expect(result.passed).toBe(false);
  });

  it("adds the red-node gate when a run dir and key are given", async () => {
    const out = await tmpOut();
    const { deps, junit } = fakeDeps({
      redGate: vi.fn(async () => ({
        result: {
          passed: false,
          added: ["node-1"],
          removed: [],
          retained: [],
          stable_id_changes: [],
          reasons: ["1 new red node(s)"],
        },
      })),
    });
    const result = await runPipeline(
      { outDir: out, runDir: "eval/runs/x", key: "hv-1", junitOut: path.join(out, "junit.xml") },
      deps,
    );
    expect(result.passed).toBe(false);
    expect(result.stages[3]?.detail).toContain("新的红节点");
    // The run under judgement belongs in the JUnit report too.
    expect((junit.mock.calls[0]![0] as string[])).toContain("eval/runs/x");
    expect(result.gate?.red?.added).toEqual(["node-1"]);
  });

  it("fails the gate when the baseline is missing", async () => {
    const out = await tmpOut();
    const { deps } = fakeDeps({ redGate: vi.fn(async () => ({ reason: "没有 key=hv-1 的通过基线" })) });
    const result = await runPipeline(
      { outDir: out, runDir: "eval/runs/x", key: "hv-1", junitOut: path.join(out, "junit.xml") },
      deps,
    );
    expect(result.passed).toBe(false);
    expect(result.stages[3]?.detail).toContain("通过基线");
  });

  it("fails the gate when a smoke case fails, even with green canaries", async () => {
    const out = await tmpOut();
    const failed = smokeReport({
      passed: false,
      passed_count: 0,
      failed_count: 1,
      cases: [smokeReport().cases[0]!].map((item) => ({
        ...item,
        passed: false,
        outcome: "not_achieved",
        reason: "终态 not_achieved",
      })),
    });
    const smoke = vi.fn(async () => failed);
    const { deps } = fakeDeps({ smoke });
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);

    expect(smoke).toHaveBeenCalledTimes(1);
    expect(result.stages[1]?.status).toBe("failed");
    expect(result.stages[1]?.detail).toContain("order-create(not_achieved)");
    expect(result.stages[3]?.detail).toContain("1 条冒烟未通过");
    expect(result.gate?.canary?.passed).toBe(true);
    expect(result.passed).toBe(false);
  });

  it("fails the gate when the smoke stage crashed without a report", async () => {
    const out = await tmpOut();
    const { deps } = fakeDeps({ smoke: vi.fn(async () => { throw new Error("suite file gone"); }) });
    const result = await runPipeline({ outDir: out, junitOut: path.join(out, "junit.xml") }, deps);

    expect(result.stages[1]?.detail).toContain("suite file gone");
    expect(result.stages[3]?.detail).toContain("冒烟阶段没有产出报告");
    expect(result.passed).toBe(false);
  });

  it("renders a readable markdown summary with smoke evidence", () => {
    const markdown = pipelineMarkdown({
      generated_at: "2026-11-27T10:00:00.000Z",
      passed: false,
      stages: [{ name: "canary", status: "failed", detail: "1 个 canary 未检出", duration_ms: 1500, artifacts: [] }],
      canary: {
        verdicts: { blind: "missed" },
        totals: { total: 1, detected: 0, missed: 1, invalid: 0, inconclusive: 0, skipped: 0 },
        harness_versions: ["hv-1"],
        harness_fingerprints: ["fp-1"],
      },
      smoke: {
        total: 1,
        passed_count: 0,
        failed_count: 1,
        cases: [{ id: "order-create", passed: false, reason: "终态 not_achieved" }],
      },
      junit: null,
      gate: null,
    });
    expect(markdown).toContain("**未通过**");
    expect(markdown).toContain("| canary | ❌ 失败 | 1.5s |");
    expect(markdown).toContain("blind: `missed`");
    expect(markdown).toContain("## 冒烟");
    expect(markdown).toContain("order-create: 失败");
  });
});
