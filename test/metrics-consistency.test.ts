import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { loadRunSamples } from "../src/metrics/suite.ts";
import { computeSuiteMetrics } from "../src/metrics/suite.ts";
import { collectJudgeRunStats } from "../src/admin/aggregate/judge.ts";
import { resetRunStore, setRunStore, type RunStore } from "../src/store/run-store.ts";

/**
 * The console's overview, the CLI's `metrics` and the judge page used to answer "how many runs"
 * with three different numbers (241 / 247 / 183). All three must consume the one canonical run
 * index: legacy `outcome` projected, evidence copies deduplicated.
 */
const legacy = (run_id: string, dir: string, outcome: string, extra: Record<string, unknown> = {}) => ({
  file: `${dir}/run.json`,
  raw: {
    run_id,
    scenario: { id: "s1" },
    outcome,
    started_at: "2026-12-07T10:00:00.000Z",
    duration_ms: 1000,
    ...extra,
  },
});

const FIXTURES = [
  legacy("r-pass", "eval/runs/pass", "achieved", { judge: { achieved: true, model_id: "j1" } }),
  legacy("r-pass", "eval/web/pass", "achieved", { judge: { achieved: true, model_id: "j1" } }), // evidence copy
  legacy("r-fail", "eval/runs/fail", "not_achieved"),
  legacy("r-error", "eval/runs/error", "error", { harness_status: "error" }),
];

const store: RunStore = {
  async listRunFiles() {
    return FIXTURES.map((item) => path.join(process.cwd(), item.file));
  },
  async readRun(file: string) {
    const normalized = file.replace(/\\/g, "/");
    const match = FIXTURES.find((item) => normalized.endsWith(item.file));
    if (!match) throw new Error(`no fixture ${file}`);
    return match.raw;
  },
};

afterEach(() => resetRunStore());

describe("one run set across surfaces", () => {
  it("metrics projects legacy outcomes and drops evidence copies", async () => {
    setRunStore(store);
    const samples = await loadRunSamples();
    expect(samples.map((sample) => sample.run_id).sort()).toEqual(["r-error", "r-fail", "r-pass"]);
    const metrics = computeSuiteMetrics(samples);
    expect(metrics.totals).toMatchObject({ runs: 3, pass: 1, fail: 1, unknown: 1 });
    expect(metrics.achieved_rate.value).toBeCloseTo(1 / 3);
  });

  it("judge coverage uses the same denominator as the overview", async () => {
    setRunStore(store);
    const stats = await collectJudgeRunStats();
    expect(stats.total).toBe(3);
    expect(stats.judged).toBe(1);
  });
});
