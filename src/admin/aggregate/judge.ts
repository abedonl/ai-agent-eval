import { readFile } from "node:fs/promises";
import path from "node:path";
import { EVAL_DIR, relFromEval } from "../paths.ts";
import { ROOT } from "../../config/load.ts";
import { getRunStore } from "../../store/run-store.ts";
import { loadRunIndex } from "../model/run.ts";
import { loadGoldenCases, DEFAULT_GOLDEN_DIR } from "../../judge/calibrate.ts";
import type { JudgeQualityReport } from "../../judge/calibration.ts";

/**
 * What the console shows about judging itself: the calibration report (κ against a labelled
 * set) next to what the runs actually recorded (how many verdicts were self-review, how often
 * the two consistency passes disagreed). Both halves matter — a good κ on a tiny set proves
 * nothing about the 240 runs already stored.
 */

export interface JudgeRunStats {
  total: number;
  judged: number;
  errors: number;
  /** Runs where the judge and the agent share a model. */
  same_family: number;
  independent: number;
  /** Runs written before the field existed. */
  unknown_family: number;
  /** `unknown` counts runs written before the consistency field existed. */
  agreement: { single: number; agree: number; disagree: number; unknown: number };
  models: Array<{ model_id: string; runs: number; same_family: number }>;
}

export interface JudgeQualityView {
  generated_at: string;
  golden: {
    dir: string;
    files: number;
    cases: number;
    labeled: number;
    pending: number;
    insufficient: number;
    error: string | null;
  };
  calibration: {
    report: JudgeQualityReport;
    file: string;
    age_hours: number;
  } | null;
  runs: JudgeRunStats;
  hints: string[];
}

const REPORT_FILE = path.join(EVAL_DIR, "reports", "judge-calibration.json");

/**
 * Reads only the judge block of every run; the rest of run.json is not needed here.
 *
 * The file set comes from the same canonical run index as the overview (`loadRunIndex`), so
 * "已判定 55 / N" uses the same N as "241 次运行" next door. A local walk with its own depth
 * limit used to report N=183 here while the overview said 241 — two denominators on one page.
 */
export async function collectJudgeRunStats(): Promise<JudgeRunStats> {
  const { runs } = await loadRunIndex();
  const stats: JudgeRunStats = {
    total: runs.length,
    judged: 0,
    errors: 0,
    same_family: 0,
    independent: 0,
    unknown_family: 0,
    agreement: { single: 0, agree: 0, disagree: 0, unknown: 0 },
    models: [],
  };
  const models = new Map<string, { model_id: string; runs: number; same_family: number }>();
  for (const run of runs) {
    let raw: Record<string, unknown>;
    try {
      raw = await getRunStore().readRun(path.join(ROOT, run.dir, "run.json"));
    } catch {
      continue;
    }
    const judge = raw.judge as Record<string, unknown> | null | undefined;
    // No judge block (or an explicit null) means the run was never judged; that is not an
    // "unknown family" — counting it would make every assert-only run look like a blind judge.
    if (!judge || typeof judge !== "object") continue;
    stats.judged += 1;
    if (typeof judge.error === "string" && judge.error) stats.errors += 1;
    const sameFamily = judge.same_family;
    if (sameFamily === true) stats.same_family += 1;
    else if (sameFamily === false) stats.independent += 1;
    else stats.unknown_family += 1;
    const agreement = typeof judge.agreement === "string" ? judge.agreement : "unknown";
    if (agreement === "agree" || agreement === "disagree") stats.agreement[agreement] += 1;
    else if (agreement === "single") stats.agreement.single += 1;
    else stats.agreement.unknown += 1;
    const modelId = typeof judge.model_id === "string" && judge.model_id ? judge.model_id : "未记录";
    const row = models.get(modelId) ?? { model_id: modelId, runs: 0, same_family: 0 };
    row.runs += 1;
    if (sameFamily === true) row.same_family += 1;
    models.set(modelId, row);
  }
  stats.models = [...models.values()].sort((a, b) => b.runs - a.runs || a.model_id.localeCompare(b.model_id));
  return stats;
}

