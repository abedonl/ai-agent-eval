import { z } from "zod";

/**
 * Judge calibration: a labelled end-state set, scored with Cohen's κ instead of raw agreement.
 *
 * Raw agreement flatters a judge on an unbalanced set — a judge that always says "not achieved"
 * agrees with 80% of a set that is 80% failures while carrying no information. κ subtracts the
 * agreement chance alone would produce, which is why the published guidance is to report κ.
 */

export const HUMAN_LABELS = ["achieved", "not_achieved", "insufficient", "pending"] as const;
export const HumanLabelSchema = z.enum(HUMAN_LABELS);
export type HumanLabel = z.infer<typeof HumanLabelSchema>;

/** Below this many scored cases a κ is a direction, not a number. */
export const MIN_USEFUL_SAMPLE = 30;

/** The gate from the P0-1 acceptance criteria. */
export const DEFAULT_MIN_KAPPA = 0.75;

const AppRefSchema = z.object({
  id: z.string().min(1),
  feature: z.string().min(1),
  window_title: z.string().optional(),
  url: z.string().optional(),
});

const PageSchema = z.object({
  url: z.string(),
  title: z.string().default(""),
  text: z.string().default(""),
  alerts: z.array(z.string()).default([]),
  observed_alerts: z.array(z.string()).optional(),
});

/**
 * One labelled end state. `input` is the judge payload, so a case can be re-judged later with a
 * different prompt or model without re-running the agent.
 */
export const GoldenCaseSchema = z
  .object({
    id: z.string().min(1),
    label: HumanLabelSchema.default("pending"),
    /** Why this label is correct, in the labeller's words. This is the audit trail. */
    note: z.string().optional(),
    /** Where the end state came from (run directory or a session id). */
    source_run: z.string().optional(),
    input: z.object({
      goal: z.string().min(1),
      app: AppRefSchema,
      elements: z.array(z.record(z.string(), z.unknown())).optional(),
      page: PageSchema.optional(),
      backend: z.record(z.string(), z.unknown()).optional(),
      agent_final_text: z.string().default(""),
      observed_changes: z.array(z.record(z.string(), z.unknown())).optional(),
    }),
  })
  .superRefine((value, ctx) => {
    // A case with no end state at all cannot be judged; catching it at load keeps an empty
    // payload from being scored as "the judge said no".
    if (!value.input.page && !(value.input.elements?.length)) {
      ctx.addIssue({ code: "custom", path: ["input"], message: "需要 page（网站）或 elements（桌面）作为终态" });
    }
  });
export type GoldenCase = z.infer<typeof GoldenCaseSchema>;

export const GoldenFileSchema = z.object({
  version: z.number().int().default(1),
  cases: z.array(GoldenCaseSchema).default([]),
});
export type GoldenFile = z.infer<typeof GoldenFileSchema>;

export interface LabeledCase {
  id: string;
  /** Only the two labels a binary judge can match; `insufficient` is reported separately. */
  label: "achieved" | "not_achieved";
  judge: boolean;
}

export interface ConfusionMatrix {
  /** Human achieved, judge achieved. */
  tp: number;
  /** Human not achieved, judge achieved: the judge is too lenient. */
  fp: number;
  /** Human not achieved, judge not achieved. */
  tn: number;
  /** Human achieved, judge not achieved: the judge is too strict. */
  fn: number;
  n: number;
}

export function confusionMatrix(rows: LabeledCase[]): ConfusionMatrix {
  const matrix: ConfusionMatrix = { tp: 0, fp: 0, tn: 0, fn: 0, n: rows.length };
  for (const row of rows) {
    if (row.label === "achieved") {
      if (row.judge) matrix.tp += 1;
      else matrix.fn += 1;
    } else if (row.judge) matrix.fp += 1;
    else matrix.tn += 1;
  }
  return matrix;
}

/** Observed agreement: the number a raw "88% agreement" claim reports. */
export function observedAgreement(matrix: ConfusionMatrix): number | null {
  return matrix.n === 0 ? null : (matrix.tp + matrix.tn) / matrix.n;
}

/**
 * Cohen's κ. Returns null when it is undefined rather than pretending 0: with a single class
 * present (every case the same label) chance agreement is 1 and κ has no denominator.
 */
export function cohenKappa(matrix: ConfusionMatrix): number | null {
  const n = matrix.n;
  if (n === 0) return null;
  const po = (matrix.tp + matrix.tn) / n;
  const humanAchieved = (matrix.tp + matrix.fn) / n;
  const judgeAchieved = (matrix.tp + matrix.fp) / n;
  const pe = humanAchieved * judgeAchieved + (1 - humanAchieved) * (1 - judgeAchieved);
  if (pe >= 1) return null;
  return (po - pe) / (1 - pe);
}

/**
 * Prevalence-adjusted bias-adjusted κ. Reported next to κ because a balanced-but-skewed set
 * can push κ toward 0 while the judge is actually usable; PABAK makes that visible instead of
 * letting a single number decide the story.
 */
