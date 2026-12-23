import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT, loadAppConfig, loadScenario } from "../config/load.ts";
import type { WebEnvironment } from "../web/browser.ts";
import { effectiveOutcome } from "../experiment/stats.ts";
import { runExplore, type RunResult } from "../run/explore.ts";

/**
 * Web compatibility matrix: same app, scenario, persona and seed — only the browser and viewport
 * change. Answers "does this scenario behave differently under another browser/size", which is a
 * harness/diagnosis question. Like ablation it is NOT a product ship decision: no p-values, no
 * ship label. Each cell is a real run with its own run.json; the summary only aggregates them.
 */

export interface MatrixOptions {
  appId: string;
  scenarioId: string;
  personaId?: string;
  /** Runs per cell. Shared seeds make cells comparable; >1 separates flaky cells. */
  repeat?: number;
  /** Explicit seed override, applied to every cell so the environment is the only variable. */
  seed?: number;
  maxMinutes?: number;
  outDir?: string;
}

export interface CellSummary {
  browser: string;
  viewport: string;
  width: number;
  height: number;
  runs: number;
  achieved: number;
  achieved_rate: number;
  /** effectiveOutcome apply: harness failures / unknown counted as invalid, not product failure. */
  outcomes: Record<string, number>;
  valid_runs: number;
  duration_p50_ms: number | null;
  /** Cells whose browser could not start. Reported, never silently dropped. */
  environment_errors: number;
  run_ids: string[];
}

export interface MatrixSummary {
  matrix_id: string;
  app_id: string;
  scenario_id: string;
  persona_id: string;
  repeat: number;
  seed_override: number | null;
  started_at: string;
  duration_ms: number;
  cells: CellSummary[];
  /** Achieved-rate spread across cells; null when fewer than two cells produced valid runs. */
  achieved_rate_spread: number | null;
  /** Cells with a different verdict than the baseline (first cell) at the same replicate. */
  divergent_cells: string[];
  summary_file: string;
  report_file: string;
}

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function cellName(env: WebEnvironment): string {
  return `${env.browser}@${env.width}x${env.height}`;
}

function summarizeCell(env: WebEnvironment, runs: RunResult[]): CellSummary {
  const effective = runs.map((run) => effectiveOutcome({
    outcome: run.outcome,
    product_verdict: run.product_verdict,
    harness_status: run.harness_status,
  }));
  const invalid = runs.filter(
    (run) => !run.product_verdict || !run.harness_status || run.harness_status !== "completed" || run.product_verdict === "unknown",
  ).length;
  const achieved = effective.filter((value) => value === "achieved").length;
  const outcomes: Record<string, number> = {};
  for (const value of effective) outcomes[value] = (outcomes[value] ?? 0) + 1;
  const validRuns = runs.length - invalid;
  return {
    browser: env.browser,
    viewport: `${env.width}x${env.height}`,
    width: env.width,
    height: env.height,
    runs: runs.length,
    achieved,
    achieved_rate: validRuns ? achieved / validRuns : 0,
    outcomes,
    valid_runs: validRuns,
    duration_p50_ms: median(runs.map((run) => run.duration_ms).filter((value) => Number.isFinite(value))),
    environment_errors: runs.filter((run) => run.harness_status === "error" && /浏览器|browser/i.test(run.harness_reason ?? "")).length,
    run_ids: runs.map((run) => run.run_id),
  };
}

