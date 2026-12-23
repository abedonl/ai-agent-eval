import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Finding } from "../findings/findings.ts";
import { getRunDetail, loadRunIndex, type RunSummary } from "../admin/data.ts";
import { getTargetDetail } from "../targets/catalog.ts";

/**
 * Human-facing test reports, rendered as Markdown so they can be previewed in the console,
 * downloaded, or pasted into a ticket. Two granularities:
 *
 * - target: roll-up of everything recorded for one test target (latest evidence first)
 * - run: a single execution, including judge reasons and tool timings
 *
 * Reports are derived on demand from eval outputs; nothing new is persisted.
 */

/**
 * Canonical terminal states. Batch reports (Phase 1) still print the legacy `outcome` field,
 * so the old names stay mapped here; run/target reports use `RunSummary.state`.
 */
const OUTCOME_LABEL: Record<string, string> = {
  achieved: "通过",
  false_success: "假成功",
  not_achieved: "未达成",
  blocked: "环境阻塞",
  unknown: "无法判定",
  error: "错误",
  // Legacy `outcome` values, still written by batch summaries.
  abandoned: "终止",
};

const ATTRIBUTION_LABEL: Record<string, string> = {
  pass: "通过",
  product: "产品缺陷",
  harness: "测评工具",
  environment: "环境前置",
  unknown: "证据不足",
};

const VERDICT_LABEL: Record<string, string> = {
  pass: "通过",
  fail: "失败",
  unknown: "无法判定",
};

const HARNESS_LABEL: Record<string, string> = {
  completed: "正常完成",
  abandoned: "提前结束",
  error: "执行中断",
  crashed: "崩溃",
  timeout: "超时",
  login_wall: "需要登录",
  blocked: "阻塞",
  incomplete: "未完成",
};

const PLATFORM_LABEL: Record<string, string> = { web: "网站", desktop: "桌面程序" };

const SEVERITY_LABEL: Record<string, string> = { blocker: "阻断", major: "主要", minor: "次要" };
const KIND_LABEL: Record<string, string> = { friction: "体验摩擦", feature: "功能缺失", bug: "缺陷" };