export function pabak(matrix: ConfusionMatrix): number | null {
  const po = observedAgreement(matrix);
  return po === null ? null : 2 * po - 1;
}

export function precisionOf(matrix: ConfusionMatrix): number | null {
  const denom = matrix.tp + matrix.fp;
  return denom === 0 ? null : matrix.tp / denom;
}
export function recallOf(matrix: ConfusionMatrix): number | null {
  const denom = matrix.tp + matrix.fn;
  return denom === 0 ? null : matrix.tp / denom;
}
export function specificityOf(matrix: ConfusionMatrix): number | null {
  const denom = matrix.tn + matrix.fp;
  return denom === 0 ? null : matrix.tn / denom;
}

export type CalibrationVerdict = "ok" | "below_threshold" | "insufficient_sample" | "not_scored" | "dry_run";

export interface CalibrationCaseResult {
  id: string;
  label: HumanLabel;
  note?: string;
  source_run?: string;
  /** null when the case was not judged (pending label, dry run, or a judge failure). */
  judge_achieved: boolean | null;
  judge_model_id?: string;
  agreement?: "single" | "agree" | "disagree";
  second_achieved?: boolean | null;
  reasons: string[];
  /** Only for binary labels: whether the judge matched the human. */
  matches: boolean | null;
  error?: string;
}

export interface JudgeQualityReport {
  generated_at: string;
  dry_run: boolean;
  golden_dir: string;
  golden_files: string[];
  prompt_version: string;
  /** Judge model that produced the verdicts; null when nothing ran. */
  model_id: string | null;
  /** True when the judge and the agent share a model (self-review). */
  same_family: boolean | null;
  consistency: "single" | "double";
  min_kappa: number;
  totals: {
    cases: number;
    labeled: number;
    pending: number;
    insufficient: number;
    scored: number;
    errors: number;
    /** Scored cases where the two judge passes disagreed. */
    disagreement: number;
  };
  matrix: ConfusionMatrix;
  metrics: {
    accuracy: number | null;
    kappa: number | null;
    pabak: number | null;
    precision: number | null;
    recall: number | null;
    specificity: number | null;
  };
  verdict: CalibrationVerdict;
  warnings: string[];
  cases: CalibrationCaseResult[];
}

export interface ScorableReport {
  prompt_version: string;
  model_id: string | null;
  same_family: boolean | null;
  consistency: "single" | "double";
  min_kappa: number;
  cases: CalibrationCaseResult[];
  dry_run?: boolean;
}

/** Turns case results into the report metrics; the single place κ is computed for output. */
export function scoreCalibration(
  input: ScorableReport & { golden_dir?: string; golden_files?: string[]; generated_at?: string },
): JudgeQualityReport {
  const rows: LabeledCase[] = [];
  for (const item of input.cases) {
    const binary = item.label === "achieved" || item.label === "not_achieved";
    if (!binary) continue;
    if (item.judge_achieved === null || item.judge_achieved === undefined) continue;
    rows.push({ id: item.id, label: item.label as "achieved" | "not_achieved", judge: item.judge_achieved });
  }
  const matrix = confusionMatrix(rows);
  const kappa = cohenKappa(matrix);
  const errorCount = input.cases.filter((item) => item.error).length;
  const disagreement = input.cases.filter((item) => item.agreement === "disagree").length;
  const pending = input.cases.filter((item) => item.label === "pending").length;
  const insufficient = input.cases.filter((item) => item.label === "insufficient").length;

  const warnings: string[] = [];
  if (input.dry_run) warnings.push("dry-run：只校验用例文件，未调用模型");
  else if (matrix.n === 0) warnings.push("没有任何可计分用例（未标注 / 未判定），κ 无从计算");
  if (!input.dry_run && matrix.n > 0 && matrix.n < MIN_USEFUL_SAMPLE) {
    warnings.push(`可计分样本 ${matrix.n} 条，少于 ${MIN_USEFUL_SAMPLE} 条：κ 的置信区间很宽，只能看方向`);
  }
  if (pending > 0) warnings.push(`${pending} 条用例未标注（label: pending），未参与计分`);
  if (insufficient > 0) warnings.push(`${insufficient} 条用例标为「证据不足」，未参与 κ（单独列在逐例表里）`);
  if (input.same_family === true) {
    warnings.push("judge 与被测 agent 同一模型（自我复核）：κ 会被自我偏好抬高，结论不能当作独立证据");
  }
  if (errorCount > 0) warnings.push(`${errorCount} 条用例的 judge 调用失败，已排除出计分`);
  if (disagreement > 0) warnings.push(`${disagreement} 条用例两次判定不一致：判据在这些终态上不稳，或 judge 对字段顺序敏感（换序复跑一次即可区分）`);

  let verdict: CalibrationVerdict;
  if (input.dry_run) verdict = "dry_run";
  else if (matrix.n === 0 || kappa === null) verdict = "not_scored";
  else if (matrix.n < MIN_USEFUL_SAMPLE) verdict = "insufficient_sample";
  else verdict = kappa >= input.min_kappa ? "ok" : "below_threshold";

  return {
    generated_at: input.generated_at ?? new Date().toISOString(),
    dry_run: Boolean(input.dry_run),
    golden_dir: input.golden_dir ?? "",
    golden_files: input.golden_files ?? [],
    prompt_version: input.prompt_version,
    model_id: input.model_id,
    same_family: input.same_family,
    consistency: input.consistency,
    min_kappa: input.min_kappa,
    totals: {
      cases: input.cases.length,
      labeled: input.cases.length - pending,
      pending,
      insufficient,
      scored: matrix.n,
      errors: errorCount,
      disagreement,
    },
    matrix,
    metrics: {
      accuracy: observedAgreement(matrix),
      kappa,
      pabak: pabak(matrix),
      precision: precisionOf(matrix),
      recall: recallOf(matrix),
      specificity: specificityOf(matrix),
    },
    verdict,
    warnings,
    cases: input.cases,
  };
}

