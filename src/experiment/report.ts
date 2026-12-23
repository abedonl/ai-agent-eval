import type { Experiment } from "./schema.ts";
import type { GuardrailResult } from "./guardrails.ts";
import type { PilotDecision } from "./decision.ts";
import type { ArmStat, BootstrapResult, ExperimentRunRecord, PairRecord, StratumStat } from "./stats.ts";

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
const num = (value: number) => value.toFixed(4);

export function renderExperimentReport(input: {
  experiment: Experiment;
  config_file: string;
  effective_replicates: number;
  requested_replicates: number;
  runs: ExperimentRunRecord[];
  pairs: PairRecord[];
  arms: Record<"A" | "B", ArmStat>;
  strata: StratumStat[];
  bootstrap: BootstrapResult;
  guardrails: GuardrailResult;
  decision: PilotDecision;
  started_at: string;
  duration_ms: number;
}): string {
  const { experiment, arms, guardrails, decision, bootstrap } = input;
  const lines: string[] = [];
  lines.push(`# ${experiment.id} — ${experiment.experiment_tier} 报告`);
  lines.push("");
  lines.push(`- 配置：\`${input.config_file}\``);
  lines.push(`- 假设：${experiment.hypothesis}`);
  lines.push(`- 方向：\`${experiment.hypothesis_direction}\`；主指标：\`${experiment.primary_metric}\``);
  lines.push(`- 设计：${experiment.population.personas.length} 画像 × ${experiment.population.scenarios.length} scenario × ${experiment.design.replicates_per_cell} replicate × 2 变体`);
  lines.push(`- 本次执行：replicates=${input.effective_replicates}（配置 ${input.requested_replicates}）`);
  lines.push(`- 顺序：${experiment.design.order}；每 replicate 只跑 A/B 各 1 次；冷 session=${experiment.design.cold_session_per_run}`);
  lines.push(`- 耗时：${(input.duration_ms / 1000).toFixed(1)}s；开始：${input.started_at}`);
  lines.push("");

  lines.push("## 调度顺序");
  lines.push("");
  lines.push("| persona | scenario | replicate | 执行顺序 | 顺序来源 |");
  lines.push("|---|---|---:|---|---|");
  for (const run of input.runs.filter((entry) => entry.arm === "A")) {
    const pair = input.runs.filter((entry) =>
      entry.persona_id === run.persona_id && entry.scenario_id === run.scenario_id && entry.replicate === run.replicate,
    );
    const ordered = pair.sort((a, b) => (a.schedule_position ?? 0) - (b.schedule_position ?? 0));
    lines.push(`| ${run.persona_id} | ${run.scenario_id} | ${run.replicate + 1} | ${ordered.map((entry) => entry.arm).join("→")} | ${ordered[0]?.order_source ?? "ABBA"} |`);
  }
  lines.push("");

  lines.push("## 双臂指标");
  lines.push("");
  lines.push("| arm | app | n | valid | not_achieved(valid) | not_achieved(all) | false_success | duplicate_submit | timeout_abandon | max_steps_abandon | oracle_conflict | judge 诊断 |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");
  for (const arm of ["A", "B"] as const) {
    const variant = experiment.variants[arm];
    const stat = arms[arm];
    const judge = stat.judge_achieved_rate === null ? "未启用" : pct(stat.judge_achieved_rate);
    lines.push(`| ${arm} | \`${variant.app}\` | ${stat.n} | ${stat.valid} | ${pct(stat.not_achieved_rate)} | ${pct(stat.not_achieved_rate_all_executed)} | ${pct(stat.false_success_rate)} | ${pct(stat.duplicate_submit_rate)} | ${pct(stat.abandon_timeout_rate)} | ${pct(stat.abandon_max_steps_rate)} | ${stat.oracle_conflict} | ${judge} |`);
  }
  lines.push("");
  lines.push("`judge 诊断` 只记录 goal_judge 的判定率；终态以 hard expect 为准，冲突进 `oracle_conflict` 单列。");
  lines.push("`timeout_abandon` 只统计 `budget_exceeded=max_minutes`；`max_steps_abandon` 单列，不混入 timeout 护栏。");
  const tracked = input.runs.filter((run) => run.product_verdict && run.harness_status).length;
  const harnessLost = Object.values(arms).reduce(
    (sum, stat) => sum + (stat.harness_abandoned ?? 0) + (stat.harness_error ?? 0) + (stat.verdict_unknown ?? 0),
    0,
  );
  lines.push(`判定口径：${tracked}/${input.runs.length} 次运行带 product_verdict / harness_status（与 run.json、flake 同源）；harness 中止 / error / unknown 共 ${harnessLost} 次，按不可判定剔除，不算作产品失败。`);
  lines.push("");

  lines.push("## 配对与分层分析");
  lines.push("");
  lines.push(`配对状态：complete=${guardrails.pair_counts.complete}，incomplete=${guardrails.pair_counts.incomplete}，both_error=${guardrails.pair_counts.both_error}，设计 pair=${guardrails.designed_pairs}。`);
  lines.push("");
  lines.push("| persona | scenario | designed | complete | b(A差B好) | c(A好B差) | discordant | π_d | risk_diff (A-B) | McNemar p |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const stratum of input.strata) {
    lines.push(`| ${stratum.persona_id} | ${stratum.scenario_id} | ${stratum.designed_pairs} | ${stratum.complete_pairs} | ${stratum.b} | ${stratum.c} | ${stratum.discordant} | ${pct(stratum.discordant_proportion)} | ${num(stratum.risk_diff)} | ${num(stratum.mcnemar_p)} |`);
  }
  lines.push("");
  lines.push("McNemar 只用 complete pairs；bootstrap 以 pair 为单位，在 persona/scenario 层内重采样。");
  lines.push("");

  lines.push("## 方向与结论");
  lines.push("");
  lines.push(`- 点估计（A - B 的 not_achieved_rate）：${num(bootstrap.point_estimate)}`);
  lines.push(`- ${Math.round((1 - 0.05) * 100)}% 配对 bootstrap CI：[${num(bootstrap.ci[0])}, ${num(bootstrap.ci[1])}]（${bootstrap.iterations} 次，seed=${experiment.design.seed}）`);
  lines.push(`- 标签：\`${decision.label}\`；winner=${decision.winner ?? "two_sided:none"}；ship_label=${decision.ship_label ?? "null"}`);
  lines.push(`- favors_winner=${decision.favors_winner}；CI 同向排除 0=${decision.ci_excludes_zero_in_favorable_direction}`);
  if (decision.reasons.length) lines.push(`- 原因：${decision.reasons.join(", ")}`);
  lines.push(`- 求值轨迹：${decision.evaluation_trace.join(" → ")}`);
  lines.push("");
  lines.push("pilot 不产出 ship_A / ship_B / mixed / do_not_ship 标签。");
  lines.push("");

  lines.push("## 护栏");
  lines.push("");
  lines.push("| 检查 | 类别 | 实测 | 阈值 | 结果 | 说明 |");
  lines.push("|---|---|---:|---:|---|---|");
  for (const entry of guardrails.checks) {
    lines.push(`| ${entry.key} | ${entry.category} | ${num(entry.observed)} | ${entry.comparator === "gte" ? "≥" : "≤"} ${num(entry.threshold)} | ${entry.pass ? "pass" : "fail"} | ${entry.detail} |`);
  }
  lines.push("");
  lines.push("## 限制");
  lines.push("");
  lines.push("- `hard_violation_count` 当前只记录未插桩；trace 有 denied/wrong_foreground 事件类型，但本实验未做自动计数。");
  lines.push("- 成本未在 run.json 中直接分账；pilot 预算按配置阈值保留，不做自动 USD 断言。");
  if (input.effective_replicates !== experiment.design.replicates_per_cell) {
    lines.push(`- 本次是 scale=${input.effective_replicates} 的 smoke，阈值按本次有效设计分母计算；正式 pilot 需跑到 ${experiment.design.replicates_per_cell}/格。`);
  }
  lines.push("");
  return lines.join("\n");
}
