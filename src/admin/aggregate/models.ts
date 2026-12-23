import type { RunSummary } from "../model/run.ts";

/**
 * Model comparison (plan item ④): did swapping the model make the suite pass less often?
 *
 * Comparing raw pass rates across profiles is misleading when the profiles ran different
 * scenarios, so the verdict only comes from the same (scenario, app) pair on both sides.
 * Runs written before profile pinning are kept as a "未记录" group for traceability but never
 * used as a comparison arm.
 */

export interface ModelGroup {
  profile: string;
  runs: number;
  scenarios: number;
  achieved: number;
  achieved_rate: number;
  product_pass: number;
  harness_errors: number;
  duration_p50_ms: number;
}

export interface ModelPair {
  scenario: string;
  app: string;
  baseline_runs: number;
  target_runs: number;
  baseline_rate: number;
  target_rate: number;
  /** target - baseline; negative means the new model passed less often. */
  delta: number;
}

export interface ModelComparison {
  generated_at: string;
  min_runs: number;
  baseline: string | null;
  target: string | null;
  comparable: boolean;
  reason: string;
  groups: ModelGroup[];
  pairs: ModelPair[];
  /** Weighted mean of paired deltas (weight = smaller arm's run count); null when not comparable. */
  delta: number | null;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function rate(hit: number, total: number): number {
  return total > 0 ? Math.round((hit / total) * 1000) / 1000 : 0;
}

const UNRECORDED = "未记录";

/**
 * Pure over the run index so the CLI and any future console view cannot disagree.
 * `minRuns` guards against one lucky run turning into a "regression".
 */
export function compareModels(runs: RunSummary[], options: { minRuns?: number; baseline?: string } = {}): ModelComparison {
  const minRuns = Math.max(1, Math.floor(options.minRuns ?? 3));
  const byProfile = new Map<string, RunSummary[]>();
  for (const run of runs) {
    const profile = run.model_profile || UNRECORDED;
    const list = byProfile.get(profile) ?? [];
    list.push(run);
    byProfile.set(profile, list);
  }

  const groups: ModelGroup[] = [...byProfile.entries()].map(([profile, list]) => ({
    profile,
    runs: list.length,
    scenarios: new Set(list.map((run) => `${run.app}|${run.scenario_id}`)).size,
    achieved: list.filter((run) => run.state === "achieved").length,
    achieved_rate: rate(list.filter((run) => run.state === "achieved").length, list.length),
    product_pass: list.filter((run) => run.product_verdict === "pass").length,
    harness_errors: list.filter((run) => run.harness_status === "error").length,
    duration_p50_ms: median(list.map((run) => run.duration_ms).filter((ms) => Number.isFinite(ms) && ms > 0)),
  // Stable sort: equal-sized arms keep first-seen order, so the older profile stays the
  // baseline instead of flipping with the alphabet when both arms have the same count.
  })).sort((a, b) => b.runs - a.runs);

  const arms = groups.filter((group) => group.profile !== UNRECORDED);
  const base = arms.find((group) => group.profile === options.baseline)
    ?? arms[0]
    ?? null;
  const target = arms.find((group) => group.profile !== base?.profile) ?? null;
  const empty = {
    generated_at: new Date().toISOString(),
    min_runs: minRuns,
    baseline: base?.profile ?? null,
    target: target?.profile ?? null,
    groups,
    pairs: [] as ModelPair[],
    delta: null,
  };

  if (arms.length < 2) {
    return {
      ...empty,
      comparable: false,
      reason: !arms.length
        ? "没有任何运行记录了模型档案；新运行用 --model-profile 发起后才有对比基础。"
        : "只有一个模型档案有运行记录，还不能做对比；用 --model-profile 跑同一批场景的第二个档案。",
    };
  }

  const cells = new Map<string, { app: string; scenario: string; arms: Map<string, RunSummary[]> }>();
  for (const run of runs) {
    if (!run.model_profile) continue;
    const key = `${run.app}|${run.scenario_id}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { app: run.app, scenario: run.scenario_id, arms: new Map() };
      cells.set(key, cell);
    }
    const list = cell.arms.get(run.model_profile) ?? [];
    list.push(run);
    cell.arms.set(run.model_profile, list);
  }

  const pairs: ModelPair[] = [];
  for (const cell of cells.values()) {
    const a = cell.arms.get(base!.profile) ?? [];
    const b = cell.arms.get(target!.profile) ?? [];
    if (a.length < minRuns || b.length < minRuns) continue;
    const baselineRate = rate(a.filter((run) => run.state === "achieved").length, a.length);
    const targetRate = rate(b.filter((run) => run.state === "achieved").length, b.length);
    pairs.push({
      scenario: cell.scenario,
      app: cell.app,
      baseline_runs: a.length,
      target_runs: b.length,
      baseline_rate: baselineRate,
      target_rate: targetRate,
      delta: Math.round((targetRate - baselineRate) * 1000) / 1000,
    });
  }
  pairs.sort((a, b) => a.delta - b.delta || a.scenario.localeCompare(b.scenario));

  if (!pairs.length) {
    return {
      ...empty,
      comparable: false,
      reason: `两个档案没有同一「对象 + 场景」各 ≥ ${minRuns} 次的样本；换模型后请按同一批场景跑重复批次。`,
    };
  }

  const weight = pairs.reduce((sum, pair) => sum + Math.min(pair.baseline_runs, pair.target_runs), 0);
  const delta = Math.round((pairs.reduce((sum, pair) =>
    sum + pair.delta * Math.min(pair.baseline_runs, pair.target_runs), 0) / weight) * 1000) / 1000;
  const direction = delta > 0 ? "上升" : delta < 0 ? "下降" : "持平";
  return {
    ...empty,
    comparable: true,
    reason: `${pairs.length} 个可比场景 · 目标 ${target!.profile} 相对基线 ${base!.profile} 通过率${direction} ${Math.abs(delta * 100).toFixed(1)} 个百分点`,
    pairs,
    delta,
  };
}

export function modelComparisonMarkdown(result: ModelComparison): string {
  const groupRows = result.groups.map((group) =>
    `| ${group.profile} | ${group.runs} | ${group.scenarios} | ${(group.achieved_rate * 100).toFixed(1)}% | ${group.duration_p50_ms ? `${Math.round(group.duration_p50_ms / 1000)}s` : "—"} |`,
  );
  const pairRows = result.pairs.map((pair) =>
    `| ${pair.app} | ${pair.scenario} | ${(pair.baseline_rate * 100).toFixed(1)}% (${pair.baseline_runs}) | ${(pair.target_rate * 100).toFixed(1)}% (${pair.target_runs}) | ${(pair.delta * 100).toFixed(1)}pp |`,
  );
  return [
    "# 模型对比",
    "",
    `> 结论：**${result.comparable ? "可比" : "不可比"}** — ${result.reason}`,
    `> 基线：${result.baseline ?? "—"} · 目标：${result.target ?? "—"} · 每格最少 ${result.min_runs} 次`,
    "",
    "## 各档案汇总",
    "",
    "| 档案 | 运行 | 对象+场景 | 达成率 | p50 耗时 |",
    "|---|---:|---:|---:|---:|",
    ...groupRows,
    "",
    ...(pairRows.length
      ? ["## 同场景配对", "", "| 对象 | 场景 | 基线 | 目标 | 差值 |", "|---|---|---:|---:|---:|", ...pairRows, ""]
      : ["", "> 汇总数字受场景构成影响，不能单独当作换模型的效果；请以配对场景为准。", ""]),
  ].join("\n");
}
