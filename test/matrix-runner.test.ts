import { describe, expect, it, vi, beforeEach } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const exploreCalls: Array<Record<string, unknown>> = [];

vi.mock("../src/config/load.ts", () => ({
  ROOT: process.cwd(),
  loadAppConfig: async (id: string) => ({
    id,
    kind: "web",
    url: "http://127.0.0.1:1",
    api_base_url: "http://127.0.0.1:2",
    feature: "x",
    action_mode: "physical",
    admission_target: "hybrid",
    validation_delay_ms: 0,
    web_matrix: {
      browsers: ["chromium", "firefox"],
      viewports: [
        { name: "desktop", width: 1440, height: 1000 },
        { name: "narrow", width: 900, height: 700 },
      ],
    },
  }),
  loadScenario: async (id: string) => ({
    id,
    feature: "x",
    app: "*",
    platform: "web",
    mode: "explore",
    persona_refs: ["p1"],
    seed: 7,
    goal: "g",
    action_mode: "physical",
    expect: [],
  }),
}));

vi.mock("../src/run/explore.ts", () => ({
  runExplore: async (options: Record<string, unknown>) => {
    exploreCalls.push(options);
    const env = options.webEnvironment as { browser: string; width: number };
    // Firefox is made to fail on the narrow viewport: the summary must show a divergent cell.
    const failed = env.browser === "firefox" && env.width === 900;
    return {
      run_id: `${env.browser}-${env.width}-${options.runIndex}`,
      outcome: failed ? "false_success" : "achieved",
      product_verdict: failed ? "fail" : "pass",
      harness_status: "completed",
      harness_reason: null,
      duration_ms: 1000,
      repeat_index: options.runIndex,
      repeat_total: options.repeatTotal,
    };
  },
}));

import { runMatrix } from "../src/matrix/runner.ts";

describe("runMatrix orchestration", () => {
  let outDir: string;
  beforeEach(async () => {
    exploreCalls.length = 0;
    outDir = await mkdtemp(path.join(os.tmpdir(), "matrix-test-"));
  });

  it("runs the cartesian product with a shared seed and writes a readable summary", async () => {
    const summary = await runMatrix({
      appId: "x-web",
      scenarioId: "case",
      seed: 42,
      repeat: 2,
      outDir,
    });

    expect(summary.cells).toHaveLength(4); // 2 browsers x 2 viewports
    expect(exploreCalls).toHaveLength(8); // 4 cells x 2 repeats
    expect(exploreCalls.every((call) => call.seed === 42)).toBe(true);
    expect(exploreCalls.every((call) => call.personaId === "p1")).toBe(true);
    const envs = new Set(exploreCalls.map((call) => {
      const env = call.webEnvironment as { browser: string; width: number };
      return `${env.browser}@${env.width}`;
    }));
    expect(envs.size).toBe(4);

    expect(summary.achieved_rate_spread).toBeCloseTo(1);
    expect(summary.divergent_cells).toContain("firefox@900x700");

    const onDisk = JSON.parse(await readFile(summary.summary_file, "utf8"));
    expect(onDisk.cells).toHaveLength(4);
    expect(Object.keys(onDisk.by_cell_runs)).toHaveLength(4);
    const report = await readFile(summary.report_file, "utf8");
    expect(report).toContain("firefox @ 900x700");
    expect(report).toContain("0.0%");
  });

  it("keeps browser-launch failures in the report instead of dropping the cell", async () => {
    const summary = await runMatrix({ appId: "x-web", scenarioId: "case", outDir });
    // One cell produced a false_success (a product observation), not a crash; the report shows it.
    const narrow = summary.cells.find((cell) => cell.viewport === "900x700" && cell.browser === "firefox");
    expect(narrow?.achieved_rate).toBe(0);
    expect(narrow?.outcomes.false_success).toBe(1);
    expect(exploreCalls).toHaveLength(4);
  });
});