function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds ? ` ${seconds}s` : ""}`;
}

function pct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function cell(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ].join("\n");
}

function label(map: Record<string, string>, key: string | null | undefined): string {
  if (!key) return "—";
  return map[key] ?? key;
}

/** Long scenario goals are prompt-like; a report needs enough to recognise them, not the whole text. */
function clip(text: string | null | undefined, limit = 80): string {
  const value = (text ?? "").trim();
  if (!value) return "—";
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

interface ScenarioRollup {
  id: string;
  runs: number;
  achieved: number;
  last: RunSummary;
}

/**
 * Repeat batches can put the same scenario in the recent list over and over. One row per scenario
 * keeps the report readable and still answers "what ran, how often, did it pass".
 */
function rollupByScenario(runs: RunSummary[]): ScenarioRollup[] {
  const map = new Map<string, ScenarioRollup>();
  for (const run of runs) {
    const id = run.scenario_id || run.feature || "（未命名场景）";
    const existing = map.get(id);
    if (existing) {
      existing.runs += 1;
      if (run.state === "achieved") existing.achieved += 1;
      if (run.started_at > existing.last.started_at) existing.last = run;
    } else {
      map.set(id, { id, runs: 1, achieved: run.state === "achieved" ? 1 : 0, last: run });
    }
  }
  return [...map.values()].sort((a, b) => b.last.started_at.localeCompare(a.last.started_at));
}

export interface TextReport {
  markdown: string;
  filename: string;
  generated_at: string;
}

function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

export async function buildTargetReport(appId: string): Promise<TextReport | null> {
  const [detail, index] = await Promise.all([getTargetDetail(appId), loadRunIndex()]);
  if (!detail) return null;
  const target = detail.target;
  const runs = index.runs.filter((run) => run.app === appId);
  const now = new Date();
  const generated = now.toISOString();

  const count = (state: string): number => runs.filter((run) => run.state === state).length;
  const judged = runs.filter((run) => run.judge !== null);
  const judgeRate = judged.length ? judged.filter((run) => run.judge).length / judged.length : null;
  const productFail = runs.filter((run) => run.product_verdict === "fail");
  const harnessBlocked = runs.filter((run) => run.product_verdict === "unknown");
  const lastRun = runs.reduce<RunSummary | null>((latest, run) => (!latest || run.started_at > latest.started_at ? run : latest), null);

  const outcomeRows = [...new Set(runs.map((run) => run.state))].map((state) => [
    label(OUTCOME_LABEL, state),
    String(count(state)),
  ]);

  const scenarios = rollupByScenario(runs);
  const scenarioRows = scenarios.slice(0, 12).map((row) => [
    row.id,
    String(row.runs),
    row.achieved === row.runs ? "全部通过" : `${row.achieved}/${row.runs}`,
    label(OUTCOME_LABEL, row.last.state),
    when(row.last.started_at),
    duration(row.last.duration_ms),
  ]);

  const failByScenario = new Map<string, RunSummary[]>();
  for (const run of productFail) {
    const id = run.scenario_id || run.id;
    failByScenario.set(id, [...(failByScenario.get(id) ?? []), run]);
  }
  const failureRows = [...failByScenario.entries()]
    .map(([id, list]) => {
      const latest = list.reduce((a, b) => (b.started_at > a.started_at ? b : a));
      return [id, String(list.length), when(latest.started_at), clip(latest.goal || latest.feature)] as string[];
    })
    .sort((a, b) => Number(b[1]) - Number(a[1]));

  const feedback = detail.feedback_groups.slice(0, 10).map((group) => [
    label(SEVERITY_LABEL, group.severity),
    label(KIND_LABEL, group.kind),
    group.summary,
    String(group.occurrences),
  ]);

  const lines: string[] = [];
  lines.push(`# 测试报告 · ${target.id}`);
  lines.push("");
  lines.push(`> 生成时间 ${when(generated)} · 数据来自 eval 运行记录，报告按需实时汇总`);
  lines.push("");
  lines.push("## 一、对象概况");
  lines.push("");
  lines.push(table(["项目", "值"], [
    ["平台", label(PLATFORM_LABEL, target.platform)],
    ["地址", target.url ?? target.executable ?? "—"],
    ["配置文件", target.config_file],
    ["登录", target.auth_configured ? "已保存登录态，运行自动复用" : target.has_login ? `账号密码（${target.login_provision}）` : "无需登录"],
    ["最近运行", when(lastRun?.started_at)],
  ]));
  lines.push("");
  lines.push("## 二、结论摘要");
  lines.push("");
  lines.push(table(["指标", "值"], [
    ["累计运行", `${runs.length} 次 · ${scenarios.length} 个场景`],
    // Same denominator as the console's 达成率: blocked runs stay in it, so the number means
    // "of every attempt, how many achieved", not "of the judged ones".
    ["达成", `${count("achieved")} 次（${pct(runs.length ? count("achieved") / runs.length : null)}，含环境阻塞）`],
    ["模型复核通过率", judgeRate === null ? "—" : `${pct(judgeRate)}（${judged.length} 次有复核）`],
    ["产品判定失败（缺陷）", `${productFail.length} 次 · ${failByScenario.size} 个场景`],
    ["环境/工具阻塞（不计缺陷）", `${harnessBlocked.length} 次`],
  ]));
  lines.push("");
  if (outcomeRows.length) {
    lines.push("**终态分布**");
    lines.push("");
    lines.push(table(["终态", "次数"], outcomeRows));
    lines.push("");
  }

  lines.push("## 三、场景覆盖");
  lines.push("");
  lines.push(scenarioRows.length
    ? table(["场景", "运行", "通过", "最近终态", "最近一次", "最近耗时"], scenarioRows)
    : "该对象还没有运行记录。");
  lines.push("");
  if (scenarios.length > scenarioRows.length) {
    lines.push(`> 按场景聚合，共 ${scenarios.length} 个场景，列出最近 ${scenarioRows.length} 个；逐次明细见运行记录页。`);
    lines.push("");
  }

  lines.push("## 四、失败与阻塞");
  lines.push("");
  if (failureRows.length) {
    lines.push(table(["场景", "失败次数", "最近一次", "目标"], failureRows));
    lines.push("");
    lines.push(`> 同一场景多次失败合并为一行，目标取最近一次并截断；工具/环境阻塞单列，不当作产品缺陷。`);
  } else {
    lines.push("没有产品判定失败。");
  }
  lines.push("");

  lines.push("## 五、稳定性");
  lines.push("");
  lines.push(table(["指标", "值"], [
    ["可判定批次", String(detail.stability.batches)],
    ["其中波动批次", String(detail.stability.flaky_batches)],
    ["波动率", detail.stability.flake_rate === null ? "—" : pct(detail.stability.flake_rate)],
    ["有效通过率", detail.stability.effective_pass_rate === null ? "—" : pct(detail.stability.effective_pass_rate)],
    ["隔离场景", String(detail.stability.quarantined)],
  ]));
  lines.push("");

  lines.push("## 六、覆盖资产");
  lines.push("");
  lines.push(table(["资产", "数量"], [
    ["实验", String(detail.experiment_ids.length)],
    ["自主发现", String(detail.discovery_ids.length)],
    ["功能覆盖树", String(detail.trees.length)],
    ["待处理需求", String(detail.feedback_groups.length)],
  ]));
  lines.push("");

  if (feedback.length) {
    lines.push("## 七、需求与体验问题");
    lines.push("");
    lines.push(table(["级别", "类型", "问题", "出现次数"], feedback));
    lines.push("");
  }

  lines.push("## 复现方式");
  lines.push("");
  lines.push("```bash");
  lines.push(`npm run eval -- fulltest --app ${target.id}`);
  lines.push("# 单个场景：npm run eval -- run --scenario <scene-id> --app " + target.id);
  lines.push("```");
  lines.push("");

  return {
    markdown: lines.join("\n"),
    filename: `test-report-${target.id}-${stamp(now)}.md`,
    generated_at: generated,
  };
}

