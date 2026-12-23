import { describe, expect, it } from "vitest";
import { AppConfigSchema, WebMatrixSchema } from "../src/config/schema.ts";
import { renderMatrixReport, type MatrixSummary } from "../src/matrix/runner.ts";
import { openWeb, DEFAULT_WEB_ENVIRONMENT, type WebEnvironment } from "../src/web/browser.ts";

const BASE_APP = {
  id: "x-web",
  kind: "web",
  url: "http://127.0.0.1:1",
  api_base_url: "http://127.0.0.1:2",
  feature: "x",
  action_mode: "physical",
  admission_target: "hybrid",
  validation_delay_ms: 0,
};

describe("web_matrix config", () => {
  it("accepts a browser x viewport matrix only for web apps", () => {
    const parsed = AppConfigSchema.parse({
      ...BASE_APP,
      web_matrix: {
        browsers: ["chromium", "firefox"],
        viewports: [{ name: "desktop", width: 1440, height: 1000 }, { name: "narrow", width: 900, height: 700 }],
      },
    });
    expect(parsed.web_matrix?.browsers).toEqual(["chromium", "firefox"]);
    expect(parsed.web_matrix?.viewports).toHaveLength(2);
  });

  it("rejects a matrix on a desktop app", () => {
    const result = AppConfigSchema.safeParse({
      ...BASE_APP,
      kind: "winforms",
      executable: "x.exe",
      process_name: "x",
      window_title: "X",
      web_matrix: { browsers: ["chromium"], viewports: [{ name: "a", width: 800, height: 600 }] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty or out-of-range dimensions", () => {
    expect(WebMatrixSchema.safeParse({ browsers: [], viewports: [] }).success).toBe(false);
    expect(WebMatrixSchema.safeParse({
      browsers: ["chromium"],
      viewports: [{ name: "bad", width: 100, height: 600 }],
    }).success).toBe(false);
  });

  it("keeps apps without a matrix valid (legacy single environment)", () => {
    expect(AppConfigSchema.parse(BASE_APP).web_matrix).toBeUndefined();
  });
});

describe("web environment", () => {
  it("defaults to the legacy chromium 1440x1000 environment", () => {
    expect(DEFAULT_WEB_ENVIRONMENT).toEqual({ browser: "chromium", width: 1440, height: 1000 });
  });

  it("reports a clear install hint when a browser binary is missing", async () => {
    const env: WebEnvironment = { browser: "webkit", width: 800, height: 600 };
    await expect(openWeb("about:blank", env)).rejects.toThrow(/webkit|playwright install/i);
  });
});

describe("matrix report", () => {
  const summary: MatrixSummary = {
    matrix_id: "x",
    app_id: "rag-web",
    scenario_id: "rag-web-login",
    persona_id: "p",
    repeat: 1,
    seed_override: null,
    started_at: "2026-01-01T00:00:00.000Z",
    duration_ms: 1000,
    cells: [
      {
        browser: "chromium", viewport: "1440x1000", width: 1440, height: 1000,
        runs: 1, achieved: 1, achieved_rate: 1, outcomes: { achieved: 1 }, valid_runs: 1,
        duration_p50_ms: 1200, environment_errors: 0, run_ids: ["a"],
      },
      {
        browser: "chromium", viewport: "900x700", width: 900, height: 700,
        runs: 1, achieved: 0, achieved_rate: 0, outcomes: { false_success: 1 }, valid_runs: 1,
        duration_p50_ms: 1400, environment_errors: 0, run_ids: ["b"],
      },
    ],
    achieved_rate_spread: 1,
    divergent_cells: ["chromium@900x700"],
    summary_file: "x/summary.json",
    report_file: "x/report.md",
  };

  it("renders a table and names divergent cells", () => {
    const report = renderMatrixReport(summary);
    expect(report).toContain("兼容性矩阵");
    expect(report).toContain("chromium @ 1440x1000");
    expect(report).toContain("chromium @ 900x700");
    expect(report).toContain("100.0%");
    expect(report).toContain("0.0%");
    expect(report).toContain("chromium@900x700");
    expect(report).toContain("诊断信号，不是上线判定");
  });

  it("says so when fewer than two cells are comparable", () => {
    const report = renderMatrixReport({ ...summary, cells: [summary.cells[0]!], achieved_rate_spread: null });
    expect(report).toContain("不可比");
  });
});
