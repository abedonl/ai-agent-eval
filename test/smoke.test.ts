import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runExploreMock } = vi.hoisted(() => ({ runExploreMock: vi.fn() }));
vi.mock("../src/run/explore.ts", () => ({ runExplore: runExploreMock }));

import { assembleSmokeReport, loadSmokeSpecs, runSmoke, smokeMarkdown, type SmokeCaseResult } from "../src/ci/smoke.ts";

const SUITE = `version: 1
cases:
  - id: order-create
    title: 下单主流程
    scenario: desktop-order-create
    app: demo-desktop
    max_minutes: 8
  - id: fast-input-intact
    scenario: desktop-order-debounce
    app: demo-desktop
    pacing: fast
`;

function okRun(overrides: Record<string, unknown> = {}) {
  return {
    run_id: "r1",
    outcome: "achieved",
    product_verdict: "pass",
    harness_status: "completed",
    harness_fingerprint: "fp-1",
    expect: [{ type: "element_text", ok: true }],
    duration_ms: 1200,
    error: undefined,
    ...overrides,
  };
}

function caseResult(overrides: Partial<SmokeCaseResult> = {}): SmokeCaseResult {
  return {
    id: "c1",
    title: "",
    scenario: "s",
    app: "a",
    outcome: "achieved",
    product_verdict: "pass",
    harness_status: "completed",
    harness_fingerprint: "fp-1",
    failed_expects: [],
    duration_ms: 100,
    dir: "eval/gate-smoke/runs/c1",
    passed: true,
    reason: "达成目标",
    ...overrides,
  };
}

const tmpDirs: string[] = [];
async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "smoke-"));
  tmpDirs.push(dir);
  const file = path.join(dir, "smoke.yaml");
  await writeFile(file, SUITE, "utf8");
  return { dir, file, outDir: path.join(dir, "runs"), reportDir: path.join(dir, "report") };
}

beforeEach(() => {
  runExploreMock.mockReset();
  runExploreMock.mockResolvedValue(okRun());
});

afterEach(() => {
  tmpDirs.length = 0;
  vi.restoreAllMocks();
});

describe("release smoke suite", () => {
  it("parses the suite and applies suite defaults", async () => {
    const { file } = await setup();
    const specs = await loadSmokeSpecs(file);
    expect(specs.map((item) => item.id)).toEqual(["order-create", "fast-input-intact"]);
    expect(specs[0]?.pacing).toBe("human");
    expect(specs[0]?.enabled).toBe(true);
    expect(specs[0]?.max_minutes).toBe(8);
    expect(specs[1]?.pacing).toBe("fast");
  });

  it("runs each case on its configured app and passes when all are achieved", async () => {
    const { file, outDir, reportDir } = await setup();
    const report = await runSmoke({ file, outDir, reportDir });

    expect(report.passed).toBe(true);
    expect(report.passed_count).toBe(2);
    expect(runExploreMock).toHaveBeenCalledTimes(2);
    expect(runExploreMock.mock.calls[0]![0]).toMatchObject({ scenarioId: "desktop-order-create", appId: "demo-desktop" });
    // The canary scenario is reused, but the smoke case must point at the healthy build.
    expect(runExploreMock.mock.calls[1]![0]).toMatchObject({ scenarioId: "desktop-order-debounce", appId: "demo-desktop", pacing: "fast" });
    expect(JSON.parse(await readFile(path.join(reportDir, "report.json"), "utf8")) as { passed: boolean }).toEqual(
      expect.objectContaining({ passed: true }),
    );
  });

  it("records a failed outcome as a failed case without aborting the suite", async () => {
    const { file, outDir, reportDir } = await setup();
    runExploreMock
      .mockResolvedValueOnce(okRun())
      .mockResolvedValueOnce(okRun({ outcome: "not_achieved", product_verdict: "fail", expect: [{ type: "http_check", ok: false }] }));

    const report = await runSmoke({ file, outDir, reportDir });
    expect(report.passed).toBe(false);
    expect(report.failed_count).toBe(1);
    expect(report.cases[1]).toMatchObject({ id: "fast-input-intact", passed: false, failed_expects: ["http_check"] });
    expect(report.cases[1]?.reason).toContain("not_achieved");
    expect(runExploreMock).toHaveBeenCalledTimes(2);
    expect(smokeMarkdown(report)).toContain("**未通过**");
  });

  it("turns a thrown run into an error case instead of a green stage", async () => {
    const { file, outDir, reportDir } = await setup();
    runExploreMock.mockRejectedValueOnce(new Error("browser crashed"));

    const report = await runSmoke({ file, outDir, reportDir });
    expect(report.passed).toBe(false);
    expect(report.cases[0]).toMatchObject({ outcome: "error", harness_status: "error", passed: false });
    expect(report.cases[0]?.error).toBe("browser crashed");
    expect(runExploreMock).toHaveBeenCalledTimes(2);
  });

  it("does not spend a model call on dry-run and never calls it green", async () => {
    const { file, outDir, reportDir } = await setup();
    const report = await runSmoke({ file, outDir, reportDir, dryRun: true });
    expect(runExploreMock).not.toHaveBeenCalled();
    expect(report.passed).toBe(false);
    expect(report.skipped_count).toBe(2);
    await expect(readFile(path.join(reportDir, "report.json"), "utf8")).rejects.toThrow();
  });

  it("honours --id and refuses a filter that matches nothing", async () => {
    const { file, outDir, reportDir } = await setup();
    const report = await runSmoke({ file, outDir, reportDir, ids: ["order-create"] });
    expect(report.total).toBe(1);
    expect(runExploreMock).toHaveBeenCalledTimes(1);

    await expect(runSmoke({ file, outDir, reportDir, ids: ["missing"] })).rejects.toThrow("no smoke case matched");
  });

  it("never treats an empty or all-disabled suite as evidence", async () => {
    expect(assembleSmokeReport("out", []).passed).toBe(false);
    expect(assembleSmokeReport("out", [caseResult({ outcome: "skipped", passed: false })]).passed).toBe(false);
    expect(assembleSmokeReport("out", [
      caseResult(),
      caseResult({ id: "off", outcome: "skipped", passed: false }),
    ]).passed).toBe(true);
  });
});

describe("shipped smoke suite", () => {
  it("puts the zero-model api contract first, ahead of the model-spending ui flows", async () => {
    // The suite file is the release gate; reordering it silently changes what a release costs
    // and which failure gets reported first.
    const specs = await loadSmokeSpecs();
    expect(specs[0]?.id).toBe("api-contract");
    expect(specs[0]?.scenario).toBe("api-demo-contract");
    expect(specs[0]?.app).toBe("demo-desktop");
    expect(specs.length).toBeGreaterThan(1);
  });

  it("keeps the api smoke case actually api-only: api cases, no steps, judge off", async () => {
    // A smoke entry that points at a UI scenario would quietly turn a 0-cost check into a
    // model-spending one, so the scenario itself is part of the assertion.
    const { loadScenario } = await import("../src/config/load.ts");
    const scenario = await loadScenario("api-demo-contract");
    expect(scenario.api.length).toBeGreaterThan(0);
    expect(scenario.steps).toHaveLength(0);
    expect(scenario.goal_judge.enabled).toBe(false);
  });
});