export async function buildRunReport(runId: string): Promise<TextReport | null> {
  const detail = await getRunDetail(runId);
  if (!detail) return null;
  const { summary, raw, files } = detail;
  const now = new Date();
  const judge = (raw.judge ?? null) as { achieved?: boolean; model_id?: string; reasons?: string[]; evidence?: string[] } | null;
  const expects = Array.isArray(raw.expect) ? (raw.expect as Array<{ ok?: boolean; type?: string; detail?: string }>) : [];
  const feedback = Array.isArray(raw.feedback) ? (raw.feedback as Array<Record<string, unknown>>) : [];

  const lines: string[] = [];
  // `id` is a full eval-relative path (unique deep-link key); the heading should name the run,
  // not reprint a 100-character directory tree. The full path stays in 执行信息.
  lines.push(`# 运行报告 · ${summary.short_id || summary.id}`);
  lines.push("");
  lines.push(`> 生成时间 ${when(now.toISOString())} · 来源 ${summary.source}`);
  lines.push("");
  lines.push("## 结论");
  lines.push("");
  lines.push(table(["项目", "值"], [
    ["终态", label(OUTCOME_LABEL, summary.state)],
    ["产品判定", label(VERDICT_LABEL, summary.product_verdict)],
    ["模型复核", summary.judge === null ? "未启用" : summary.judge ? "通过" : "未通过"],
    ["工具状态", label(HARNESS_LABEL, summary.harness_status)],
    ["归因", summary.product_verdict === "fail" ? "产品缺陷" : summary.product_verdict === "pass" ? "无缺陷" : "环境/工具侧，不计产品缺陷"],
  ]));
  lines.push("");
  lines.push("## 执行信息");
  lines.push("");
  lines.push(table(["项目", "值"], [
    ["测试对象", `${summary.app}（${label(PLATFORM_LABEL, summary.platform)}）`],
    ["场景", summary.scenario_id || "—"],
    ["目标", summary.goal || "—"],
    ["开始时间", when(summary.started_at)],
    ["耗时", `${duration(summary.duration_ms)}（环境 ${duration(summary.env_ms)} / agent ${duration(summary.agent_ms)}）`],
    ["工具调用", `${summary.tools_called} 次${summary.tool_errors ? `，${summary.tool_errors} 次报错` : ""}`],
    ["步数", String(summary.steps)],
    ["seed", summary.seed === null ? "—" : String(summary.seed)],
    ["运行目录", summary.dir],
  ]));
  lines.push("");

  if (summary.tool_duration_ms?.n) {
    lines.push("## 工具耗时");
    lines.push("");
    lines.push(table(
      ["工具", "次数", "总耗时", "中位", "p95"],
      summary.tool_duration_ms.by_tool.map((item) => [item.tool, String(item.calls), duration(item.total_ms), duration(item.p50_ms), duration(item.p95_ms)]),
    ));
    lines.push("");
  }

  if (expects.length) {
    lines.push("## 断言");
    lines.push("");
    lines.push(table(
      ["结果", "类型", "说明"],
      expects.map((item) => [item.ok ? "通过" : "失败", item.type ?? "—", item.detail ?? ""]),
    ));
    lines.push("");
  }

  if (judge) {
    lines.push("## 复核理由");
    lines.push("");
    lines.push(judge.achieved ? "判定达成。" : "判定未达成。");
    lines.push("");
    for (const reason of judge.reasons ?? []) lines.push(`- ${reason}`);
    if ((judge.evidence ?? []).length) {
      lines.push("");
      lines.push(`证据 ${judge.evidence?.length ?? 0} 条：`);
      lines.push("");
      for (const item of judge.evidence ?? []) lines.push(`- ${item}`);
    }
    lines.push("");
  }

  if (feedback.length) {
    lines.push("## 本次记录的需求");
    lines.push("");
    lines.push(table(
      ["级别", "类型", "问题", "期望"],
      feedback.map((item) => [
        label(SEVERITY_LABEL, String(item.severity ?? "")),
        label(KIND_LABEL, String(item.kind ?? "")),
        String(item.summary ?? ""),
        String(item.suggestion ?? ""),
      ]),
    ));
    lines.push("");
  }

  if (files.length) {
    lines.push("## 附件");
    lines.push("");
    lines.push(table(["文件", "大小"], files.slice(0, 20).map((file) => [file.name, `${(file.size / 1024).toFixed(1)} KB`])));
    lines.push("");
  }

  return {
    markdown: lines.join("\n"),
    filename: `run-report-${summary.id.replace(/[^\w.-]+/g, "-").slice(0, 80)}-${stamp(now)}.md`,
    generated_at: now.toISOString(),
  };
}