function pct(value: number | null): string {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}
function num(value: number | null): string {
  return value === null ? "—" : value.toFixed(3);
}
const LABEL_TEXT: Record<HumanLabel, string> = {
  achieved: "达成",
  not_achieved: "未达成",
  insufficient: "证据不足",
  pending: "未标注",
};
const VERDICT_TEXT: Record<CalibrationVerdict, string> = {
  ok: "通过（κ ≥ 门槛）",
  below_threshold: "未通过（κ 低于门槛）",
  insufficient_sample: "样本不足，暂不下结论",
  not_scored: "无可计分样本",
  dry_run: "只校验，未计分",
};

export function calibrationMarkdown(report: JudgeQualityReport): string {
  const lines = [
    "# Judge 校准报告",
    "",
    `- 生成时间：${report.generated_at}`,
    `- 结论：**${VERDICT_TEXT[report.verdict]}**（门槛 κ ≥ ${report.min_kappa}）`,
    `- prompt：\`${report.prompt_version}\` · judge 模型：\`${report.model_id ?? "未运行"}\`${report.same_family ? "（与 agent 同模型）" : ""}`,
    `- 一致性：${report.consistency === "double" ? "双跑（换序）" : "单跑"}`,
    `- 用例：${report.totals.cases} 条（可计分 ${report.totals.scored} · 未标注 ${report.totals.pending} · 证据不足 ${report.totals.insufficient}）`,
    "",
    "## 指标",
    "",
    "| 指标 | 值 | 说明 |",
    "| --- | --- | --- |",
    `| κ (Cohen) | ${num(report.metrics.kappa)} | 扣除机遇一致后的可靠性，主结论看这个 |`,
    `| PABAK | ${num(report.metrics.pabak)} | 患病率/偏倚校正 κ，用来对照 |`,
    `| 一致率 | ${pct(report.metrics.accuracy)} | 原始一致率，单一类别占多数时会虚高 |`,
    `| 查准率 | ${pct(report.metrics.precision)} | judge 判达成中，人标也确实达成的比例 |`,
    `| 查全率 | ${pct(report.metrics.recall)} | 人标达成的用例里，judge 抓到多少 |`,
    `| 特异度 | ${pct(report.metrics.specificity)} | 人标未达成的用例里，judge 拒了多少 |`,
    "",
    "## 混淆矩阵",
    "",
    "| | judge 判达成 | judge 判未达成 |",
    "| --- | --- | --- |",
    `| 人标达成 | ${report.matrix.tp} | ${report.matrix.fn} |`,
    `| 人标未达成 | ${report.matrix.fp} | ${report.matrix.tn} |`,
    "",
    "`fn` 高说明 judge 偏严（把达成判成没达成），`fp` 高说明 judge 偏松（把没达成判成达成）。",
    "",
  ];
  if (report.warnings.length) {
    lines.push("## 注意事项", "", ...report.warnings.map((item) => `- ${item}`), "");
  }
  lines.push("## 逐例结果", "", "| 用例 | 人标 | judge | 一致 | 两次 | 依据 |", "| --- | --- | --- | --- | --- | --- |");
  for (const item of report.cases) {
    const judgeText = item.error ? `错误：${item.error.slice(0, 60)}`
      : item.judge_achieved === null ? "未判定"
        : item.judge_achieved ? "达成" : "未达成";
    const agree = item.matches === null ? "—" : item.matches ? "✅" : "❌";
    const second = item.agreement === "disagree" ? `不一致（另判${item.second_achieved ? "达成" : "未达成"}）`
      : item.agreement === "agree" ? "一致" : "—";
    const reason = (item.note ?? item.reasons.join("；")).replace(/\|/g, "/").slice(0, 90);
    lines.push(`| \`${item.id}\` | ${LABEL_TEXT[item.label]} | ${judgeText} | ${agree} | ${second} | ${reason || "—"} |`);
  }
  lines.push("");
  return lines.join("\n");
}