export async function loadCalibrationReport(): Promise<JudgeQualityView["calibration"]> {
  let raw: string;
  try {
    raw = await readFile(REPORT_FILE, "utf8");
  } catch {
    return null;
  }
  let report: JudgeQualityReport;
  try {
    report = JSON.parse(raw) as JudgeQualityReport;
  } catch {
    return null;
  }
  const ageMs = Date.now() - new Date(report.generated_at).getTime();
  return {
    report,
    file: relFromEval(REPORT_FILE),
    age_hours: Number.isFinite(ageMs) ? Math.max(0, Math.round((ageMs / 3_600_000) * 10) / 10) : 0,
  };
}

function goldenAgeHint(calibration: JudgeQualityView["calibration"]): string[] {
  if (!calibration) return [];
  const hints: string[] = [];
  if (calibration.report.metrics.kappa !== null && calibration.age_hours > 24 * 30) {
    hints.push(`校准报告已过期 ${Math.round(calibration.age_hours / 24)} 天，prompt 或模型改动后必须重跑`);
  }
  if (calibration.report.dry_run) hints.push("当前报告来自 dry-run，没有任何计分");
  return hints;
}

let cache: { at: number; value: JudgeQualityView } | null = null;

export async function getJudgeQuality(options: { refresh?: boolean } = {}): Promise<JudgeQualityView> {
  if (!options.refresh && cache && Date.now() - cache.at < 30_000) return cache.value;

  const golden: JudgeQualityView["golden"] = {
    dir: relFromEval(DEFAULT_GOLDEN_DIR),
    files: 0,
    cases: 0,
    labeled: 0,
    pending: 0,
    insufficient: 0,
    error: null,
  };
  try {
    const loaded = await loadGoldenCases(DEFAULT_GOLDEN_DIR);
    golden.files = loaded.files.length;
    golden.cases = loaded.cases.length;
    golden.pending = loaded.cases.filter((item) => item.label === "pending").length;
    golden.insufficient = loaded.cases.filter((item) => item.label === "insufficient").length;
    golden.labeled = golden.cases - golden.pending;
  } catch (error) {
    golden.error = error instanceof Error ? error.message : String(error);
  }

  const calibration = await loadCalibrationReport();
  const runs = await collectJudgeRunStats();

  const hints: string[] = [...goldenAgeHint(calibration)];
  if (golden.error) hints.push(`校准集无法读取：${golden.error}`);
  if (!calibration) hints.push("还没有校准报告：`npm run eval -- judge-calibrate --dry-run` 先校验校准集，再正式跑一次");
  if (golden.labeled > 0 && golden.labeled < 30) hints.push(`校准集已标注 ${golden.labeled} 条，建议累积到 30 条以上再引用 κ`);
  if (golden.pending > 0) hints.push(`${golden.pending} 条用例待标注（pending）：用 \`judge-calibrate --harvest\` 收割，逐条人工标注`);
  if (runs.judged > 0) {
    const recorded = runs.same_family + runs.independent;
    const share = recorded ? runs.same_family / recorded : 0;
    if (share >= 0.5) {
      hints.push(`已记录的判定里 ${Math.round(share * 100)}% 由 agent 同模型自我复核（${runs.same_family}/${recorded}）：配置独立 judge 模型后才有独立性`);
    }
    if (runs.unknown_family > 0) {
      hints.push(`${runs.unknown_family} 条判定来自旧运行（没有 same_family 字段），无法判断是否同模型，未计入占比`);
    }
  }
  if (runs.agreement.disagree > 0) hints.push(`${runs.agreement.disagree} 条运行两次判定不一致，已记为未定（unknown），需人工复核`);
  if (runs.judged === 0) hints.push("还没有任何运行记录判定结果");

  const value: JudgeQualityView = {
    generated_at: new Date().toISOString(),
    golden,
    calibration,
    runs,
    hints,
  };
  cache = { at: Date.now(), value };
  return value;
}