/** CSV for the runs table, honouring the same filters as `/api/runs`. Excel-friendly BOM. */
export function runsToCsv(runs: RunSummary[]): string {
  const header = ["运行ID", "开始时间", "测试对象", "场景", "来源", "模型", "终态", "归因", "模型复核", "产品判定", "工具状态", "耗时ms", "工具次数", "工具报错", "token", "目标", "目录"];
  const rows = runs.map((run) => [
    run.run_id || run.short_id || run.id,
    run.started_at,
    run.app,
    run.scenario_id,
    run.source,
    run.model_profile ?? "",
    label(OUTCOME_LABEL, run.state),
    label(ATTRIBUTION_LABEL, run.attribution),
    run.judge === null ? "" : run.judge ? "通过" : "未通过",
    label(VERDICT_LABEL, run.product_verdict),
    label(HARNESS_LABEL, run.harness_status),
    String(run.duration_ms),
    String(run.tools_called),
    String(run.tool_errors),
    run.tokens_total ? String(run.tokens_total.total_tokens) : "",
    run.goal,
    run.dir,
  ]);
  const escape = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return `\uFEFF${[header, ...rows].map((row) => row.map(escape).join(",")).join("\r\n")}\r\n`;
}

/* ---------------- batch / Phase 1 report ---------------- */