export function renderMatrixReport(summary: MatrixSummary): string {
  const lines: string[] = [];
  lines.push(`# ${summary.app_id} / ${summary.scenario_id} — 兼容性矩阵`);
  lines.push("");
  lines.push(`- 画像：\`${summary.persona_id}\`；每单元 ${summary.repeat} 次；seed ${summary.seed_override ?? "按单元派生"}`);
  lines.push(`- 开始：${summary.started_at}；耗时 ${(summary.duration_ms / 1000).toFixed(1)}s`);
  lines.push("- 这是**诊断信号，不是上线判定**：只看同一画像/场景/seed 下浏览器和视口是否改变结果。");
  lines.push("");
  lines.push("| 单元 | n | 有效 | 达成 | 达成率 | 结果分布 | 耗时 p50 | 环境错误 |");
  lines.push("|---|---:|---:|---:|---:|---|---:|---:|");
  for (const cell of summary.cells) {
    const dist = Object.entries(cell.outcomes).map(([key, value]) => `${key} ${value}`).join(" / ") || "-";
    lines.push(
      `| ${cell.browser} @ ${cell.viewport} | ${cell.runs} | ${cell.valid_runs} | ${cell.achieved} | ${pct(cell.achieved_rate)} | ${dist} | ${cell.duration_p50_ms === null ? "-" : `${(cell.duration_p50_ms / 1000).toFixed(1)}s`} | ${cell.environment_errors} |`,
    );
  }
  lines.push("");
  lines.push("判定口径：harness 失败 / 判定 unknown 的运行计为无效，不算产品失败；`false_success` 与 `abandoned` 计为未达成。");
  lines.push(`达成率极差：**${summary.achieved_rate_spread === null ? "不可比（有效单元不足 2 个）" : pct(summary.achieved_rate_spread)}**。`);
  if (summary.divergent_cells.length) {
    lines.push(`与基准单元结果不同的单元：${summary.divergent_cells.map((name) => `\`${name}\``).join("、")}。需要人工确认是兼容性问题还是环境差异。`);
  } else {
    lines.push("各单元与基准结果一致，未发现环境相关的差异。");
  }
  lines.push("");
  lines.push("每个单元的原始 `run.json` / `trace.jsonl` 保存在对应输出目录，可点开复核；本报告的聚合只读取这些产物。");
  return lines.join("\n");
}

export async function runMatrix(options: MatrixOptions): Promise<MatrixSummary> {
  const app = await loadAppConfig(options.appId);
  if (app.kind !== "web") throw new Error(`兼容性矩阵只支持 Web 对象，${app.id} 是 ${app.kind}`);
  if (!app.web_matrix) {
    throw new Error(`${app.id} 没有配置 web_matrix。请在 eval/config/apps.yaml 为该对象添加 browsers / viewports`);
  }
  const scenario = await loadScenario(options.scenarioId);
  const personaId = options.personaId ?? scenario.persona_refs[0];
  if (!personaId) throw new Error(`场景 ${scenario.id} 没有 persona_refs`);
  const repeat = Math.max(1, Math.floor(options.repeat ?? 1));
  if (repeat > 10) throw new Error("repeat 上限为 10，避免矩阵规模失控");

  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const baseDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(ROOT, "eval", "matrix", app.id, scenario.id, stamp);
  await mkdir(baseDir, { recursive: true });

  const environments: WebEnvironment[] = [];
  for (const browser of app.web_matrix.browsers) {
    for (const viewport of app.web_matrix.viewports) {
      environments.push({ browser, width: viewport.width, height: viewport.height });
    }
  }

  const cells: CellSummary[] = [];
  const byCellRuns = new Map<string, RunResult[]>();
  for (const env of environments) {
    const name = cellName(env);
    const cellDir = path.join(baseDir, name);
    await mkdir(cellDir, { recursive: true });
    const runs: RunResult[] = [];
    for (let index = 0; index < repeat; index += 1) {
      runs.push(await runExplore({
        appId: app.id,
        scenarioId: scenario.id,
        personaId,
        seed: options.seed,
        runIndex: index,
        repeatIndex: index,
        repeatTotal: repeat,
        maxMinutes: options.maxMinutes,
        outDir: path.join(cellDir, `run-${index + 1}`),
        webEnvironment: env,
      }));
    }
    byCellRuns.set(name, runs);
    cells.push(summarizeCell(env, runs));
  }

  const withValid = cells.filter((cell) => cell.valid_runs > 0);
  const rates = withValid.map((cell) => cell.achieved_rate);
  const spread = rates.length >= 2 ? Math.max(...rates) - Math.min(...rates) : null;
  const baseline = cells[0];
  const divergent = baseline
    ? cells.slice(1).filter((cell) => cell.achieved_rate !== baseline.achieved_rate).map((cell) => cellName({
        browser: cell.browser as WebEnvironment["browser"],
        width: cell.width,
        height: cell.height,
      }))
    : [];

  const summaryFile = path.join(baseDir, "summary.json");
  const reportFile = path.join(baseDir, "report.md");
  const summary: MatrixSummary = {
    matrix_id: `${app.id}/${scenario.id}/${stamp}`,
    app_id: app.id,
    scenario_id: scenario.id,
    persona_id: personaId,
    repeat,
    seed_override: options.seed ?? null,
    started_at: startedAt.toISOString(),
    duration_ms: Date.now() - startedAt.getTime(),
    cells,
    achieved_rate_spread: spread,
    divergent_cells: divergent,
    summary_file: summaryFile,
    report_file: reportFile,
  };
  // Keep only the fields needed to re-summarise; full agent text/traces stay in each run.json.
  const compactRuns = Object.fromEntries(
    [...byCellRuns.entries()].map(([name, runs]) => [name, runs.map((run) => ({
      run_id: run.run_id,
      outcome: run.outcome,
      product_verdict: run.product_verdict,
      harness_status: run.harness_status,
      harness_reason: run.harness_reason ?? null,
      duration_ms: run.duration_ms,
    }))]),
  );
  await writeFile(summaryFile, JSON.stringify({ ...summary, by_cell_runs: compactRuns }, null, 2), "utf8");
  await writeFile(reportFile, renderMatrixReport(summary), "utf8");
  return summary;
}

/** Read a matrix summary from disk (used by the console and tests). */
export async function readMatrixSummary(file: string): Promise<MatrixSummary> {
  return JSON.parse(await readFile(file, "utf8")) as MatrixSummary;
}