interface BatchRunRow {
  run_id: string;
  scenario_id: string;
  arm: string;
  action_mode: string;
  outcome: string;
  duration_ms: number;
  tools: number;
  drops: number;
  attempts: number;
  stale_ref: number;
  trace_incomplete: boolean;
  orders: number;
  judge?: boolean;
}

interface BatchArmStats {
  scenario_id: string;
  arm: string;
  action_mode: string;
  n: number;
  achieved: number;
  p50: number;
  p95: number;
  tools_p50: number;
  drops_total: number;
  runs_with_drops: number;
  stale_ref: number;
  trace_incomplete: number;
  orders_total: number;
}

function percentile(values: number[], ratio: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(ratio * sorted.length) - 1;
  return Math.round(sorted[Math.max(0, Math.min(sorted.length - 1, rank))]!);
}

/** Batch reports read raw run.json: pacing, input drops and trace metrics are not in the console index. */
async function readBatchRuns(dir: string): Promise<BatchRunRow[]> {
  const rows: BatchRunRow[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const run = JSON.parse(await readFile(path.join(dir, entry.name, "run.json"), "utf8")) as {
        run_id: string;
        scenario?: { id?: string };
        outcome: string;
        duration_ms?: number;
        tools_called?: number;
        input_drops?: number;
        orders_total?: number | null;
        action_mode?: string;
        pacing?: { name?: string };
        signal?: { attempts_seen?: number } | null;
        judge?: { achieved?: boolean } | null;
        metrics?: { stale_ref?: number; trace_incomplete?: boolean };
      };
      rows.push({
        run_id: run.run_id,
        scenario_id: run.scenario?.id ?? "-",
        arm: run.pacing?.name ?? "unknown",
        action_mode: run.action_mode ?? "physical",
        outcome: run.outcome,
        duration_ms: run.duration_ms ?? 0,
        tools: run.tools_called ?? 0,
        drops: run.input_drops ?? 0,
        attempts: run.signal?.attempts_seen ?? 0,
        stale_ref: run.metrics?.stale_ref ?? 0,
        trace_incomplete: run.metrics?.trace_incomplete ?? false,
        orders: run.orders_total ?? 0,
        judge: run.judge ? run.judge.achieved === true : undefined,
      });
    } catch {
      // Not a finished run.
    }
  }
  return rows;
}

function summarizeBatch(rows: BatchRunRow[]): BatchArmStats[] {
  // A "|"-joined key corrupts the row when a scenario or arm name contains a pipe, so keep the
  // three dimensions structured until the group is rendered.
  const groups = new Map<string, { scenario_id: string; action_mode: string; arm: string; rows: BatchRunRow[] }>();
  for (const row of rows) {
    const key = JSON.stringify([row.scenario_id, row.action_mode, row.arm]);
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { scenario_id: row.scenario_id, action_mode: row.action_mode, arm: row.arm, rows: [row] });
  }
  return [...groups.values()].map(({ scenario_id, action_mode, arm, rows: group }) => {
    const durations = group.map((row) => row.duration_ms);
    const tools = group.map((row) => row.tools);
    return {
      scenario_id,
      arm,
      action_mode,
      n: group.length,
      achieved: group.filter((row) => row.outcome === "achieved").length,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      tools_p50: percentile(tools, 0.5),
      drops_total: group.reduce((sum, row) => sum + row.drops, 0),
      runs_with_drops: group.filter((row) => row.drops > 0).length,
      stale_ref: group.reduce((sum, row) => sum + row.stale_ref, 0),
      trace_incomplete: group.filter((row) => row.trace_incomplete).length,
      orders_total: group.reduce((sum, row) => sum + row.orders, 0),
    };
  });
}

export interface BatchReportOptions {
  dirs: string[];
  outFile: string;
  /** Optional scenario filter, so one report can cover only the functional batch. */
  scenarios?: string[];
  /** Skip runs that predate pacing (arm=unknown); useful for a same-version cleanup. */
  requirePacing?: boolean;
}

/** Phase 1 batch report: per-directory, per-arm p50/p95 plus the defect signals the tree records. */
export async function writeBatchReport(options: BatchReportOptions): Promise<string> {
  const lines: string[] = ["# Phase 1 dev report", "", `生成时间：${new Date().toISOString()}`, ""];
  const allFindings: Finding[] = [];

  for (const dir of options.dirs) {
    const allRows = await readBatchRuns(dir);
    const rows = allRows.filter(
      (row) =>
        (!options.scenarios?.length || options.scenarios.includes(row.scenario_id)) &&
        (!options.requirePacing || row.arm !== "unknown"),
    );
    if (!rows.length) continue;
    const stats = summarizeBatch(rows);
    lines.push(`## ${dir}`, "", `共 ${rows.length} runs`, "");
    lines.push(table(
      ["场景", "动作", "节奏", "n", "achieved", "p50", "p95", "tools p50", "丢字(runs)", "stale_ref", "trace_incomplete"],
      stats.map((stat) => [
        stat.scenario_id,
        stat.action_mode,
        stat.arm,
        String(stat.n),
        String(stat.achieved),
        `${(stat.p50 / 1000).toFixed(1)}s`,
        `${(stat.p95 / 1000).toFixed(1)}s`,
        String(stat.tools_p50),
        `${stat.drops_total} (${stat.runs_with_drops})`,
        String(stat.stale_ref),
        String(stat.trace_incomplete),
      ]),
    ));
    lines.push("");
    const parseFailures = rows.filter((row) => row.outcome !== "achieved");
    lines.push(`- 非 achieved：${parseFailures.length ? parseFailures.map((row) => `${row.run_id}(${row.outcome})`).join("、") : "0"}`);
    lines.push(`- 重复提交：${rows.filter((row) => row.attempts > 1).length} runs（signal.attempts_seen > 1）`);
    const judged = rows.filter((row) => row.judge !== undefined);
    lines.push(`- 模型判定（goal_judge）：${judged.length} runs（achieved ${judged.filter((row) => row.judge).length}）`);
    lines.push("");

    try {
      const parsed = JSON.parse(await readFile(path.join(dir, "findings.json"), "utf8")) as { findings: Finding[] };
      allFindings.push(...(parsed.findings ?? []));
    } catch {
      // A batch without findings is fine.
    }
  }

  if (allFindings.length) {
    lines.push("## Findings", "");
    lines.push(table(
      ["finding", "标题", "状态", "verifier", "命中 runs", "臂"],
      allFindings.map((finding) => [
        finding.finding_id,
        finding.title,
        finding.status,
        finding.verification?.verdict ?? "—",
        String(finding.seen_runs),
        finding.seen_arms.join(", "),
      ]),
    ));
    lines.push("");
  }

  lines.push("## 偏差与限制", "", "- `goal_judge` 仅在场景声明 `oracle: goal_judge|both` 时生效；其余场景结论来自 hard expect + signal，模型不参与判定。", "- `fixed` 不会由确认结果凭空生成：verifier 只确认缺陷是否存在，并据此推进状态（确认存在且原为 fixed → regressed；未复现且非 fixed → not_seen）。", "- 现有 trace 尚未记录元素数/字节数，`trace_incomplete` 只覆盖 observe/action/receipt/signal/outcome 五类事件缺失。", "- `stale_ref` / `tool_errors` 属于采集侧噪声（元素引用过期后重新读取），不计入功能缺陷。", "- 2026-11-26 之前生成的 run 没有 `metrics` 字段，stale_ref / trace_incomplete 一律显示 0，不代表当时未发生。");

  await mkdir(path.dirname(options.outFile), { recursive: true });
  const markdown = lines.join("\n") + "\n";
  await writeFile(options.outFile, markdown);
  return markdown;
}
