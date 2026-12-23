import {
  behaviorLayout,
  BH_NODE_W,
  BH_NODE_H,
  BH_COL_W,
  BH_PAD_X,
  BH_TEXT_W,
  BH_TITLE_FS,
  BH_CODE_FS,
} from "./behavior-flow.js?v=7";
import { clipText } from "./text-fit.js?v=7";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/**
 * Canonical terminal states (server-derived from the three-way verdict). The legacy `outcome`
 * field is not used for display: it prints a product failure the agent admitted as "放弃",
 * which contradicts the product verdict on the same run.
 */
const OUTCOMES = {
  achieved: ["通过", "pass"],
  false_success: ["假成功", "fail"],
  not_achieved: ["未达成", "fail"],
  blocked: ["环境阻塞", "warn"],
  unknown: ["无法判定", "muted"],
  error: ["错误", "fail"],
  /** Legacy `outcome` value, still present in coverage snapshots written before the state split. */
  abandoned: ["放弃", "warn"],
};

/** Filter values offered for the run list; `abandoned` is display-only and never queried. */
const RUN_STATE_OPTIONS = ["achieved", "false_success", "not_achieved", "blocked", "unknown", "error"];

const STATE = {
  route: { name: "overview", id: "" },
  /** Job id whose login prompt was already shown, so polling does not reopen it every 3s. */
  loginPromptedId: null,
  /** Headless runs get a one-shot explanation instead of a resume button. */
  loginHintedId: null,
  /** Job whose login prompt WE opened, so it can be closed when the login resolves itself. */
  loginModalId: null,
  overview: null,
  runs: null,
  runFilters: { source: "", state: "", attribution: "", model: "", q: "", range: "", limit: 100 },
  runSort: { key: "time", dir: "desc" },
  selectedRun: "",
  runDetail: null,
  experiments: null,
  selectedExperiment: "",
  experimentDetail: null,
  discoveries: null,
  selectedDiscovery: "",
  discoveryDetail: null,
  coverage: null,
  coverageSnapshot: null,
  expandedCoverageNode: "",
  behavior: null,
  behaviorRun: "",
  behaviorDetailId: "",
  behaviorZoom: 0.7,
  scenarios: null,
  /** `/api/models` cache: profile name → model id, only changes when model.yaml does. */
  models: null,
  scenarioFilters: { q: "", kind: "", scope: "all", variants: false },
  feedbackPool: null,
  feedbackFilters: { kind: "", app: "", status: "", q: "" },
  stability: null,
  stabilityDays: 14,
  findings: [],
  jobs: [],
  runningSeen: new Set(),
  booted: false,
  /** Global test-target filter injected into every /api request. */
  app: "",
  targets: null,
  targetDetail: null,
  editingTargetId: "",
  /** /api/settings payload: gateway, model profiles and cost limits. */
  settings: null,
  /** Unit price of the active model profile; `configured: false` means cost is never estimated. */
  pricing: null,
};

const ICONS = {
  overview: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M3 10l7-7 7 7M5 9v8h10V9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  runs: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M4 3h12v14H4zM7 7h6M7 10h6M7 13h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  stability: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M2.5 12.5h3l2-6 3 9 2.5-6h4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  experiments: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M8 3h4M9 3v5l-4 7a1.6 1.6 0 0 0 1.4 2.4h7.2A1.6 1.6 0 0 0 15 15l-4-7V3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  discover: '<svg viewBox="0 0 20 20" width="16" height="16"><circle cx="9" cy="9" r="5.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M13 13l4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  scenarios: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M6 3h8a1 1 0 0 1 1 1v13l-5-3-5 3V4a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  feedback: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M10 3a5 5 0 0 1 2.7 9.2c-.4.3-.7.8-.7 1.3v.5H8v-.5c0-.5-.3-1-.7-1.3A5 5 0 0 1 10 3z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8.4 16.2h3.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  trees: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M10 4v4M10 12v4M5 8h10M5 8v2M15 8v2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="5" cy="13" r="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="15" cy="13" r="1.6" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  targets: '<svg viewBox="0 0 20 20" width="16" height="16"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="10" cy="10" r="3.4" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="10" cy="10" r="1.1" fill="currentColor"/></svg>',
  judge: '<svg viewBox="0 0 20 20" width="16" height="16"><path d="M10 3.2l5.2 2v4.4c0 3-2.1 5.2-5.2 6.4-3.1-1.2-5.2-3.4-5.2-6.4V5.2l5.2-2z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.6 9.9l1.6 1.6 3-3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  settings: '<svg viewBox="0 0 20 20" width="16" height="16"><circle cx="10" cy="10" r="2.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 3.2v2M10 14.8v2M3.2 10h2M14.8 10h2M5.2 5.2l1.4 1.4M13.4 13.4l1.4 1.4M14.8 5.2l-1.4 1.4M6.6 13.4l-1.4 1.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

const NAV = [
  { group: "监控", items: [
    { id: "overview", label: "总览", icon: "overview", hash: "#/" },
    { id: "targets", label: "测试对象", icon: "targets", hash: "#/targets", count: () => STATE.overview?.targets },
    { id: "runs", label: "运行记录", icon: "runs", hash: "#/runs", count: () => STATE.overview?.runs },
    { id: "stability", label: "稳定性", icon: "stability", hash: "#/stability", count: () => STATE.stability?.quarantined?.length || null },
    { id: "judge", label: "判定质量", icon: "judge", hash: "#/judge" },
    { id: "experiments", label: "实验结论", icon: "experiments", hash: "#/experiments", count: () => STATE.overview?.experiments },
  ] },
  { group: "资产", items: [
    { id: "discover", label: "自主发现", icon: "discover", hash: "#/discover", count: () => STATE.overview?.discoveries },
    { id: "scenarios", label: "场景库", icon: "scenarios", hash: "#/scenarios", count: () => STATE.overview?.scenarios },
    { id: "trees", label: "发现确认", icon: "trees", hash: "#/trees" },
    { id: "feedback", label: "需求池", icon: "feedback", hash: "#/feedback", count: () => STATE.overview?.feedback },
  ] },
  { group: "系统", items: [
    { id: "settings", label: "设置", icon: "settings", hash: "#/settings" },
  ] },
];

const TITLES = {
  targets: ["监控", "测试对象", "被测对象清单，可直接发起测试"],
  overview: ["监控", "测试总览", "运行质量、实验结论与自主发现覆盖率"],
  runs: ["监控", "运行记录", "每次执行的终态、判定与轨迹"],
  stability: ["监控", "稳定性", "波动率、趋势与隔离名单"],
  judge: ["监控", "判定质量", "判定器的校准（κ）、自我复核占比与一致率"],
  experiments: ["监控", "实验结论", "产品 A/B 与工具层（harness）消融分开看"],
  discover: ["资产", "自主发现", "自动识别的界面、生成任务与覆盖情况"],
  scenarios: ["资产", "场景库", "可执行的测试场景，运行时选择测试对象"],
  feedback: ["资产", "需求池", "运行中记录的体验问题与缺失功能"],
  trees: ["资产", "发现确认", "由失败节点推导的缺陷，重跑确认并跟踪修复"],
  settings: ["系统", "设置", "网关、模型档案与成本上限；保存即写入配置文件"],
};

/* ---------------- utils ---------------- */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
function fmtDur(ms) {
  if (!ms && ms !== 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds ? ` ${seconds}s` : ""}`;
}
function fmtTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return esc(iso);
  return date.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function fmtPct(value, digits = 1) {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}
function fmtBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
function fmtTokens(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}
function fmtCost(usd) {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—";
  if (usd > 0 && usd < 0.01) return `<$0.01`;
  return `$${usd.toFixed(2)}`;
}
/** True unless we know the active model's unit price is still 0/0 (then cost is always $0). */
function priceKnown() {
  return STATE.pricing?.configured !== false;
}
function fmtCostOrUnset(usd) {
  return priceKnown() ? fmtCost(usd) : "未配置单价";
}
/** One compact token figure: total with the input/output split in the title. */
function tokenCell(usage) {
  if (!usage || !usage.total_tokens && !usage.input) return '<span class="muted">—</span>';
  return `<span title="输入 ${fmtTokens(usage.input)} · 输出 ${fmtTokens(usage.output)} · 缓存读 ${fmtTokens(usage.cache_read)}">${fmtTokens(usage.total_tokens)}</span>`;
}
/** Oracle codes are machine keys; explain what produced the verdict. */
const ORACLE_HELP = {
  goal_judge: "目标复核：judge 模型按目标语义判定",
  hard_assert: "硬断言：按预设条件逐条校验",
  api_contract: "API 契约：直接调用接口校验响应",
  visual: "视觉回归：与基线对比",
};
/** What each terminal state actually claims — hover, don't guess. */
const OUTCOME_HELP = {
  achieved: "产品判定通过：硬断言或复核确认目标达成",
  false_success: "agent 自称成功，但判定认为没做成 —— 假成功",
  not_achieved: "harness 跑完了，产品判定目标未达成",
  blocked: "环境/工具阻断，这次没有形成产品结论",
  unknown: "证据不足，无法判定产品是否做成",
  error: "harness 出错，这次没有形成产品结论",
};
function outcomePill(state) {
  const [label, tone] = OUTCOMES[state] ?? [state || "未知", "muted"];
  return `<span class="pill ${tone}" title="${esc(OUTCOME_HELP[state] ?? state ?? "未知")}"><i class="dot"></i>${esc(label)}</span>`;
}
/**
 * `outcome` is what happened; `judge` is the independent goal check. Saying just "judge 通过"
 * next to a "通过" outcome reads like a duplicate — spell out that this is a separate verdict.
 */
function judgePill(judge) {
  if (judge === null || judge === undefined) return '<span class="pill muted" title="这次运行没有记录 judge 结果：纯硬断言场景不会调用 judge，不等于产品判定失败">未判定</span>';
  return judge
    ? '<span class="pill pass" title="模型复核：目标确实达成">复核通过</span>'
    : '<span class="pill fail" title="模型复核：目标未达成">复核未过</span>';
}
/** Source buckets come from the runner as machine keys; show a readable batch name. */
const SOURCE_LABEL = {
  runs: "手动运行", case: "场景测试", fulltest: "全量测试", discover: "自主发现",
  repro: "复现", verify: "重跑确认", experiment: "变体实验", experiments: "变体实验",
  ablation: "消融实验", matrix: "兼容矩阵", feedback: "需求汇总", ab: "变体实验",
  smoke: "冒烟测试", web: "网站评测",
};
/** Sidebar order for the source groups; unknown buckets fall to the end. */
const SOURCE_BUCKET_ORDER = ["runs", "case", "fulltest", "ab", "experiments", "discover", "web", "smoke", "repro", "verify", "matrix", "feedback"];
/**
 * Experiment sources nest like `experiments/<exp>/runs/<phase>/runs/<persona>/<arm>/r3`.
 * Only the structural `runs` hops are noise; the rest (phase / persona / arm / repeat) is
 * what tells two batches apart, so it stays.
 */
function sourceParts(source) {
  const parts = String(source ?? "").split("/").filter(Boolean);
  const bucket = parts[0] ?? "";
  if (!SOURCE_LABEL[bucket]) {
    return { bucket, known: false, groupKey: bucket, groupLabel: bucket, rest: [], optionRest: [] };
  }
  const rest = parts.slice(1).filter((part) => part !== "runs");
  // One bucket nests a level deeper than the others, so lift the experiment id into the
  // group header — otherwise every option repeats the same 20-char prefix.
  const deep = bucket === "experiments" && rest.length > 1;
  return {
    bucket,
    known: true,
    groupKey: deep ? `${bucket}/${rest[0]}` : bucket,
    groupLabel: deep ? `${SOURCE_LABEL[bucket]} · ${rest[0]}` : SOURCE_LABEL[bucket],
    rest,
    optionRest: deep ? rest.slice(1) : rest,
  };
}
function sourceLabel(source) {
  const key = String(source ?? "");
  if (SOURCE_LABEL[key]) return SOURCE_LABEL[key];
  const { known, bucket, rest } = sourceParts(key);
  if (!known) return key;
  // `discover/web-xxx`, `ab/pacing-v5` → readable bucket + the part that identifies this batch.
  return rest.length ? `${SOURCE_LABEL[bucket]} · ${rest.join(" / ")}` : SOURCE_LABEL[bucket];
}
/** Label for entries nested under a group header (the header already names the shared prefix). */
function sourceShort(source) {
  const { optionRest } = sourceParts(source);
  return optionRest.length ? optionRest.join(" / ") : "全部";
}
/**
 * 60 distinct sources collapse into a handful of groups; a flat list of 95-char paths is
 * unusable in a dropdown, so group them and show only the segments that differ.
 */
function sourceOptionGroups(sources, current) {
  const groups = new Map();
  for (const source of sources) {
    const { groupKey, groupLabel } = sourceParts(source);
    if (!groups.has(groupKey)) groups.set(groupKey, { label: groupLabel, items: [] });
    groups.get(groupKey).items.push(source);
  }
  const rank = (groupKey) => {
    const i = SOURCE_BUCKET_ORDER.indexOf(groupKey.split("/")[0]);
    return i === -1 ? SOURCE_BUCKET_ORDER.length : i;
  };
  const options = [...groups.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || b[1].items.length - a[1].items.length || a[0].localeCompare(b[0]))
    .map(([, group]) => {
      const items = group.items.map((source) => {
        const text = group.items.length > 1 ? sourceShort(source) : sourceLabel(source);
        return `<option value="${esc(source)}" title="${esc(source)}" ${source === current ? "selected" : ""}>${esc(text)}</option>`;
      }).join("");
      return `<optgroup label="${esc(group.label)}（${group.items.length}）">${items}</optgroup>`;
    }).join("");
  // A saved/source-filtered URL can point at a batch that no longer exists (or is outside the
  // current app filter). Without an explicit option the select looks unset while the table stays
  // filtered, which reads like a bug; show the stale value so it can be cleared knowingly.
  const stale = current && !sources.includes(current)
    ? `<optgroup label="当前筛选（无匹配运行）"><option value="${esc(current)}" selected title="${esc(current)}">${esc(sourceLabel(current))} · 待清除</option></optgroup>`
    : "";
  return stale + options;
}
const METRIC_LABEL = {
  not_achieved_rate: "未达成率",
  abandon_max_steps_rate: "触顶步数占比",
  duplicate_submits: "重复提交",
  achieved_rate: "达成率",
  drop_runs: "丢字次数",
  false_success_rate: "假成功率",
  duration_ms: "耗时",
};
const TIER_LABEL = { pilot: "试点", full: "正式", smoke: "冒烟", fixcheck: "修复验证" };

/** Experiment configs are YAML written by engineers; spell metric codes out in the UI. */
function localizeCodes(text) {
  return String(text ?? "")
    .replace(/\b[a-z][a-z0-9_]+\b/g, (token) => METRIC_LABEL[token] ?? GUARDRAIL_LABEL[token] ?? token)
    // "不提高 not_achieved_rate" → "不提高 未达成率" leaves a stray space between two CJK runs.
    .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, "$1$2");
}
function metricLabel(value) {
  const key = String(value ?? "");
  return METRIC_LABEL[key] ?? (key || "—");
}

function decisionPill(label) {
  const map = {
    signal: ["pass", "有信号"],
    no_signal: ["muted", "无信号"],
    inconclusive: ["warn", "不确定"],
    // Ablation verdicts (src/ablation) use a different vocabulary from experiment decisions.
    clear: ["pass", "明确"],
    tendency: ["warn", "倾向"],
    negative: ["fail", "反向"],
    // Compatibility matrix (src/matrix) — diagnostic, not a ship decision.
    consistent: ["pass", "各单元一致"],
    divergent: ["warn", "存在差异"],
    no_data: ["muted", "无可比数据"],
  };
  const [tone, text] = map[label] ?? ["muted", label || "—"];
  return `<span class="pill ${tone}">${esc(text)}</span>`;
}
// experiment/decision.ts emits stable machine codes; translate them so the detail page
// answers "why this label" without making the user read report.md or source code.
const DECISION_REASON = {
  hypothesis_form_incomplete: "假设要素不完整（方向 / 主指标 / 画像场景未注册齐全）",
  sensitivity_direction_mismatch: "敏感性检查不通过：只看有效产出与全量执行的点估计方向相反，结论不稳",
  two_sided_ci_includes_zero: "双侧检验置信区间跨 0，差异不显著",
  point_estimate_not_favoring_winner: "点估计未朝向假设中的胜出臂，方向不符",
  ci_includes_zero_or_wrong_direction: "置信区间跨 0 或方向不利，未排除无差异",
};
function reasonText(reason) {
  if (DECISION_REASON[reason]) return DECISION_REASON[reason];
  if (reason.startsWith("guardrail_harm:")) return `伤害护栏未过：${reason.slice("guardrail_harm:".length)}`;
  if (reason.startsWith("guardrail_sufficiency:")) return `充分性护栏未过：${reason.slice("guardrail_sufficiency:".length)}`;
  return reason;
}
const TRACE_LABEL = {
  hypothesis_form: "假设格式", harm_guardrails: "伤害护栏", sufficiency: "充分性护栏",
  sensitivity: "敏感性检查", two_sided: "双侧判定", pilot_signal: "试点信号",
};
const TRACE_VALUE = { pass: "通过", fail: "未通过", aligned: "方向一致", mismatch: "方向不一致", signal: "有信号", no_signal: "无信号" };
// Guardrail ids come straight from the experiment config; the detail page should not make the
// reader decode snake_case.
const DECISION_TEXT = { signal: "有信号", no_signal: "无信号", inconclusive: "不确定", clear: "明确", tendency: "倾向", negative: "反向", consistent: "各单元一致", divergent: "存在差异", no_data: "无可比数据" };
const DIRECTION_LABEL = { A_better: "期望 A 更好（主指标更低）", B_better: "期望 B 更好（主指标更低）", two_sided: "双侧检验，只查差异" };
const COMPARATOR_LABEL = { gte: "≥", lte: "≤", gt: ">", lt: "<", eq: "=" };
const GUARDRAIL_LABEL = {
  valid_yield_on_design: "有效样本达成率",
  complete_pair_rate: "完整配对比率",
  incomplete_pair_rate: "残缺配对比率",
  both_error_rate: "双方同时出错率",
  repeated_submit_rate_increase: "重复提交率增幅",
  false_success_rate_increase: "假成功率增幅",
  crash_rate: "崩溃率",
  hard_violation_count: "硬性违规次数",
  abandon_timeout_diff: "放弃/超时占比差",
};
function traceText(step) {
  const split = step.lastIndexOf(": ");
  if (split < 0) return [step, ""];
  const key = step.slice(0, split);
  const value = step.slice(split + 2);
  const tone = /pass|aligned|signal$/.test(value) ? "pass" : /fail|mismatch|no_signal/.test(value) ? "fail" : "";
  return [`${TRACE_LABEL[key] ?? key}：${TRACE_VALUE[value] ?? value}`, tone];
}
/**
 * One bar per row. The bar length already encodes the share, so the percentage is printed only
 * where the total is a real denominator (`showShare`, i.e. the outcome mix). The batch chart's
 * "total" is the largest batch, and a 100% there read as "this batch fully passed" — it did not.
 */
function bar(label, value, total, tone = "", title = "", showShare = false) {
  const width = total ? Math.max(2, Math.round((value / total) * 100)) : 0;
  const share = showShare && total ? `${((value / total) * 100).toFixed(value / total < 0.01 ? 1 : 0)}%` : "";
  // Long batch names are normal here; clamp them and keep the full text in the tooltip.
  return `<div class="bar-row" title="${esc(title || `${label}：${value} / ${total}${share ? `（${share}）` : ""}`)}"><span class="muted bar-label">${esc(label)}</span><span class="bar-track"><i class="bar-fill ${tone}" style="width:${width}%"></i></span><span class="bar-value">${value}${share ? `<span class="bar-share">${share}</span>` : ""}</span></div>`;
}
function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast${isError ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 3200);
}

/** Minimal Markdown for generated reports: headings, tables, lists, quotes, code, bold. */
function mdInline(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function mdCells(row) {
  // Cell text is escaped as `\|` by the report builder; hide pipes before splitting.
  const guarded = row.replace(/\\\|/g, "\u0000");
  return guarded.split("|").slice(1, -1).map((item) => item.trim().replace(/\u0000/g, "|"));
}

function renderMarkdown(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const out = [];
  let section = 0;
  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? "";
    if (!line.trim()) { i += 1; continue; }
    if (line.startsWith("```")) {
      const code = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").startsWith("```")) { code.push(lines[i] ?? ""); i += 1; }
      i += 1;
      out.push(`<pre class="md-code">${esc(code.join("\n"))}</pre>`);
      continue;
    }
    if (line.startsWith("|")) {
      const rows = [];
      while (i < lines.length && (lines[i] ?? "").startsWith("|")) { rows.push(lines[i] ?? ""); i += 1; }
      const head = mdCells(rows[0] ?? "");
      const body = rows.slice(2).map(mdCells);
      out.push(`<table class="md-table"><thead><tr>${head.map((item) => `<th>${mdInline(item)}</th>`).join("")}</tr></thead><tbody>${body.map((row) => `<tr>${row.map((item) => `<td>${mdInline(item)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      // Level-2 headings are the report's sections; the TOC jumps to these anchors.
      const anchor = level === 2 ? ` id="sec-${section++}"` : "";
      out.push(`<h${level}${anchor}>${mdInline(heading[2] ?? "")}</h${level}>`);
      i += 1;
      continue;
    }
    if (line.startsWith("> ")) {
      out.push(`<blockquote>${mdInline(line.slice(2))}</blockquote>`);
      i += 1;
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i] ?? "")) {
        items.push(`<li>${mdInline((lines[i] ?? "").replace(/^[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    out.push(`<p>${mdInline(line)}</p>`);
    i += 1;
  }
  return out.join("");
}

/** The report currently on screen, kept so the export button saves exactly what is displayed. */
let CURRENT_REPORT = null;

/** Save text as a local file without a server round-trip, so export works even if the report route changes. */
function saveTextFile(filename, text, type = "text/markdown;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoke a beat later; Safari aborts the download if the blob is released immediately.
  setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

function exportCurrentReport() {
  if (!CURRENT_REPORT) return;
  saveTextFile(CURRENT_REPORT.filename, CURRENT_REPORT.markdown);
  toast(`已导出 ${CURRENT_REPORT.filename}`);
}

async function openReport(kind, id) {
  const modal = $("#modal");
  if (!modal) return;
  modal.classList.remove("hidden");
  modal.innerHTML = `<div class="modal-card report-card">
    <div class="modal-head"><strong>测试报告</strong>
      <span class="row" style="gap:8px"><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></span></div>
    <div class="modal-body"><div class="skeleton">正在汇总运行记录…</div></div>
  </div>`;
  const base = `/api/reports/${kind}/${encodeURIComponent(id)}`;
  const report = await api(base).catch(() => null);
  if (!report) {
    CURRENT_REPORT = null;
    modal.querySelector(".modal-body").innerHTML = '<div class="empty">没有生成报告所需的数据。</div>';
    return;
  }
  CURRENT_REPORT = report;
  const filename = report.filename;
  const titleLine = /^#\s+(.+)$/m.exec(report.markdown)?.[1] ?? "测试报告";
  // Reports run 90+ lines; the TOC turns scrolling into one click.
  const sections = [...report.markdown.matchAll(/^##\s+(.+)$/gm)].map((match) => (match[1] ?? "").trim());
  const toc = sections.length > 1
    ? `<nav class="report-toc">${sections.map((title, index) => `<button class="toc-item" data-action="report-jump" data-target="sec-${index}" title="${esc(title)}">${esc(title)}</button>`).join("")}</nav>`
    : "";
  modal.innerHTML = `<div class="modal-card report-card">
    <div class="report-sticky">
      <div class="modal-head"><strong>${esc(titleLine)}</strong>
        <span class="row" style="gap:8px">
          <button class="btn sm ghost" data-action="copy" data-text="${esc(report.markdown)}">复制</button>
          <button class="icon-btn" data-action="close-modal" aria-label="关闭">×</button>
        </span></div>
      ${toc}
    </div>
    <div class="modal-body report-md">${renderMarkdown(report.markdown)}</div>
    <div class="modal-foot"><span class="muted small">导出文件名 <span class="mono">${esc(filename)}</span></span>
      <button class="btn sm" data-action="export-report" title="保存为 Markdown 文件到本地">导出到本地</button></div>
  </div>`;
}

async function api(path, options) {
  // One selector in the top bar scopes every read endpoint to a single test target.
  let url = path;
  if (path.startsWith("/api/") && STATE.app) {
    url += `${path.includes("?") ? "&" : "?"}app=${encodeURIComponent(STATE.app)}`;
  }
  const response = await fetch(url, options);
  if (!response.ok) {
    let message = response.statusText;
    try { message = (await response.json()).error || message; } catch { /* ignore */ }
    throw new Error(message);
  }
  return response.json();
}

/* ---------------- router ---------------- */
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  // Filters live in the query part: #/runs/<id>?app=demo&outcome=fail&range=7d
  const [pathPart = "", queryPart = ""] = raw.split("?");
  const [name, ...rest] = pathPart.split("/");
  const id = rest.join("/");
  const params = new URLSearchParams(queryPart);
  if (!name) return { name: "overview", id: "", params };
  return { name: TITLES[name] ? name : "overview", id: decodeURIComponent(id), params };
}

function go(hash) { location.hash = hash; }

/* ---------------- filter persistence ---------------- */
const FILTER_STORE = "eval-console-filters";

function savedFilters() {
  try { return JSON.parse(localStorage.getItem(FILTER_STORE) || "{}"); } catch { return {}; }
}

/** Sort keys mirrored into the URL; keep in sync with RUN_SORTS below. */
const RUN_SORT_KEYS = ["scenario", "dur", "token", "time"];

/** The console loads 100 runs at a time; keep a restored "load more" count inside server limits. */
function normalizeRunLimit(value) {
  const limit = Number(value);
  return Number.isFinite(limit) && limit >= 100 ? Math.min(Math.trunc(limit), 500) : 100;
}

/** Accepts either "key:dir" from the URL or the stored object; falls back to newest-first. */
function normalizeRunSort(value) {
  const text = typeof value === "string"
    ? value
    : value && typeof value === "object"
      ? `${value.key ?? "time"}:${value.dir ?? "desc"}`
      : "time:desc";
  const [key, dir] = text.split(":");
  return {
    key: RUN_SORT_KEYS.includes(key) ? key : "time",
    dir: dir === "asc" || dir === "desc" ? dir : "desc",
  };
}

/** URL wins over the last-used filters, so a shared link reproduces exactly what the sender saw. */
function seedFilters(params) {
  const saved = savedFilters();
  const app = params.has("app") ? params.get("app") : saved.app;
  STATE.app = app || "";
  const run = saved.run ?? {};
  for (const key of ["source", "state", "attribution", "model", "q", "range"]) {
    // Links written before the canonical state existed say `outcome=...`.
    const value = params.has(key) ? params.get(key)
      : key === "state" && params.has("outcome") ? params.get("outcome")
        : run[key];
    if (typeof value === "string") STATE.runFilters[key] = value;
  }
  STATE.runFilters.limit = normalizeRunLimit(params.has("limit") ? params.get("limit") : run.limit);
  STATE.runSort = normalizeRunSort(params.has("sort") ? params.get("sort") : saved.sort);
}

/** Also honours a query typed into the address bar while the console is already open. */
function applyRouteParams(params) {
  if (params.has("app")) STATE.app = params.get("app") || "";
  if (STATE.route.name !== "runs") return;
  for (const key of ["source", "state", "attribution", "model", "q", "range"]) {
    if (params.has(key)) STATE.runFilters[key] = params.get(key) || "";
    else if (key === "state" && params.has("outcome")) STATE.runFilters.state = params.get("outcome") || "";
  }
  if (params.has("limit")) STATE.runFilters.limit = normalizeRunLimit(params.get("limit"));
  if (params.has("sort")) STATE.runSort = normalizeRunSort(params.get("sort"));
}

function persistFilters() {
  try {
    localStorage.setItem(FILTER_STORE, JSON.stringify({ app: STATE.app, run: STATE.runFilters, sort: STATE.runSort }));
  } catch {
    // Private mode / disabled storage: filters simply stop surviving a refresh.
  }
  syncQuery();
}

/** Mirror the current scope into the address bar (no history entries, no hashchange event). */
function syncQuery() {
  const params = new URLSearchParams();
  if (STATE.app) params.set("app", STATE.app);
  if (STATE.route.name === "runs") {
    for (const key of ["source", "state", "attribution", "model", "q", "range"]) {
      const value = STATE.runFilters[key];
      if (value) params.set(key, value);
    }
    params.set("limit", String(STATE.runFilters.limit));
    params.set("sort", `${STATE.runSort.key}:${STATE.runSort.dir}`);
  }
  const base = location.hash.split("?")[0] || "#/";
  const query = params.toString();
  const next = `${base}${query ? `?${query}` : ""}`;
  if (next !== location.hash) history.replaceState(null, "", next);
}

function updateNav(route) {
  $("#nav").innerHTML = NAV.map((group) => `
    <div class="nav-group">${group.group}</div>
    ${group.items.map((item) => {
      const active = route.name === item.id || (item.id === "discover" && route.name === "discover");
      const count = item.count ? item.count() : null;
      return `<a class="nav-item ${active ? "active" : ""}" href="${item.hash}">
        ${ICONS[item.icon]}<span class="label">${item.label}</span>
        ${count !== undefined && count !== null ? `<span class="count">${count}</span>` : ""}
      </a>`;
    }).join("")}
  `).join("");
}

function setHeader(route) {
  const [crumb, title, sub] = TITLES[route.name] ?? TITLES.overview;
  $("#crumb").textContent = crumb;
  $("#page-title").textContent = title;
  $("#page-sub").textContent = sub;
  document.title = `${title} · Eval Console`;
}

/* ---------------- boot ---------------- */
async function boot() {
  wireGlobalEvents();
  seedFilters(parseHash().params);
  await loadAppOptions();
  renderNavCounts();
  await render();
}

/** Populate the global target selector from the unfiltered run census. */
async function loadAppOptions() {
  const data = await api("/api/overview").catch(() => null);
  if (!data) return;
  STATE.overview = data;
  STATE.pricing = data.pricing ?? STATE.pricing;
  const select = $("#global-app");
  if (!select) return;
  const apps = data.apps ?? [];
  select.innerHTML = `<option value="">全部测试对象</option>`
    + apps.map((row) => `<option value="${esc(row.app)}">${esc(row.app)} · ${row.runs} 次${row.configured ? "" : "（未注册）"}</option>`).join("");
  const valid = apps.some((row) => row.app === STATE.app);
  if (!valid) STATE.app = "";
  select.value = STATE.app;
}

function renderNavCounts() {
  updateNav(STATE.route);
}

/* ---------------- render dispatcher ---------------- */
async function render() {
  const route = parseHash();
  STATE.route = route;
  applyRouteParams(route.params);
  updateNav(route);
  setHeader(route);
  const content = $("#content");
  content.innerHTML = '<div class="skeleton">加载中…</div>';
  try {
    if (route.name === "targets") await renderTargets(route.id);
    else if (route.name === "overview") await renderOverview();
    else if (route.name === "runs") await renderRuns(route.id);
    else if (route.name === "stability") await renderStability();
    else if (route.name === "judge") await renderJudgeQuality();
    else if (route.name === "experiments") await renderExperiments(route.id);
    else if (route.name === "discover") await renderDiscoveries(route.id);
    else if (route.name === "scenarios") await renderScenarios();
    else if (route.name === "feedback") await renderFeedback();
    else if (route.name === "trees") await renderTrees();
    else if (route.name === "settings") await renderSettings();
  } catch (error) {
    content.innerHTML = `<div class="card"><div class="empty">加载失败：${esc(error.message)}<br><button class="btn sm mt-16" data-action="refresh">重试</button></div></div>`;
  }
  syncQuery();
}

/** Small colour-coded chip that anchors a KPI card; paths are 20x20 stroke outlines. */
function statIco(path, tone = "") {
  return `<span class="stat-ico ${tone}"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${path}</svg></span>`;
}

/* ---------------- overview ---------------- */
async function renderOverview() {
  STATE.overview = await api("/api/overview");
  const data = STATE.overview;
  STATE.pricing = data.pricing ?? STATE.pricing;
  renderNavCounts();
  const totalOutcomes = data.states.reduce((sum, row) => sum + row.count, 0) || 1;
  const failingCount = data.failing_count ?? data.failing.length;
  $("#content").innerHTML = `
    <div class="card stat-strip">
      <div class="stat"><div class="label">${statIco('<path d="M3 12h2.6l1.9-5 2.7 9 2-4H17"/>')}运行总数</div><div class="value">${data.runs}</div>
        <div class="foot">今日 ${data.today} 次 · 平均 ${fmtDur(data.avg_duration_ms)}</div></div>
      <div class="stat" title="达成率 = 达成 / 全部运行；环境阻塞的运行既不算达成也不算产品失败"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2"/><circle cx="10" cy="10" r="2.4"/>', "green")}达成率</div><div class="value">${fmtPct(data.pass_rate)}</div>
        <div class="foot">${data.achieved} 达成 · ${failingCount} 未通过 · ${data.harness_blocked} 环境 / 工具<br>达成 / 全部运行；环境问题计入分母，不算产品失败</div></div>
      <div class="stat" title="模型独立复核目标是否真的达成；仅统计启用了复核的运行"><div class="label">${statIco('<path d="M10 3.2l5 2v4.6c0 3-2 5-5 6.2-3-1.2-5-3.2-5-6.2V5.2l5-2z"/><path d="M7.8 10l1.5 1.5 2.9-3"/>', "violet")}复核通过率</div><div class="value">${data.judge_rate === null ? "—" : fmtPct(data.judge_rate)}</div>
        <div class="foot">仅统计启用复核的运行</div></div>
      <div class="stat"><div class="label">${statIco('<ellipse cx="10" cy="5.8" rx="5.4" ry="2.3"/><path d="M4.6 5.8v4.2c0 1.3 2.4 2.3 5.4 2.3s5.4-1 5.4-2.3V5.8"/><path d="M4.6 10v4.2c0 1.3 2.4 2.3 5.4 2.3s5.4-1 5.4-2.3V10"/>', "amber")}token 消耗</div><div class="value">${tokenCell(data.tokens)}</div>
        <div class="foot">${data.tokens ? `入 ${fmtTokens(data.tokens.input)} · 出 ${fmtTokens(data.tokens.output)} · ${fmtCostOrUnset(data.tokens.cost_usd)}` : "旧运行未记录 token"}</div></div>
      <div class="stat"><div class="label">${statIco('<path d="M10 3l6 3-6 3-6-3 6-3z"/><path d="M4 10l6 3 6-3"/><path d="M4 14l6 3 6-3"/>')}配套资产</div><div class="value">${data.experiments + data.discoveries + data.scenarios}</div>
        <div class="foot">实验 ${data.experiments} · 自主发现 ${data.discoveries} · 场景 ${data.scenarios}</div></div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>结果分布</h2><span class="muted small">${data.runs} 次运行 · 达成 ${fmtPct(data.pass_rate)}</span></div>
      ${runStateBar({ states: Object.fromEntries(data.states.map((row) => [row.state, row.count])), total: totalOutcomes })}
      <div class="legend-note">假成功＝agent 谎报成功 · 环境阻塞属工具侧原因，不计产品缺陷</div>
    </div>

    <section class="band mt-16">
      <div class="band-head"><h2>按测试对象</h2>
        <span class="muted small">${(data.apps ?? []).length} 个有运行的对象 · 点卡片筛选${STATE.app ? ` · 当前 ${esc(STATE.app)}` : ""}</span></div>
      <div class="target-grid">
        ${(data.apps ?? []).map((row) => `
          <div class="target-card ${STATE.app === row.app ? "active" : ""}" data-action="filter-app" data-app="${esc(row.app)}">
            <div class="target-head"><strong title="${esc(row.app)}">${esc(row.app)}</strong>
              ${row.configured ? "" : '<span class="pill warn">未注册</span>'}</div>
            <div class="target-metrics">
              <div class="target-metric">运行<b>${row.runs}</b></div>
              <div class="target-metric" title="达成 / 该对象全部运行">达成率<b>${fmtPct(row.pass_rate, 0)}</b></div>
              <div class="target-metric">最近<b class="small">${esc(fmtTime(row.last_run_at))}</b></div>
            </div>
            <div class="target-bar" role="img" aria-label="达成率 ${fmtPct(row.pass_rate, 0)}" title="达成率 ${fmtPct(row.pass_rate, 0)}"><i style="width:${Math.round(row.pass_rate * 100)}%"></i></div>
          </div>`).join("") || '<div class="empty">还没有运行数据</div>'}
      </div>
    </section>

    <div class="card mt-16">
      <div class="card-head"><h2>最近运行</h2><a class="small" href="#/runs">全部 ${data.runs} 条 →</a></div>
      <div class="table-wrap">
        <table class="runs-table">
          <thead><tr><th>场景</th><th>测试对象</th><th>终态</th><th class="num">耗时 · 工具</th><th class="num">token</th><th>时间</th></tr></thead>
          <tbody>${data.recent.map(runRow).join("")}</tbody>
        </table>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>来源批次</h2><span class="muted small">运行最多的 8 个批次 · 绿条＝该批次全部达成</span></div>
      <div class="card-body bars bars-4">
        ${data.sources.map((row) => bar(sourceLabel(row.source), row.count, data.sources[0]?.count || 1, row.achieved === row.count ? "pass" : "")).join("") || '<div class="empty">暂无数据</div>'}
      </div>
    </div>
  `;
}

/** Drop a trailing app id that the 测试对象 column already shows. */
function runSourceLabel(run) {
  const label = sourceLabel(run.source);
  if (!run.app) return label;
  for (const sep of [" · ", " / "]) {
    const tail = sep + run.app;
    if (label.endsWith(tail) && label.length > tail.length) return label.slice(0, -tail.length);
  }
  return label;
}

/**
 * The verdict column used to stack three labels (outcome, review, attribution) on every row,
 * which tripled row height to say one thing twice: a 通过 run with 复核通过 is the same fact.
 * Only the disagreeing case earns ink — an "achieved" run the model refused to confirm.
 */
function judgeFlag(run) {
  if (run.judge !== false || run.state !== "achieved") return "";
  return `<span class="flag fail" title="模型复核：目标未达成">复核未过</span>`;
}

function runRow(run) {
  const main = run.goal || run.scenario_id || run.short_id || run.id;
  // Goal already names the thing; repeating the generated id underneath just adds noise.
  // A repeat batch, though, has identical goal/duration/minute/time for every trial. Without
  // r1/3 the three rows look like a rendering bug instead of three real trials.
  const sub = runSourceLabel(run) + (run.repeat_total > 1 ? ` · r${run.repeat_index || 1}/${run.repeat_total}` : "");
  // Six columns instead of eight: verdict+review and duration+tools read as one fact each,
  // and the old split pushed token/time off-screen on a 1200px console.
  return `<tr class="clickable" data-action="open-run" data-id="${esc(run.id)}">
    <td><div class="cell-main truncate" title="${esc(main)}">${esc(main)}</div><div class="cell-sub truncate" title="${esc(sub)}">${esc(sub)}</div></td>
    <td><div class="truncate" title="${esc(run.app)}">${esc(run.app)}</div><div class="cell-sub">${esc(run.platform === "desktop" ? "桌面" : "网站")}${run.model_profile ? ` · ${esc(run.model_profile)}` : ""}</div></td>
    <td><div class="verdict-line">${outcomePill(run.state)}${judgeFlag(run)}${attributionTag(run)}</div></td>
    <td class="num" title="工具调用 ${run.tools_called} 次，其中 ${run.tool_errors ?? 0} 次报错">${fmtDur(run.duration_ms)}<div class="cell-sub">${run.tools_called} 次${run.tool_errors ? ` · ${run.tool_errors} 错` : ""}</div></td>
    <td class="num" title="agent 段 token（旧运行为 —）">${tokenCell(run.tokens)}</td>
    <td class="muted small nowrap" title="${esc(fmtTime(run.started_at))}">${fmtTime(run.started_at)}</td>
  </tr>`;
}

/* ---------------- live behaviour tree ---------------- */
const BH_STATUS = {
  running: ["执行中", "info"],
  done: ["已完成", "pass"],
  interrupted: ["中断", "warn"],
  none: ["暂无轨迹", "muted"],
};

const BH_ATTRIBUTION = {
  product: "产品判定失败：仍需排除工具误操作（新标签页、遮罩、ref 失效）后再定性为缺陷",
  harness: "工具 / 环境未正常完成，红节点不能直接算产品缺陷",
  unknown: "判定信息不足，先复现再定性",
  pass: "结论：这次算通过",
};

const BH_NODE_KIND = {
  root: "入口", observe: "观察", act: "操作", note: "备注",
  feedback: "反馈", signal: "信号", outcome: "判定", running: "进行中",
};
const BH_NODE_STATUS = { ok: "正常", warn: "工具异常", fail: "失败", running: "运行中" };

// Raw verdict values come from the runner in English. Show plain Chinese so the
// panel reads like a result, not like a log line.
const BH_VERDICT_CN = { pass: "通过", fail: "失败", unknown: "无法判定" };
const BH_CLAIM_CN = { success: "成功", failure: "失败", fail: "失败" };
const BH_HARNESS_CN = { completed: "正常完成", abandoned: "提前结束", error: "执行中断" };

/** Show a run as `source · local time`; keep the full dir in title. Prefer updated_at, fall back to the epoch in the dir name. */
function runShortLabel(runDir, index, updatedAt) {
  const name = String(runDir ?? "").split("/").pop() ?? "";
  const fmt = (ms) => new Date(ms).toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  let when = "";
  const direct = Date.parse(updatedAt ?? "");
  if (Number.isFinite(direct)) {
    when = fmt(direct);
  } else {
    const stamp = name.match(/[-.](\d{10,13})$/);
    if (stamp) {
      const ms = Number(stamp[1]);
      if (Number.isFinite(ms)) when = fmt(ms);
    }
  }
  const source = name.startsWith("discover-") ? "发现对象" : name.startsWith("case-") ? "场景" : name.startsWith("fulltest-") ? "全量" : "运行";
  return `${source} · ${when || `第 ${index + 1} 次`}`;
}

function behaviorNodeStyle(node) {
  if (node.status === "fail") return { fill: "#fef3f2", stroke: "#b42318", text: "#7a271a" };
  if (node.status === "warn" || node.status === "running" || node.kind === "note" || node.kind === "feedback") {
    return { fill: "#fffaeb", stroke: "#b54708", text: "#7a2e0e" };
  }
  if (node.kind === "root") return { fill: "#eef4ff", stroke: "#2563eb", text: "#1e3a8a" };
  return { fill: "#ffffff", stroke: "#15803d", text: "#0f172a" };
}

function behaviorShortLabel(node, data) {
  if (node.kind === "outcome") return data?.verdict?.product_verdict ?? "待判定";
  if (node.kind === "root") return node.label;
  if (node.kind === "running") return "等待新事件";
  return node.label;
}

function renderBehaviorFlow(data) {
  const { placed, width, height } = behaviorLayout(data.nodes ?? []);
  if (!placed.length) return '<div class="empty">轨迹还没有事件</div>';
  const byId = new Map(placed.map((item) => [item.node.id, item]));
  const links = placed
    .filter((item) => item.node.parent_id && byId.has(item.node.parent_id))
    .map((item) => {
      const parent = byId.get(item.node.parent_id);
      if (!parent) return "";
      const px = parent.x + BH_NODE_W;
      const py = parent.y + BH_NODE_H / 2;
      const cx = item.x;
      const cy = item.y + BH_NODE_H / 2;
      const mid = px + Math.max(26, (cx - px) / 2);
      const d = Math.abs(py - cy) < 1
        ? `M${px},${py} L${cx},${cy}`
        : `M${px},${py} L${mid},${py} L${mid},${cy} L${cx},${cy}`;
      const stroke = item.node.status === "fail" ? "#b42318"
        : item.node.status === "warn" || item.node.status === "running" ? "#b54708" : "#94a3b8";
      return `<path class="bh-edge" d="${d}" fill="none" stroke="${stroke}" stroke-width="1.5" marker-end="url(#bh-arrow)"/>`;
    })
    .join("");
  const boxes = placed
    .map(({ node, x, y }, index) => {
      const style = behaviorNodeStyle(node);
      const code = String(index + 1).padStart(2, "0");
      const kind = BH_NODE_KIND[node.kind] ?? node.kind;
      // Terminal / live nodes (判定、等待新事件) used to be diamonds; the 152×50 shape
      // cannot hold the two text lines, so the text spilled off the slanted edges.
      // A pill reads as "terminal" and fits.
      const radius = node.kind === "root" ? 18 : node.kind === "outcome" || node.kind === "running" ? 14 : 5;
      const shape = `<rect x="${x}" y="${y}" width="${BH_NODE_W}" height="${BH_NODE_H}" rx="${radius}" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6"/>`;
      const selected = STATE.behaviorDetailId === node.id ? " selected" : "";
      const title = `${code} · ${kind} · ${node.label}${node.detail ? `\n${node.detail}` : ""}`;
      // Both lines are clipped to the width actually left inside the box: a
      // CJK glyph is twice as wide as a latin one, so counting characters let
      // the text spill over the border and read as a misalignment.
      // The run count rides on the code line: it is short, and the title line
      // is already carrying the whole meaning.
      const runTag = node.runs && node.runs > 1 ? ` ×${node.runs}` : "";
      const codeText = clipText(`${code} · ${kind}${runTag}`, BH_TEXT_W, BH_CODE_FS);
      const labelText = clipText(behaviorShortLabel(node, data), BH_TEXT_W, BH_TITLE_FS);
      // Nodes that only exist in another run are dimmed: the reader must see at a
      // glance which part of the tree is the run being displayed.
      const other = node.current === false ? " bh-other" : "";
      return `<g class="bh-node bh-${esc(node.status)}${selected}${other}" data-action="behavior-node" data-id="${esc(node.id)}" tabindex="0" title="${esc(title)}">
        ${shape}
        <text class="bh-code" x="${x + BH_PAD_X}" y="${y + 18.5}" fill="${style.stroke}">${esc(codeText)}</text>
        <text class="bh-title" x="${x + BH_PAD_X}" y="${y + 38.5}" fill="${style.text}">${esc(labelText)}</text>
      </g>`;
    })
    .join("");
  return `<div class="bh-toolbar">
      <span class="muted small">节点编号＝执行顺序 · 连线＝步骤衔接 · 淡色＝其他运行也有 · 黄框＝工具/环境异常</span>
      <button class="btn sm ${STATE.behaviorZoom === "fit" ? "primary" : "ghost"}" data-action="behavior-zoom" data-zoom="fit">适应宽度</button>
      <button class="btn sm ${STATE.behaviorZoom === 1 ? "primary" : "ghost"}" data-action="behavior-zoom" data-zoom="1">100%</button>
      <button class="btn sm ${STATE.behaviorZoom === 0.7 ? "primary" : "ghost"}" data-action="behavior-zoom" data-zoom="0.7">70%</button>
    </div>
    <div class="bh-tree"><svg data-behavior-svg data-natural-width="${width}" data-natural-height="${height}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs><marker id="bh-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="#94a3b8"/></marker></defs>
      ${links}${boxes}
    </svg></div>
    <div class="bh-detail-panel" id="bh-detail-panel">${renderBehaviorDetail(data, STATE.behaviorDetailId)}</div>`;
}

function renderBehaviorDetail(data, id) {
  const node = (data?.nodes ?? []).find((item) => item.id === id);
  if (!node) return '<div class="empty">点节点查看完整备注、工具错误与判定理由</div>';
  const number = String((data.nodes ?? []).findIndex((item) => item.id === id) + 1).padStart(2, "0");
  const kind = BH_NODE_KIND[node.kind] ?? node.kind;
  const status = BH_NODE_STATUS[node.status] ?? node.status;
  return `<div class="bh-detail-head"><span class="mono">${number} · ${esc(kind)}</span><span class="pill ${node.status === "fail" ? "fail" : node.status === "ok" ? "pass" : "warn"}">${esc(status)}</span></div>
    <div class="bh-detail-label">${esc(node.label)}</div>
    ${node.detail ? `<pre>${esc(node.detail)}</pre>` : '<div class="small muted">这一节点没有额外说明</div>'}
    ${node.duration_ms ? `<div class="small muted">耗时 ${fmtDur(node.duration_ms)}</div>` : ""}
    <div class="small muted">${node.runs ?? 1} 次运行经过此节点${node.current === false ? "（不在当前展示的运行里）" : ""}</div>`;
}

function applyBehaviorZoom() {
  const svg = $("#behavior-body svg[data-behavior-svg]");
  if (!svg) return;
  const naturalW = Number(svg.dataset.naturalWidth) || svg.viewBox?.baseVal?.width || 1;
  const naturalH = Number(svg.dataset.naturalHeight) || svg.viewBox?.baseVal?.height || 1;
  const mode = STATE.behaviorZoom;
  let zoom = typeof mode === "number" ? mode : 1;
  if (mode === "fit") {
    const available = (svg.parentElement?.clientWidth || naturalW) - 12;
    zoom = Math.min(1, Math.max(0.25, available / naturalW));
  }
  // Resize the SVG box itself: CSS zoom on inline SVG is not consistent across engines.
  svg.setAttribute("width", String(Math.max(1, Math.round(naturalW * zoom))));
  svg.setAttribute("height", String(Math.max(1, Math.round(naturalH * zoom))));
  svg.style.zoom = "1";
}

function mountBehaviorPanel(data) {
  const body = $("#behavior-body");
  if (!body) return;
  const oldTree = body.querySelector(".bh-tree");
  const scroll = oldTree ? { left: oldTree.scrollLeft, top: oldTree.scrollTop } : { left: 0, top: 0 };
  body.innerHTML = renderBehaviorPanel(data);
  const tree = body.querySelector(".bh-tree");
  if (tree) {
    tree.scrollLeft = scroll.left;
    tree.scrollTop = scroll.top;
  }
  applyBehaviorZoom();
}

function renderBehaviorPanel(data) {
  if (!data || !data.run_dir) {
    return '<div class="empty">该对象还没有运行轨迹。点上面的「全量测试」或「场景测试」后，这里会实时出现行为节点。</div>';
  }
  const verdict = data.verdict;
  const tone = verdict?.attribution === "harness" ? "warn" : verdict?.product_verdict === "fail" ? "fail" : verdict?.product_verdict === "pass" ? "pass" : "muted";
  const status = BH_STATUS[data.status] ?? BH_STATUS.none;
  const recent = data.recent ?? [];
  return `
    <div class="bh-meta">
      <span class="pill ${status[1]}">${status[0]}</span>
      <span class="mono small">${esc(data.run_dir)}</span>
      <span class="muted small">${data.events} 事件 · 更新 ${esc(fmtTime(data.updated_at))}</span>
      ${data.merged_runs && data.merged_runs > 1 ? `<span class="muted small">合并 ${data.merged_runs} 次运行</span>` : ""}
    </div>
    ${verdict ? `<div class="bh-verdict">
      <span class="pill ${tone}">产品表现 ${esc(BH_VERDICT_CN[verdict.product_verdict] ?? verdict.product_verdict)}</span>
      <span class="small">软件自评 ${esc(BH_CLAIM_CN[verdict.agent_claim] ?? verdict.agent_claim)}</span>
      <span class="small">测试工具 ${esc(BH_HARNESS_CN[verdict.harness_status] ?? verdict.harness_status)}</span>
      <span class="muted small">${esc(BH_ATTRIBUTION[verdict.attribution] ?? verdict.attribution)}</span>
    </div>` : '<div class="hint">运行尚未结束，判定会在轨迹末尾写入后显示。</div>'}
    ${recent.length > 1 ? `<div class="bh-recent"><span class="muted small">切换运行（共 ${recent.length} 次）</span>${recent.map((row, i) => `
      <button class="btn sm ${row.run_dir === data.run_dir ? "primary" : "ghost"}" data-action="behavior-run" data-run="${esc(row.run_dir)}" title="${esc(row.run_dir)}">${esc(runShortLabel(row.run_dir, i, row.updated_at))} · ${esc(BH_STATUS[row.status]?.[0] ?? row.status)}</button>`).join("")}</div>` : ""}
    ${renderBehaviorFlow(data)}`;
}

/* ---------------- targets ---------------- */
function targetKindPill(target) {
  const label = target.kind === "web" ? "网站" : "桌面";
  return `<span class="pill ${target.kind === "web" ? "info" : "muted"}" title="${target.kind === "web" ? "网站" : "桌面程序"}">${label}</span>`;
}

/** A just-added target is easy to lose in a 7-card grid; flag it for a week. */
function isNewTarget(t) {
  const added = Date.parse(t.added_at ?? "");
  return Number.isFinite(added) && Date.now() - added < 7 * 864e5;
}

/** Newest activity wins: what was just added or just run sits at the top of the list. */
function targetRecency(t) {
  return Math.max(
    Date.parse(t.added_at ?? "") || 0,
    Date.parse(t.stats?.last_run_at ?? "") || 0,
  );
}

function targetCard(entry) {
  const t = entry;
  const s = entry.stats ?? {};
  const endpoint = t.url || t.executable || "—";
  const passRate = s.pass_rate;
  const passWidth = passRate === null || passRate === undefined ? 0 : Math.round(passRate * 100);
  const kind = t.kind === "web" ? "网站" : "桌面";
  const meta = [
    s.last_run_at ? `最近 ${fmtTime(s.last_run_at)}` : "还没有运行",
    s.feedback_groups ? `需求 ${s.feedback_groups}` : "",
    s.experiments ? `对比 ${s.experiments}` : "",
    s.quarantined ? `隔离 ${s.quarantined}` : "",
  ].filter(Boolean);
  return `<div class="target-card ${STATE.app === t.id ? "active" : ""}" data-action="open-target" data-id="${esc(t.id)}">
    <div class="target-head">
      <div class="target-id">
        <strong title="${esc(t.id)}">${esc(t.id)}</strong>
        <span class="target-sub"><i class="kind-dot ${t.kind === "web" ? "web" : "desktop"}"></i>${esc(t.group || "未分组")}<span class="sep">·</span>${kind}${isNewTarget(t) ? '<span class="pill info new-pill">新</span>' : ""}</span>
      </div>
      <span class="target-icons">
        <button class="icon-btn" data-action="edit-target" data-id="${esc(t.id)}" title="编辑对象" aria-label="编辑 ${esc(t.id)}">✎</button>
        <button class="icon-btn danger" data-action="delete-target" data-id="${esc(t.id)}" title="删除对象" aria-label="删除 ${esc(t.id)}">✕</button>
      </span>
    </div>
    <div class="target-url" title="${esc(endpoint)}">${esc(endpoint)}</div>
    <div class="target-metrics">
      <div class="target-metric">运行<b>${s.runs ?? 0}</b></div>
      <div class="target-metric">达成率<b>${fmtPct(passRate, 0)}</b></div>
      <div class="target-metric">场景<b>${s.scenarios ?? 0}</b></div>
    </div>
    ${passRate === null || passRate === undefined ? "" : `<div class="target-bar" role="img" aria-label="达成率 ${fmtPct(passRate, 0)}" title="达成 / 该对象全部运行"><i style="width:${passWidth}%"></i></div>`}
    <div class="target-meta">${meta.map((item) => `<span>${esc(item)}</span>`).join("")}</div>
    <div class="target-actions">
      <button class="btn primary sm" data-action="start-full" data-app="${esc(t.id)}" title="自动扫描界面、规划覆盖任务并逐项执行，产出覆盖树">全量测试</button>
      <button class="btn sm" data-action="pick-scenario" data-app="${esc(t.id)}" title="挑一个已有场景，在这个对象上跑一次">场景测试</button>
    </div>
    <div class="target-links">
      <button class="link-btn" data-action="report-target" data-id="${esc(t.id)}" title="这个对象全部运行的汇总报告">测试报告</button>
      <span class="sep">·</span>
      <button class="link-btn" data-action="pick-experiment" data-app="${esc(t.id)}" title="两套配置各跑同一批场景，比通过率（A/B）">对比实验</button>
    </div>
  </div>`;
}

/** id → the sentence the scenario actually asks the agent to do; fetched once per session. */
async function scenarioGoals() {
  if (!STATE.scenarioGoals) {
    const list = await api("/api/scenarios").catch(() => []);
    STATE.scenarioGoals = new Map((Array.isArray(list) ? list : []).map((s) => [s.id, s.goal || ""]));
  }
  return STATE.scenarioGoals;
}

async function renderTargets(id) {
  const catalog = await api("/api/targets");
  STATE.targets = catalog;
  if (id) {
    const detail = await api(`/api/targets/${encodeURIComponent(id)}`).catch(() => null);
    STATE.targetDetail = detail;
    if (!detail) {
      $("#content").innerHTML = '<div class="card"><div class="empty">测试对象不存在 <a href="#/targets">返回清单</a></div></div>';
      return;
    }
    await scenarioGoals();
    const t = detail.target;
    const st = detail.stats;
    const sb = detail.stability;
    STATE.behaviorRun = "";
    STATE.behavior = await api(`/api/behavior?app=${encodeURIComponent(id)}`).catch(() => null);
    /**
     * Ids like `case-mx1yfztn` or `discover-web-…-happy-path` say nothing to a reader. The
     * scenario library already stores the sentence that was tested, so lists of ids borrow it.
     */
    const list = (title, rows, hash, describe = () => "") => `<div class="card mt-16"><div class="card-head"><h2>${title}</h2><span class="muted small">${rows.length} 条</span></div>
      <div class="card-body stack list-rows">${rows.map((row) => {
        const goal = describe(row);
        return `<a class="list-row" href="${hash === "#/scenarios" || hash === "#/trees" ? hash : hash + encodeURIComponent(row)}" title="${esc(row)}">
          <span class="list-text">${goal ? `<span class="list-main">${esc(goal)}</span><span class="list-sub">${esc(row)}</span>` : `<span class="list-main mono">${esc(row)}</span>`}</span>
          <span class="muted">→</span></a>`;
      }).join("") || '<div class="empty">暂无</div>'}</div></div>`;
    $("#content").innerHTML = `
      <div class="card">
        <div class="card-head"><h2>${esc(t.id)} ${targetKindPill(t)}${isNewTarget(t) ? '<span class="pill info">新</span>' : ""}</h2>
          <span class="row"><button class="btn sm" data-action="report-target" data-id="${esc(t.id)}" title="这个对象全部运行的汇总报告">测试报告</button>
          <button class="btn sm ghost" data-action="edit-target" data-id="${esc(t.id)}">编辑</button>
          <button class="btn sm ghost danger" data-action="delete-target" data-id="${esc(t.id)}">删除</button>
          <button class="btn sm ghost" data-action="back-targets">← 返回清单</button></span></div>
        <div class="filters">
          <button class="btn primary" data-action="start-full" data-app="${esc(t.id)}" title="自动扫描界面、规划覆盖任务并逐项执行，产出覆盖树">▶ 全量测试</button>
          <button class="btn" data-action="pick-scenario" data-app="${esc(t.id)}" title="挑一个已有场景，在这个对象上跑一次">场景测试</button>
          <button class="btn" data-action="pick-experiment" data-app="${esc(t.id)}" title="两套配置各跑同一批场景，比通过率（A/B）">对比实验</button>
          <span class="muted small">全量测试扫全部界面；场景测试只跑挑中的一条；对比实验比两套配置的通过率。</span>
        </div>
        <div class="card-body">
          <div class="grid cols-2 target-facts">
            <div class="stack">
              <div class="spread"><span class="muted">对象地址</span><span class="mono small">${esc(t.url || t.executable || "—")}</span></div>
              <div class="spread"><span class="muted">API 地址</span><span class="mono small">${esc(t.api_base_url)}</span></div>
              <div class="spread"><span class="muted">配置文件</span><span class="mono small">${esc(t.config_file)}</span></div>
              ${t.added_at ? `<div class="spread"><span class="muted">添加于</span><span class="small">${esc(fmtTime(t.added_at))}</span></div>` : ""}
              <div class="spread"><span class="muted">登录</span><span>${t.auth_configured ? "已保存登录态（自动复用）" : t.has_login ? `账号密码（${esc(t.login_provision)}）` : "无"}</span></div>
              <div class="spread"><span class="muted">环境托管</span><span>${t.managed_env ? "是（可重置）" : "否（外部目标）"}</span></div>
            </div>
            <div class="stack">
              <div class="spread"><span class="muted">运行 / 达成率</span><span>${st.runs} 次 · ${fmtPct(st.pass_rate, 1)}</span></div>
              <div class="spread"><span class="muted">最近运行</span><span>${esc(fmtTime(st.last_run_at))}</span></div>
              <div class="spread"><span class="muted">场景 / 对比 / 发现</span><span>${st.scenarios} / ${st.experiments} / ${st.discoveries}</span></div>
              <div class="spread"><span class="muted">需求 / 行为树</span><span>${st.feedback_groups} / ${st.trees}</span></div>
              <div class="spread"><span class="muted">重复批次 / 波动</span><span>${sb.batches} / ${sb.flaky_batches}</span></div>
              <div class="spread"><span class="muted">隔离 / 有效通过率</span><span>${sb.quarantined} / ${sb.effective_pass_rate === null ? "—" : fmtPct(sb.effective_pass_rate, 1)}</span></div>
            </div>
          </div>
        </div>
      </div>
      <div class="card mt-16" id="behavior-card">
        <div class="card-head"><h2>本次行为 · 实时过程</h2><span class="muted small">运行中每 3 秒刷新</span></div>
        <div id="behavior-body" class="card-body"></div>
      </div>
      <div class="card mt-16">
        <div class="card-head"><h2>最近运行</h2><a class="small" href="#/runs">全部运行 →</a></div>
        <div class="table-wrap"><table class="runs-table">
          <thead><tr><th>场景</th><th>测试对象</th><th>终态</th><th class="num">耗时 · 工具</th><th class="num">token</th><th>时间</th></tr></thead>
          <tbody>${detail.recent_runs.map(runRow).join("") || '<tr><td colspan="6"><div class="empty">该对象还没有运行</div></td></tr>'}</tbody>
        </table></div>
      </div>
      <div class="grid cols-2 mt-16">
        ${list("场景", detail.scenario_ids, "#/scenarios", (id) => STATE.scenarioGoals?.get(id) || "")}
        ${list("对比实验", detail.experiment_ids, "#/experiments/")}
      </div>
      <div class="grid cols-2 mt-16">
        ${list("自主发现", detail.discovery_ids, "#/discover/")}
        ${list("行为树", detail.trees.map((tree) => tree.name), "#/trees")}
      </div>
      <div class="card mt-16">
        <div class="card-head"><h2>该对象记录的需求</h2><span class="muted small">${detail.feedback_groups.length} 条</span></div>
        <div class="card-body stack">${detail.feedback_groups.map((group) => `<div class="spread"><div><div class="cell-main">${esc(group.summary)}</div><div class="cell-sub">${group.occurrences} 次 · ${esc(FB_SEVERITY[group.severity]?.[0] ?? group.severity)} · ${esc(FB_KIND[group.kind]?.[0] ?? group.kind)}</div></div><a class="small" href="#/feedback">查看</a></div>`).join("") || '<div class="empty">暂无</div>'}</div>
      </div>`;
    mountBehaviorPanel(STATE.behavior);
    return;
  }
  // One flat grid, clustered by group and newest-first inside each cluster.
  //
  // Group *headers* used to wrap each cluster in its own grid. With seven one-object groups
  // that produced rows holding a single 270px card followed by 900px of whitespace, which is
  // what made the page feel broken. Clustering keeps same-app objects adjacent without the
  // ragged rows; the group name now rides on the card itself.
  const newestOf = (items) => Math.max(...items.map(targetRecency));
  const clusters = new Map();
  for (const target of catalog.targets) {
    const key = target.group || (target.platform === "web" ? "网站" : "桌面程序");
    clusters.set(key, [...(clusters.get(key) ?? []), target]);
  }
  const ordered = [...clusters.entries()]
    .map(([, items]) => [...items].sort((a, b) => targetRecency(b) - targetRecency(a) || a.id.localeCompare(b.id)))
    .sort((a, b) => newestOf(b) - newestOf(a) || b.length - a.length)
    .flat();
  const grid = ordered.length
    ? `<div class="target-grid">${ordered.map(targetCard).join("")}</div>`
    : '<div class="empty">还没有测试对象：点「新增测试对象」填一个网址或 exe 路径即可。</div>';
  $("#content").innerHTML = `
    <div class="card target-board">
      <div class="filters target-toolbar">
        <button class="btn primary sm" data-action="new-target">+ 新增测试对象</button>
        <button class="btn sm" data-action="discover-target">智能发现（可拖入网址）</button>
        ${STATE.app ? '<button class="btn sm" data-action="clear-app-filter">清除全局筛选</button>' : ""}
        <span class="grow"></span>
        <span class="muted small">${catalog.targets.length} 个对象 · 按最近使用排序</span>
      </div>
      <div class="target-legend">
        <span class="lg"><i class="d-blue"></i><b>全量测试</b>自动扫界面逐项跑一遍</span>
        <span class="lg"><i class="d-green"></i><b>场景测试</b>挑一条场景跑一次</span>
        <span class="lg"><i class="d-violet"></i><b>测试报告</b>该对象全部运行的汇总</span>
        <span class="lg"><i class="d-amber"></i><b>对比实验</b>两套配置跑同一批场景</span>
      </div>
      ${grid}
    </div>
    ${catalog.unregistered.length ? `<div class="notice mt-16"><strong>有 ${catalog.unregistered.length} 个运行里的 app 未注册</strong>
      <span class="small">${catalog.unregistered.map((app) => `<span class="tag">${esc(app)}</span>`).join(" ")} —— 历史运行的 app 不在 apps.yaml / apps.adhoc.yaml 中，仍可查看，但建议补一条配置以便归类。</span></div>` : ""}`;
}

function syncTargetFields() {
  const kind = $("#tf-kind")?.value ?? "web";
  const web = $("#tf-web-fields");
  const desktop = $("#tf-desktop-fields");
  if (web) web.style.display = kind === "web" ? "contents" : "none";
  if (desktop) desktop.style.display = kind === "winforms" ? "contents" : "none";
}

function openTargetModal(target = null) {
  STATE.editingTargetId = target ? target.id : "";
  const val = (value) => esc(value ?? "");
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card form-card">
      <div class="modal-head"><strong>${target ? `编辑测试对象 ${val(target.id)}` : "新增测试对象"}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:14px">${target
          ? `保存后写入 <span class="mono">eval/config/apps.adhoc.yaml</span> 作为覆盖项，<span class="mono">apps.yaml</span> 原件保持不变；冒烟场景会同步更新。密码留空表示保留原值。`
          : `保存到 <span class="mono">eval/config/apps.adhoc.yaml</span>，不改动 apps.yaml；默认生成一条冒烟场景。`}</div>
        <div class="form-grid">
          <label class="field">类型<select id="tf-kind">
            <option value="web" ${target?.kind === "web" ? "selected" : ""}>网站 (web)</option>
            <option value="winforms" ${target?.kind === "winforms" ? "selected" : ""}>桌面程序 (winforms)</option>
          </select></label>
          <label class="field">对象 id（${target ? "不可修改" : "留空自动生成"}）<input id="tf-id" ${target ? "disabled" : ""} value="${val(target?.id)}" placeholder="例如 my-web-app" /></label>
          <div id="tf-web-fields" class="full">
            <label class="field">页面 URL *<input id="tf-url" value="${val(target?.url)}" placeholder="https://example.com/" /></label>
            <label class="field">API 地址（可选）<input id="tf-api" value="${val(target?.api_base_url)}" placeholder="默认取 URL 的 origin" /></label>
            <label class="field">登录账号（可选）<input id="tf-username" value="${val(target?.login_username)}" placeholder="站点已有账号" /></label>
            <label class="field">登录密码（可选）<input id="tf-password" type="password" placeholder="${target ? "留空保留原密码" : "站点已有密码"}" /></label>
            <label class="field">账号来源<select id="tf-provision">
              <option value="static" ${target?.login_provision !== "api" ? "selected" : ""}>静态账号（站点已有）</option>
              <option value="api" ${target?.login_provision === "api" ? "selected" : ""}>由注册接口创建</option>
            </select></label>
            <label class="field">注册接口路径（选 api 时）<input id="tf-register" placeholder="保留原值 / /v1/auth/register" /></label>
          </div>
          <div id="tf-desktop-fields" class="full">
            <label class="field">可执行文件绝对路径 *<input id="tf-exe" value="${val(target?.executable)}" placeholder="D:\\apps\\MyApp.exe" /></label>
            <label class="field">窗口标题片段 *<input id="tf-window" value="${val(target?.window_title)}" placeholder="My App" /></label>
            <label class="field">进程名（可选）<input id="tf-process" value="${val(target?.process_name)}" placeholder="MyApp" /></label>
            <label class="field">API 地址（可选）<input id="tf-api-desktop" value="${val(target?.api_base_url)}" placeholder="默认 http://127.0.0.1:1" /></label>
          </div>
          <label class="field full">feature（可选）<input id="tf-feature" value="${val(target?.feature)}" placeholder="默认 discover" /></label>
          ${target ? "" : `<label class="field full checkbox-field"><input id="tf-scenario" type="checkbox" checked /><span>同时生成冒烟场景</span></label>`}
        </div>
      </div>
      <div class="modal-foot" style="justify-content:space-between">
        <div>${target ? `<button class="btn ghost danger" data-action="delete-target" data-id="${val(target.id)}">删除对象</button>` : ""}</div>
        <div class="row" style="gap:10px">
          <button class="btn" data-action="close-modal">取消</button>
          <button class="btn primary" data-action="submit-target">${target ? "保存修改" : "保存并生成场景"}</button>
        </div>
      </div>
    </div>`;
  syncTargetFields();
}

/**
 * Removing a target touches config and a derived scenario, so the confirmation spells out
 * what actually happens instead of a bare "are you sure"; history is never touched.
 */
async function deleteTargetFlow(id) {
  if (!id) return;
  const entry = (STATE.targets?.targets ?? []).find((item) => item.id === id)
    ?? (STATE.targetDetail?.target?.id === id ? STATE.targetDetail.target : undefined);
  const runs = entry?.stats?.runs ?? 0;
  const curated = entry?.origin === "curated";
  const ok = window.confirm([
    `删除测试对象 ${id}？`,
    "",
    curated
      ? "· 它在手写的 apps.yaml 里：控制台写一条隐藏标记，原文件保持不动"
      : "· 它是控制台新增的对象：直接从 apps.adhoc.yaml 移除",
    `· 自动生成的冒烟场景 ${id}-smoke 一并删除`,
    runs ? `· ${runs} 次历史运行保留，仍可在「运行」页查看` : "· 这个对象还没有运行记录",
  ].join("\n"));
  if (!ok) return;
  try {
    const result = await api(`/api/targets/${encodeURIComponent(id)}`, { method: "DELETE" });
    $("#modal")?.classList.add("hidden");
    STATE.targets = null;
    STATE.targetDetail = null;
    STATE.behavior = null;
    toast(result.mode === "hidden" ? `${id} 已从控制台隐藏` : `${id} 已删除`);
    if (parseHash().id) go("#/targets");
    else await renderTargets();
  } catch (error) {
    toast(error.message, true);
  }
}

/**
 * Smart onboarding: paste or drop a URL/exe path; the discover CLI opens the target, scans
 * its interfaces and writes the app + scenario plan, so a new target costs one input.
 */
function openDiscoverModal() {
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card" id="discover-card">
      <div class="modal-head"><strong>智能发现并新增对象</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:12px">拖入或粘贴网址，点「开始发现」：自动打开页面、扫描界面、生成对象与场景。</div>
        <div id="discover-drop" class="drop-zone">
          <div class="drop-title">拖 URL 到这里，或粘贴 / 选择类型填写</div>
          <label class="field">类型<select id="discover-kind">
            <option value="web">网站（拖网址默认走这里）</option>
            <option value="winforms">桌面程序（拖 exe 路径自动切换）</option>
          </select></label>
          <label class="field" id="discover-url-field">页面 URL<input id="discover-url" placeholder="https://example.com/" /></label>
          <div id="discover-desktop-fields" class="hidden">
            <label class="field">可执行文件绝对路径<input id="discover-exe" placeholder="D:\\apps\\MyApp.exe" /></label>
            <label class="field">窗口标题片段<input id="discover-window" placeholder="My App" /></label>
          </div>
        </div>
        <details style="margin-top:10px"><summary class="small">高级（可选）</summary>
          <div class="form-grid" style="margin-top:8px">
            <label class="field">登录账号<input id="discover-username" placeholder="站点已有账号" /></label>
            <label class="field">登录密码<input id="discover-password" type="password" /></label>
            <label class="field">最多界面数<input id="discover-surfaces" type="number" min="1" max="64" placeholder="默认 24" /></label>
            <label class="field">扫描预算（秒）<input id="discover-budget" type="number" min="10" max="600" placeholder="默认 180" /></label>
          </div>
        </details>
        <div class="hint small" style="margin-top:10px">发现完成后对象与场景自动进入清单；可到「发现」页看扫描到的界面和建议场景。拖拽 exe 文件时浏览器不暴露完整路径，请补填绝对路径。</div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn primary" data-action="submit-discover">开始发现</button>
      </div>
    </div>`;
  const drop = $("#discover-drop");
  const accept = (value) => {
    const text = String(value ?? "").trim();
    if (!text) return;
    if (/^[A-Za-z]:[\\/]/.test(text) || /\.exe$/i.test(text)) {
      $("#discover-kind").value = "winforms";
      $("#discover-exe").value = text.replace(/^file:\/\//i, "");
      if (!$("#discover-window").value) {
        $("#discover-window").value = text.split(/[\\/]/).pop().replace(/\.exe$/i, "");
      }
      syncDiscoverFields();
      toast("已填入桌面程序路径，请确认窗口标题");
    } else if (/^https?:\/\//i.test(text)) {
      $("#discover-kind").value = "web";
      $("#discover-url").value = text;
      syncDiscoverFields();
      toast("已填入网址，点「开始发现」即可");
    } else {
      toast("请拖入 http(s) 网址或 exe 路径", true);
    }
  };
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("drag-over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("drag-over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("drag-over");
    const data = event.dataTransfer;
    const file = data?.files?.[0];
    // Browsers hide the full path of dropped files; the name is still a useful hint.
    accept(file?.name || data?.getData("text/uri-list") || data?.getData("text/plain"));
  });
  $("#discover-kind").addEventListener("change", syncDiscoverFields);
}

function syncDiscoverFields() {
  const kind = $("#discover-kind")?.value ?? "web";
  const urlField = $("#discover-url-field");
  const desktopFields = $("#discover-desktop-fields");
  if (urlField) urlField.style.display = kind === "web" ? "" : "none";
  if (desktopFields) desktopFields.classList.toggle("hidden", kind !== "winforms");
}

async function submitDiscover() {
  const kind = formValue("discover-kind") || "web";
  const surfaces = formValue("discover-surfaces");
  const budget = formValue("discover-budget");
  const payload = {
    kind: "discover",
    ...(kind === "web"
      ? { url: formValue("discover-url") }
      : {
          executable: formValue("discover-exe"),
          window_title: formValue("discover-window"),
        }),
    username: formValue("discover-username") || undefined,
    password: formValue("discover-password") || undefined,
    max_surfaces: surfaces ? Number(surfaces) : null,
    budget_ms: budget ? Number(budget) * 1000 : null,
  };
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    STATE.runningSeen.add(job.id);
    $("#modal").classList.add("hidden");
    $("#jobdock-panel")?.classList.remove("hidden");
    toast("已开始发现，完成后对象与场景自动出现");
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

function formValue(id) {
  const el = document.getElementById(id);
  return el ? String(el.value ?? "").trim() : "";
}

async function submitTarget() {
  const kind = formValue("tf-kind") || "web";
  const editing = STATE.editingTargetId;
  const payload = {
    kind,
    feature: formValue("tf-feature") || undefined,
    ...(editing ? {} : {
      id: formValue("tf-id") || undefined,
      generate_scenario: document.getElementById("tf-scenario")?.checked ?? true,
    }),
    ...(kind === "web"
      ? {
          url: formValue("tf-url") || undefined,
          api_base_url: formValue("tf-api") || undefined,
          username: formValue("tf-username") || undefined,
          password: formValue("tf-password") || undefined,
          provision: formValue("tf-provision") || undefined,
          register_path: formValue("tf-register") || undefined,
        }
      : {
          executable: formValue("tf-exe") || undefined,
          window_title: formValue("tf-window") || undefined,
          process_name: formValue("tf-process") || undefined,
          api_base_url: formValue("tf-api-desktop") || undefined,
        }),
  };
  try {
    const result = await api(editing ? `/api/targets/${encodeURIComponent(editing)}` : "/api/targets", {
      method: editing ? "PATCH" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    $("#modal").classList.add("hidden");
    if (!editing) STATE.app = "";
    await loadAppOptions();
    if (parseHash().name !== "targets") go("#/targets");
    else await render();
    toast(editing
      ? `已更新 ${result.target.id}，配置覆盖项写入 apps.adhoc.yaml`
      : result.scenario_id
        ? `已新增 ${result.target.id}，冒烟场景 ${result.scenario_id} 可在场景库运行`
        : `已新增 ${result.target.id}`);
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------------- runs ---------------- */
const RUN_SORTS = {
  scenario: (run) => run.goal || run.scenario_id || run.short_id || run.id || "",
  time: (run) => Date.parse(run.started_at) || 0,
  dur: (run) => Number(run.duration_ms) || 0,
  token: (run) => Number(run.tokens) || 0,
};

function sortRunRows(rows) {
  const get = RUN_SORTS[STATE.runSort.key] ?? RUN_SORTS.time;
  const sign = STATE.runSort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = get(a);
    const bv = get(b);
    const cmp = typeof av === "string" ? av.localeCompare(String(bv)) : av - Number(bv);
    return cmp * sign;
  });
}

function sortHint(key, label) {
  const active = STATE.runSort.key === key;
  const arrow = active ? (STATE.runSort.dir === "desc" ? " ↓" : " ↑") : "";
  return `<button class="th-sort" data-action="sort-runs" data-key="${key}" aria-label="按${label}排序" title="按${label}排序">${label}${arrow}</button>`;
}

const RUN_RANGES = [
  { id: "", label: "全部时间" },
  { id: "24h", label: "近 24 小时" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "90d", label: "近 90 天" },
];

/**
 * Terminal-state mix as one bar plus a legend. The counts come from the server over the
 * *filtered* set, so the bar always explains the rows directly below it.
 */
const STACK_STATES = [
  ["achieved", "通过", "st-pass"],
  ["false_success", "假成功", "st-fail"],
  ["not_achieved", "未达成", "st-miss"],
  ["blocked", "环境阻塞", "st-blocked"],
  ["error", "错误", "st-error"],
  ["unknown", "无法判定", "st-unknown"],
];

/** Who owns the failure. `pass` is filtered too, so "show me only real defects" is one click. */
const ATTRIBUTION_LABEL = {
  pass: "通过",
  product: "产品缺陷",
  harness: "工具侧",
  environment: "环境",
  unknown: "证据不足",
};
const ATTRIBUTION_FILTERS = [
  ["product", "产品缺陷"],
  ["harness", "工具侧"],
  ["environment", "环境"],
  ["unknown", "证据不足"],
  ["pass", "通过"],
];

function attributionTag(run) {
  // A passed run has nothing to attribute; repeating "通过" on most rows is noise.
  if (!run.attribution || run.attribution === "pass") return "";
  const label = ATTRIBUTION_LABEL[run.attribution] ?? run.attribution;
  return `<div class="attr-tag" title="${esc(run.attribution_reason || "")}"><i class="at-${esc(run.attribution)}"></i>${esc(label)}</div>`;
}

function runStateBar(data) {
  const counts = data.states ?? {};
  const total = data.total ?? 0;
  if (!total) return "";
  const parts = STACK_STATES.filter(([key]) => (counts[key] ?? 0) > 0);
  const segments = parts
    .map(([key, label, cls]) => `<i class="${cls}" style="flex:${counts[key]}" title="${label} ${counts[key]} 条"></i>`)
    .join("");
  const legend = parts
    .map(([key, label, cls]) => `<span><i class="${cls}"></i>${label} <b>${counts[key]}</b></span>`)
    .join("");
  return `<div class="stack-wrap">
    <div class="stack-line"><div class="stack-bar">${segments}</div>
      <span class="muted small nowrap">${total} 条</span></div>
    <div class="stack-legend">${legend}</div>
  </div>`;
}

/**
 * Terminal states are displayed in red/amber, which makes harmless harness timeouts look like
 * product failures. This banner separates "the product failed" from "the run never reached the
 * product" using the attribution facet, and offers one-click filters so the real defects surface.
 */
function attributionBanner(data) {
  const a = data.facets?.attributions ?? {};
  const product = a.product ?? 0;
  const harness = a.harness ?? 0;
  const environment = a.environment ?? 0;
  const unknown = a.unknown ?? 0;
  const notReached = harness + environment + unknown;
  if (notReached === 0) return "";
  const active = STATE.runFilters.attribution || "";
  const btn = (value, label, n) =>
    `<button class="btn sm ${active === value ? "primary" : "ghost"}" data-action="filter-attribution" data-value="${value}">${label} ${n}</button>`;
  return `<div class="notice" style="margin:12px 0">
    <strong>非达成 ≠ 产品失败：${product} 条是产品缺陷，${notReached} 条是无效运行（应复跑）</strong>
    <div class="small">「工具侧 ${harness} + 环境 ${environment} + 证据不足 ${unknown}」没跑到产品行为或判不出结论，不计入产品失败率；红色终态只表示这次运行没通过。</div>
    <div class="row" style="gap:8px;margin-top:8px">
      ${btn("product", "只看产品缺陷", product)}
      ${btn("harness", "只看工具侧·需复跑", harness)}
      ${active ? btn("", "清除筛选", data.total_all ?? data.total) : ""}
    </div>
  </div>`;
}

/**
 * Model profiles the console can pin per job. Cached: they only change when model.yaml does,
 * and every run modal / filter reads the same copy.
 */
async function modelCatalog() {
  if (!STATE.models) {
    STATE.models = await api("/api/models").catch(() => ({ active: null, profiles: [] }));
  }
  return STATE.models;
}

/** "main · deepseek-flash" when the id differs from the name; the bare name otherwise. */
function modelLabel(name) {
  if (!name || name === "__none__") return "未记录";
  const profile = (STATE.models?.profiles ?? []).find((entry) => entry.name === name);
  return profile?.model_id && profile.model_id !== name ? `${name} · ${profile.model_id}` : name;
}

/** Options for the per-run picker: unusable profiles stay visible with the reason as suffix. */
function modelOptionsHtml(selected) {
  const profiles = STATE.models?.profiles ?? [];
  if (!profiles.length) return '<option value="">（model.yaml 未定义档案）</option>';
  const current = selected ?? STATE.models?.active ?? profiles[0].name;
  return profiles.map((entry) => {
    const label = modelLabel(entry.name) + (entry.usable ? "" : `（不可用：${entry.note ?? "配置缺失"}）`);
    return `<option value="${esc(entry.name)}" ${entry.name === current ? "selected" : ""} ${entry.usable ? "" : "disabled"}>${esc(label)}</option>`;
  }).join("");
}

async function renderRuns(id) {
  STATE.selectedRun = id || "";
  const params = new URLSearchParams();
  if (STATE.runFilters.source) params.set("source", STATE.runFilters.source);
  if (STATE.runFilters.state) params.set("state", STATE.runFilters.state);
  if (STATE.runFilters.attribution) params.set("attribution", STATE.runFilters.attribution);
  if (STATE.runFilters.model) params.set("model", STATE.runFilters.model);
  if (STATE.runFilters.range) params.set("range", STATE.runFilters.range);
  if (STATE.runFilters.q) params.set("q", STATE.runFilters.q);
  params.set("limit", String(STATE.runFilters.limit));
  await modelCatalog();
  const data = await api(`/api/runs?${params.toString()}`);
  STATE.runs = data;
  if (STATE.selectedRun) {
    STATE.runDetail = await api(`/api/runs/${encodeURIComponent(STATE.selectedRun)}`).catch(() => null);
    if (STATE.runDetail?.pricing) STATE.pricing = STATE.runDetail.pricing;
  } else {
    STATE.runDetail = null;
  }
  const states = RUN_STATE_OPTIONS;
  const csvParams = new URLSearchParams();
  if (STATE.app) csvParams.set("app", STATE.app);
  if (STATE.runFilters.source) csvParams.set("source", STATE.runFilters.source);
  if (STATE.runFilters.state) csvParams.set("state", STATE.runFilters.state);
  if (STATE.runFilters.attribution) csvParams.set("attribution", STATE.runFilters.attribution);
  if (STATE.runFilters.model) csvParams.set("model", STATE.runFilters.model);
  if (STATE.runFilters.range) csvParams.set("range", STATE.runFilters.range);
  if (STATE.runFilters.q) csvParams.set("q", STATE.runFilters.q);
  const csvHref = `/api/runs/export.csv${csvParams.toString() ? `?${csvParams}` : ""}`;
  $("#content").innerHTML = `
    <div class="card">
      <div class="filters">
        <input type="search" class="grow" placeholder="搜索场景、目标或运行 id…" value="${esc(STATE.runFilters.q)}" data-filter="q" />
        <select data-filter="source" title="按批次筛选，按类型分组">
          <option value="">全部来源（${data.sources.length} 个批次）</option>
          ${sourceOptionGroups(data.sources, STATE.runFilters.source)}
        </select>
        <select data-filter="state">
          <option value="">全部终态</option>
          ${states.map((state) => {
            const n = data.facets?.states?.[state] ?? 0;
            return `<option value="${state}" ${state === STATE.runFilters.state ? "selected" : ""}>${OUTCOMES[state][0]} ${n}</option>`;
          }).join("")}
        </select>
        <select data-filter="attribution" title="按责任方筛选：产品缺陷 / 测评工具 / 环境前置">
          <option value="">全部归因</option>
          ${ATTRIBUTION_FILTERS.map(([value, label]) => {
            const n = data.facets?.attributions?.[value] ?? 0;
            return `<option value="${value}" ${value === STATE.runFilters.attribution ? "selected" : ""}>${label} ${n}</option>`;
          }).join("")}
        </select>
        ${((data.models ?? []).length || STATE.runFilters.model) ? `<select data-filter="model" title="按这次运行使用的模型档案筛选">
          <option value="">全部模型</option>
          ${(data.models ?? []).map((name) => {
            const n = data.facets?.models?.[name] ?? 0;
            return `<option value="${esc(name)}" ${name === STATE.runFilters.model ? "selected" : ""}>${esc(modelLabel(name))} ${n}</option>`;
          }).join("")}
          ${data.facets?.models?.__none__ ? `<option value="__none__" ${STATE.runFilters.model === "__none__" ? "selected" : ""}>未记录（旧运行 / API） ${data.facets.models.__none__}</option>` : ""}
        </select>` : ""}
        <select data-filter="range" title="按开始时间筛选">
          ${RUN_RANGES.map((range) => `<option value="${range.id}" ${range.id === STATE.runFilters.range ? "selected" : ""}>${range.label}</option>`).join("")}
        </select>
        <span class="muted small" title="当前显示 / 筛选后条数（全部 ${data.total_all} 条）">${data.rows.length} / ${data.total} 条</span>
        <a class="btn sm" href="${csvHref}" download>导出 CSV</a>
      </div>
      ${runStateBar(data)}
      ${attributionBanner(data)}
      <div class="split ${STATE.runDetail ? "" : "single"}">
        <div class="table-wrap" style="max-height:calc(100vh - 296px)">
          <table class="runs-table">
            <thead><tr><th>${sortHint("scenario", "场景 / 来源")}</th><th>测试对象</th><th>终态</th><th class="num">${sortHint("dur", "耗时 · 工具")}</th><th class="num">${sortHint("token", "token")}</th><th>${sortHint("time", "时间")}</th></tr></thead>
            <tbody>${sortRunRows(data.rows).map((run) => runRow(run).replace('class="clickable"', `class="clickable ${run.id === STATE.selectedRun ? "selected" : ""}"`)).join("") || '<tr><td colspan="6"><div class="empty">没有匹配的运行</div></td></tr>'}</tbody>
          </table>
        </div>
        <div class="card detail ${STATE.runDetail ? "" : "hidden"}" id="run-detail">
          ${STATE.runDetail ? runDetailHtml(STATE.runDetail) : ""}
        </div>
      </div>
    </div>
    ${data.total > data.rows.length ? `<div class="row mt-16"><button class="btn" data-action="more-runs">加载更多 · 已显示 ${data.rows.length} / ${data.total}</button></div>` : ""}
  `;
}

/**
 * 安全护栏：这次运行用了什么策略、拦下了什么、页面里有没有试图操纵判定的文本、花了多少钱。
 * 没有 safety 块的是加护栏之前的老运行 —— 明确写出来，不冒充"零事件"。
 */
function safetySection(safety) {
  if (!safety) return "";
  const policy = safety.policy ?? {};
  const blocked = Array.isArray(safety.blocked) ? safety.blocked : [];
  const actions = Array.isArray(safety.actions) ? safety.actions : [];
  const hits = Array.isArray(safety.injection?.hits) ? safety.injection.hits : [];
  const cost = safety.cost ?? {};
  const limits = cost.limits ?? {};
  const priced = priceKnown();
  const costLabel = priced
    ? `${fmtCost(cost.cost_usd ?? 0)}${limits.max_cost_usd ? ` / 上限 ${fmtCost(limits.max_cost_usd)}` : ""}（上限来自 eval/config/safety.yaml）`
    : `未配置单价${limits.max_cost_usd ? ` · 上限 ${fmtCost(limits.max_cost_usd)} 不会触发` : ""}（模型单价为 0，无法估算费用）`;
  const destructiveLabel = { deny: "拦截", confirm: "需人工确认", allow: "允许并记录" }[policy.destructive] ?? policy.destructive ?? "—";
  return `<div class="section"><h4>安全护栏</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      <span class="tag">不可逆动作：${esc(destructiveLabel)}</span>
      <span class="tag">注入策略：${esc(policy.injection === "block" ? "发现即判不可判" : "记录")}</span>
      <span class="tag">脱敏：${esc(policy.pii ?? "—")}</span>
      <span class="tag">成本 ${priced ? fmtCost(cost.cost_usd ?? 0) : "未配置单价"}</span>
      ${policy.allow_irreversible ? '<span class="pill warn">本次显式放行不可逆动作</span>' : ""}
      ${safety.injection?.blocked ? '<span class="pill fail">因提示注入判为不可判</span>' : ""}
      ${cost.exceeded ? `<span class="pill fail">成本熔断 · ${esc(cost.exceeded)}</span>` : ""}
    </div>
    <div class="small muted" style="margin-bottom:8px">
      分级 ${actions.length} 次 · 拦截 ${blocked.length} 次 · 注入探测 ${safety.injection?.count ?? 0} 条 · 脱敏 ${safety.pii?.redactions ?? 0} 处
      · 成本 ${costLabel}
    </div>
    ${blocked.length ? `<table><thead><tr><th class="num">步</th><th>动作</th><th>级别</th><th>规则</th><th>原因</th></tr></thead>
      <tbody>${blocked.map((row) => `<tr>
        <td class="num">${esc(String(row.step ?? row.seq ?? ""))}</td>
        <td class="small mono">${esc(row.tool)}${row.label ? `<div class="cell-sub">${esc(row.label)}</div>` : ""}</td>
        <td><span class="pill ${row.level === "destructive" ? "fail" : ""}">${esc(row.level)}</span></td>
        <td class="small mono" style="white-space:nowrap">${esc(row.rule_id || "—")}</td>
        <td class="small muted">${esc(row.reason || "")}</td>
      </tr>`).join("")}</tbody></table>`
    : '<div class="small muted">没有动作被拦截。</div>'}
    ${hits.length ? `<details style="margin-top:8px"><summary class="small muted">疑似提示注入 ${hits.length} 条</summary>
      ${hits.map((hit) => `<div class="small muted" style="margin:4px 0">· ${esc(hit.id)}：${esc(hit.sample || "")}</div>`).join("")}</details>` : ""}
  </div>`;
}

/**
 * API 契约：这次运行直接打了哪些请求、期望什么状态、哪一项检查没过。
 * 没有这一段的运行不是"零个请求"，而是加契约场景之前的老运行。
 */
function apiSection(raw) {
  const cases = Array.isArray(raw.api_cases) ? raw.api_cases : [];
  const summary = raw.api_summary ?? null;
  if (!raw.api_mode && !cases.length) return "";
  const byStatus = summary?.by_status ?? {};
  return `<div class="section"><h4>API 契约（${summary ? `${summary.passed}/${summary.total} 通过` : cases.length}）</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      ${Object.entries(byStatus).map(([status, count]) => `<span class="tag">HTTP ${esc(status)} × ${count}</span>`).join("")}
      ${summary?.failed ? `<span class="pill fail">${summary.failed} 条失败</span>` : ""}
      ${summary?.blocked ? `<span class="pill warn">${summary.blocked} 条被策略拦截</span>` : ""}
      <span class="muted">不启浏览器、不调模型</span>
    </div>
    <table><thead><tr><th>用例</th><th class="num">状态</th><th>结果</th><th>说明</th></tr></thead>
      <tbody>${cases.map((item) => `<tr>
        <td><div class="mono small">${esc(item.id)}</div>
          <div class="cell-sub mono">${esc(item.method || "")} ${esc(item.url || "")}</div></td>
        <td class="num">${item.status === null ? "—" : esc(String(item.status))}<div class="cell-sub">期望 ${esc((item.expected_status || []).join("/"))}</div></td>
        <td>${item.blocked ? '<span class="pill warn">拦截</span>' : item.ok ? '<span class="pill pass">通过</span>' : '<span class="pill fail">失败</span>'}</td>
        <td class="small muted">${esc(item.detail || "")}
          ${Array.isArray(item.checks) && item.checks.length ? `<details style="margin-top:4px"><summary class="small muted">${item.checks.length} 项检查</summary>
            ${item.checks.map((check) => `<div class="small ${check.ok ? "muted" : ""}">${check.ok ? "✓" : "✕"} <span class="mono">${esc(check.id)}</span> · ${esc(check.detail || "")}</div>`).join("")}
          </details>` : ""}
        </td>
      </tr>`).join("")}</tbody></table>
  </div>`;
}

/**
 * 每步不变量：终态断言看不见的中间状态。
 * 这里最要紧的一列是"校验了几次"——声明了却没校验，和不变量成立是两件事。
 */
function invariantsSection(raw) {
  const inv = raw.invariants ?? null;
  if (!inv) return "";
  const violations = Array.isArray(inv.violations) ? inv.violations : [];
  const blocking = violations.filter((item) => item.on_fail === "fail");
  const checks = Number(inv.checks ?? 0);
  const configured = Number(inv.configured ?? 0);
  const never = configured > 0 && checks === 0;
  return `<div class="section"><h4>每步不变量（校验 ${checks} 次${violations.length ? ` · 破坏 ${violations.length} 条` : ""}）</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      ${blocking.length ? `<span class="pill fail">${blocking.length} 条破坏判定</span>` : violations.length ? '<span class="pill warn">仅提醒</span>' : checks > 0 ? '<span class="pill pass">全程成立</span>' : ""}
      ${never ? '<span class="pill fail" title="声明了不变量但没有一步可校验：这不等于成立">未校验</span>' : ""}
      ${inv.exhausted ? '<span class="pill warn" title="达到 max_checks 上限，后续步骤没有校验">已达上限</span>' : ""}
      ${inv.error ? `<span class="pill warn" title="${esc(inv.error)}">探测失败</span>` : ""}
      <span class="tag">声明 ${configured} 条</span>
      <span class="tag">实际校验 ${inv.evaluated ?? 0} 条</span>
      ${inv.violation_count > violations.length ? `<span class="tag">累计 ${inv.violation_count} 次不成立</span>` : ""}
      <span class="muted">每个动作之后校验，不是只在终态</span>
    </div>
    ${inv.error ? `<div class="small muted">${esc(inv.error)}</div>` : ""}
    ${violations.length ? `<table><thead><tr><th>不变量</th><th class="num">首次破坏</th><th>判定</th><th>当时的状态</th></tr></thead>
      <tbody>${violations.map((item) => `<tr>
        <td class="mono small">${esc(item.id)}</td>
        <td class="num">第 ${esc(String(item.step ?? "—"))} 步${item.repeats ? `<div class="cell-sub">另有 ${esc(String(item.repeats))} 次</div>` : ""}</td>
        <td>${item.on_fail === "fail" ? '<span class="pill fail">破坏</span>' : '<span class="pill warn">提醒</span>'}</td>
        <td class="small muted">${esc(item.detail || "")}</td>
      </tr>`).join("")}</tbody></table>` : ""}
  </div>`;
}

/**
 * 视觉回归：这次运行截了哪几张、跟基线比差多少、基线是新建还是需要确认。
 * 差异是"要看一眼"的证据，不是产品判定——除非场景声明了 gate，那时它才拦发布。
 */
function visualSection(raw) {
  const visual = raw.visual ?? null;
  if (!visual) return "";
  const shots = Array.isArray(visual.shots) ? visual.shots : [];
  if (visual.unsupported_reason) {
    return `<div class="section"><h4>视觉回归</h4>
      <div class="small muted">未执行：${esc(visual.unsupported_reason)}</div></div>`;
  }
  if (!shots.length) return "";
  const summary = visual.summary ?? {};
  const label = { match: "匹配", diff: "差异", size_mismatch: "尺寸不一致", config_changed: "配置变化", new: "新基线", skipped: "跳过", evidence: "证据图", error: "失败" };
  const pill = { match: "pass", diff: "fail", size_mismatch: "fail", config_changed: "warn", new: "", skipped: "", evidence: "", error: "warn" };
  const fileUrl = (rel) => (typeof rel === "string" && rel.startsWith("eval/") ? `/files/${rel}` : null);
  const evidenceOnly = visual.evidence_only === true;
  const diffed = shots.filter((item) => (item.status === "diff" || item.status === "size_mismatch" || item.status === "config_changed") && fileUrl(item.current));
  const evidenceShots = shots.filter((item) => item.status === "evidence" && fileUrl(item.current));
  const stepShots = Array.isArray(visual.step_shots) ? visual.step_shots : [];
  const prune = visual.prune ?? null;
  const gate = visual.gate ?? null;
  const blocking = Array.isArray(gate?.blocking) ? gate.blocking : [];
  const gatePill = evidenceOnly
    ? '<span class="tag" title="桌面 CUA 图像缩放且 DPI 未知，不参与像素比对">仅证据 · 不比对</span>'
    : !gate?.enabled
      ? '<span class="tag" title="没有声明 visual.gate：差异只是证据，不拦发布">未入门禁</span>'
      : blocking.length
        ? `<span class="pill fail" title="这些截图命中了门禁状态">门禁拦住 ${blocking.length} 张</span>`
        : '<span class="pill pass">门禁通过</span>';
  const staleLimit = Number(visual.max_baseline_age_days ?? 90);
  const stale = shots.filter((item) => typeof item.age_days === "number" && item.age_days > staleLimit);
  const heading = evidenceOnly
    ? `视觉证据（${shots.length} 张桌面窗口图）`
    : `视觉回归（${summary.matched ?? 0}/${summary.total ?? shots.length} 匹配）`;
  return `<div class="section"><h4>${heading}</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      ${gatePill}
      ${evidenceOnly ? "" : `<span class="tag">匹配 ${summary.matched ?? 0}</span>
      <span class="tag">新基线 ${summary.new ?? 0}</span>`}
      ${summary.diffs ? `<span class="pill fail">差异 ${summary.diffs}</span>` : ""}
      ${summary.config_changed ? `<span class="pill warn">配置变化 ${summary.config_changed}</span>` : ""}
      ${summary.evidence ? `<span class="tag">证据图 ${summary.evidence}</span>` : ""}
      ${stepShots.length ? `<span class="tag">每步截图 ${stepShots.length} 张</span>` : ""}
      ${prune && !prune.dry_run && prune.removed?.length ? `<span class="tag" title="开跑前清理的过期基线">已清理过期基线 ${prune.removed.length}</span>` : ""}
      ${summary.skipped ? `<span class="tag">跳过 ${summary.skipped}</span>` : ""}
      ${summary.errors ? `<span class="pill warn">截图失败 ${summary.errors}</span>` : ""}
      ${stale.length ? `<span class="tag" title="基线偏旧，比对的是历史页面">基线 ${stale.length} 张超过 ${staleLimit} 天</span>` : ""}
      <span class="muted">${evidenceOnly ? "CUA 窗口图 · 参数冻结 · DPI 未知（@0x）" : `像素比对 · 基线按 浏览器+视口+缩放 分桶${gate?.enabled ? ` · 门禁状态 ${(gate.on ?? []).join("/")}` : ""}`}</span>
    </div>
    <table><thead><tr><th>截图</th><th>结果</th><th class="num">差异</th><th class="num">基线年龄</th><th>基线键</th><th>说明</th></tr></thead>
      <tbody>${shots.map((item) => `<tr>
        <td><div class="mono small">${esc(item.id)}</div>
          <div class="cell-sub">${esc(String(item.width ?? "—"))}×${esc(String(item.height ?? "—"))}</div></td>
        <td><span class="pill ${pill[item.status] ?? ""}">${esc(label[item.status] ?? item.status)}</span>
          ${item.blocking ? '<span class="pill fail" title="这张截图命中了视觉门禁">门禁</span>' : ""}</td>
        <td class="num">${item.status === "match" || item.status === "new" || item.status === "evidence" ? "—" : `${((item.changed_ratio ?? 0) * 100).toFixed(3)}%<div class="cell-sub">允许 ${((item.threshold ?? 0) * 100).toFixed(3)}%</div>`}</td>
        <td class="num">${typeof item.age_days === "number" ? `${item.age_days} 天` : "—"}</td>
        <td class="small mono" style="white-space:nowrap">${esc(item.key || "—")}</td>
        <td class="small muted">${esc(item.detail || "")}</td>
      </tr>`).join("")}</tbody></table>
    ${diffed.length ? `<div class="row" style="margin-top:10px;gap:10px;flex-wrap:wrap">${diffed.map((item) => {
      const current = fileUrl(item.current);
      const diff = fileUrl(item.diff);
      const baseline = fileUrl(item.baseline);
      return `<figure style="margin:0;flex:0 0 auto">
        <img src="${esc(current)}" alt="截图 ${esc(item.id)} 的当前状态" style="max-width:240px;border:1px solid var(--border);border-radius:6px;display:block">
        <figcaption class="small muted" style="margin-top:4px">${esc(item.id)} 当前${diff ? ` · <a href="${esc(diff)}" target="_blank" rel="noreferrer">差异图</a>` : ""}${baseline ? ` · <a href="${esc(baseline)}" target="_blank" rel="noreferrer">基线</a>` : ""}</figcaption>
      </figure>`;
    }).join("")}</div>` : ""}
    ${evidenceShots.length ? `<div class="row" style="margin-top:10px;gap:10px;flex-wrap:wrap">${evidenceShots.map((item) => {
      const cap = item.evidence_capture ?? {};
      return `<figure style="margin:0;flex:0 0 auto">
        <img src="${esc(fileUrl(item.current))}" alt="桌面窗口证据图 ${esc(item.id)}" style="max-width:240px;border:1px solid var(--border);border-radius:6px;display:block">
        <figcaption class="small muted" style="margin-top:4px">${esc(item.id)} · 长边 ${esc(String(cap.max_long_edge ?? "—"))} / ${esc(String(cap.scale ?? "—"))}× · 不参与比对</figcaption>
      </figure>`;
    }).join("")}</div>` : ""}
    ${stepShots.length ? `<details style="margin-top:10px"><summary class="small">每步截图（${stepShots.length} 张，仅证据）</summary>
      <div class="row" style="margin-top:8px;gap:10px;flex-wrap:wrap">${stepShots.filter((item) => item.status === "captured" && fileUrl(item.file)).map((item) => {
        return `<figure style="margin:0;flex:0 0 auto">
          <img src="${esc(fileUrl(item.file))}" alt="第 ${item.step} 步 ${esc(item.shot_id)}" style="max-width:180px;border:1px solid var(--border);border-radius:6px;display:block">
          <figcaption class="small muted" style="margin-top:4px">第 ${item.step} 步 · ${esc(item.shot_id)}</figcaption>
        </figure>`;
      }).join("") || '<span class="muted small">没有成功落盘的截图</span>'}</div>
      ${stepShots.some((item) => item.status === "error") ? `<div class="small muted" style="margin-top:6px">失败：${esc(stepShots.filter((item) => item.status === "error").map((item) => `第 ${item.step} 步 ${item.shot_id}（${item.detail}）`).join("；"))}</div>` : ""}
    </details>` : ""}
  </div>`;
}

/**
 * 可访问性：axe 查到什么、键盘能不能用、以及自动化根本没看的部分。
 * 第三块不是补充说明——没有它，"0 项违规"会被读成"可访问"。
 */
function perfSection(raw) {
  const perf = raw.perf ?? null;
  if (!perf) return "";
  if (perf.unsupported_reason) {
    return `<div class="section"><h4>性能预算</h4>
      <div class="small muted">未执行：${esc(perf.unsupported_reason)}</div></div>`;
  }
  if (perf.status === "error") {
    return `<div class="section"><h4>性能预算</h4>
      <div class="small muted">采集失败：${esc(perf.detail || "未知原因")}</div></div>`;
  }
  const m = perf.metrics ?? null;
  const violations = Array.isArray(perf.violations) ? perf.violations : [];
  const unmeasured = Array.isArray(perf.unmeasured) ? perf.unmeasured : [];
  const slow = Array.isArray(perf.slow_resources) ? perf.slow_resources : [];
  const budgetKeys = Object.keys(perf.budget ?? {});
  const statusPill = perf.status === "fail"
    ? `<span class="pill fail">${violations.length} 项超预算</span>`
    : budgetKeys.length === 0
      ? '<span class="tag" title="没有声明 budget：只采集，不设门槛">仅采集</span>'
      : '<span class="pill pass">未超预算</span>';
  const fmt = (value, unit) => (value === null || value === undefined ? "—" : `${value}${unit}`);
  const rows = [
    ["TTFB", fmt(m?.ttfb_ms, " ms")],
    ["DOMContentLoaded", fmt(m?.dom_content_loaded_ms, " ms")],
    ["LCP", fmt(m?.lcp_ms, " ms")],
    ["CLS", fmt(m?.cls, "")],
    ["请求 p50 / p95", `${fmt(m?.resource_p50_ms, "")} / ${fmt(m?.resource_p95_ms, " ms")}`],
    ["传输", fmt(m?.transfer_kb, " KB")],
    ["长任务", `${fmt(m?.long_task_count, " 个")} / ${fmt(m?.long_task_total_ms, " ms")}`],
  ];
  return `<div class="section"><h4>性能预算</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      ${statusPill}
      ${perf.enforced ? '<span class="tag">enforce=on</span>' : '<span class="tag" title="超预算只记录，不改变产品判定">enforce=off</span>'}
      ${budgetKeys.length ? `<span class="tag">预算 ${budgetKeys.map((key) => `${esc(key)}=${esc(String(perf.budget[key]))}`).join(" · ")}</span>` : ""}
      <span class="tag">${esc(String(perf.environment?.documents ?? 0))} 个文档</span>
      ${perf.environment && perf.environment.observer_installed === false ? '<span class="pill warn">观察器未装上：数字不可信</span>' : ""}
    </div>
    <table><thead><tr><th>指标</th><th class="num">实测</th></tr></thead>
      <tbody>${rows.map(([label, value]) => `<tr><td>${esc(label)}</td><td class="num">${esc(value)}</td></tr>`).join("")}</tbody></table>
    ${violations.length ? `<div style="margin-top:8px"><table><thead><tr><th>预算项</th><th class="num">实测</th><th class="num">预算</th></tr></thead>
      <tbody>${violations.map((item) => `<tr>
        <td class="mono small">${esc(item.key)}</td>
        <td class="num">${esc(String(item.actual))}</td>
        <td class="num">${esc(String(item.budget))}</td>
      </tr>`).join("")}</tbody></table></div>` : ""}
    ${unmeasured.length ? `<div class="small" style="margin-top:8px">
      <span class="pill warn" title="预算写了但指标没采到：不能算通过">${unmeasured.length} 项预算无法判定</span>
      ${unmeasured.map((item) => `<span class="tag">${esc(item.key)}：${esc(item.reason || "未采集")}</span>`).join(" ")}
    </div>` : ""}
    ${slow.length ? `<details style="margin-top:8px"><summary class="small muted">最慢的 ${slow.length} 个请求</summary>
      ${slow.map((item) => `<div class="small muted mono" style="margin:3px 0">${esc(String(item.duration_ms))} ms · ${esc(String(item.transfer_kb))} KB · ${esc(item.url)}</div>`).join("")}
    </details>` : ""}
    ${(perf.notes ?? []).length ? `<div class="small muted" style="margin-top:6px">${perf.notes.map((note) => `· ${esc(note)}`).join("<br>")}</div>` : ""}
  </div>`;
}

function faultsSection(raw) {
  const faults = raw.faults ?? null;
  if (!faults || !Array.isArray(faults.declared) || faults.declared.length === 0) return "";
  const hits = Array.isArray(faults.hits) ? faults.hits : [];
  const unmatched = Array.isArray(faults.unmatched) ? faults.unmatched : [];
  const hitCount = new Map(hits.map((hit) => [hit.rule, hit.count]));
  return `<div class="section"><h4>故障注入</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      <span class="tag">${faults.declared.length} 条规则</span>
      ${unmatched.length ? `<span class="pill warn" title="声明了但一次都没命中：要么流程没走到，要么 glob 写错了">${unmatched.length} 条未命中</span>` : '<span class="pill pass">全部命中</span>'}
    </div>
    <table><thead><tr><th>规则</th><th>动作</th><th>匹配</th><th class="num">命中</th></tr></thead>
      <tbody>${faults.declared.map((rule) => {
        const count = hitCount.get(rule.rule) ?? 0;
        return `<tr>
          <td class="mono small">${esc(rule.rule)}</td>
          <td class="small">${esc(rule.action)}</td>
          <td class="small mono">${esc(rule.match)}</td>
          <td class="num">${count === 0 ? '<span class="pill warn">0</span>' : esc(String(count))}</td>
        </tr>`;
      }).join("")}</tbody></table>
    <div class="small muted" style="margin-top:6px">注入规则的命中数是证据：「我注入了 500」只有在命中计数非零时才算发生过。</div>
  </div>`;
}

function a11ySection(raw) {
  const a11y = raw.a11y ?? null;
  if (!a11y) return "";
  if (a11y.unsupported_reason) {
    return `<div class="section"><h4>可访问性</h4>
      <div class="small muted">未执行：${esc(a11y.unsupported_reason)}</div></div>`;
  }
  const summary = a11y.summary ?? {};
  const findings = Array.isArray(a11y.violations) ? a11y.violations : [];
  const incomplete = Array.isArray(a11y.incomplete) ? a11y.incomplete : [];
  const coverage = a11y.coverage ?? {};
  const manual = Array.isArray(coverage.manual_list) ? coverage.manual_list : [];
  const kb = summary.keyboard ?? null;
  const impactLabel = { critical: "严重", serious: "高", moderate: "中", minor: "低" };
  const impactTone = { critical: "fail", serious: "fail", moderate: "warn", minor: "" };
  const statusPill = a11y.status === "fail"
    ? `<span class="pill fail">${summary.failing ?? 0} 项达到失败门槛</span>`
    : a11y.status === "error"
      ? `<span class="pill warn">扫描失败</span>`
      : '<span class="pill pass">未达失败门槛</span>';
  const detailUrl = typeof a11y.file === "string" && a11y.file.startsWith("eval/") ? `/files/${a11y.file}` : null;
  const kbIssues = kb ? (kb.no_indicator ?? 0) + (kb.obscured ?? 0) + (kb.off_screen ?? 0) : 0;
  return `<div class="section"><h4>可访问性${summary.violations ? `（${summary.violations} 类违规）` : ""}</h4>
    <div class="row small" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      ${statusPill}
      <span class="tag">规则 ${esc(String(summary.rules_checked ?? 0))} 条</span>
      ${["critical", "serious", "moderate", "minor"].filter((level) => summary.by_impact?.[level]).map((level) => `<span class="tag">${esc(impactLabel[level])} ${summary.by_impact[level]}</span>`).join("")}
      ${kvChip(kb)}
      ${summary.incomplete ? `<span class="pill warn" title="axe 无法判定，需要人工复核">待人工复核 ${summary.incomplete}</span>` : ""}
      ${a11y.status === "error" ? `<span class="pill warn">${esc(a11y.detail || "扫描失败")}</span>` : ""}
    </div>
    <div class="small muted" style="margin-bottom:8px">
      引擎 ${esc(a11y.engine?.name ?? "axe-core")} ${esc(a11y.engine?.version ?? "")} · 标签 ${esc((a11y.tags ?? []).join(" / "))}
      · <b>自动化只覆盖 ${esc(String(coverage.automated ?? 0))}/${esc(String(coverage.criteria_total ?? 0))} 条 WCAG 2.2 A/AA 准则</b>，其余 ${esc(String(coverage.manual ?? 0))} 条本次完全没有自动检查
      ${coverage.note ? ` · ${esc(coverage.note)}` : ""}
    </div>
    ${findings.length ? `<table><thead><tr><th>规则</th><th>影响</th><th class="num">节点</th><th>准则</th><th>首个位置</th></tr></thead>
      <tbody>${findings.map((item) => `<tr>
        <td><div class="mono small">${esc(item.id)}</div><div class="cell-sub">${esc(item.help || "")}</div></td>
        <td><span class="pill ${impactTone[item.impact] ?? ""}">${esc(impactLabel[item.impact] ?? item.impact)}</span></td>
        <td class="num">${esc(String(item.nodes_count ?? 0))}</td>
        <td class="small mono">${esc((item.wcag ?? []).join("、") || "—")}</td>
        <td class="small muted">${item.help_url ? `<a href="${esc(item.help_url)}" target="_blank" rel="noreferrer">规则说明</a>` : "—"}</td>
      </tr>`).join("")}</tbody></table>` : '<div class="small muted">没有达到失败门槛的违规（注意：这不等同于页面可访问）。</div>'}
    ${kb && kbIssues ? `<div class="small" style="margin-top:8px">
      ${kb.no_indicator ? `<span class="pill fail">${kb.no_indicator} 个焦点元素没有可见的焦点指示</span> ` : ""}
      ${kb.obscured ? `<span class="pill warn">${kb.obscured} 个焦点元素被遮挡</span> ` : ""}
      ${kb.off_screen ? `<span class="pill warn">${kb.off_screen} 个焦点元素跑到视口外</span>` : ""}
    </div>` : ""}
    ${incomplete.length ? `<details style="margin-top:8px"><summary class="small muted">待人工复核 ${incomplete.length} 条（axe 判不了，未计入通过）</summary>
      ${incomplete.map((item) => `<div class="small muted" style="margin:3px 0">· <span class="mono">${esc(item.id)}</span> ${esc(item.help || "")} · ${esc(String(item.nodes_count ?? 0))} 个节点</div>`).join("")}
    </details>` : ""}
    ${manual.length ? `<details style="margin-top:6px"><summary class="small muted">自动化没覆盖的 ${manual.length} 条准则（必须人工检查）</summary>
      <div class="row small" style="margin-top:6px;flex-wrap:wrap;gap:4px">
        ${manual.map((item) => `<span class="tag" title="${esc(item.id)} ${esc(item.level)}">${esc(item.id)} ${esc(item.title || "")}</span>`).join("")}
      </div>
    </details>` : ""}
    ${detailUrl ? `<div class="small muted" style="margin-top:8px"><a href="${esc(detailUrl)}" target="_blank" rel="noreferrer">完整报告（节点选择器 / 键盘轨迹）</a></div>` : ""}
  </div>`;
}

function kvChip(kb) {
  if (!kb) return "";
  if (kb.ok === false) return '<span class="pill warn" title="键盘探测没跑完，Tab 次数不代表页面没有可聚焦元素">键盘探测未完成</span>';
  // `lost_focus` is not shown: in Chromium focus leaves the document after the last control,
  // so printing it would make every correct page look suspicious.
  const parts = [`Tab ${kb.tab_stops ?? 0} 次`];
  if (kb.tabbable_expected !== undefined) parts.push(`可聚焦 ${kb.tabbable_expected}`);
  if (kb.truncated) parts.push("达到上限");
  return `<span class="tag" title="键盘遍历：Tab 实际停靠数 / 页面可聚焦控件数 / 是否因上限提前结束">${esc(parts.join(" · "))}</span>`;
}

function runDetailHtml(detail) {
  const { summary, raw, trace, files } = detail;
  const judge = raw.judge ?? null;
  const expects = Array.isArray(raw.expect) ? raw.expect : [];
  const stepResults = Array.isArray(raw.step_results) ? raw.step_results : [];
  const feedback = Array.isArray(raw.feedback) ? raw.feedback : [];
  const finalText = typeof raw.agent_final_text === "string" ? raw.agent_final_text : "";

  // "Why did this fail" is the reason someone opens a run. Put that answer first; the tool
  // timing table and artifact list are supporting evidence and belong below the fold.
  const judgeSection = judge ? `<div class="section"><h4>目标复核明细</h4>
      <div class="row" style="margin-bottom:6px">${judge.achieved ? '<span class="pill pass">判定达成</span>' : '<span class="pill fail">判定未达成</span>'}
        <span class="muted small">${esc(judge.model_id || "")} · ${esc(String(judge.prompt_version ?? ""))}${judge.same_family === true ? " · 与 agent 同模型（自我复核）" : ""}</span></div>
      ${(judge.reasons ?? []).map((reason) => `<div class="small" style="margin:4px 0">· ${esc(reason)}</div>`).join("")}
      ${(judge.evidence ?? []).length ? `<details style="margin-top:6px"><summary class="small muted">证据 ${judge.evidence.length} 条</summary>
        ${judge.evidence.map((item) => `<div class="small muted" style="margin:3px 0">– ${esc(item)}</div>`).join("")}</details>` : ""}
    </div>` : "";
  const feedbackSection = feedback.length ? `<div class="section"><h4>本次记录的需求（${feedback.length}）</h4>
      ${feedback.map((item) => {
        const [kindLabel, kindTone] = FB_KIND[item.kind] ?? [item.kind, "muted"];
        const [severityLabel, severityTone] = FB_SEVERITY[item.severity] ?? [item.severity, "muted"];
        return `<div class="fb-mini">
          <div class="row" style="gap:6px"><span class="pill ${severityTone}">${esc(severityLabel)}</span>
            <span class="pill ${kindTone}">${esc(kindLabel)}</span><span class="small">${esc(item.summary)}</span></div>
          ${item.detail ? `<div class="small muted" style="margin-top:4px">${esc(item.detail)}</div>` : ""}
          ${item.suggestion ? `<div class="small muted" style="margin-top:3px">期望：${esc(item.suggestion)}</div>` : ""}
          <div class="cell-sub">第 ${item.step ?? 0} 步${item.where ? ` · ${esc(item.where)}` : ""}</div>
        </div>`;
      }).join("")}
    </div>` : "";
  const verdictSection = (raw.product_reason || judgeSection || feedbackSection)
    ? `<div class="section"><h4>判定结论</h4>
        ${raw.product_reason ? `<div class="small" style="margin-bottom:8px"><span class="pill fail">失败原因</span> ${esc(raw.product_reason)}</div>` : ""}
        ${judgeSection}${feedbackSection}
      </div>`
    : "";
  return `
    <div class="detail-head">
      <div class="detail-head-top">
        <h3 class="detail-title" title="${esc(summary.goal || summary.scenario_id || summary.short_id || summary.id)}">${esc(summary.goal || summary.scenario_id || summary.short_id || summary.id)}</h3>
        <span class="row" style="gap:2px;flex:0 0 auto">
          <button class="icon-btn" data-action="copy-run-link" data-id="${esc(summary.id)}" title="复制这次运行的链接" aria-label="复制链接"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M6.4 9.6a2.8 2.8 0 0 0 4 0l1.9-1.9a2.8 2.8 0 0 0-4-4l-1 1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M9.6 6.4a2.8 2.8 0 0 0-4 0L3.7 8.3a2.8 2.8 0 0 0 4 4l1-1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
          <button class="icon-btn" data-action="close-detail" title="关闭" aria-label="关闭">×</button>
        </span>
      </div>
      <div class="row" style="margin-top:4px">${outcomePill(summary.state)}${judgePill(summary.judge)}
        ${summary.oracle ? `<span class="tag" title="${esc(ORACLE_HELP[summary.oracle] ?? "判定来源")}">${esc(summary.oracle)}</span>` : ""}
        ${raw.step_mode ? `<span class="tag">固定步骤</span>` : ""}
        ${raw.api_mode ? `<span class="tag">API 契约</span>` : ""}
        ${raw.visual?.unsupported_reason ? `<span class="tag" title="${esc(raw.visual.unsupported_reason)}">视觉未覆盖</span>` : raw.visual?.gate?.enabled && raw.visual?.gate?.blocking?.length ? `<span class="pill fail">视觉门禁拦住 ${raw.visual.gate.blocking.length}</span>` : raw.visual?.summary?.diffs ? `<span class="pill fail">视觉差异 ${raw.visual.summary.diffs}</span>` : raw.visual ? `<span class="tag">视觉回归</span>` : ""}
        ${raw.invariants && (raw.invariants.checks ?? 0) === 0 ? '<span class="pill fail" title="声明了每步不变量但一次都没校验">不变量未校验</span>' : raw.invariants && raw.invariants.violations?.some((item) => item.on_fail === "fail") ? `<span class="pill fail">不变量破坏 ${raw.invariants.violations.filter((item) => item.on_fail === "fail").length}</span>` : raw.invariants ? '<span class="tag">每步不变量</span>' : ""}
        ${raw.perf?.status === "fail" ? `<span class="pill fail">性能 ${raw.perf.violations?.length ?? 0}</span>` : ""}
        ${raw.faults?.unmatched?.length ? `<span class="tag" title="有注入规则一次都没命中">注入未命中 ${raw.faults.unmatched.length}</span>` : ""}
        ${raw.a11y?.status === "fail" ? `<span class="pill fail" title="可访问性有违规达到失败门槛">可访问性 ${raw.a11y.summary?.failing ?? ""}</span>` : raw.a11y?.status === "pass" ? '<span class="tag">可访问性已扫</span>' : ""}
        ${raw.login_wall?.detected ? `<span class="pill warn" title="${esc(raw.login_wall.evidence || "")}">需要登录</span>` : ""}</div>
      <div class="cell-sub truncate" style="margin-top:4px" title="${esc(`${summary.scenario_id || ""} · ${summary.id}`)}">${esc(summary.scenario_id || "—")} · ${esc(summary.short_id || summary.id)}${summary.repeat_total > 1 ? ` · r${summary.repeat_index || 1}/${summary.repeat_total}` : ""}</div>
    </div>
    <div class="detail-body">
      ${verdictSection}
      <dl class="kv">
        <dt>测试对象</dt><dd>${esc(summary.app)} · ${esc(summary.platform === "desktop" ? "桌面程序" : "网站")}</dd>
        <dt>功能</dt><dd>${esc(summary.feature || "—")}</dd>
        <dt>耗时</dt><dd>${fmtDur(summary.duration_ms)}${summary.env_ms !== null && summary.env_ms !== undefined
          ? `<span class="muted small"> · 环境 ${fmtDur(summary.env_ms)} / agent ${fmtDur(summary.agent_ms)}</span>` : ""}</dd>
        <dt>工具 / 步数</dt><dd>${summary.tools_called} / ${summary.steps}${summary.tool_errors ? ` · <span class="pill fail">${summary.tool_errors} 错误</span>` : ""}</dd>
        <dt>seed</dt><dd>${summary.seed ?? "—"}</dd>
        <dt>模型档案</dt><dd>${raw.api_mode ? '<span class="muted">不适用（API 契约运行未调用模型）</span>' : summary.model_profile ? esc(modelLabel(summary.model_profile)) : '<span class="muted">未记录（加模型选择前的老运行）</span>'}</dd>
        <dt>开始时间</dt><dd>${fmtTime(summary.started_at)}</dd>
        <dt>目录</dt><dd class="mono">${esc(summary.dir)}</dd>
        ${raw.login_wall?.detected ? `<dt>登录墙</dt><dd class="small">${esc(raw.login_wall.evidence || "页面停在登录/验证流程")}<div class="muted">登录态缺失或失效，这次失败不计入产品缺陷；先 <span class="mono">npm run auth -- --app ${esc(summary.app)}</span> 保存登录态再重跑。</div></dd>` : ""}
        ${(() => {
          const usage = raw.token_usage ?? raw.metrics?.tokens ?? null;
          const judgeUsage = usage?.judge ?? raw.judge?.usage ?? null;
          if (!usage?.agent && !judgeUsage) return "";
          const total = usage?.total ?? { total_tokens: 0, cost_usd: 0, input: 0, output: 0 };
          const cell = (u) => u ? `${fmtTokens(u.total_tokens)} tok · ${fmtCostOrUnset(u.cost_usd)}` : "—";
          return `<dt>token 消耗</dt><dd>${cell(total)}
            <div class="small muted" style="margin-top:4px">
              agent ${cell(usage?.agent)}${judgeUsage ? ` · 复核 ${cell(judgeUsage)}` : ""}
              <br>输入 ${fmtTokens(total.input)} / 输出 ${fmtTokens(total.output)}
              ${usage?.agent?.cache_read ? ` / 缓存读 ${fmtTokens(usage.agent.cache_read)}` : ""}
              · ${priceKnown() ? "成本为配置价估算，非账单" : "模型单价未配置，成本无法估算"}
            </div></dd>`;
        })()}
      </dl>

      ${summary.tool_duration_ms?.n ? `<div class="section"><h4>工具耗时分解</h4>
        <div class="small muted" style="margin-bottom:8px">工具调用 ${summary.tool_duration_ms.n} 次共 ${fmtDur(summary.tool_duration_ms.total_ms)}，占 agent 段 ${fmtPct(summary.tool_duration_ms.share_of_agent, 0)}；其余为模型推理与写盘。</div>
        <table><thead><tr><th>工具</th><th class="num">次数</th><th class="num">总耗时</th><th class="num">p50</th><th class="num">p95</th></tr></thead>
        <tbody>${summary.tool_duration_ms.by_tool.map((item) => `<tr>
          <td class="mono small">${esc(item.tool)}</td><td class="num">${item.calls}</td>
          <td class="num">${fmtDur(item.total_ms)}</td><td class="num">${fmtDur(item.p50_ms)}</td>
          <td class="num">${fmtDur(item.p95_ms)}</td></tr>`).join("")}</tbody></table>
      </div>` : ""}

      <div class="row mt-16" style="flex-wrap:wrap">
        <button class="btn primary sm" data-action="repro-run" data-id="${esc(summary.id || summary.run_id)}">复现这次运行</button>
        <button class="btn sm" data-action="save-baseline" data-id="${esc(summary.id || summary.run_id)}">保存为基线</button>
        <button class="btn sm" data-action="regress-run" data-id="${esc(summary.id || summary.run_id)}">回归对比</button>
        <button class="btn sm" data-action="report-run" data-id="${esc(summary.id)}">测试报告</button>
        <button class="btn sm" data-action="copy" data-text="${esc(summary.dir)}">复制目录</button>
      </div>
      <div class="hint" style="margin-top:6px">复现沿用这次运行的 seed 与配置。</div>
      <div id="workflow-result" class="hint" style="margin-top:8px"></div>

      ${stepResults.length ? `<div class="section"><h4>固定步骤（${stepResults.filter((item) => item.status === "pass").length}/${stepResults.length} · 失败即停）</h4>
        <table><thead><tr><th class="num">#</th><th>动作</th><th>结果</th><th>说明</th></tr></thead>
        <tbody>${stepResults.map((item) => `<tr>
          <td class="num">${esc(String(item.index ?? ""))}</td>
          <td class="small mono">${esc(item.label || item.action || "")}</td>
          <td>${item.status === "pass" ? '<span class="pill pass">通过</span>' : item.status === "skipped" ? '<span class="pill">跳过</span>' : '<span class="pill fail">失败</span>'}</td>
          <td class="small muted">${esc(item.detail || "")}</td>
        </tr>`).join("")}</tbody></table></div>` : ""}

      ${expects.length ? `<div class="section"><h4>断言（${expects.filter((item) => item.ok).length}/${expects.length}）</h4>
        <table><tbody>${expects.map((item) => `<tr>
          <td style="width:34px">${item.ok ? '<span class="pill pass">✓</span>' : '<span class="pill fail">✕</span>'}</td>
          <td><div class="mono">${esc(item.type)}</div><div class="cell-sub">${esc(item.detail || "")}</div></td>
        </tr>`).join("")}</tbody></table></div>` : ""}

      ${apiSection(raw)}
      ${invariantsSection(raw)}
      ${visualSection(raw)}
      ${perfSection(raw)}
      ${faultsSection(raw)}
      ${a11ySection(raw)}

      ${safetySection(raw.safety)}

      ${trace ? `<div class="section"><h4>执行轨迹（${trace.events} 事件${trace.truncated ? " · 已截断" : ""}）</h4>
        <div class="row small muted" style="margin-bottom:8px">
          <span>工具错误 ${trace.tool_errors}</span><span>拦截 ${trace.denied}</span><span>前台不符 ${trace.wrong_foreground}</span>
        </div>
        <ul class="timeline">${trace.timeline.slice(0, 40).map((event) => {
          const cls = event.type === "denied" || event.type === "wrong_foreground" ? "denied" : event.type === "receipt" ? "receipt" : event.type === "action" ? "action" : "";
          const marker = event.type === "action" ? "→" : event.type === "receipt" ? "✓" : event.type === "denied" ? "⛔" : "·";
          return `<li class="${cls}"><span class="marker">${marker}</span><div>
            <span class="tool">${esc(event.tool || event.type || "")}</span>
            <span class="muted small">${esc(event.actor || "")}</span>
            ${event.args ? `<div class="args">${esc(JSON.stringify(event.args).slice(0, 160))}</div>` : ""}
          </div></li>`;
        }).join("") || '<li class="muted">无轨迹事件</li>'}</ul>
      </div>` : ""}

      ${finalText ? `<div class="section"><h4>最终回复</h4><pre class="log">${esc(finalText.slice(0, 1600))}</pre></div>` : ""}

      <div class="section"><h4>产物文件</h4>
        ${files.map((file) => `<div class="spread small" style="padding:3px 0"><span class="mono">${esc(file.name)}</span><span class="muted">${fmtBytes(file.size)}</span></div>`).join("")}
        <div class="hint" style="margin-top:6px">轨迹：${esc(detail.trace_file || "—")}</div>
      </div>
    </div>`;
}

/* ---------------- stability ---------------- */
const FLAKE_CLASS = {
  stable_pass: ["稳定通过", "pass"],
  stable_fail: ["稳定失败", "fail"],
  flaky: ["时好时坏", "warn"],
  inconclusive: ["不确定", "muted"],
  single: ["单次", "muted"],
  pending: ["未完成", "muted"],
};

function flakePill(label) {
  if (!label) return '<span class="pill muted">—</span>';
  const [text, tone] = FLAKE_CLASS[label] ?? [label, "muted"];
  return `<span class="pill ${tone}">${esc(text)}</span>`;
}

function ownerCell(row) {
  return `<input class="owner-input" data-owner="${esc(row.scenario_id)}" value="${esc(row.owner)}" placeholder="未指派" title="指派负责人（写入 eval/flaky.json）" />`;
}

/**
 * Quarantine state, including who overrode the automatic rule.
 *
 * Without this the console and `flaky.md` would disagree: a released scenario shows "观察" here
 * and "release 生效" in the report, and nobody can tell which one to trust.
 */
function quarantineCell(row) {
  const override = row.quarantine_override;
  if (!override) {
    return row.quarantined ? '<span class="pill warn">已隔离</span>' : '<span class="pill muted">观察</span>';
  }
  const reason = `声明于 ${fmtTime(override.claimed_at)}：${override.reason}${override.until ? `（到期 ${override.until}）` : ""}`;
  if (override.state === "falsified") {
    return `<span class="pill warn" title="${esc(reason)} · 声明后又有 ${override.flaky_after_claim} 个 flaky 批次">已隔离 · 解除被证伪</span>`;
  }
  if (override.action === "hold") {
    return `<span class="pill warn" title="${esc(reason)}">人工保持隔离</span>`;
  }
  if (override.state === "expired") {
    return `<span class="pill muted" title="${esc(reason)}">解除已过期</span>`;
  }
  return `<span class="pill ok" title="${esc(reason)}">已声明修好（未隔离）</span>`;
}

async function renderStability() {
  const data = await api(`/api/stability?days=${STATE.stabilityDays}`);
  STATE.stability = data;
  renderNavCounts();
  const t = data.totals;
  const days = data.days ?? [];
  const maxJudged = Math.max(1, ...days.map((day) => day.judged));
  const trend = days.map((day) => {
    const height = Math.max(4, Math.round((day.judged / maxJudged) * 76));
    const flakyHeight = day.judged ? Math.round((day.flaky / day.judged) * 100) : 0;
    return `<div class="trend-col" title="${esc(day.date)}：可判定 ${day.judged} 个批次 · 波动 ${day.flaky} · ${fmtPct(day.flake_rate)}">
      <div class="trend-bar" style="height:${height}px">${flakyHeight ? `<i style="height:${flakyHeight}%"></i>` : ""}</div>
      <div class="trend-x">${esc(day.date.slice(5))}</div>
    </div>`;
  }).join("");
  // A 14-column chart with two bars is mostly white space and reads as "broken", so switch to
  // a plain day list until there are enough days to see a direction.
  const activeDays = days.filter((day) => (day.judged ?? 0) > 0);
  const trendBlock = activeDays.length >= 4
    ? `<div class="trend">${trend}</div>`
    : `<div class="trend-list">${activeDays.map((day) => `<div class="trend-item">
        <b>${day.judged}</b>
        <span class="muted">个批次 · ${esc(day.date.slice(5))}</span>
        ${day.flaky ? `<span class="pill warn">波动 ${day.flaky}</span>` : '<span class="pill pass">稳定</span>'}
      </div>`).join("")}</div>
      <div class="hint" style="margin-top:8px">窗口内只有 ${activeDays.length} 天有可判定批次，还看不出趋势；下面是逐日明细。</div>`;
  const runOfBatch = new Map((data.batches ?? []).map((batch) => [batch.batch_id, batch.run_ids[0]]));

  // Per-target trend: one shared scale across rows so bar height is comparable between
  // objects. Days with no judged batch are dropped rather than drawn as misleading zero bars.
  const appTrends = data.by_app ?? [];
  const maxAppJudged = Math.max(1, ...appTrends.flatMap((row) => (row.days ?? []).map((day) => day.judged ?? 0)));
  const appTrendRows = appTrends.map((row) => {
    const active = (row.days ?? []).filter((day) => (day.judged ?? 0) > 0).slice(-14);
    const spark = active.length
      ? `<div class="trend mini">${active.map((day) => {
        const height = Math.max(3, Math.round(((day.judged ?? 0) / maxAppJudged) * 30));
        const flakyHeight = day.judged ? Math.round((day.flaky / day.judged) * 100) : 0;
        return `<div class="trend-col" title="${esc(day.date)}：可判定 ${day.judged} · 波动 ${day.flaky} · ${fmtPct(day.flake_rate)}">
          <div class="trend-bar" style="height:${height}px">${flakyHeight ? `<i style="height:${flakyHeight}%"></i>` : ""}</div>
          <div class="trend-x">${esc(day.date.slice(5))}</div>
        </div>`;
      }).join("")}</div>`
      : '<span class="muted small">无重复批次</span>';
    return `<div class="app-trend-row">
      <div class="app-trend-name"><strong>${esc(row.app)}</strong>
        <div class="cell-sub">${row.runs} 次运行 · ${row.scenarios} 个场景</div></div>
      ${spark}
      <div class="app-trend-num"><span class="muted small">可判定</span><b>${row.judged}</b></div>
      <div class="app-trend-num"><span class="muted small">波动率</span><b>${row.judged ? fmtPct(row.flake_rate) : "—"}</b></div>
      <div class="app-trend-num"><span class="muted small">有效通过</span><b>${row.judged ? fmtPct(row.effective_pass_rate) : "—"}</b></div>
      <div class="app-trend-num app-trend-when muted small">${row.last_run_at ? fmtTime(row.last_run_at) : "—"}</div>
    </div>`;
  }).join("");

  const unstableRows = (data.unstable ?? []).map((row) => {
    const runId = runOfBatch.get(row.flaky_batch_ids[0]);
    return `<tr>
      <td><div class="cell-main truncate" style="max-width:280px">${esc(row.scenario_id)}</div>
        <div class="cell-sub">${esc(row.app)} · ${esc(row.platform)}</div></td>
      <td class="num">${row.judged}<span class="muted small"> / ${row.batches}</span></td>
      <td class="num">${row.pass_runs}<span class="muted"> / </span>${row.fail_runs}${row.unknown_runs ? `<span class="muted"> / ${row.unknown_runs}?</span>` : ""}</td>
      <td class="num"><strong>${fmtPct(row.flake_rate)}</strong></td>
      <td class="num">${fmtPct(row.effective_pass_rate)}</td>
      <td class="muted small nowrap">${row.last_flake_at ? fmtTime(row.last_flake_at) : "—"}</td>
      <td>${quarantineCell(row)}</td>
      <td>${ownerCell(row)}</td>
      <td class="num">${runId ? `<a class="small" href="#/runs/${encodeURIComponent(runId)}">证据</a>` : ""}</td>
    </tr>`;
  }).join("");

  const evidenceRows = (data.flaky_batches ?? []).map((batch) => {
    const d = batch.duration_stats ?? {};
    return `<tr>
    <td><div class="cell-main mono truncate" style="max-width:220px" title="${esc(batch.batch_id)}">${esc(batch.batch_id)}</div>
      <div class="cell-sub">${esc(batch.source)}</div></td>
    <td class="small">${esc(batch.scenario_id)}</td>
    <td class="num">${batch.counts.pass} / ${batch.found}<div class="cell-sub">repeat ${batch.declared}</div></td>
    <td>${flakePill(batch.flake_class)}</td>
    <td class="num" title="合计 ${fmtDur(batch.duration_ms)}">${fmtDur(d.p50_ms)}<div class="cell-sub">max ${fmtDur(d.max_ms)}</div></td>
    <td class="muted small nowrap">${fmtTime(batch.ended_at)}</td>
    <td>${(batch.run_ids ?? []).slice(0, 3).map((id) => `<a class="mono" href="#/runs/${encodeURIComponent(id)}" title="${esc(id)}">${esc(id.slice(-12))}</a>`).join(" ") || "—"}</td>
  </tr>`; }).join("");

  // Wall-clock distribution per scenario. The track is scaled to the slowest max in view so
  // rows are comparable; solid blue = min→p50 (the typical attempt), amber = p50→max (the tail).
  const slowest = data.slowest ?? [];
  const durScale = Math.max(1, ...slowest.map((row) => row.duration_stats?.max_ms ?? 0));
  const durationRows = slowest.map((row) => {
    const d = row.duration_stats ?? {};
    const sp = row.duration_split ?? { n: 0 };
    const hot = (d.spread ?? 0) >= 3;
    const at = (ms) => Math.min(100, ((ms ?? 0) / durScale) * 100);
    const from = at(d.min_ms);
    const mid = at(d.p50_ms);
    const to = at(d.max_ms);
    // A single run has min === p50 === max, which would draw a zero-width bar and look broken.
    const single = to - from < 1.2;
    return `<tr>
      <td><div class="cell-main truncate" style="max-width:260px">${esc(row.scenario_id)}</div>
        <div class="cell-sub">${d.n ?? 0} 次运行${row.judged ? ` · ${row.judged} 个可判定批次` : ""}</div></td>
      <td><div class="dur-bar" title="min ${fmtDur(d.min_ms)} · p50 ${fmtDur(d.p50_ms)} · max ${fmtDur(d.max_ms)}">
        <i style="left:${from.toFixed(1)}%;width:${(single ? 1.2 : Math.max(0, mid - from)).toFixed(1)}%"></i><u style="left:${mid.toFixed(1)}%;width:${(single ? 0 : Math.max(0, to - mid)).toFixed(1)}%"></u></div></td>
      <td class="num">${sp.n ? `${fmtDur(sp.env_p50_ms)}<div class="cell-sub">占 ${Math.round(sp.env_share * 100)}% · ${sp.n}/${d.n ?? 0} 次</div>` : '<span class="muted">—</span>'}</td>
      <td class="num">${sp.n ? fmtDur(sp.agent_p50_ms) : '<span class="muted">—</span>'}</td>
      <td class="num muted">${fmtDur(d.min_ms)}</td>
      <td class="num">${fmtDur(d.p50_ms)}</td>
      <td class="num"><strong>${fmtDur(d.p95_ms)}</strong></td>
      <td class="num">${fmtDur(d.max_ms)}</td>
      <td class="num">${hot ? `<span class="pill warn">${d.spread}×</span>` : `<span class="muted">${d.spread ?? 0}×</span>`}</td>
    </tr>`;
  }).join("");

  // Per-day wall clock and the pass/fail cross-tab: "are slow runs more likely to fail?".
  const durationDays = days.filter((day) => (day.duration_stats?.n ?? 0) > 0);
  const durationDayTags = durationDays.map((day) =>
    `<span class="tag" title="${esc(day.date)} 共 ${day.duration_stats.n} 次运行">${esc(day.date.slice(5))} · p50 ${fmtDur(day.duration_stats.p50_ms)} / p95 ${fmtDur(day.duration_stats.p95_ms)}</span>`,
  ).join(" ");
  const dv = t.duration_by_verdict ?? {};
  const crossRows = (["pass", "fail", "unknown"]).map((verdict) => {
    const d = dv[verdict] ?? { n: 0 };
    return `<tr>
      <td>${verdict === "pass" ? '<span class="pill pass">通过</span>' : verdict === "fail" ? '<span class="pill fail">失败</span>' : '<span class="pill muted">无法判定</span>'}</td>
      <td class="num">${d.n}</td>
      <td class="num muted">${d.n ? fmtDur(d.min_ms) : "—"}</td>
      <td class="num">${d.n ? fmtDur(d.p50_ms) : "—"}</td>
      <td class="num"><strong>${d.n ? fmtDur(d.p95_ms) : "—"}</strong></td>
      <td class="num">${d.n ? fmtDur(d.max_ms) : "—"}</td>
      <td class="num">${d.n ? `${d.spread}×` : "—"}</td>
    </tr>`;
  }).join("");


  $("#content").innerHTML = `
    <div class="card stat-strip cols-4">
      <div class="stat"><div class="label">${statIco('<path d="M4 5h12M4 10h12M4 15h7"/>')}可判定批次</div><div class="value">${t.judged}</div>
        <div class="foot">窗口内 ${t.batches} 个批次 · 单次 ${t.single} 个不参与判定${t.pending ? ` · 未完成 ${t.pending}` : ""}</div></div>
      <div class="stat"><div class="label">${statIco('<path d="M3 10h3l2-4.2 3 8.4 2-4.2h4"/>', "amber")}波动率</div><div class="value">${t.judged ? fmtPct(t.flake_rate) : "—"}</div>
        <div class="foot">${t.flaky} 个波动批次 · 重复覆盖 ${fmtPct(t.repeat_coverage, 1)}</div></div>
      <div class="stat"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2"/><path d="M7.2 10.2l1.9 1.9 3.7-4"/>', "green")}有效通过率</div><div class="value">${t.judged ? fmtPct(t.effective_pass_rate) : "—"}</div>
        <div class="foot">波动批次不计入分母 · 未剔除时 ${fmtPct(t.raw_pass_rate)}</div></div>
      <div class="stat"><div class="label">${statIco('<path d="M10 3.2l5 2v4.6c0 3-2 5-5 6.2-3-1.2-5-3.2-5-6.2V5.2l5-2z"/>', "violet")}隔离场景</div><div class="value">${(data.quarantined ?? []).length}</div>
        <div class="foot">稳定失败 ${t.stable_fail} 个批次 · 不靠重跑转绿</div></div>
    </div>

    ${t.repeat_coverage < 0.2 ? `<div class="card notice mt-16">
      <strong>重复执行覆盖率仅 ${fmtPct(t.repeat_coverage, 1)}</strong>
      <div class="small">波动率只代表重复跑过的 ${t.judged} 个批次。补跑：<span class="mono">npm run eval -- run --scenario &lt;id&gt;</span>。</div>
    </div>` : ""}

    <div class="card mt-16">
      <div class="card-head"><h2>波动趋势</h2>
        <span class="muted small">${activeDays.length >= 4
          ? `柱高＝当天可判定批次，橙色＝波动 · 近 ${data.window_days} 天`
          : `按天列出可判定批次 · 近 ${data.window_days} 天`}</span></div>
      <div class="card-body">
        ${t.judged || days.some((day) => day.batches)
          ? trendBlock
          : `<div class="empty">窗口内没有运行记录${data.latest_batch_at ? `，最近一次是 ${fmtTime(data.latest_batch_at)}，可把窗口调大` : ""}。</div>`}
        <div class="row small muted" style="margin-top:10px;gap:16px;flex-wrap:wrap">
          <span>稳定通过 ${t.stable_pass}</span><span>稳定失败 ${t.stable_fail}</span>
          <span>波动 ${t.flaky}</span><span>不确定 ${t.inconclusive}</span>
        </div>
        <div class="row small muted" style="margin-top:8px;gap:6px;flex-wrap:wrap">
          <span style="margin-right:4px">按天耗时</span>${durationDayTags || '<span class="muted">窗口内没有可用耗时</span>'}
        </div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>按对象稳定率趋势</h2>
        <span class="muted small">各对象共用一套柱高刻度 · 橙色＝波动 · 近 ${data.window_days} 天</span></div>
      <div class="card-body">
        ${appTrendRows || '<div class="empty">窗口内没有测试对象数据。</div>'}
        <div class="hint" style="margin-top:10px">「无重复批次」的对象只有单次运行，不能计算波动率；补齐 <span class="mono">--repeat</span> 后才会出现趋势。</div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>耗时与判定交叉</h2>
        <span class="muted small">按产品判定分组</span></div>
      <div class="table-wrap">
        <table><thead><tr><th>判定</th><th class="num">运行数</th><th class="num">最短</th><th class="num">中位</th><th class="num">p95</th><th class="num">最长</th><th class="num">倍差</th></tr></thead>
        <tbody>${crossRows}</tbody></table>
      </div>
      <div class="card-body small muted">
        ${t.slow_failure_ratio > 0
          ? `失败组中位是成功组的 <strong>${t.slow_failure_ratio}×</strong>${t.slow_failure_ratio > 1.2 ? "，失败整体更慢" : "，差异不明显"}；相关不等于因果。`
          : "样本不足，不做结论。"}
        <span title="工具耗时分解覆盖 ${t.tool_duration?.runs ?? 0}/${t.runs} 次运行">· 工具耗时中位占 agent 段 ${fmtPct(t.tool_duration?.share_p50, 1)}</span>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>耗时分布</h2>
        <span class="muted small">全部 ${t.duration_stats?.n ?? 0} 次 · p50 ${fmtDur(t.duration_stats?.p50_ms)} / p95 ${fmtDur(t.duration_stats?.p95_ms)}</span></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>场景</th><th>中位 → 最长</th><th class="num">环境中位</th><th class="num">agent 中位</th><th class="num">最短</th><th class="num">中位</th><th class="num">p95</th><th class="num">最长</th><th class="num">倍差</th></tr></thead>
          <tbody>${durationRows || '<tr><td colspan="9"><div class="empty">窗口内没有可用的耗时数据。</div></td></tr>'}</tbody>
        </table>
      </div>
      <div class="card-body small muted">蓝＝最快→中位，橙＝中位→最长；环境＝起停服务/浏览器，agent＝模型推理与工具调用；p95 为最近秩，样本少时等于最慢一次。</div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>最不稳定场景</h2>
        <span class="muted small">按波动批次排序 · 有效通过率跳过波动批次</span></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>场景</th><th class="num">可判定 / 批次</th><th class="num">通过 / 失败</th><th class="num">波动率</th>
            <th class="num">有效通过率</th><th>最近波动</th><th>隔离</th><th>负责人</th><th></th></tr></thead>
          <tbody>${unstableRows || '<tr><td colspan="9"><div class="empty">窗口内没有出现波动批次——要么很稳，要么还没有重复执行。</div></td></tr>'}</tbody>
        </table>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>波动批次明细</h2>
        <span class="muted small">${(data.flaky_batches ?? []).length} 个批次 · 同批次内通过/失败混在一起才算波动</span></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>批次</th><th>场景</th><th class="num">通过 / 尝试</th><th>分类</th><th class="num">中位 / 最长</th><th>时间</th><th>运行</th></tr></thead>
          <tbody>${evidenceRows || '<tr><td colspan="7"><div class="empty">没有波动批次</div></td></tr>'}</tbody>
        </table>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>口径</h2>
        <span class="muted small">命令行等价于 <span class="mono">npm run flaky</span> · 产物 eval/flaky.json + eval/flaky.md</span></div>
      <div class="card-body stack">
        ${(data.notes ?? []).map((note) => `<div class="small muted">· ${esc(note)}</div>`).join("")}
        <div class="hint">窗口 <select data-stability="days">
          ${[7, 14, 30].map((value) => `<option value="${value}" ${value === STATE.stabilityDays ? "selected" : ""}>最近 ${value} 天</option>`).join("")}
        </select></div>
      </div>
    </div>`;
}

/* ---------------- judge quality ---------------- */
const JUDGE_VERDICT = {
  ok: ["通过", "pass"],
  below_threshold: ["未达门槛", "fail"],
  insufficient_sample: ["样本不足", "warn"],
  not_scored: ["未计分", "muted"],
  dry_run: ["仅校验", "muted"],
};
const JUDGE_LABEL = { achieved: "达成", not_achieved: "未达成", insufficient: "证据不足", pending: "未标注" };

function judgeNum(value, digits = 3) {
  return value === null || value === undefined ? "—" : Number(value).toFixed(digits);
}

/**
 * Judgement quality: the calibration report (κ on a labelled set) next to what the runs
 * actually recorded. Two different questions — "is the judge right" and "is the judge
 * independent" — so they are shown as two blocks instead of one blended score.
 */
async function renderJudgeQuality() {
  const data = await api("/api/judge");
  const cal = data.calibration?.report ?? null;
  const runs = data.runs;
  const golden = data.golden;
  const [verdictText, verdictTone] = cal ? JUDGE_VERDICT[cal.verdict] ?? [cal.verdict, "muted"] : ["未校准", "muted"];
  // A κ of 0.82 on 11 scored cases is a direction, not a certificate. The gate for "may I
  // quote this number" is the sample, not the point estimate — so the sample decides the
  // colour of the first card, and an unmissable banner sits above it.
  const minSample = 30;
  const scored = cal ? cal.totals.scored : 0;
  const sampleEnough = !!cal && cal.verdict !== "insufficient_sample" && cal.verdict !== "not_scored" && scored >= minSample;
  const notQuotable = !!cal && !sampleEnough;
  const insufficientJudged = cal
    ? cal.cases.filter((item) => item.label === "insufficient" && item.judge_achieved !== null)
    : [];
  const insufficientYes = insufficientJudged.filter((item) => item.judge_achieved).length;
  const mismatch = cal ? cal.cases.filter((item) => item.matches === false) : [];
  const recordedFamily = runs.same_family + runs.independent;
  const sameShareRecorded = recordedFamily ? runs.same_family / recordedFamily : null;
  const double = runs.agreement.agree + runs.agreement.disagree;

  const metricIcons = {
    kappa: '<path d="M4 15l4-5 3 3 5-7"/><path d="M4 4v12h12"/>',
    sample: '<circle cx="8" cy="7" r="2.6"/><path d="M3 16c0-2.6 2.2-4.2 5-4.2s5 1.6 5 4.2"/><path d="M14 13h4M16 11v4"/>',
    agree: '<path d="M4 10l4 4 8-9"/>',
    matrix: '<path d="M4 4h12v12H4z"/><path d="M4 9.4h12M9.4 4v12"/>',
  };
  const stats = `
    ${notQuotable
      ? `<div class="notice" style="margin-bottom:16px"><strong>κ 不可引用：可计分样本 ${scored} 条，少于 ${minSample} 条</strong>
        <div class="small">下面的 κ 与查准/查全/特异度只用于定位问题，不构成判定合格的证据；补足 ${minSample} 条人工标注后再引用。混淆矩阵的原始条数仍可看。</div></div>`
      : ""}
    <div class="card stat-strip">
      <div class="stat"><div class="label">${statIco(metricIcons.kappa, sampleEnough && cal.metrics.kappa !== null && cal.metrics.kappa >= cal.min_kappa ? "green" : "amber")}κ（Cohen）</div>
        <div class="value ${notQuotable ? "muted" : ""}">${judgeNum(cal?.metrics.kappa)}${notQuotable ? '<span class="muted small"> · 不可引用</span>' : ""}</div>
        <div class="foot">${notQuotable ? `样本不足，不可引用 · 需 ≥ ${minSample} 条` : `门槛 ≥ ${cal ? cal.min_kappa : 0.75} · PABAK ${judgeNum(cal?.metrics.pabak)}`}</div></div>
      <div class="stat"><div class="label">${statIco(metricIcons.sample, sampleEnough ? "" : "amber")}可计分样本</div>
        <div class="value">${cal ? cal.totals.scored : 0}</div>
        <div class="foot">门槛 ≥ ${minSample} 条 · 已标注 ${golden.labeled} 条${sampleEnough ? "" : `，还差 ${Math.max(0, minSample - scored)} 条`}</div></div>
      <div class="stat"><div class="label">${statIco(metricIcons.agree, sameShareRecorded !== null && sameShareRecorded >= 0.5 ? "amber" : "green")}自我复核占比</div>
        <div class="value">${sameShareRecorded === null ? "—" : fmtPct(sameShareRecorded, 0)}</div>
        <div class="foot">${recordedFamily ? `${runs.same_family} / ${recordedFamily} 条已记录` : "还没有记录该字段的运行"} · ${runs.unknown_family} 条旧运行未记录</div></div>
      <div class="stat"><div class="label">${statIco(metricIcons.matrix)}两次判定</div>
        <div class="value">${double ? `${runs.agreement.agree}<span class="muted"> / </span>${runs.agreement.disagree}` : "—"}</div>
        <div class="foot">一致 / 不一致 · 不一致记为未定</div></div>
    </div>`;

  const calibrationBody = cal
    ? `<div class="card-body stack">
        <div class="row">
          <span class="pill ${verdictTone}">${esc(verdictText)}</span>
          <span class="muted small">prompt <span class="mono">${esc(cal.prompt_version)}</span> · judge <span class="mono">${esc(cal.model_id ?? "未运行")}</span>${cal.same_family ? "（与 agent 同模型）" : ""} · ${cal.consistency === "double" ? "双跑" : "单跑"} · ${cal.age_hours !== undefined ? `${cal.age_hours}h 前` : ""}</span>
        </div>
        <table>
          <thead><tr><th>混淆矩阵</th><th class="num">judge 判达成</th><th class="num">judge 判未达成</th></tr></thead>
          <tbody>
            <tr><td>人标达成</td><td class="num">${cal.matrix.tp}</td><td class="num">${cal.matrix.fn}</td></tr>
            <tr><td>人标未达成</td><td class="num">${cal.matrix.fp}</td><td class="num">${cal.matrix.tn}</td></tr>
          </tbody>
        </table>
        ${notQuotable
          ? `<div class="small muted">查准 ${fmtPct(cal.metrics.precision)} · 查全 ${fmtPct(cal.metrics.recall)} · 特异度 ${fmtPct(cal.metrics.specificity)} · 原始一致率 ${fmtPct(cal.metrics.accuracy)}<span class="tag">样本不足，仅供定位</span></div>`
          : `<div class="small muted">查准 ${fmtPct(cal.metrics.precision)} · 查全 ${fmtPct(cal.metrics.recall)} · 特异度 ${fmtPct(cal.metrics.specificity)} · 原始一致率 ${fmtPct(cal.metrics.accuracy)}</div>`}
        ${insufficientJudged.length ? `<div class="small muted">标为「证据不足」的 ${insufficientJudged.length} 条里，judge 判了 ${insufficientYes} 条达成（应报「无法判定」而不是猜一个）</div>` : ""}
        ${mismatch.length ? `<div class="small">与人标不一致：${mismatch.map((item) => `<span class="tag">${esc(item.id)}</span>`).join("")}</div>` : ""}
        ${(cal.warnings ?? []).map((warn) => `<div class="hint">· ${esc(warn)}</div>`).join("")}
        <div class="hint">报告 <span class="mono">${esc(data.calibration?.file ?? "")}</span> · 重跑 <span class="mono">npm run eval -- judge-calibrate</span>；先 <span class="mono">--dry-run</span> 校验校准集</div>
      </div>`
    : `<div class="empty">还没有校准报告。先 <span class="mono">npm run eval -- judge-calibrate --dry-run</span> 校验校准集，再正式跑一次得到 κ。</div>`;

  const modelRows = runs.models.map((row) => `<tr>
      <td class="mono small">${esc(row.model_id)}</td>
      <td class="num">${row.runs}</td>
      <td class="num">${row.same_family ? fmtPct(row.same_family / row.runs, 0) : "—"}</td>
    </tr>`).join("");

  $("#content").innerHTML = `
    ${stats}
    <div class="card mt-16">
      <div class="card-head"><h2>校准</h2>
        <span class="muted small">人工标注的终态集 → κ；原始一致率在类别失衡时会虚高，主结论看 κ</span></div>
      ${calibrationBody}
    </div>
    <div class="card mt-16">
      <div class="card-head"><h2>运行侧判定</h2>
        <span class="muted small">记录了 judge 结果 ${runs.judged} / ${runs.total} 条运行 · 判定失败 ${runs.errors} 条</span></div>
      <div class="card-body">
        <table>
          <thead><tr><th>judge 模型</th><th class="num">运行数</th><th class="num">自我复核占比</th></tr></thead>
          <tbody>${modelRows || '<tr><td colspan="3" class="muted">还没有记录</td></tr>'}</tbody>
        </table>
        <div class="small muted mt-16">两次判定：一致 ${runs.agreement.agree} · 不一致 ${runs.agreement.disagree} · 单跑 ${runs.agreement.single} · 未记录 ${runs.agreement.unknown}；未记录模型的旧运行 ${runs.unknown_family} 条</div>
        <div class="hint">这里的「记录了 judge 结果」只表示运行写了 judge 字段，不等于「通过/未达成」：纯硬断言场景不调 judge，仍是有效判定。分母 ${runs.total} 与「总览」的运行总数一致（已去重）。</div>
      </div>
    </div>
    <div class="card mt-16">
      <div class="card-head"><h2>校准集</h2>
        <span class="muted small">${esc(golden.dir)} · ${golden.files} 个文件 · ${golden.cases} 条用例</span></div>
      <div class="card-body stack">
        <div class="row">
          <span class="pill pass">已标注 ${golden.labeled}</span>
          <span class="pill ${golden.pending ? "warn" : "muted"}">待标注 ${golden.pending}</span>
          <span class="pill muted">证据不足 ${golden.insufficient}</span>
        </div>
        ${golden.error ? `<div class="hint">读取失败：${esc(golden.error)}</div>` : ""}
        ${(data.hints ?? []).map((hint) => `<div class="hint">· ${esc(hint)}</div>`).join("")}
        <div class="small muted">收割真实终态：<span class="mono">npm run eval -- judge-calibrate --harvest eval/runs</span>（label 为 pending，需人工标注）</div>
      </div>
    </div>`;
  renderNavCounts();
}

/* ---------------- experiments ---------------- */
async function renderExperiments(id) {
  STATE.selectedExperiment = id || "";
  STATE.experiments = await api("/api/experiments");
  STATE.experimentDetail = STATE.selectedExperiment
    ? await api(`/api/experiments/${encodeURIComponent(STATE.selectedExperiment)}`).catch(() => null)
    : null;
  const variant = STATE.experiments.filter((exp) => exp.kind === "variant");
  const ablation = STATE.experiments.filter((exp) => exp.kind === "ablation");
  const matrix = STATE.experiments.filter((exp) => exp.kind === "matrix");

  const variantRows = variant.map((exp) => `
    <tr class="clickable ${exp.id === STATE.selectedExperiment ? "selected" : ""}" data-action="open-exp" data-id="${esc(exp.id)}">
      <td><div class="cell-main">${esc(exp.experiment_id)}</div><div class="cell-sub">${esc(exp.batch)}</div></td>
      <td><span class="tag">${esc(TIER_LABEL[exp.tier] ?? exp.tier ?? "—")}</span></td>
      <td class="num">${exp.runs}</td>
      <td>${exp.arms.map((arm) => `<span class="tag" title="未达成率">${esc(arm.arm)} · ${fmtPct(arm.not_achieved_rate, 0)}</span>`).join(" ")}</td>
      <td>${exp.decision ? decisionPill(exp.decision.label) : "—"}</td>
      <td>${exp.guardrails_pass === null ? '<span class="muted">—</span>' : exp.guardrails_pass ? '<span class="pill pass">通过</span>' : '<span class="pill fail">未过</span>'}</td>
      <td class="muted small">${fmtTime(exp.started_at)}</td>
    </tr>`).join("");

  const ablationRows = ablation.map((exp) => `
    <tr class="clickable ${exp.id === STATE.selectedExperiment ? "selected" : ""}" data-action="open-exp" data-id="${esc(exp.id)}">
      <td><div class="cell-main">${esc(exp.experiment_id)}</div><div class="cell-sub">${esc(exp.batch)}</div></td>
      <td>${exp.arms.map((arm) => `<span class="tag">${esc(arm.arm)} · ${arm.achieved_rate === null ? "—" : fmtPct(arm.achieved_rate, 0)}</span>`).join(" ")}
        <div class="cell-sub">重复提交 ${exp.arms.map((arm) => `${esc(arm.arm)} ${fmtPct(arm.duplicate_submit_rate, 0)}`).join(" · ")}</div></td>
      <td class="small">${esc(metricLabel(exp.decision?.metric))}</td>
      <td>${exp.decision ? decisionPill(exp.decision.label) : "—"}</td>
      <td class="num">${exp.runs}</td>
      <td class="muted small">${fmtTime(exp.started_at)}</td>
    </tr>`).join("");

  const matrixRows = matrix.map((exp) => `
    <tr class="clickable ${exp.id === STATE.selectedExperiment ? "selected" : ""}" data-action="open-exp" data-id="${esc(exp.id)}">
      <td><div class="cell-main">${esc(exp.experiment_id)}</div><div class="cell-sub">${esc(exp.batch)}</div></td>
      <td>${exp.arms.map((arm) => `<span class="tag" title="达成率">${esc(arm.arm)} · ${arm.achieved_rate === null ? "—" : fmtPct(arm.achieved_rate, 0)}</span>`).join(" ")}</td>
      <td>${exp.decision ? decisionPill(exp.decision.label) : "—"}</td>
      <td class="num">${exp.decision ? fmtPct(exp.decision.point_estimate, 0) : "—"}</td>
      <td class="num">${exp.runs}</td>
      <td class="muted small">${fmtTime(exp.started_at)}</td>
    </tr>`).join("");

  $("#content").innerHTML = `
    <div class="card">
      <div class="card-head"><h2>产品变体实验</h2>
        <span class="muted small">A/B 对比 · 预注册 + 配对 · ${variant.length} 个 · 试点只给信号</span></div>
      <div class="table-wrap">
        <table><thead><tr><th>实验 / 批次</th><th>层级</th><th class="num">运行数</th><th>分组（未达成率）</th><th>决策</th><th>护栏</th><th>时间</th></tr></thead>
        <tbody>${variantRows || '<tr><td colspan="7"><div class="empty">暂无产品变体实验</div></td></tr>'}</tbody></table>
      </div>
    </div>
    <div class="card mt-16">
      <div class="card-head"><h2>工具层消融（harness）</h2>
        <span class="muted small">只换输入节奏，同对象同场景 · ${ablation.length} 个 · 只做归因</span></div>
      <div class="table-wrap">
        <table><thead><tr><th>场景 / 批次</th><th>分组（达成率）</th><th>主指标</th><th>结论</th><th class="num">运行数</th><th>时间</th></tr></thead>
        <tbody>${ablationRows || '<tr><td colspan="6"><div class="empty">暂无消融记录</div></td></tr>'}</tbody></table>
      </div>
      <div class="card-body small muted">回答「缺陷是否由驱动方式造成」，只用于归因，不参与上线判定。</div>
    </div>
    <div class="card mt-16">
      <div class="card-head"><h2>兼容性矩阵</h2>
        <span class="muted small">只换浏览器 × 视口 · ${matrix.length} 个 · 只做兼容性诊断</span></div>
      <div class="table-wrap">
        <table><thead><tr><th>对象 / 场景</th><th>单元（达成率）</th><th>结论</th><th class="num">极差</th><th class="num">运行数</th><th>时间</th></tr></thead>
        <tbody>${matrixRows || '<tr><td colspan="6"><div class="empty">暂无矩阵记录 · npm run matrix</div></td></tr>'}</tbody></table>
      </div>
      <div class="card-body small muted">换浏览器或窗口大小，结果是否变化；「存在差异」需人工确认是兼容性还是环境波动。</div>
    </div>
    <div class="card detail ${STATE.experimentDetail ? "" : "hidden"}">
      ${STATE.experimentDetail ? experimentDetailHtml(STATE.experimentDetail) : ""}
    </div>`;
}

function matrixDetailHtml(detail) {
  const cells = detail.cells ?? [];
  const spread = typeof detail.achieved_rate_spread === "number" ? fmtPct(detail.achieved_rate_spread, 0) : "不可比";
  const divergent = Array.isArray(detail.divergent_cells) ? detail.divergent_cells : [];
  const rows = cells.map((cell) => `
    <tr>
      <td class="cell-main">${esc(cell.browser)} @ ${esc(cell.viewport)}</td>
      <td class="num">${cell.runs ?? 0}</td>
      <td class="num">${cell.valid_runs ?? 0}</td>
      <td class="num">${fmtPct(cell.achieved_rate ?? 0, 0)}</td>
      <td>${Object.entries(cell.outcomes ?? {}).map(([key, value]) => `<span class="tag">${esc(OUTCOMES[key]?.[0] ?? key)} ${value}</span>`).join(" ")}</td>
      <td class="num">${cell.environment_errors ?? 0}</td>
    </tr>`).join("");
  return `
    <div class="detail-head">
      <strong>${esc(detail.app_id)} / ${esc(detail.scenario_id)} · 兼容性矩阵</strong>
      <span class="muted small">画像 ${esc(detail.persona_id || "—")} · 每单元 ${detail.repeat ?? 1} 次 · ${fmtTime(detail.started_at)}</span>
    </div>
    <div class="section"><h4>单元结果</h4>
      <div class="table-wrap"><table><thead><tr><th>浏览器 @ 视口</th><th class="num">运行数</th><th class="num">有效</th><th class="num">达成率</th><th>结果分布</th><th class="num">环境错误</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    </div>
    <div class="section"><h4>结论</h4>
      <dl class="spread">
        <dt>达成率极差</dt><dd>${spread}</dd>
        <dt>差异单元</dt><dd>${divergent.length ? divergent.map((name) => `<code>${esc(name)}</code>`).join("、") : "无，各单元一致"}</dd>
        <dt>口径</dt><dd>同场景 / 画像 / seed，只改浏览器与视口；工具失败与无法判定计为无效，不算产品失败</dd>
      </dl>
    </div>
    <div class="card-body small muted">这是诊断信号，不是上线判定；差异单元需人工确认。</div>`;
}

function experimentDetailHtml(detail) {
  if (detail.app_id && Array.isArray(detail.cells) && detail.cells.every((cell) => cell && typeof cell.browser === "string")) {
    return matrixDetailHtml(detail);
  }
  const arms = Object.entries(detail.arms ?? {});
  const decision = detail.decision ?? {};
  const isAblation = detail.pacing_window_ms !== undefined || arms.some(([, value]) => "achieved_rate" in (value ?? {}));
  // Older ablation summaries only keyed counts by arm; without expected_arm a signed difference
  // would contradict the verdict (e.g. "+1" next to "反向").
  const directed = typeof decision.expected_arm === "string" && typeof decision.control_arm === "string";
  const config = detail.config ?? {};
  const guardrails = detail.guardrails ?? { checks: [] };
  const strata = Array.isArray(detail.strata) ? detail.strata : [];
  const bootstrap = detail.bootstrap ?? {};
  const head = `
    <div class="detail-head">
      <div class="spread"><h3>${esc(detail.experiment_id ?? detail.scenario_id ?? "—")}</h3>
        <button class="icon-btn" data-action="close-exp" title="关闭" aria-label="关闭">×</button></div>
      <div class="cell-sub">${isAblation ? "工具层消融（诊断）" : esc(TIER_LABEL[detail.experiment_tier] ?? detail.experiment_tier)} · ${fmtTime(detail.started_at)} · ${fmtDur(detail.duration_ms)}</div>
    </div>`;
  if (isAblation) {
    return `${head}
    <div class="detail-body">
      <div class="small" style="margin-bottom:10px">同对象、同场景、同模型，只换输入节奏；只用于归因。</div>
      <dl class="kv">
        <dt>主指标</dt><dd>${esc(metricLabel(decision.metric))}</dd>
        ${directed
          ? `<dt>${esc(decision.expected_arm)}（假设）</dt><dd>${decision.expected ?? "—"}</dd>
             <dt>${esc(decision.control_arm)}（对照）</dt><dd>${decision.control ?? "—"}</dd>
             <dt>差值</dt><dd>${(() => {
               const diff = (decision.expected ?? 0) - (decision.control ?? 0);
               return `${diff > 0 ? "+" : ""}${diff}`;
             })()}</dd>`
          : `${arms.map(([arm]) => `<dt>${esc(arm)}</dt><dd>${typeof decision[arm] === "number" ? decision[arm] : "—"}</dd>`).join("")}
             <dt>差值</dt><dd>—<div class="cell-sub">旧产物未记录方向</div></dd>`}
        <dt>结论</dt><dd>${decisionPill(decision.verdict)}</dd>
        <dt>pacing 窗口</dt><dd>${(Array.isArray(detail.pacing_window_ms)
          ? `${Math.round(detail.pacing_window_ms[0])}–${Math.round(detail.pacing_window_ms[1])}ms`
          : detail.pacing_window_ms === undefined ? "—" : fmtDur(detail.pacing_window_ms))}</dd>
        <dt>每臂次数</dt><dd>${detail.n_per_arm ?? "—"}</dd>
      </dl>
      <div class="section"><h4>分组对比</h4>
        <table><thead><tr><th>分组</th><th class="num">运行数</th><th class="num">达成率</th><th class="num">重复提交</th><th class="num">丢字次数</th><th class="num">中位耗时</th></tr></thead>
        <tbody>${arms.map(([arm, value]) => `<tr><td><strong>${esc(arm)}</strong></td>
          <td class="num">${value.n ?? 0}</td><td class="num">${fmtPct(value.achieved_rate)}</td>
          <td class="num">${value.duplicate_submits ?? "—"}</td><td class="num">${value.drop_runs ?? "—"}</td>
          <td class="num">${fmtDur(value.duration_ms?.p50)}</td></tr>`).join("")}</tbody></table>
      </div>
      <div class="section"><h4>提示</h4>
        <div class="small muted">消融只覆盖一个场景、一组 pacing。它证明缺陷是否由驱动方式引起，不证明产品优劣。</div>
      </div>
    </div>`;
  }
  return `${head}
    <div class="detail-body">
      <div class="small" style="margin-bottom:10px">${esc(localizeCodes(config.hypothesis) || "—")}</div>
      <div class="row" style="margin-bottom:12px">${decisionPill(decision.label)}
        <span class="tag">主指标 ${esc(metricLabel(config.primary_metric))}</span>
        <span class="tag">${esc(DIRECTION_LABEL[config.hypothesis_direction] ?? config.hypothesis_direction ?? "")}</span></div>
      <dl class="kv">
        <dt>点估计</dt><dd>${decision.point_estimate ?? "—"}</dd>
        <dt>95% 置信区间</dt><dd>[${(decision.ci ?? []).join(", ")}]</dd>
        <dt>倾向胜出</dt><dd>${decision.favors_winner ? "是" : "否"}${decision.winner ? `（${esc(decision.winner)}）` : ""}</dd>
        <dt>上线</dt><dd>${decision.ship_label ? esc(decision.ship_label) : "不自动放行"}</dd>
      </dl>
      <div class="section"><h4>决策依据</h4>
        <div class="small" style="margin-bottom:6px">为什么是「${esc(DECISION_TEXT[decision.label] ?? decision.label ?? "—")}」：</div>
        ${(Array.isArray(decision.reasons) && decision.reasons.length
          ? decision.reasons.map((reason) => `<div class="spread small" style="padding:2px 0"><span>• ${esc(reasonText(reason))}</span><span class="muted mono" style="font-size:10px">${esc(reason)}</span></div>`).join("")
          : '<div class="muted small">该标签无额外原因码（signal 通常无需解释）</div>')}
        ${(Array.isArray(decision.evaluation_trace) && decision.evaluation_trace.length
          ? `<div class="cell-sub" style="margin-top:8px">判定顺序</div>
             ${decision.evaluation_trace.map((step) => {
               const [text, tone] = traceText(step);
               return `<div class="spread small" style="padding:2px 0"><span>${tone === "pass" ? '<span class="pill pass">✓</span>' : tone === "fail" ? '<span class="pill fail">✕</span>' : '<span class="pill muted">·</span>'} ${esc(text)}</span></div>`;
             }).join("")}`
          : "")}
      </div>
      <div class="section"><h4>臂对比</h4>
        <table><thead><tr><th>臂</th><th class="num">运行数</th><th class="num">未达成</th><th class="num">重复提交</th><th class="num">触顶步数</th></tr></thead>
        <tbody>${arms.map(([arm, value]) => `<tr><td><strong>${esc(arm)}</strong></td>
          <td class="num">${value.n ?? 0}</td><td class="num">${fmtPct(value.not_achieved_rate)}</td>
          <td class="num">${fmtPct(value.duplicate_submit_rate)}</td><td class="num">${fmtPct(value.abandon_max_steps_rate)}</td></tr>`).join("")}</tbody></table>
      </div>
      <div class="section"><h4>护栏检查</h4>
        ${(guardrails.checks ?? []).map((check) => `<div class="spread small" style="padding:3px 0">
          <span>${check.pass ? '<span class="pill pass">✓</span>' : '<span class="pill fail">✕</span>'} ${esc(GUARDRAIL_LABEL[check.key] ?? check.key)}</span>
          <span class="muted">实测 ${esc(String(check.observed))} ${esc(COMPARATOR_LABEL[check.comparator] ?? check.comparator)} ${esc(String(check.threshold))}</span></div>`).join("") || '<div class="muted small">无</div>'}
      </div>
      ${strata.length ? `<div class="section"><h4>分层</h4>
        <table><thead><tr><th>画像</th><th class="num">完整配对</th><th class="num">仅 A 失败</th><th class="num">仅 B 失败</th><th class="num">p 值</th></tr></thead>
        <tbody>${strata.map((row) => `<tr><td class="small">${esc(row.persona_id)}</td><td class="num">${row.complete_pairs}/${row.designed_pairs}</td>
          <td class="num">${row.b}</td><td class="num">${row.c}</td><td class="num">${row.mcnemar_p}</td></tr>`).join("")}</tbody></table>
      </div>` : ""}
      <div class="section"><h4>重抽样估计</h4>
        <div class="small muted">${bootstrap.iterations ?? "—"} 次 · ${bootstrap.strata ?? "—"} 层 · 置信区间 ${Array.isArray(bootstrap.ci) ? `[${bootstrap.ci.join(", ")}]` : "—"} · 跨 0：${bootstrap.ci_excludes_zero ? "否" : "是"}</div>
      </div>
    </div>`;
}

/* ---------------- discoveries ---------------- */
function authLabel(auth) {
  const text = String(auth ?? "").trim();
  if (!text) return "—";
  if (/登录成功/.test(text)) return "已登录";
  if (/无需登录/.test(text)) return "无需登录";
  if (/没有密码输入框|公开访问/.test(text)) return "公开访问";
  return text;
}

async function renderDiscoveries(id) {
  STATE.selectedDiscovery = id || "";
  STATE.discoveries = await api("/api/discoveries");
  if (STATE.selectedDiscovery) {
    STATE.discoveryDetail = await api(`/api/discoveries/${encodeURIComponent(STATE.selectedDiscovery)}`).catch(() => null);
    const app = STATE.discoveryDetail?.app || STATE.selectedDiscovery;
    STATE.coverage = await api(`/api/coverage?app=${encodeURIComponent(app)}`).catch(() => null);
    if (STATE.discoveryDetail) return renderDiscoveryDetail(STATE.discoveryDetail);
  }
  $("#content").innerHTML = `
    <div class="grid auto-fill">
      ${STATE.discoveries.map((disc) => {
        const covered = disc.coverage.filter((row) => row.tasks > 0).length;
        const pct = disc.surfaces ? covered / disc.surfaces : 0;
        return `<div class="card disc-card" data-action="open-disc" data-id="${esc(disc.id)}">
          <div class="disc-title"><strong class="truncate" title="${esc(disc.app)}">${esc(disc.app)}</strong>
            <span class="row" style="gap:6px">${disc.runs === 0 ? '<span class="pill muted">仅扫描</span>' : ""}
            <span class="pill ${disc.platform === "desktop" ? "warn" : "info"}">${disc.platform === "desktop" ? "桌面程序" : "网站"}</span></span></div>
          <div class="cell-sub truncate" title="${esc(disc.entry || "")}">${esc(disc.entry || "—")}</div>
          <div class="cell-sub">${disc.id !== disc.app ? `<span class="mono" title="发现目录">${esc(disc.id)}</span> · ` : ""}${esc(fmtTime(disc.started_at))}</div>
          <div class="metrics">
            <div class="metric"><div class="n">${disc.surfaces}</div><div class="l">识别界面</div></div>
            <div class="metric"><div class="n">${disc.runs}</div><div class="l">生成任务</div></div>
            <div class="metric"><div class="n">${disc.functional.achieved}/${disc.functional.total}</div><div class="l">功能通过</div></div>
            <div class="metric"><div class="n">${disc.navigation.achieved}/${disc.navigation.total}</div><div class="l">导航冒烟</div></div>
            <div class="metric"><div class="n">${disc.uncovered}</div><div class="l">未覆盖</div></div>
          </div>
          <div><div class="spread small muted" style="margin-bottom:5px"><span>覆盖 ${covered}/${disc.surfaces}</span><span>${fmtPct(pct, 0)}</span></div>
            <div class="progress"><i style="width:${Math.round(pct * 100)}%"></i></div></div>
          <div class="cell-sub truncate" title="${esc(disc.auth || "")}">登录：${esc(authLabel(disc.auth))}</div>
        </div>`;
      }).join("") || '<div class="card"><div class="empty">还没有自主发现记录，先运行 npm run eval -- discover …</div></div>'}
    </div>`;
}

const COVER_STATUS = {
  pending: ["待运行", "muted"], running: ["运行中", "info"], pass: ["通过", "pass"],
  fail: ["未达成", "fail"], error: ["错误", "fail"],
};

function renderCoveragePanel() {
  const tree = STATE.coverage;
  if (!tree || !tree.nodes || !tree.nodes.length) {
    return `<div class="card mt-16"><div class="card-head"><h2>功能覆盖树</h2></div>
      <div class="card-body"><div class="empty">尚未生成覆盖树。运行一次全量测试即可看到逐节点进度与快照。</div></div></div>`;
  }
  const t = tree.totals ?? {};
  const byParent = new Map();
  for (const node of tree.nodes) {
    const key = node.parent_id ?? "__root__";
    const list = byParent.get(key) ?? [];
    list.push(node);
    byParent.set(key, list);
  }
  const renderNode = (node, depth) => {
    const [text, tone] = COVER_STATUS[node.status] ?? [node.status, "muted"];
    const children = byParent.get(node.id) ?? [];
    const expanded = STATE.expandedCoverageNode === node.id;
    const isTask = node.kind === "task";
    const snapshot = expanded && isTask ? STATE.coverageSnapshot : null;
    return `<div class="cov-node" style="margin-left:${depth * 18}px">
      <div class="cov-row">
        <span class="cov-toggle" ${children.length ? `data-action="toggle-coverage" data-id="${esc(node.id)}"` : ""}>${children.length ? (expanded ? "▾" : "▸") : "·"}</span>
        <span class="cov-label ${isTask ? "clickable" : ""}" ${isTask ? `data-action="toggle-coverage" data-id="${esc(node.id)}"` : ""}>${esc(node.label)}</span>
        ${node.hint ? `<span class="tag">${esc(node.hint)}</span>` : ""}
        <span class="pill ${tone}">${text}</span>
        ${node.retests ? `<span class="muted small">重测 ${node.retests} 次</span>` : ""}
        ${node.duration_ms ? `<span class="muted small">${fmtDur(node.duration_ms)}</span>` : ""}
        ${node.backtracked_from ? `<span class="tag" title="${esc(node.backtrack_reason || "兄弟分支未达成")}">↩ 回退后改走</span>` : ""}
        ${node.backtrack_to ? `<button class="btn sm ghost" data-action="focus-coverage" data-id="${esc(node.backtrack_to)}">查看改走分支</button>` : ""}
        ${isTask && node.scenario_id ? `<button class="btn sm" data-action="retest-node" data-id="${esc(node.id)}" data-app="${esc(tree.app)}">重测此节点</button>` : ""}
      </div>
      ${expanded && isTask ? `<div class="cov-detail">
        ${node.run_dir ? `<div class="small"><span class="muted">运行目录</span> <span class="mono">${esc(node.run_dir)}</span>
          ${node.run_id ? `<button class="btn sm ghost" data-action="open-run" data-id="${esc(node.run_id)}">查看运行</button>` : ""}</div>` : ""}
        ${snapshot ? renderCoverageSnapshot(snapshot) : `<div class="small muted">加载快照…</div>`}
      </div>` : ""}
      ${expanded ? children.map((child) => renderNode(child, depth + 1)).join("") : ""}
    </div>`;
  };
  const roots = (byParent.get("__root__") ?? []).concat(tree.nodes.filter((node) => node.parent_id === null));
  const unique = [...new Map(roots.map((node) => [node.id, node])).values()];
  return `<div class="card mt-16">
    <div class="card-head"><h2>功能覆盖树</h2>
      <span class="muted small">${tree.status === "running" ? '<span class="pill info">运行中</span> ' : ""}${t.pass ?? 0}/${t.tasks ?? 0} 通过 · ${t.running ?? 0} 运行中 · 失败后回退父界面改走兄弟分支 · 点击节点看快照并重测</span></div>
    <div class="card-body stack">
      <div class="progress"><i style="width:${t.tasks ? Math.round(((t.pass + t.fail + t.error) / t.tasks) * 100) : 0}%"></i></div>
      ${unique.map((node) => renderNode(node, 0)).join("")}
    </div>
  </div>`;
}

function renderCoverageSnapshot(snap) {
  const page = snap.page;
  return `<div class="cov-snapshot">
    <div class="small"><span class="muted">快照时间</span> ${esc(fmtTime(snap.captured_at))} · <span class="muted">终态</span> ${outcomePill(snap.outcome)}</div>
    ${snap.backtracked_from ? `<div class="small muted">该快照来自失败后回退：${esc(snap.backtracked_from)}</div>` : ""}
    ${page && page.url ? `<div class="small"><span class="muted">页面</span> <span class="mono">${esc(page.url)}</span> · ${esc(page.title || "")}</div>` : ""}
    ${page && page.text ? `<pre class="cov-text">${esc(page.text.slice(0, 1200))}</pre>` : ""}
    ${snap.expect && snap.expect.length ? `<div class="small"><span class="muted">断言</span> ${snap.expect.map((item) => `<span class="pill ${item.ok ? "pass" : "fail"}">${esc(item.type)}</span>`).join(" ")}</div>` : ""}
    ${snap.judge ? `<div class="small"><span class="muted">目标复核</span> ${snap.judge.achieved ? "达成" : "未达成"} · ${esc((snap.judge.reasons ?? []).join("；").slice(0, 300))}</div>` : ""}
    ${snap.error ? `<div class="pill fail">${esc(snap.error)}</div>` : ""}
  </div>`;
}

function renderStateGraphCard(graph) {
  if (!graph || !graph.coverage) return "";
  const cov = graph.coverage;
  const states = cov.states ?? {};
  const transitions = cov.transitions ?? {};
  const paths = cov.paths ?? {};
  const gaps = Array.isArray(graph.gaps) ? graph.gaps : [...(states.uncovered ?? []), ...(transitions.uncovered ?? [])];
  const statusPill = (status) => `<span class="pill ${status === "covered" ? "pass" : status === "attempted" ? "warn" : "fail"}">${esc(status || "uncovered")}</span>`;
  const variants = Array.isArray(graph.variants) ? graph.variants : [];
  const rows = Array.isArray(graph.transitions) ? graph.transitions.slice(0, 12) : [];
  return `<div class="card mt-16">
    <div class="card-head"><h2>状态 / 路径覆盖</h2><span class="muted small">同路由不同控件算不同状态；只有执行通过才算覆盖</span></div>
    <div class="card-body stack">
      <div class="spread"><span>状态</span><b>${states.covered ?? 0}/${states.total ?? 0} · ${fmtPct((states.covered ?? 0) / Math.max(1, states.total ?? 0))}</b></div>
      <div class="spread"><span>转移</span><b>${transitions.covered ?? 0}/${transitions.total ?? 0} · ${fmtPct((transitions.covered ?? 0) / Math.max(1, transitions.total ?? 0))}</b></div>
      <div class="spread"><span>路径</span><b>${paths.covered ?? 0}/${paths.total ?? 0} · ${fmtPct((paths.covered ?? 0) / Math.max(1, paths.total ?? 0))}</b></div>
      ${variants.length ? `<div class="small"><span class="muted">状态变体</span> ${variants.map((item) => `<span class="tag">${esc(item.url || item.key)}：${esc((item.gained_controls || []).slice(0, 3).join("、") || "无新增控件")}</span>`).join(" ")}</div>` : ""}
      ${rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>来源</th><th>动作</th><th>目标</th><th>类型</th><th>覆盖</th></tr></thead>
        <tbody>${rows.map((row) => `<tr>
          <td class="small">${esc(row.from_label || row.from || "—")}</td>
          <td class="small">${esc(row.action || "—")}</td>
          <td class="small">${esc(row.to_label || row.to || "—")}</td>
          <td class="small">${esc(row.kind || "—")}${row.critical ? ' <span class="pill fail">关键</span>' : ""}</td>
          <td>${statusPill(row.status)}</td>
        </tr>`).join("")}</tbody>
      </table></div>` : ""}
      ${gaps.length ? `<div class="notice"><strong>${gaps.length} 个状态缺口</strong><div class="stack mt-8">${gaps.slice(0, 8).map((gap) => `<div class="spread small"><span>${esc(gap.detail || gap)}</span><span class="tag">${esc(gap.severity || "—")}</span></div>`).join("")}</div></div>` : ""}
    </div>
  </div>`;
}

function renderDiscoveryDetail(detail) {
  const budget = detail.budget ?? {};
  $("#content").innerHTML = `
    <div class="row" style="margin-bottom:14px"><button class="btn sm" data-action="back-disc">← 返回列表</button>
      ${detail.tree ? `<a class="btn sm" target="_blank" href="/files?path=${encodeURIComponent(detail.tree)}">打开行为树</a>` : ""}
      ${detail.report ? `<a class="btn sm" target="_blank" href="/files?path=${encodeURIComponent(detail.report)}">查看报告</a>
        <a class="btn sm ghost" href="/files?path=${encodeURIComponent(detail.report)}&download=1" download>导出到本地</a>` : ""}
    </div>
    <div class="card stat-strip">
      <div class="stat"><div class="label">${statIco('<rect x="3.2" y="3.2" width="13.6" height="13.6" rx="2"/><path d="M3.2 8h13.6M8 8v8.8"/>')}识别界面</div><div class="value">${detail.surfaces}</div><div class="foot">${detail.skipped} 个入口未纳入</div></div>
      <div class="stat"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2"/><path d="M8.4 7.3l4.3 2.7-4.3 2.7z"/>')}生成任务</div><div class="value">${detail.runs}</div><div class="foot">已执行 ${detail.run_rows.length} 条</div></div>
      <div class="stat"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2"/><path d="M7.2 10.2l1.9 1.9 3.7-4"/>', "green")}功能通过</div><div class="value">${detail.functional.achieved}<span class="muted"> / ${detail.functional.total}</span></div><div class="foot">功能任务达成率 ${detail.functional.total ? fmtPct(detail.functional.achieved / detail.functional.total) : "—"}</div></div>
      <div class="stat"><div class="label">${statIco('<path d="M4 10h12" /><path d="M10 4v12"/>')}导航冒烟</div><div class="value">${detail.navigation.achieved}<span class="muted"> / ${detail.navigation.total}</span></div><div class="foot">只验证界面可达，不计入功能达成</div></div>
      <div class="stat"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2" stroke-dasharray="2.2 2.6"/>', "amber")}未覆盖界面</div><div class="value">${detail.uncovered}</div><div class="foot">${budget.elapsed_ms ? `扫描 ${fmtDur(budget.elapsed_ms)}` : ""}${budget.exhausted ? " · 预算截断" : ""}</div></div>
    </div>
    ${renderCoveragePanel()}
    ${renderStateGraphCard(detail.state_graph)}
    <div class="card mt-16">
      <div class="card-head"><h2>覆盖矩阵</h2><span class="muted small">${esc(detail.entry)}</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>界面</th><th>路径</th><th class="num">功能任务</th><th class="num">功能通过</th><th class="num">导航冒烟</th><th class="num">冒烟通过</th><th>能力类型</th></tr></thead>
        <tbody>${detail.coverage.map((row) => `<tr>
          <td><div class="cell-main">${esc(row.label)}</div></td>
          <td class="muted small">${esc(row.path || "入口")}</td>
          <td class="num">${row.functional_tasks}</td><td class="num">${row.functional_achieved}</td>
          <td class="num">${row.navigation_tasks}</td><td class="num">${row.navigation_achieved}</td>
          <td>${row.kinds.map((kind) => `<span class="tag">${esc(kind)}</span>`).join("") || '<span class="muted small">—</span>'}</td>
        </tr>`).join("")}</tbody>
      </table></div>
    </div>
    <div class="card mt-16">
      <div class="card-head"><h2>任务执行</h2><span class="muted small">${detail.run_rows.length} 条</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>界面</th><th>类型</th><th>任务</th><th>终态</th><th class="num">耗时</th></tr></thead>
        <tbody>${detail.run_rows.map((row) => `<tr class="clickable" data-action="open-run" data-id="${esc(row.run_id)}">
          <td class="small">${esc((detail.coverage.find((item) => item.surface_id === row.surface_id) || {}).label || row.surface_id || "—")}</td>
          <td><span class="tag">${esc(row.kind || "—")}</span></td>
          <td class="truncate" style="max-width:520px">${esc(row.goal || "—")}</td>
          <td>${outcomePill(row.state)}</td><td class="num">${fmtDur(row.duration_ms)}</td>
        </tr>`).join("") || '<tr><td colspan="5"><div class="empty">尚未执行任务</div></td></tr>'}</tbody>
      </table></div>
    </div>
    ${detail.skipped_rows.length ? `<div class="card mt-16"><div class="card-head"><h2>未纳入的入口</h2></div>
      <div class="card-body stack">${detail.skipped_rows.map((row) => `<div class="spread"><span>${esc(row.label)}</span><span class="muted small">${esc(row.reason)}</span></div>`).join("")}</div></div>` : ""}
  `;
}

/* ---------------- scenarios ---------------- */
const TIER_BADGE = { generic: "通用 · ", curated: "手写 · ", generated: "自动发现 · " };
// Machine values in the table are opaque to a reader. Say what each one actually does.
const SCENARIO_ORACLE = {
  goal_judge: ["模型判定", "info"],
  auto: ["自动校验", "pass"],
  hard: ["硬断言", "warn"],
  both: ["双重判定", "pass"],
};
const SCENARIO_PLATFORM = { web: ["网站", "info"], desktop: ["桌面程序", "muted"] };
const SCENARIO_SCOPES = [
  { id: "generic", label: "通用场景" },
  { id: "app", label: "专属场景" },
  { id: "generated", label: "自动发现" },
  { id: "all", label: "全部" },
];
function scenarioScope(scenario) {
  if (scenario.tier === "generated") return "generated";
  return scenario.app === "*" ? "generic" : "app";
}
/**
 * Generated ids repeat the app name and drown the part that tells scenarios apart. Surface
 * the tail (e.g. `navigation`) and keep the full id in the title attribute.
 */
function scenarioDisplayName(scenario) {
  const id = String(scenario.id ?? "");
  if (scenario.tier !== "generated") return id;
  // tags carry the readable scenario name (`navigation`, `happy_path`) plus the source; the
  // id itself is mostly a repeated app name. Keep a discriminating suffix for variants.
  const named = (scenario.tags ?? []).find((tag) => tag !== "discover" && tag !== scenario.app);
  const suffixMatch = id.match(/-(\d+)$/);
  const label = named || id.split("-").filter(Boolean).at(-1) || id;
  return `自动发现 · ${label}${suffixMatch ? ` #${suffixMatch[1]}` : ""}`;
}
function scenarioDeletable(scenario) {
  return /^eval\/scenarios\/(custom|generated)\//.test(String(scenario.file ?? ""));
}
async function renderScenarios() {
  STATE.scenarios = await api("/api/scenarios?refresh=1");
  const filters = STATE.scenarioFilters;
  const all = STATE.scenarios;
  const counts = { generic: 0, app: 0, generated: 0, all: all.length };
  for (const scenario of all) counts[scenarioScope(scenario)] += 1;
  const filtered = all.filter((scenario) => {
    if (filters.scope !== "all" && scenarioScope(scenario) !== filters.scope) return false;
    if (!filters.variants && scenario.base) return false;
    const kind = scenario.mode === "full" ? "full" : "case";
    if (filters.kind && filters.kind !== kind) return false;
    const query = filters.q.toLowerCase();
    if (query && !`${scenario.id} ${scenario.goal} ${scenario.tags.join(" ")}`.toLowerCase().includes(query)) return false;
    return true;
  });
  // Group by *what the reader needs to decide*: can this scenario be used everywhere, or
  // only on one target. The old labels leaked internal tier names ("手写 ·", "自动发现 ·")
  // and left a wall of near-identical rows.
  const groups = new Map();
  for (const scenario of filtered) {
    const generic = scenario.app === "*" || scenario.tier === "generic";
    const key = generic ? "通用场景" : `专属 · ${scenario.app}`;
    if (!groups.has(key)) {
      groups.set(key, {
        generic,
        examples: generic ? "所有测试对象都能选" : `仅用于 ${scenario.app}`,
        scenarios: [],
      });
    }
    groups.get(key).scenarios.push(scenario);
  }
  const body = [...groups.entries()].map(([label, group]) => {
    const scenarios = group.scenarios;
    return `
    ${groups.size > 1 ? `<tr class="scenario-group"><td colspan="6"><span class="group-name">${esc(label)}</span><span class="group-meta">${esc(group.examples)} · ${scenarios.length} 条</span></td></tr>` : ""}
    ${scenarios.map((scenario) => {
      const isVariant = Boolean(scenario.base);
      const variantNote = isVariant
        ? `<span class="variant-note">${esc(scenario.variant_of ?? "同文案变体")} · 基准 ${esc(scenario.base)}</span>`
        : "";
      const deletable = scenarioDeletable(scenario);
      const editable = /^eval\/scenarios\/custom\//.test(String(scenario.file ?? ""));
      const [oracleLabel, oracleTone] = SCENARIO_ORACLE[scenario.oracle] ?? [scenario.oracle, "muted"];
      const [platformLabel, platformTone] = SCENARIO_PLATFORM[scenario.platform] ?? [scenario.platform, "muted"];
      // The goal is the whole point of a scenario: never truncate it into an unreadable "...".
      // Variants inherit their base's wording, so show the difference instead of repeating it.
      const goalText = isVariant
        ? `<span class="muted">沿用基准场景的目标，仅「${esc(scenario.variant_of ?? "判定/断言")}」不同</span>`
        : esc(scenario.goal);
      return `<tr class="${isVariant ? "row-variant" : "row-base"}">
        <td class="scenario-id-cell"><div class="${isVariant ? "cell-main mono row-indent truncate" : "cell-main mono truncate"}" title="${esc(scenario.id)}">${isVariant ? "└ " : ""}${esc(scenarioDisplayName(scenario))}</div>
          <div class="cell-sub truncate">${TIER_BADGE[scenario.tier] ?? ""}${variantNote || scenario.tags.slice(0, 2).map(esc).join(" / ")}</div></td>
        <td class="small nowrap">${scenario.mode === "full" ? '<span class="tag full">全量测试</span>' : '<span class="tag">场景</span>'}</td>
        <td class="small nowrap"><span class="pill ${platformTone}">${esc(platformLabel)}</span></td>
        <td class="small nowrap"><span class="pill ${oracleTone}">${esc(oracleLabel)}</span>${scenario.expect_count ? `<div class="cell-sub">${scenario.expect_count} 条断言</div>` : ""}${scenario.step_count ? `<div class="cell-sub">${scenario.step_count} 步固定流程</div>` : ""}</td>
        <td class="scenario-goal ${isVariant ? "cell-dim" : ""}"><div class="goal-text" data-action="toggle-goal" title="${isVariant ? "与基准 " + esc(scenario.base) + " 同一句业务目标，仅 " + esc(scenario.variant_of ?? "维度") + " 不同" : esc(scenario.goal)}">${goalText}</div></td>
        <td class="nowrap"><button class="btn sm" data-action="run-scenario" data-id="${esc(scenario.id)}">${scenario.mode === "full" ? "全量运行" : "运行"}</button>
          ${editable ? `<button class="btn sm ghost" data-action="edit-scenario" data-id="${esc(scenario.id)}">编辑</button>` : ""}
          ${deletable ? `<button class="btn sm ghost danger" data-action="delete-scenario" data-id="${esc(scenario.id)}" title="删除 ${esc(scenario.id)}（只删场景文件，不影响历史运行）">删除</button>` : ""}</td>
      </tr>`;
    }).join("")}`;
  }).join("");
  $("#content").innerHTML = `
    <div class="card">
      <div class="card-head"><h2>场景库</h2><span class="muted small">每个场景点「运行」时再选对象 · 判定＝怎么算通过 · 目标＝要测什么</span></div>
      <div class="filters">
        <button class="btn primary sm" data-action="new-scenario">+ 新建场景</button>
        <input type="search" class="grow" placeholder="搜索场景…" value="${esc(filters.q)}" data-scenario-filter="q" />
        <select data-scenario-filter="scope" title="场景来源">
          ${SCENARIO_SCOPES.map((scope) => `<option value="${scope.id}" ${filters.scope === scope.id ? "selected" : ""}>${scope.label} (${counts[scope.id]})</option>`).join("")}
        </select>
        <select data-scenario-filter="kind" title="场景类型">
          <option value="">全部类型</option>
          <option value="case" ${filters.kind === "case" ? "selected" : ""}>普通场景</option>
          <option value="full" ${filters.kind === "full" ? "selected" : ""}>全量测试</option>
        </select>
        <label class="muted small checkbox-field"><input type="checkbox" data-scenario-filter="variants" ${filters.variants ? "checked" : ""} />显示同基准变体</label>
        <span class="muted small">${filtered.length} / ${all.length}</span>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th style="min-width:190px">场景 / 来源</th><th>类型</th><th>平台</th><th>判定方式</th><th style="min-width:320px">目标（要测什么）</th><th>操作</th></tr></thead>
        <tbody>${body || '<tr><td colspan="6"><div class="empty">没有匹配的场景</div></td></tr>'}</tbody>
      </table></div>
    </div>`;
}

/* ---------------- feedback pool ---------------- */
const FB_KIND = { friction: ["体验摩擦", "warn"], feature: ["功能缺失", "info"] };
const FB_SEVERITY = { blocker: ["阻断", "fail"], major: ["主要", "warn"], minor: ["次要", "muted"] };
// Requirement triage: the pool is evidence, the status is what turns "we saw it" into a decision.
const FB_STATUS = {
  open: ["待处理", "warn"],
  accepted: ["已采纳", "info"],
  resolved: ["已解决", "pass"],
  declined: ["不处理", "muted"],
};

async function renderFeedback(force = false) {
  STATE.feedbackPool = await api(`/api/feedback${force ? "?refresh=1" : ""}`);
  paintFeedback();
}

function feedbackMatches(group) {
  const filters = STATE.feedbackFilters;
  if (filters.kind && group.kind !== filters.kind) return false;
  if (filters.app && !group.apps.includes(filters.app)) return false;
  if (filters.status && (group.status ?? "open") !== filters.status) return false;
  const query = filters.q.trim().toLowerCase();
  if (!query) return true;
  const haystack = [
    group.summary,
    ...group.details,
    ...group.suggestions,
    ...group.where,
    ...group.apps,
    ...group.scenarios,
  ].join(" ").toLowerCase();
  return haystack.includes(query);
}

function feedbackCard(group) {
  const [kindLabel, kindTone] = FB_KIND[group.kind] ?? [group.kind, "muted"];
  const [severityLabel, severityTone] = FB_SEVERITY[group.severity] ?? [group.severity, "muted"];
  const [statusLabel, statusTone] = FB_STATUS[group.status ?? "open"] ?? [group.status, "muted"];
  const place = [group.where.join("、"), group.apps.join("、")].filter(Boolean).join(" · ");
  const done = (group.status ?? "open") === "resolved" || group.status === "declined";
  return `<div class="fb-card">
    <div class="spread">
      <div class="row" style="gap:8px;min-width:0">
        <span class="pill ${severityTone}">${esc(severityLabel)}</span>
        <span class="pill ${kindTone}">${esc(kindLabel)}</span>
        <strong class="fb-title" title="${esc(group.summary)}">${esc(group.summary)}</strong>
      </div>
      <div class="row nowrap" style="gap:8px">
        <span class="pill ${statusTone}" title="${esc(group.status_updated_at ? `更新于 ${fmtTime(group.status_updated_at)}` : "尚未处理")}">${esc(statusLabel)}</span>
        <span class="muted small nowrap">${group.occurrences} 次 · ${fmtTime(group.last_seen)}</span>
      </div>
    </div>
    <div class="cell-sub">${esc(place || "未标注位置")}${group.scenarios.length ? ` · ${group.scenarios.length} 个场景` : ""}</div>
    ${group.details.length ? `<div class="small" style="margin-top:7px">${esc(group.details[0])}</div>` : ""}
    ${group.suggestions.length ? `<div class="small muted" style="margin-top:4px">期望：${esc(group.suggestions[0])}</div>` : ""}
    <div class="row small" style="margin-top:8px;flex-wrap:wrap;gap:8px">
      <span class="muted">证据</span>
      ${group.run_ids.slice(0, 3).map((id) => `<a class="mono" href="#/runs/${encodeURIComponent(id)}" title="${esc(id)}">${esc(id.length > 26 ? `${id.slice(0, 26)}…` : id)}</a>`).join("")}
      ${group.run_ids.length > 3 ? `<span class="muted">另有 ${group.run_ids.length - 3} 次</span>` : ""}
      ${group.run_ids.length ? "" : '<span class="muted">仅记录在需求里，没有关联运行</span>'}
      <span style="flex:1"></span>
      ${group.status === "open" || group.status === "accepted"
        ? `<button class="btn sm ghost" data-action="feedback-status" data-id="${esc(group.key)}" data-status="accepted">采纳</button>` : ""}
      ${group.status === "open" || group.status === "accepted"
        ? `<button class="btn sm ghost" data-action="feedback-status" data-id="${esc(group.key)}" data-status="declined">不处理</button>` : ""}
      <button class="btn sm ghost" data-action="feedback-status" data-id="${esc(group.key)}" data-status="${done ? "open" : "resolved"}">${done ? "重新打开" : "标记已解决"}</button>
    </div>
  </div>`;
}

function paintFeedback() {
  const data = STATE.feedbackPool;
  if (!data) return;
  const all = data.groups ?? [];
  const rows = all.filter(feedbackMatches);
  const apps = [...new Set(all.flatMap((group) => group.apps))].sort();
  const stats = data.stats;
  const counts = data.status_counts ?? { open: all.length, accepted: 0, resolved: 0, declined: 0 };
  $("#content").innerHTML = `
    <div class="card stat-strip cols-4">
      <div class="stat"><div class="label">${statIco('<path d="M10 3l6 3-6 3-6-3 6-3z"/><path d="M4 10l6 3 6-3"/><path d="M4 14l6 3 6-3"/>')}涉及对象</div><div class="value">${stats.apps}</div>
        <div class="foot">${stats.groups} 条需求 · ${stats.runs} 次运行</div></div>
      <div class="stat"><div class="label">${statIco('<path d="M10 3.4l6.4 11.2H3.6L10 3.4z"/><path d="M10 8.1v3.1M10 13.5h.01"/>', "amber")}体验摩擦</div><div class="value">${stats.friction}</div>
        <div class="foot">操作不舒服、反馈不清、要重复劳动</div></div>
      <div class="stat"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2"/><path d="M7.2 10h5.6"/>', "violet")}功能缺失</div><div class="value">${stats.feature}</div>
        <div class="foot">想用但系统没有的能力</div></div>
      <div class="stat"><div class="label">${statIco('<circle cx="10" cy="10" r="6.2"/><path d="M6.9 10.3l2.1 2.1 4.1-4.4"/>', "green")}闭环进度</div><div class="value">${counts.resolved}/${all.length}</div>
        <div class="foot">已采纳 ${counts.accepted} · 待处理 ${counts.open} · 阻断 ${stats.blocker}</div></div>
    </div>
    <div class="card mt-16">
      <div class="filters">
        <input type="search" class="grow" placeholder="搜索需求、原话或位置…" value="${esc(STATE.feedbackFilters.q)}" data-fb="q" />
        <select data-fb="kind">
          <option value="">全部类型</option>
          <option value="friction" ${STATE.feedbackFilters.kind === "friction" ? "selected" : ""}>体验摩擦</option>
          <option value="feature" ${STATE.feedbackFilters.kind === "feature" ? "selected" : ""}>功能缺失</option>
        </select>
        <select data-fb="status">
          <option value="">全部状态</option>
          ${Object.entries(FB_STATUS).map(([value, [label]]) => `<option value="${value}" ${STATE.feedbackFilters.status === value ? "selected" : ""}>${esc(label)}</option>`).join("")}
        </select>
        <select data-fb="app">
          <option value="">全部应用</option>
          ${apps.map((app) => `<option ${app === STATE.feedbackFilters.app ? "selected" : ""}>${esc(app)}</option>`).join("")}
        </select>
        <span class="muted small">${rows.length} / ${all.length}</span>
        <button class="btn sm" data-action="refresh-feedback">重新汇总</button>
      </div>
      <div class="card-body fb-list">
        ${rows.map(feedbackCard).join("") || `<div class="empty">${all.length ? "没有匹配的需求" : "暂无需求记录。运行中的 agent 遇到体验问题或缺失功能时会自动记一条。"}</div>`}
      </div>
      ${all.length ? `<div class="card-head" style="border-top:1px solid var(--line);border-bottom:0">
        <span class="hint">来自 run.json 的 feedback 字段 · 状态存于 <span class="mono">eval/feedback/status.json</span></span>
      </div>` : ""}
    </div>`;
}

async function setFeedbackStatus(id, status) {
  try {
    await api("/api/feedback/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ feedback_id: id, status }),
    });
    // Force: the derived pool is cached for a few seconds, and the counter must move immediately.
    await renderFeedback(true);
    toast(`需求已标记为${FB_STATUS[status]?.[0] ?? status}`);
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------------- trees ---------------- */
const FINDING_STATUS = {
  open: ["待处理", "warn"],
  fixed: ["已修复", "pass"],
  not_seen: ["未再出现", "muted"],
  regressed: ["回归", "fail"],
};
const VERDICT_TONE = {
  confirmed: ["确认存在", "fail"],
  refuted: ["未复现", "pass"],
  inconclusive: ["证据不足", "warn"],
};
const FINDING_DEFECT = {
  duplicate_submit: "重复提交", false_success: "假成功", wrong_foreground: "窗口不符",
  login_wall: "需要登录", captcha: "验证码拦截",
};
const FINDING_KIND = { outcome: "终态", signal: "信号" };
function findingTag(item) {
  return FINDING_DEFECT[item.defect] ?? FINDING_KIND[item.kind] ?? item.defect ?? item.kind ?? "—";
}

async function renderTrees() {
  const findings = await api("/api/findings").catch(() => []);
  STATE.findings = findings;
  const rows = STATE.app ? findings.filter((item) => !item.app || item.app === STATE.app) : findings;
  $("#content").innerHTML = `
    <div class="card">
      <div class="card-head"><h2>发现确认</h2>
        <span class="muted small">${rows.length} 条 · 自动推导，重跑确认</span>
        <button class="btn sm ghost" data-action="build-all-services">重建全部行为树</button></div>
      <div class="table-wrap"><table>
        <thead><tr><th>发现</th><th>严重度</th><th>场景 / 对象</th><th>状态</th><th>确认结果</th><th></th></tr></thead>
        <tbody>${rows.map((item) => {
          const [stateText, stateTone] = FINDING_STATUS[item.status] ?? [item.status, "muted"];
          const verdict = item.verification_verdict ? VERDICT_TONE[item.verification_verdict] ?? [item.verification_verdict, "muted"] : null;
          return `<tr>
            <td><div class="cell-main">${esc(item.title)}</div>
              <div class="cell-sub mono">${esc(item.finding_id)} · ${esc(findingTag(item))} · ${item.seen_runs} 次出现</div></td>
            <td><span class="pill ${item.severity === "S1" ? "fail" : "warn"}">${esc(item.severity)}</span></td>
            <td class="small">${esc(item.scenario_id)}<div class="cell-sub">${esc(item.app || "—")}</div></td>
            <td><span class="pill ${stateTone}">${esc(stateText)}</span></td>
            <td class="small">${verdict ? `<span class="pill ${verdict[1]}">${esc(verdict[0])}</span><div class="cell-sub">${item.trials} 次重跑 · ${esc(fmtTime(item.verification_at))}</div>` : '<span class="muted">未确认</span>'}</td>
            <td class="nowrap">
              <button class="btn sm" data-action="verify-finding" data-id="${esc(item.finding_id)}" data-file="${esc(item.file)}" data-n="3">重跑确认</button>
              <button class="btn sm ghost" data-action="finding-status" data-id="${esc(item.finding_id)}" data-file="${esc(item.file)}" data-status="${item.status === "fixed" ? "open" : "fixed"}">${item.status === "fixed" ? "重新打开" : "标记已修复"}</button>
            </td>
          </tr>`;
        }).join("") || '<tr><td colspan="6"><div class="empty">还没有发现记录。重建行为树时会从红节点推导出发现。</div></td></tr>'}</tbody>
      </table></div>
    </div>`;
}

/* ---------------- jobs ---------------- */
const JOB_STATUS = {
  running: ["运行中", "info"],
  queued: ["排队中", "muted"],
  succeeded: ["成功", "pass"],
  failed: ["失败", "fail"],
  cancelled: ["已取消", "muted"],
  interrupted: ["已中断", "warn"],
};

function renderJobs() {
  const dock = $("#jobdock");
  const running = STATE.jobs.filter((job) => job.status === "running");
  const queued = STATE.jobs.filter((job) => job.status === "queued");
  dock.classList.toggle("hidden", STATE.jobs.length === 0);
  const dockLabel = running.length
    ? `${running.length} 个任务运行中${queued.length ? ` · ${queued.length} 排队` : ""}`
    : queued.length ? `${queued.length} 个任务排队中` : "任务记录";
  $("#jobdock-label").textContent = dockLabel;
  $("#jobdock-toggle").classList.toggle("active", running.length > 0);
  // Idle history stays one click away without parking a wide pill over the page corner.
  $("#jobdock-toggle").classList.toggle("compact", running.length === 0);
  $("#jobdock-toggle").setAttribute("title", dockLabel);
  $("#jobdock-toggle").setAttribute("aria-label", dockLabel);
  $("#joblist").innerHTML = STATE.jobs.slice(0, 10).map((job) => {
    const [label, tone] = JOB_STATUS[job.status] ?? [job.status, "muted"];
    return `
    <div class="job">
      <div class="job-top"><span class="cell-main mono">${esc(job.label || job.scenario_id)}</span>
        <span class="pill ${tone}">${label}</span></div>
      <div class="cell-sub">${fmtTime(job.started_at)}${job.seed !== null ? ` · seed ${job.seed}` : ""}${job.exit_code !== null ? ` · exit ${job.exit_code}` : ""}${job.resource_keys?.length ? ` · 锁 ${esc(job.resource_keys.join(","))}` : ""}${job.model_profile ? ` · 模型 ${esc(job.model_profile)}` : ""}</div>
      ${job.queue_reason ? `<div class="job-note">${esc(job.queue_reason)}</div>` : ""}
      ${job.note ? `<div class="job-note">${esc(job.note)}</div>` : ""}
      ${job.login_required ? `<div class="job-note">${job.login_required.mode === "window" ? "等待人工登录（登录窗口已弹出）" : "等待人工登录"}：${esc(job.login_required.evidence || "页面停在登录/验证流程")}</div>` : ""}
      ${!job.login_required && job.login_hint ? `<div class="job-note">需要登录（没抓到登录态）：${esc(job.login_hint.evidence || "页面停在登录/验证流程")}</div>` : ""}
      ${job.log ? `<pre class="job-log">${esc(job.log.slice(-400))}</pre>` : ""}
      ${job.status === "running" || job.status === "queued" ? `<div class="row" style="margin-top:6px;gap:6px">
        ${job.login_required ? `<button class="btn sm primary" data-action="login-continue" data-id="${esc(job.id)}">我已完成登录，继续</button>` : ""}
        <button class="btn sm" data-action="cancel-job" data-id="${esc(job.id)}">取消</button></div>` : ""}
    </div>`;
  }).join("") || '<div class="muted small" style="padding:8px">暂无任务</div>';
}

/**
 * A paused run is only useful if the human notices: surface it once per job, then leave a
 * button in the job dock so closing the prompt is not a dead end.
 * A headless run cannot be taken over, so it gets an explanation instead of a resume button.
 */
function maybePromptLogin() {
  const waiting = STATE.jobs.find((item) => item.status === "running" && item.login_required);
  // The window closes itself once the human is through: drop the prompt we opened, not the user's.
  if (STATE.loginModalId && !(waiting && waiting.id === STATE.loginModalId)) {
    const open = $("#modal");
    if (open && !open.classList.contains("hidden")) open.classList.add("hidden");
    STATE.loginModalId = null;
  }
  if (!waiting) {
    STATE.loginPromptedId = null;
    promptHeadlessLogin();
    return;
  }
  STATE.loginHintedId = null;
  if (STATE.loginPromptedId === waiting.id) return;
  const modal = $("#modal");
  if (!modal || !modal.classList.contains("hidden")) return;
  STATE.loginPromptedId = waiting.id;
  STATE.loginModalId = waiting.id;
  const viaWindow = waiting.login_required.mode === "window";
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><strong>需要登录 · ${esc(waiting.app || waiting.scenario_id)}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint">${viaWindow
          ? "运行已暂停，已弹出一个<strong>独立的登录窗口</strong>（和本次运行分开的浏览器）。在窗口里完成登录后它会自动关闭，运行随即继续。"
          : "运行已暂停，浏览器窗口保持打开。请在窗口里完成登录（验证码/扫码都可以），然后点下面按钮继续。"}</div>
        <dl class="kv" style="margin-top:12px">
          <dt>卡在哪</dt><dd class="small">${esc(waiting.login_required.evidence || "页面停在登录/验证流程")}</dd>
          <dt>继续方式</dt><dd class="small">${viaWindow
            ? "登录成功后自动关闭窗口并继续；也可以在窗口里登录完后手动点下面按钮"
            : "点「我已完成登录，继续」；登录态会自动保存，后续运行不再需要人工"}</dd>
          <dt>超时</dt><dd class="small">${Math.round((waiting.login_required.timeout_ms || 300000) / 1000)} 秒后自动继续，本次仍按「需要登录」归因</dd>
        </dl>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">稍后</button>
        <button class="btn primary" data-action="login-continue" data-id="${esc(waiting.id)}">我已完成登录，继续</button>
      </div>
    </div>`;
}

/** Only explain a fresh gate: an old job from last week should not pop a modal on page load. */
const LOGIN_HINT_FRESH_MS = 10 * 60_000;
const LOGIN_HINT_SEEN_KEY = "eval.loginHintSeen";

/** Explained once per job, across reloads: a nagging modal is worse than the silent gate. */
function hintAlreadySeen(id) {
  try {
    return JSON.parse(localStorage.getItem(LOGIN_HINT_SEEN_KEY) || "[]").includes(id);
  } catch {
    return false;
  }
}

function markHintSeen(id) {
  try {
    const seen = JSON.parse(localStorage.getItem(LOGIN_HINT_SEEN_KEY) || "[]");
    seen.push(id);
    localStorage.setItem(LOGIN_HINT_SEEN_KEY, JSON.stringify(seen.slice(-80)));
  } catch {
    // Private mode: fall back to the in-memory guard.
  }
}

function promptHeadlessLogin() {
  const hinted = STATE.jobs.find((item) => {
    if (!item.login_hint || hintAlreadySeen(item.id)) return false;
    const ended = item.ended_at ? Date.parse(item.ended_at) : NaN;
    return item.status === "running" || (Number.isFinite(ended) && Date.now() - ended < LOGIN_HINT_FRESH_MS);
  });
  if (!hinted) {
    STATE.loginHintedId = null;
    return;
  }
  if (STATE.loginHintedId === hinted.id) return;
  const modal = $("#modal");
  if (!modal || !modal.classList.contains("hidden")) return;
  STATE.loginHintedId = hinted.id;
  markHintSeen(hinted.id);
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><strong>需要登录 · ${esc(hinted.app || hinted.scenario_id)}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint">这次运行没勾「显示浏览器窗口」，agent 撞到登录/验证码后已经尝试<strong>弹出独立的登录窗口</strong>，但没抓到登录态（等待超时、窗口被关掉，或窗口打不开）。本次按「需要登录」归因，不计入产品缺陷。</div>
        <dl class="kv" style="margin-top:12px">
          <dt>卡在哪</dt><dd class="small">${esc(hinted.login_hint.evidence || "页面停在登录/验证流程")}</dd>
          <dt>想再试一次</dt><dd class="small">重跑即可，登录窗口会再弹；要看着 agent 操作就勾上「显示浏览器窗口」</dd>
          <dt>想一劳永逸</dt><dd class="small mono">npm run auth -- --app ${esc(hinted.app || "<应用id>")}</dd>
          <dt>然后用</dt><dd class="small">在 apps.yaml 里加 <span class="mono">auth.storage_state</span>，之后所有运行自动带登录态</dd>
        </dl>
      </div>
      <div class="modal-foot">
        <button class="btn primary" data-action="close-modal">知道了</button>
      </div>
    </div>`;
}

async function resumeLogin(id) {
  try {
    await api(`/api/jobs/${encodeURIComponent(id)}/login-continue`, { method: "POST" });
    $("#modal").classList.add("hidden");
    toast("已通知运行继续");
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

async function pollJobs() {
  try {
    const jobs = await api("/api/jobs");
    const finished = jobs.filter((job) => job.status !== "running" && STATE.runningSeen.has(job.id));
    for (const job of finished) {
      STATE.runningSeen.delete(job.id);
      const text = job.status === "succeeded" ? "运行成功" : job.status === "cancelled" ? "已取消"
        : job.status === "interrupted" ? "已中断（后台重启，结果未知）" : "运行失败";
      toast(`${job.label || job.scenario_id} ${text}`);
      if (job.kind === "discover") {
        STATE.targets = null;
        STATE.scenarios = null;
        loadAppOptions().catch(() => {});
      }
      if (STATE.route.name === "overview" || STATE.route.name === "runs" || STATE.route.name === "experiments"
        || (job.kind === "discover" && (STATE.route.name === "targets" || STATE.route.name === "scenarios"))
        || (STATE.route.name === "trees" && job.kind === "verify") || (STATE.route.name === "discover" && STATE.route.id)) render();
    }
    for (const job of jobs) if (job.status === "running") STATE.runningSeen.add(job.id);
    STATE.jobs = jobs;
    renderJobs();
    maybePromptLogin();
    // Live coverage tree: refresh while a full suite / node retest is running.
    const runningFull = jobs.some((job) => job.status === "running" && (job.kind === "full" || job.retest_node_id));
    if (runningFull && STATE.route.name === "discover" && STATE.route.id) {
      const app = STATE.discoveryDetail?.app || STATE.route.id;
      const fresh = await api(`/api/coverage?app=${encodeURIComponent(app)}`).catch(() => null);
      if (fresh && fresh.nodes?.length) {
        STATE.coverage = fresh;
        const panel = $(".card .stack");
        if (panel && $(".cov-node")) {
          // Repaint only the coverage card to preserve scroll and avoid flicker.
          const card = [...document.querySelectorAll(".card")].find((el) => el.querySelector("h2")?.textContent === "功能覆盖树");
          if (card) {
            const wrapper = document.createElement("div");
            wrapper.innerHTML = renderCoveragePanel();
            card.replaceWith(wrapper.firstElementChild);
          }
        }
      }
    }
    // Live behaviour tree on a test-target page: show the current action chain while it runs.
    if (STATE.route.name === "targets" && STATE.route.id && $("#behavior-body")) {
      const params = new URLSearchParams({ app: STATE.route.id });
      if (STATE.behaviorRun) params.set("run", STATE.behaviorRun);
      const fresh = await api(`/api/behavior?${params}`).catch(() => null);
      if (fresh?.run_dir) {
        STATE.behavior = fresh;
        mountBehaviorPanel(fresh);
      }
    }
  } catch {
    // console backend may be restarting; keep the last known list
  }
}

function targetPlatform(id) {
  const target = (STATE.targets?.targets ?? []).find((item) => item.id === id);
  if (target?.platform) return target.platform;
  return target?.kind === "web" ? "web" : "desktop";
}

/** Web targets without a saved login are the ones that will raise the login window mid-run. */
function authHintFor(id) {
  const target = (STATE.targets?.targets ?? []).find((item) => item.id === id);
  if (!target || target.platform !== "web" || target.auth_configured) return "";
  let external = false;
  try {
    const host = new URL(target.url || "").hostname;
    external = host !== "127.0.0.1" && host !== "localhost";
  } catch { /* malformed url: no hint */ }
  if (!external) return "";
  return `<div class="hint" style="margin-top:10px">该对象未配置登录态。需要登录时会自动弹出一个独立登录窗；也可以先执行 <span class="mono">npm run auth -- --app ${esc(id)}</span>，再在配置里加 <span class="mono">auth.storage_state</span>，以后不用重复登录。</div>`;
}

async function targetOptions(selected) {
  const catalog = STATE.targets ?? await api("/api/targets").catch(() => ({ targets: [] }));
  const targets = catalog.targets ?? [];
  return '<option value="">请选择测试对象</option>' + targets.map((item) => `<option value="${esc(item.id)}" ${item.id === selected ? "selected" : ""}>${esc(item.id)} · ${item.kind === "web" ? "网站" : "桌面"}${item.stats?.runs ? ` · ${item.stats.runs} 次运行` : ""}</option>`).join("");
}

async function openRunModal(scenarioId, forcedApp = "") {
  const scenario = (STATE.scenarios ?? []).find((item) => item.id === scenarioId);
  const full = scenario?.mode === "full";
  const defaultApp = forcedApp || (scenario && scenario.app !== "*" ? scenario.app : STATE.app) || "";
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><strong>${full ? "全量测试" : "运行场景"}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="mono" style="margin-bottom:8px">${esc(scenarioId)}</div>
        <div class="small muted" style="margin-bottom:14px">${esc(scenario?.goal || "该场景不在当前列表，仍会按 id 执行。")}</div>
        <label class="field">测试对象<select id="run-app">${await targetOptions(defaultApp)}</select></label>
        <label class="field">seed（留空使用场景默认值）
          <input id="seed-input" type="number" placeholder="例如 20261125" />
        </label>
        <label class="field checkbox-field"><input id="headed-toggle" type="checkbox" /> 显示浏览器窗口（看着 agent 操作；不勾也会在需要登录时单独弹登录窗）</label>
        <div class="hint" style="margin-top:10px">${full
          ? "全量测试会自动扫描该对象的界面、规划覆盖任务、逐项执行，并生成覆盖树状图；进度可在右下角任务面板查看。"
          : "场景不绑定项目，可以对任意测试对象运行；进度可在右下角任务面板查看。"}</div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn primary" data-action="confirm-run" data-id="${esc(scenarioId)}">${full ? "开始全量测试" : "开始运行"}</button>
      </div>
    </div>`;
}

async function confirmRun(scenarioId) {
  const app = $("#run-app")?.value || "";
  if (!app) {
    toast("请先选择测试对象", true);
    return;
  }
  const scenario = (STATE.scenarios ?? []).find((item) => item.id === scenarioId);
  if (scenario?.platform && targetPlatform(app) !== scenario.platform) {
    toast(`该场景是${scenario.platform === "web" ? "网站" : "桌面程序"}场景，不能在该对象上运行`, true);
    return;
  }
  const seedInput = $("#seed-input");
  const seed = seedInput && seedInput.value !== "" ? Number(seedInput.value) : null;
  const headed = Boolean(document.getElementById("headed-toggle")?.checked);
  // Always pinned: the run records its own profile, so "which model produced this result?"
  // survives a later edit to model.yaml or to the console's own environment.
  const modelProfile = document.querySelector("#run-model")?.value || null;
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenario_id: scenarioId, seed, app, headed, model_profile: modelProfile }),
    });
    STATE.runningSeen.add(job.id);
    $("#modal").classList.add("hidden");
    $("#jobdock-panel")?.classList.remove("hidden");
    toast(`已启动：${app} · ${scenarioId}`);
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

async function startFullTest(app) {
  if (!app) {
    toast("请先选择测试对象", true);
    return;
  }
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenario_id: "full-suite", app }),
    });
    STATE.runningSeen.add(job.id);
    $("#jobdock-panel")?.classList.remove("hidden");
    toast(`全量测试已启动：${app}`);
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

async function openPickScenarioModal(app) {
  STATE.scenarios = await api("/api/scenarios?refresh=1").catch(() => []);
  await modelCatalog();
  const platform = targetPlatform(app);
  const usable = STATE.scenarios.filter((item) =>
    (item.app === "*" || item.app === app) && (!item.platform || item.platform === platform));
  // Never preselect the expensive full suite: it is a deliberate choice, not the default.
  const defaultId = usable.find((item) => item.mode !== "full")?.id ?? usable[0]?.id ?? "";
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><strong>场景测试 · ${esc(app)}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:12px">选已有场景直接运行；选「＋ 自定义目标」写目标创建后立即运行。全量测试会自动生成覆盖树状图。</div>
        ${authHintFor(app)}
        <label class="field">选择场景<select id="pick-scenario">
          ${usable.map((item) => {
            const goal = item.goal.replace(/\s+/g, " ").trim();
            const label = item.mode === "full"
              ? `[全量测试] ${item.id}`
              : `${item.id}${goal ? ` — ${goal.slice(0, 18)}` : ""}`;
            return `<option value="${esc(item.id)}" ${item.id === defaultId ? "selected" : ""} title="${esc(goal)}">${esc(label)}</option>`;
          }).join("")}
          <option value="__custom__">＋ 自定义目标</option>
        </select></label>
        <div id="pick-custom-wrap" class="hidden">
          <label class="field">自定义目标<textarea id="pick-custom-goal" rows="3" placeholder="在哪个界面做什么、期望看到什么可观察结果"></textarea></label>
          <label class="field checkbox-field"><input id="custom-bind-app" type="checkbox" /> 只用于当前对象（默认通用，所有同类对象都能选；需要专属时再勾）</label>
        </div>
        <label class="field">测试对象<select id="run-app">${await targetOptions(app)}</select></label>
        <label class="field">模型<select id="run-model" title="只影响这一次运行；不同模型的结果可以按模型筛选对比">${modelOptionsHtml()}</select></label>
        <label class="field">seed（留空使用场景默认值）<input id="seed-input" type="number" placeholder="例如 20261125" /></label>
        <label class="field checkbox-field"><input id="headed-toggle" type="checkbox" /> 显示浏览器窗口（看着 agent 操作；不勾也会在需要登录时单独弹登录窗）</label>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn primary" data-action="confirm-pick-run" data-app="${esc(app)}">开始测试</button>
      </div>
    </div>`;
}

async function confirmPickRun() {
  let id = $("#pick-scenario")?.value;
  const customGoal = String(document.getElementById("pick-custom-goal")?.value ?? "").trim();
  if (id === "__custom__") {
    if (!customGoal) {
      toast("请先填写自定义目标", true);
      return;
    }
    const selectedApp = $("#run-app")?.value || STATE.app || "";
    const catalog = STATE.targets ?? await api("/api/targets").catch(() => ({ targets: [] }));
    const target = (catalog.targets ?? []).find((item) => item.id === selectedApp);
    const platform = target?.platform === "desktop" || target?.kind === "desktop" || target?.kind === "winforms"
      ? "desktop"
      : "web";
    const bind = document.getElementById("custom-bind-app")?.checked === true;
    try {
      const created = await api("/api/scenarios", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "case",
          platform,
          goal: customGoal,
          app: bind ? selectedApp : "*",
        }),
      });
      id = created.id;
      STATE.scenarios = await api("/api/scenarios?refresh=1").catch(() => STATE.scenarios ?? []);
      toast(`场景 ${created.id} 已创建`);
    } catch (error) {
      toast(error.message, true);
      return;
    }
  }
  if (!id || id === "__custom__") {
    toast("请先选择场景或填写自定义目标", true);
    return;
  }
  await confirmRun(id);
}

async function openNewScenarioModal() {
  const catalog = STATE.targets ?? await api("/api/targets").catch(() => ({ targets: [] }));
  STATE.targets = catalog;
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><strong>新建场景</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:12px">默认通用，所有同类对象都能运行；只有专属目标才需要绑定某个对象。写入 <span class="mono">eval/scenarios/custom/</span>。</div>
        <div class="form-grid">
          <label class="field">类型<select id="sf-kind"><option value="case">普通场景</option><option value="full">全量测试（自主覆盖 + 树状图）</option></select></label>
          <label class="field">平台<select id="sf-platform"><option value="web">网站</option><option value="desktop">桌面程序</option></select></label>
          <label class="field full">绑定对象<select id="sf-app">
            <option value="*" selected>通用（默认，所有同类对象可选）</option>
            ${(catalog.targets ?? []).map((item) => `<option value="${esc(item.id)}">${esc(item.id)} · ${item.platform === "web" ? "网站" : "桌面"}</option>`).join("")}
          </select></label>
          <label class="field full">场景名称（可选，英文/数字）<input id="sf-name" placeholder="例如 login-validation" /></label>
          <label class="field full">测试目标<textarea id="sf-goal" rows="5" placeholder="在哪个界面做什么、期望看到什么可观察结果"></textarea></label>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn primary" data-action="submit-scenario">创建并选对象运行</button>
      </div>
    </div>`;
}

async function submitScenario() {
  const payload = {
    kind: formValue("sf-kind") || "case",
    platform: formValue("sf-platform") || "web",
    app: formValue("sf-app") || "*",
    name: formValue("sf-name") || undefined,
    goal: formValue("sf-goal"),
  };
  try {
    const result = await api("/api/scenarios", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    STATE.scenarios = await api("/api/scenarios?refresh=1");
    $("#modal").classList.add("hidden");
    toast(`场景 ${result.id} 已创建`);
    await openRunModal(result.id);
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------- assertion editor ---------- */
/* One spec table drives both rendering and coercion, so a new expect type is one entry here
   (plus the schema it already lives in) instead of a new block of form markup. */
const ASSERT_TYPES = [
  ["web_text", "页面文本匹配"],
  ["url_matches", "URL 匹配"],
  ["element_text", "元素文本匹配"],
  ["element_state", "元素状态"],
  ["element_absent", "元素不存在"],
  ["http_status", "接口状态码"],
  ["http_json", "接口 JSON 校验"],
  ["http_delta", "接口增量校验"],
  ["http_check", "接口 JSON 阈值"],
  ["console_no_error", "控制台无报错"],
  ["signal", "运行信号"],
];

const ASSERT_LOCATOR = [
  { k: "by.automationId", ph: "automationId" },
  { k: "by.role", ph: "role" },
  { k: "by.name", ph: "name" },
  { k: "by.text", ph: "text" },
];

const ASSERT_METHOD = { k: "method", label: "方法", kind: "select", options: ["GET", "POST", "PUT", "PATCH", "DELETE"], value: "GET" };
const ASSERT_URL = { k: "url", label: "地址", ph: "/api/orders", required: true };
const ASSERT_JSON_PATH = { k: "json_path", label: "JSON 路径", ph: "$.total", required: true };

const ASSERT_FIELDS = {
  web_text: [{ k: "matches", label: "匹配正则", ph: "如 订单已提交", required: true }],
  url_matches: [{ k: "matches", label: "匹配正则", ph: "如 /orders/\\d+", required: true }],
  element_text: [
    { k: "by.automationId", label: "automationId", ph: "txt_order_no", required: true },
    { k: "matches", label: "匹配正则", ph: "ORD-\\d+", required: true },
  ],
  element_absent: [{ locator: true }],
  element_state: [
    { locator: true },
    { k: "state", label: "状态", kind: "select", options: ["visible", "hidden", "enabled", "disabled", "checked", "unchecked"], value: "visible" },
    { k: "value_matches", label: "值匹配（可选）", ph: "正则，留空不校验" },
  ],
  http_status: [ASSERT_METHOD, ASSERT_URL, { k: "status", label: "允许状态码", kind: "status", ph: "200 或 200,204", required: true }],
  http_json: [
    ASSERT_METHOD,
    ASSERT_URL,
    ASSERT_JSON_PATH,
    { k: "eq", label: "等于（可选）", kind: "eq", ph: "数字或文本" },
    { k: "gte", label: "不小于（可选）", kind: "num", ph: "1" },
    { k: "lte", label: "不大于（可选）", kind: "num", ph: "100" },
    { k: "length_eq", label: "长度等于（可选）", kind: "num", ph: "1" },
    { k: "exists", label: "存在（可选）", kind: "bool", options: ["", "true", "false"] },
  ],
  http_delta: [
    ASSERT_METHOD,
    ASSERT_URL,
    ASSERT_JSON_PATH,
    { k: "eq", label: "增量等于（可选）", kind: "num", ph: "1" },
    { k: "gte", label: "增量不小于（可选）", kind: "num", ph: "0" },
    { k: "lte", label: "增量不大于（可选）", kind: "num", ph: "1" },
  ],
  http_check: [ASSERT_METHOD, ASSERT_URL, ASSERT_JSON_PATH, { k: "gte", label: "不小于", kind: "num", ph: "1", required: true }, { k: "eq", label: "等于（可选）", kind: "num", ph: "" }],
  console_no_error: [{ k: "ignore", label: "忽略正则（逗号分隔，可选）", kind: "list", ph: "已知第三方噪音", wide: true }],
  signal: [
    { k: "key", label: "信号名", ph: "dropped_total", required: true },
    { k: "eq", label: "等于（可选）", kind: "num" },
    { k: "gte", label: "不小于（可选）", kind: "num" },
    { k: "lte", label: "不大于（可选）", kind: "num" },
  ],
};

function pathValue(values, key) {
  if (!values) return "";
  const [head, tail] = key.split(".");
  const value = tail ? values[head]?.[tail] : values[head];
  return value === undefined || value === null || value === "" ? "" : String(value);
}

function assertFieldHtml(field, values, forceWide = false, prefix = "") {
  if (field.locator) {
    const inputs = ASSERT_LOCATOR.map(
      (item) => `<input data-key="${prefix}${item.k}" data-label="${item.ph}" placeholder="${item.ph}" value="${esc(pathValue(values, item.k))}" />`,
    ).join("");
    return `<div class="af wide"><span>定位（automationId / role / name / text 至少填一项）</span><div class="af-row">${inputs}</div></div>`;
  }
  const raw = pathValue(values, field.k) || field.value || "";
  const attrs = `data-key="${prefix}${field.k}" data-label="${esc(field.label ?? field.k)}" data-kind="${field.kind ?? "text"}"${field.required ? ' data-required="1"' : ""}`;
  const body = field.kind === "select" || field.kind === "bool"
    ? `<select ${attrs}>${(field.options ?? []).map((option) => `<option value="${esc(option)}" ${String(raw) === String(option) ? "selected" : ""}>${option === "" ? "（未设置）" : esc(option)}</option>`).join("")}</select>`
    : `<input ${attrs} value="${esc(raw)}" placeholder="${esc(field.ph ?? "")}" />`;
  return `<label class="af${field.wide || forceWide ? " wide" : ""}"><span>${esc(field.label ?? field.k)}${field.required ? " *" : ""}</span>${body}</label>`;
}

function paintAssertRow(row, values = {}) {
  const type = row.dataset.type;
  const fields = ASSERT_FIELDS[type] ?? [];
  // An odd number of half-width fields leaves the last one beside an empty cell; let it take
  // the whole row instead of looking like a missing input.
  const compact = fields.filter((field) => !field.locator && !field.wide);
  const lastWide = compact.length % 2 === 1 ? compact[compact.length - 1] : null;
  row.innerHTML = `
    <div class="assert-head">
      <select data-assert-type aria-label="断言类型">
        ${ASSERT_TYPES.map(([value, label]) => `<option value="${value}" ${value === type ? "selected" : ""}>${esc(label)} · ${value}</option>`).join("")}
      </select>
      <button class="icon-btn" data-action="remove-assert" title="删除这条断言" aria-label="删除这条断言">×</button>
    </div>
    <div class="assert-fields">${fields.map((field) => assertFieldHtml(field, values, field === lastWide)).join("")}</div>`;
}

/** Read a row without validating: used before repainting on a type switch so shared fields survive. */
function harvestAssertRow(row) {
  const values = {};
  for (const input of row.querySelectorAll("[data-key]")) {
    const raw = input.value.trim();
    if (!raw) continue;
    const [head, tail] = input.dataset.key.split(".");
    if (!tail) values[head] = raw;
    else values[head] = { ...(values[head] ?? {}), [tail]: raw };
  }
  return values;
}

function coerceAssert(input, raw) {
  const kind = input.dataset.kind || "text";
  if (kind === "num" || kind === "eq") {
    const num = Number(raw);
    // A non-numeric entry stays a string so the schema reports it as a type error with a row name.
    return raw !== "" && !Number.isNaN(num) ? num : raw;
  }
  if (kind === "status") {
    const parts = raw.split(/[,\s，]+/).filter(Boolean);
    const nums = parts.map(Number);
    if (nums.some(Number.isNaN)) throw new Error(`「${input.dataset.label}」只能是数字，多个用逗号分隔`);
    return nums.length === 1 ? nums[0] : nums;
  }
  if (kind === "bool") return raw === "true";
  if (kind === "list") return raw.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
  return raw;
}

/** Turn the editor rows into the payload; the server re-validates with the scenario schema. */
function collectAsserts() {
  const rows = [...document.querySelectorAll("#assert-list .assert-row")];
  return rows.map((row, index) => {
    const type = row.querySelector("[data-assert-type]")?.value ?? row.dataset.type;
    const out = { type };
    for (const input of row.querySelectorAll("[data-key]")) {
      const raw = input.value.trim();
      if (!raw) {
        if (input.dataset.required) throw new Error(`第 ${index + 1} 条断言：「${input.dataset.label}」不能为空`);
        continue;
      }
      let value;
      try {
        value = coerceAssert(input, raw);
      } catch (error) {
        throw new Error(`第 ${index + 1} 条断言：${error.message}`);
      }
      const [head, tail] = input.dataset.key.split(".");
      if (!tail) out[head] = value;
      else out[head] = { ...(out[head] ?? {}), [tail]: value };
    }
    return out;
  });
}

function syncAssertEmpty() {
  const list = document.querySelector("#assert-list");
  if (!list) return;
  const empty = document.querySelector("#assert-empty");
  if (empty) empty.hidden = Boolean(list.querySelector(".assert-row"));
}

function addAssertRow(values = null, scroll = true) {
  const row = document.createElement("div");
  row.className = "assert-row";
  row.dataset.type = values?.type ?? "web_text";
  document.querySelector("#assert-list")?.appendChild(row);
  paintAssertRow(row, values ?? {});
  syncAssertEmpty();
  // Opening the editor paints every stored row; scrolling on each one left the modal parked at
  // the bottom, hiding the goal field the reader came to see.
  if (scroll) row.scrollIntoView({ block: "nearest" });
}

/* ---------- fixed-step editor ---------- */
/* A scripted scenario is driven by the harness, not the model. Five action kinds, one row each;
   `assert` reuses the assertion field table so a step check cannot drift from a final-state check. */
const STEP_ACTIONS = [
  ["goto", "访问地址"],
  ["click", "点击元素"],
  ["fill", "输入文本"],
  ["waitFor", "等待"],
  ["assert", "断言"],
];
const STEP_FIELDS = {
  goto: [{ k: "url", label: "地址", ph: "http://127.0.0.1:3000/login", required: true, wide: true }],
  click: [{ locator: true }],
  fill: [{ locator: true }, { k: "value", label: "输入内容", ph: "要写入的完整文本", required: true, wide: true }],
  waitFor: [{ k: "ms", label: "等待毫秒", kind: "num", ph: "1000", required: true }],
  assert: [],
};

function setPath(target, key, value) {
  const parts = key.split(".");
  let node = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    node[part] = node[part] && typeof node[part] === "object" ? node[part] : {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
}

function harvestStepRow(row) {
  const values = {};
  for (const input of row.querySelectorAll("[data-key]")) {
    const raw = input.value.trim();
    if (!raw) continue;
    // Repainting on a type switch is best-effort: a half-typed value must not block the switch.
    let value = raw;
    try { value = coerceAssert(input, raw); } catch { /* keep the raw text */ }
    setPath(values, input.dataset.key, value);
  }
  const expectType = row.querySelector("[data-step-expect-type]")?.value;
  if (expectType) values.expect = { ...(values.expect ?? {}), type: expectType };
  return values;
}

function paintStepRow(row, values = {}) {
  const action = row.dataset.action ?? "goto";
  const fields = STEP_FIELDS[action] ?? [];
  const main = fields.map((field) => assertFieldHtml(field, values, field.wide)).join("");
  let nested = "";
  if (action === "assert") {
    const expect = values.expect ?? {};
    const type = expect.type ?? "web_text";
    const expectFields = ASSERT_FIELDS[type] ?? [];
    nested = `<div class="assert-fields" style="margin-top:9px;border-top:1px dashed var(--line);padding-top:9px">
      <label class="af wide"><span>断言类型</span><select data-step-expect-type aria-label="步骤断言类型">
        ${ASSERT_TYPES.map(([value, label]) => `<option value="${value}" ${value === type ? "selected" : ""}>${esc(label)} · ${value}</option>`).join("")}
      </select></label>
      ${expectFields.map((field) => assertFieldHtml(field, expect, false, "expect.")).join("")}
    </div>`;
  }
  row.innerHTML = `
    <div class="assert-head">
      <span class="step-index">${esc(row.dataset.index ?? "")}</span>
      <select data-step-action aria-label="步骤动作">
        ${STEP_ACTIONS.map(([value, label]) => `<option value="${value}" ${value === action ? "selected" : ""}>${esc(label)} · ${value}</option>`).join("")}
      </select>
      <button class="icon-btn" data-action="remove-step" title="删除这一步" aria-label="删除这一步">×</button>
    </div>
    <div class="assert-fields">${main}</div>
    ${nested}`;
}

/** Collector mirrors the server's StepSchema; detailed messages name the row and field. */
function collectSteps() {
  const rows = [...document.querySelectorAll("#step-list .step-row")];
  return rows.map((row, index) => {
    const action = row.querySelector("[data-step-action]")?.value ?? row.dataset.action;
    const out = { action };
    for (const input of row.querySelectorAll("[data-key]")) {
      const raw = input.value.trim();
      if (!raw) {
        if (input.dataset.required) throw new Error(`第 ${index + 1} 步：「${input.dataset.label}」不能为空`);
        continue;
      }
      let value;
      try {
        value = coerceAssert(input, raw);
      } catch (error) {
        throw new Error(`第 ${index + 1} 步：${error.message}`);
      }
      setPath(out, input.dataset.key, value);
    }
    if (action === "assert") out.expect = { ...(out.expect ?? {}), type: row.querySelector("[data-step-expect-type]")?.value ?? "web_text" };
    return out;
  });
}

function syncStepEmpty() {
  const list = document.querySelector("#step-list");
  if (!list) return;
  const empty = document.querySelector("#step-empty");
  if (empty) empty.hidden = Boolean(list.querySelector(".step-row"));
}

function syncStepNumbers() {
  [...document.querySelectorAll("#step-list .step-row")].forEach((row, index) => { row.dataset.index = String(index + 1); });
  for (const badge of document.querySelectorAll("#step-list .step-index")) {
    badge.textContent = badge.closest(".step-row")?.dataset.index ?? "";
  }
}

function addStepRow(values = null, scroll = true) {
  const row = document.createElement("div");
  row.className = "assert-row step-row";
  row.dataset.action = values?.action ?? "goto";
  const list = document.querySelector("#step-list");
  row.dataset.index = String((list?.children.length ?? 0) + 1);
  list?.appendChild(row);
  paintStepRow(row, values ?? {});
  syncStepEmpty();
  if (scroll) row.scrollIntoView({ block: "nearest" });
}

document.addEventListener("change", (event) => {
  const assertSelect = event.target instanceof Element ? event.target.closest("[data-assert-type]") : null;
  if (assertSelect) {
    const row = assertSelect.closest(".assert-row");
    if (!row) return;
    const values = harvestAssertRow(row);
    row.dataset.type = assertSelect.value;
    paintAssertRow(row, values);
    return;
  }
  if (!(event.target instanceof Element)) return;
  const stepAction = event.target.closest("[data-step-action]");
  if (stepAction) {
    const row = stepAction.closest(".step-row");
    if (!row) return;
    const values = harvestStepRow(row);
    row.dataset.action = stepAction.value;
    paintStepRow(row, values);
    return;
  }
  const stepExpect = event.target.closest("[data-step-expect-type]");
  if (stepExpect) {
    const row = stepExpect.closest(".step-row");
    if (!row) return;
    const values = harvestStepRow(row);
    paintStepRow(row, values);
  }
});

async function openEditScenarioModal(id) {
  let detail;
  try {
    detail = await api(`/api/scenarios/${encodeURIComponent(id)}`);
  } catch (error) {
    toast(error.message, true);
    return;
  }
  const modal = $("#modal");
  const judgeDisabled = !detail.goal_judge_enabled;
  const oracleOptions = [
    ["", "保持文件原样（按断言/判定配置推断）"],
    ["goal_judge", "模型判定 · 只看目标是否达成"],
    ["hard", "硬断言 · 只看下面这些断言"],
    ["both", "两者都要 · 断言通过且模型认可"],
  ];
  const optionHtml = oracleOptions
    .filter(([value]) => value || detail.oracle === "")
    .map(([value, label]) => {
      const blocked = judgeDisabled && value !== "hard";
      return `<option value="${value}" ${detail.oracle === value ? "selected" : ""} ${blocked ? "disabled" : ""}>${esc(label)}${blocked ? "（场景未启用模型判定）" : ""}</option>`;
    })
    .join("");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card assert-card">
      <div class="modal-head"><strong>编辑场景 · ${esc(id)}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:12px">场景 id 不变，历史运行仍对得上。断言留空则由模型判定。</div>
        ${detail.unparsed_expects ? `<div class="hint" style="color:var(--fail);margin-bottom:10px">这个文件里有 ${detail.unparsed_expects} 条手写断言界面读不出来，保存会被拒绝；请先手工修正 YAML。</div>` : ""}
        <label class="field">测试目标<textarea id="edit-scenario-goal" rows="4">${esc(detail.goal)}</textarea></label>
        <label class="field" style="margin-top:12px">判定方式
          <select id="edit-scenario-oracle">${optionHtml}</select>
        </label>
        <div class="assert-block">
          <div class="assert-block-head">
            <strong>固定步骤</strong>
            <span class="muted small">留空就是模型自由探索；有步骤则按序执行，失败即停，不交给模型兜底</span>
          </div>
          ${detail.unparsed_steps ? `<div class="hint" style="color:var(--fail);margin-bottom:10px">这个文件里有 ${detail.unparsed_steps} 步界面读不出来，保存会被拒绝；请先手工修正 YAML。</div>` : ""}
          <div class="assert-list" id="step-list"></div>
          <div class="hint" id="step-empty">没有固定步骤。需要确定性流程（注册、登录、下单等）时，点下面「+ 添加步骤」。</div>
          <button class="btn sm" data-action="add-step">+ 添加步骤</button>
        </div>
        <div class="assert-block">
          <div class="assert-block-head">
            <strong>断言</strong>
            <span class="muted small">命中即为通过证据；判定方式为「模型判定」时，断言作为额外证据记录</span>
          </div>
          <div class="assert-list" id="assert-list"></div>
          <div class="hint" id="assert-empty">还没有断言。点下面「+ 添加断言」声明硬条件（元素文本、接口状态、JSON 字段…）。</div>
          <button class="btn sm" data-action="add-assert">+ 添加断言</button>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn primary" data-action="submit-scenario-edit" data-id="${esc(id)}">保存</button>
      </div>
    </div>`;
  for (const expect of detail.expects ?? []) addAssertRow(expect, false);
  syncAssertEmpty();
  for (const step of detail.steps ?? []) addStepRow(step, false);
  syncStepEmpty();
  syncStepNumbers();
}

async function submitScenarioEdit(id) {
  const goal = String(document.getElementById("edit-scenario-goal")?.value ?? "");
  const payload = { goal };
  const oracle = document.getElementById("edit-scenario-oracle")?.value ?? "";
  if (oracle) payload.oracle = oracle;
  if (document.getElementById("assert-list")) {
    try {
      payload.expect = collectAsserts();
    } catch (error) {
      toast(error.message, true);
      return;
    }
  }
  if (document.getElementById("step-list")) {
    try {
      payload.steps = collectSteps();
    } catch (error) {
      toast(error.message, true);
      return;
    }
  }
  try {
    const result = await api(`/api/scenarios/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    $("#modal").classList.add("hidden");
    const saved = `场景 ${id} 已保存 · ${result.expect_count} 条断言${result.step_count ? ` · ${result.step_count} 步固定流程` : ""}`;
    toast(saved);
    await renderScenarios();
  } catch (error) {
    toast(error.message, true);
  }
}

let experimentConfigsCache = null;

async function openExperimentModal(app) {
  await modelCatalog();
  const [configs, scenarios] = await Promise.all([
    experimentConfigsCache ?? (experimentConfigsCache = await api("/api/experiment-configs").catch(() => [])),
    api("/api/scenarios").catch(() => []),
  ]);
  const usable = scenarios.filter((item) => item.app === "*" || item.app === app);
  const defaultScenario = usable.find((item) => item.app === app && item.mode !== "full")?.id
    ?? usable.find((item) => item.app === app)?.id
    ?? "desktop-order-create";
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><strong>发起实验 · ${esc(app)}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:12px">A/B 实验按预注册配置配对运行，结论用于决策信号；harness 消融只改驱动方式，仅用于归因。</div>
        <div class="form-grid">
          <label class="field">实验类型<select id="exp-kind">
            <option value="experiment">产品变体 A/B（决策信号）</option>
            <option value="ablation">工具层消融（诊断归因）</option>
          </select></label>
          <label class="field">模型<select id="exp-model" title="整组实验固定同一个档案，结果才可比较">${modelOptionsHtml()}</select></label>
        </div>
        <div id="exp-variant-fields">
          <div class="form-grid">
            <label class="field full">预注册配置<select id="exp-config">
              ${configs.map((item) => `<option value="${esc(item.config_path)}">${esc(item.id)} · ${esc(item.app_a)} vs ${esc(item.app_b)} · ${esc(item.tier)}</option>`).join("") || '<option value="">暂无预注册配置</option>'}
            </select></label>
            <label class="field">重复次数（留空用配置默认）<input id="exp-replicates" type="number" min="1" max="40" placeholder="配置默认" /></label>
            <label class="field">seed（可选）<input id="exp-seed" type="number" min="0" placeholder="例如 20261127" /></label>
          </div>
          <div class="small muted" id="exp-hypothesis" style="margin-top:8px"></div>
        </div>
        <div id="exp-ablation-fields" class="hidden">
          <div class="form-grid">
            <label class="field full">场景<select id="exp-ablation-scenario">
              ${usable.map((item) => `<option value="${esc(item.id)}" ${item.id === defaultScenario ? "selected" : ""}>${esc(item.id)} — ${esc(item.goal.slice(0, 50))}</option>`).join("") || '<option value="">暂无可选场景</option>'}
            </select></label>
            <label class="field">每臂运行次数<input id="exp-n" type="number" min="1" max="20" value="5" /></label>
            <label class="field">驱动方式<select id="exp-arms">
              <option value="human,fast,semantic">全部（human / fast / semantic）</option>
              <option value="human,fast">human / fast</option>
              <option value="human">仅 human</option>
              <option value="fast">仅 fast</option>
              <option value="semantic">仅 semantic</option>
            </select></label>
            <label class="field">seed（可选）<input id="exp-ablation-seed" type="number" min="0" placeholder="留空按 replicate 派生" /></label>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn primary" data-action="confirm-experiment" data-app="${esc(app)}">开始实验</button>
      </div>
    </div>`;
  syncExperimentFields();
  updateExperimentHypothesis();
}

function syncExperimentFields() {
  const kind = formValue("exp-kind") || "experiment";
  $("#exp-variant-fields")?.classList.toggle("hidden", kind !== "experiment");
  $("#exp-ablation-fields")?.classList.toggle("hidden", kind !== "ablation");
}

function updateExperimentHypothesis() {
  const node = $("#exp-hypothesis");
  if (!node) return;
  const config = (experimentConfigsCache ?? []).find((item) => item.config_path === $("#exp-config")?.value);
  node.textContent = config
    ? `${config.hypothesis}（${config.personas} 画像 × ${config.scenarios} 场景 × ${config.replicates} 重复/格；${config.direction}）`
    : "";
}

async function confirmExperiment(app) {
  const kind = formValue("exp-kind") || "experiment";
  const modelProfile = document.querySelector("#exp-model")?.value || null;
  const seedText = kind === "experiment" ? formValue("exp-seed") : formValue("exp-ablation-seed");
  const seed = seedText ? Number(seedText) : null;
  const payload = kind === "experiment"
    ? {
        kind: "experiment",
        config: $("#exp-config")?.value || "",
        app,
        replicates: formValue("exp-replicates") ? Number(formValue("exp-replicates")) : null,
        seed,
        model_profile: modelProfile,
      }
    : {
        kind: "ablation",
        app,
        scenario_id: $("#exp-ablation-scenario")?.value || "",
        n: Number(formValue("exp-n")) || 5,
        arms: formValue("exp-arms").split(",").filter(Boolean),
        seed,
        model_profile: modelProfile,
      };
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    STATE.runningSeen.add(job.id);
    $("#modal").classList.add("hidden");
    $("#jobdock-panel")?.classList.remove("hidden");
    toast(`已启动：${job.label || job.id}`);
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

async function startNodeRetest(nodeId, app) {
  if (!nodeId || !app) {
    toast("节点信息不完整，无法重测", true);
    return;
  }
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenario_id: "full-suite",
        app,
        kind: "full",
        retest_node_id: nodeId,
      }),
    });
    STATE.runningSeen.add(job.id);
    $("#jobdock-panel")?.classList.remove("hidden");
    toast(`已启动节点重测：${job.label || nodeId}`);
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------------- baseline / repro / red-node workflow ---------------- */
function workflowResult(html) {
  const el = $("#workflow-result");
  if (el) el.innerHTML = html;
}

async function startRepro(runId) {
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "repro", run_id: runId }),
    });
    STATE.runningSeen.add(job.id);
    $("#jobdock-panel")?.classList.remove("hidden");
    toast(`复现已启动：${job.label || runId}`);
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

async function saveBaselineForRun(runId) {
  try {
    const result = await api("/api/baselines", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: runId }),
    });
    workflowResult(`<span class="pill pass">已保存基线</span> key=<span class="mono">${esc(result.key)}</span> · run <span class="mono">${esc(result.record.run_id)}</span> · 红节点 ${result.record.red_node_ids.length}`);
    toast(`已保存基线：${result.key}`);
  } catch (error) {
    toast(error.message, true);
  }
}

async function compareCurrentRun(runId) {
  try {
    const result = await api("/api/regress", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run_id: runId }),
    });
    const tone = result.consistent ? "pass" : "fail";
    workflowResult(`<span class="pill ${tone}">回归${result.consistent ? "一致" : "不一致"}</span>
      <span class="mono">${esc(result.baseline_run)}</span> → <span class="mono">${esc(result.current_run)}</span> · key <span class="mono">${esc(result.key)}</span>
      ${(result.reasons ?? []).length ? `<div style="margin-top:6px">${result.reasons.map((reason) => `· ${esc(reason)}`).join("<br>")}</div>` : ""}
      ${result.action_similarity !== null ? `<div class="muted">动作序列相似度 ${fmtPct(result.action_similarity, 0)}（仅辅助，不参与判定）</div>` : ""}`);
    toast(`回归对比：${result.consistent ? "一致" : "不一致"}`);
  } catch (error) {
    toast(error.message, true);
  }
}

async function startVerifyFinding(id, file, n) {
  try {
    const job = await api("/api/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "verify", finding_id: id, findings_file: file, n }),
    });
    STATE.runningSeen.add(job.id);
    $("#jobdock-panel")?.classList.remove("hidden");
    toast(`已启动确认：${id} · ${n} 次重跑`);
    await pollJobs();
  } catch (error) {
    toast(error.message, true);
  }
}

async function setFindingStatus(id, file, status) {
  try {
    await api("/api/findings/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ finding_id: id, file, status }),
    });
    toast(`${id} 已标记为${FINDING_STATUS[status]?.[0] ?? status}`);
    await renderTrees();
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------------- settings ---------------- */
/**
 * The settings page edits three things: how the gateway is reached, which model runs, and how
 * much a run may cost. Each card names the file it writes, because "changing a setting here"
 * and "editing the config file by hand" land in different places.
 */
async function renderSettings() {
  const data = await api("/api/settings");
  STATE.settings = data;
  const gw = data.gateway;
  const rows = data.models?.rows ?? [];
  const activeRow = rows.find((row) => row.active) ?? null;
  const activePrice = activeRow?.cost_usd_per_mtok ?? null;
  const priceUnset = activePrice !== null && activePrice.input === 0 && activePrice.output === 0;
  const priceText = activePrice === null
    ? "单价未知（模型档案无法解析）"
    : activePrice.input === 0 && activePrice.output === 0
      ? `档案 ${activeRow.name} 的单价为 0`
      : `档案 ${activeRow.name}：$${activePrice.input}/Mtok 入 · $${activePrice.output}/Mtok 出`;
  const apiOptions = (gw.supported_apis ?? []).map((entry) =>
    `<option value="${esc(entry.id)}" ${entry.id === gw.api ? "selected" : ""}>${esc(entry.label)}</option>`).join("");

  const modelRows = rows.map((row) => {
    const judge = !row.judge || !row.judge.enabled
      ? `<span class="tag" title="运行时不启用模型复核">未启用</span><div class="cell-sub">${esc(row.judge?.model_id || "同模型")}</div>`
      : row.judge.same_as_agent
        ? `<span class="pill warn" title="judge 与 agent 同型号：属于自我复核，κ 会被自我偏好抬高">${esc(row.judge.model_id || "同模型")}</span><div class="cell-sub">自我复核</div>`
        : `<span class="pill pass" title="judge 与被测模型型号不同">${esc(row.judge.model_id)}</span><div class="cell-sub">独立型号</div>`;
    const source = row.source === "console"
      ? '<span class="tag" title="写在 model.adhoc.yaml">控制台</span>'
      : row.overridden
        ? '<span class="tag" title="同名档案在 model.adhoc.yaml 里有一份覆盖">手写·已覆盖</span>'
        : '<span class="tag" title="写在 model.yaml，控制台没有覆盖层">手写</span>';
    const state = row.usable
      ? '<span class="pill pass">可用</span>'
      : `<span class="pill warn" title="${esc(row.note || "")}">不可用</span>`;
    return `<tr>
      <td><span class="mono">${esc(row.name)}</span>${row.active ? ' <span class="tag" title="当前生效">生效</span>' : ""}
        <div class="cell-sub">${source}</div></td>
      <td><span class="mono">${esc(row.model_id || "—")}</span>
        <div class="cell-sub">${esc(row.snapshot || "—")}</div></td>
      <td class="small" style="white-space:nowrap">t=${esc(row.temperature ?? "—")} · p=${esc(row.top_p ?? "—")}
        <div class="cell-sub">max ${esc(row.max_tokens ?? "—")}</div></td>
      <td>${judge}</td>
      <td>${state}</td>
      <td class="row" style="gap:6px;white-space:nowrap">
        ${row.active ? "" : `<button class="btn sm ghost" data-action="activate-model" data-name="${esc(row.name)}">设为生效</button>`}
        <button class="btn sm ghost" data-action="open-model-modal" data-name="${esc(row.name)}">调整</button>
        ${row.deletable ? `<button class="btn sm ghost danger" data-action="delete-model" data-name="${esc(row.name)}">删除</button>` : ""}
      </td>
    </tr>`;
  }).join("");

  const limits = data.limits ?? {};
  const files = data.files ?? {};
  $("#content").innerHTML = `
    <div class="card">
      <div class="card-head"><h2>网关</h2><span class="muted small">写入 <span class="mono">${esc(files.env || ".env")}</span>；模型文件里的 <span class="mono">$变量</span> 引用保持不变，密钥不会存进 YAML</span></div>
      <div class="card-body">
        <div class="form-grid">
          <label class="field full">网关地址 *<input id="set-base-url" value="${esc(gw.base_url || "")}" placeholder="https://gateway.example.com" /></label>
          <label class="field">接口格式<select id="set-api">${apiOptions}</select></label>
          <label class="field">密钥<input id="set-api-key" type="password" autocomplete="new-password" placeholder="${gw.api_key_set ? `留空保留原值 · 当前 ${esc(gw.api_key_hint || "已设置")}` : "尚未设置"}" /></label>
          <label class="field">单次超时（秒）<input id="set-timeout" type="number" min="1" max="900" value="${Math.round((gw.timeout_ms ?? 180000) / 1000)}" /></label>
          <label class="field">失败重试次数<input id="set-attempts" type="number" min="1" max="10" value="${gw.attempts ?? 5}" /></label>
        </div>
        <div class="hint" style="margin-top:8px">这里的超时是正式运行时单次模型调用的预算，重试次数也只作用于正式运行；<span class="mono">doctor</span> 的网关探活固定 15 秒、不重试，需要放宽用 <span class="mono">npm run eval -- doctor --timeout 60</span>。</div>
        <div class="row" style="justify-content:space-between;margin-top:12px">
          <span class="muted small">变量名 <span class="mono">${esc(gw.base_url_env || "—")}</span> / <span class="mono">${esc(gw.api_key_env || "—")}</span>${gw.env_file_exists ? "" : " · 还没有 .env，保存时创建"}</span>
          <button class="btn primary" data-action="save-gateway">保存网关</button>
        </div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head">
        <h2>模型档案</h2>
        <span class="muted small">生效：<span class="mono">${esc(data.models?.active || "—")}</span> · 新增/调整写入 <span class="mono">${esc(files.model_overrides || "eval/config/model.adhoc.yaml")}</span>，${esc(files.model || "model.yaml")} 原件不动</span>
      </div>
      <div class="table-wrap">
        <table class="runs-table">
          <thead><tr><th>档案</th><th>模型 id / 快照</th><th>参数</th><th>模型复核</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>${modelRows || '<tr><td colspan="6" class="empty">还没有任何档案</td></tr>'}</tbody>
        </table>
      </div>
      <div class="card-body">
        <div class="row" style="justify-content:space-between">
          <span class="muted small">换模型后想比较效果，用不同档案跑同一批场景，页面上方「运行记录」可按档案筛选；改了 judge 记得去「判定质量」重跑校准。</span>
          <button class="btn primary" data-action="open-model-modal">新增档案</button>
        </div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h2>成本与时限</h2><span class="muted small">写入 <span class="mono">${esc(files.safety || "eval/config/safety.yaml")}</span> 的 <span class="mono">cost</span> 段，只改数值，注释保留</span></div>
      <div class="card-body">
        <div class="form-grid">
          <label class="field">费用上限（美元）<input id="set-max-cost" type="number" min="0" step="0.1" value="${limits.max_cost_usd ?? ""}" placeholder="留空表示不设" /></label>
          <label class="field">token 上限<input id="set-max-tokens" type="number" min="1000" step="1000" value="${limits.max_tokens ?? ""}" placeholder="留空表示不设" /></label>
          <label class="field">超限动作<select id="set-on-exceed">
            <option value="abort" ${limits.on_exceed === "abort" ? "selected" : ""}>abort（中止运行，结论为不可判）</option>
            <option value="record" ${limits.on_exceed === "record" ? "selected" : ""}>record（只记录，继续跑）</option>
          </select></label>
        </div>
        ${priceUnset ? `<div class="notice" style="margin-top:12px"><strong>当前模型单价未配置，成本恒为 $0</strong>
          <div class="small">成本按模型档案里的单价估算；单价为 0 时费用恒为 $0，上面的费用上限永远不会触发，实际刹车是 token 上限、步数与时锁。要按费用熔断，请把真实单价写进 <span class="mono">${esc(files.model || "eval/config/model.yaml")}</span> 的 <span class="mono">cost_usd_per_mtok</span>。<br>${esc(priceText)}</div></div>` : ""}
        <div class="row" style="justify-content:space-between;margin-top:12px">
          <span class="muted small">${esc(priceText)}</span>
          <button class="btn primary" data-action="save-limits">保存上限</button>
        </div>
      </div>
    </div>`;
}

function openModelModal(row) {
  const model = row ?? null;
  const val = (value) => esc(value ?? "");
  const modal = $("#modal");
  modal.classList.remove("hidden");
  modal.innerHTML = `
    <div class="modal-card form-card">
      <div class="modal-head"><strong>${model ? `调整模型档案 ${esc(model.name)}` : "新增模型档案"}</strong><button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">×</button></div>
      <div class="modal-body">
        <div class="hint" style="margin-bottom:14px">网关地址与密钥沿用上方「网关」卡片；这里只决定用哪个模型、采样参数和复核模型。
          ${model?.source === "file" ? `保存后会在 <span class="mono">model.adhoc.yaml</span> 里写一份同名覆盖，手写定义仍然保留；删掉覆盖即回到手写版本。` : ""}</div>
        <div class="form-grid">
          <label class="field">档案名 *<input id="mf-name" ${model ? "disabled" : ""} value="${val(model?.name)}" placeholder="例如 gpt-6.2-sol" /></label>
          <label class="field">模型 id *<input id="mf-model" value="${val(model?.model_id)}" placeholder="网关上真实存在的 model" /></label>
          <label class="field">快照<input id="mf-snapshot" value="${val(model?.snapshot)}" placeholder="留空自动生成 模型id@日期" /></label>
          <label class="field">temperature<input id="mf-temp" type="number" min="0" max="2" step="0.1" value="${model?.temperature ?? 0}" /></label>
          <label class="field">top_p<input id="mf-topp" type="number" min="0" max="1" step="0.05" value="${model?.top_p ?? 1}" /></label>
          <label class="field">max_tokens<input id="mf-maxtok" type="number" min="1" value="${model?.max_tokens ?? 8192}" /></label>
          <label class="field">context_window<input id="mf-ctx" type="number" min="1" value="${model?.context_window ?? 128000}" /></label>
          <label class="field full checkbox-field"><input id="mf-judge" type="checkbox" ${model?.judge?.enabled ? "checked" : ""} /><span>启用模型复核（judge）</span></label>
          <label class="field">judge 模型 id<input id="mf-judge-model" value="${val(model?.judge?.model_id)}" placeholder="留空 = agent 自己复核" /></label>
          <label class="field">judge prompt 版本<input id="mf-judge-prompt" value="${model?.judge?.prompt_version && model.judge.prompt_version !== "none" ? val(model.judge.prompt_version) : ""}" placeholder="留空用当前版本 ${esc(STATE.settings?.judge_prompt_version || "")}" /></label>
          <label class="field full checkbox-field"><input id="mf-activate" type="checkbox" ${model?.active ? "checked disabled" : ""} /><span>保存后设为生效档案${model?.active ? "（已经是生效档案）" : ""}</span></label>
        </div>
      </div>
      <div class="modal-foot"><button class="btn" data-action="close-modal">取消</button><button class="btn primary" data-action="save-model">保存</button></div>
    </div>`;
}

function optionalNumber(id) {
  const raw = formValue(id);
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** Every save returns the server's fresh view; the page re-renders from it, not from the form. */
async function applySettingsWrite(path, payload, successText, options = {}) {
  try {
    const result = await api(path, {
      method: options.method || "POST",
      headers: { "content-type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    STATE.models = null;
    if (result.settings) STATE.settings = result.settings;
    if (options.closeModal) $("#modal")?.classList.add("hidden");
    await renderSettings();
    const extra = result.unresolved?.length ? `（缺环境变量 ${result.unresolved.join("、")}）` : "";
    toast(`${successText}${extra}`, Boolean(result.unresolved?.length));
  } catch (error) {
    toast(error.message, true);
  }
}

async function submitGateway() {
  const payload = {
    base_url: formValue("set-base-url"),
    api: formValue("set-api") || "openai-completions",
    timeout_ms: optionalNumber("set-timeout") !== undefined ? Math.round(optionalNumber("set-timeout") * 1000) : undefined,
    attempts: optionalNumber("set-attempts"),
  };
  const key = formValue("set-api-key");
  if (key) payload.api_key = key;
  await applySettingsWrite("/api/settings/gateway", payload, "网关已保存，新任务生效");
}

async function submitModel() {
  const name = formValue("mf-name");
  const payload = {
    name,
    model_id: formValue("mf-model"),
    snapshot: formValue("mf-snapshot") || undefined,
    temperature: optionalNumber("mf-temp"),
    top_p: optionalNumber("mf-topp"),
    max_tokens: optionalNumber("mf-maxtok"),
    context_window: optionalNumber("mf-ctx"),
    judge_enabled: Boolean($("#mf-judge")?.checked),
    judge_model_id: formValue("mf-judge-model") || undefined,
    judge_prompt_version: formValue("mf-judge-prompt") || undefined,
    activate: Boolean($("#mf-activate")?.checked),
  };
  if (!payload.model_id) { toast("模型 id 不能为空", true); return; }
  await applySettingsWrite("/api/settings/models", payload, `已保存档案 ${name}`, { closeModal: true });
}

async function submitLimits() {
  const payload = {
    max_cost_usd: optionalNumber("set-max-cost"),
    max_tokens: optionalNumber("set-max-tokens"),
    on_exceed: formValue("set-on-exceed") || undefined,
  };
  await applySettingsWrite("/api/settings/limits", payload, "成本上限已保存");
}

/* ---------------- events ---------------- */
function wireGlobalEvents() {
  window.addEventListener("hashchange", render);
  document.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    if (action === "new-target") {
      openTargetModal();
    } else if (action === "save-gateway") {
      await submitGateway();
    } else if (action === "save-limits") {
      await submitLimits();
    } else if (action === "save-model") {
      await submitModel();
    } else if (action === "open-model-modal") {
      const name = target.dataset.name;
      const row = name ? (STATE.settings?.models?.rows ?? []).find((item) => item.name === name) ?? null : null;
      openModelModal(row);
    } else if (action === "activate-model") {
      const name = target.dataset.name;
      await applySettingsWrite("/api/settings/models/active", { name }, `已切换到档案 ${name}`);
    } else if (action === "delete-model") {
      const name = target.dataset.name;
      const row = (STATE.settings?.models?.rows ?? []).find((item) => item.name === name);
      const message = row?.source === "file" && row?.overridden
        ? `删除 ${name} 的控制台覆盖？将回到 model.yaml 里的手写定义。`
        : `删除控制台档案 ${name}？`;
      if (!window.confirm(message)) return;
      await applySettingsWrite(`/api/settings/models/${encodeURIComponent(name)}`, undefined, `已删除 ${name}`, { method: "DELETE" });
    } else if (action === "discover-target") {
      openDiscoverModal();
    } else if (action === "submit-discover") {
      await submitDiscover();
    } else if (action === "edit-target") {
      const id = target.dataset.id;
      const known = (STATE.targets?.targets ?? []).find((item) => item.id === id) || STATE.targetDetail?.target;
      const found = known?.id === id ? known : await api(`/api/targets/${encodeURIComponent(id)}`).then((d) => d.target).catch(() => null);
      if (!found) { toast("测试对象不存在", true); return; }
      openTargetModal(found);
    } else if (action === "submit-target") {
      await submitTarget();
    } else if (action === "open-target") {
      go(`#/targets/${encodeURIComponent(target.dataset.id)}`);
    } else if (action === "back-targets") {
      go("#/targets");
    } else if (action === "behavior-run") {
      STATE.behaviorRun = target.dataset.run || "";
      STATE.behaviorDetailId = "";
      const params = new URLSearchParams({ app: STATE.route.id });
      if (STATE.behaviorRun) params.set("run", STATE.behaviorRun);
      const fresh = await api(`/api/behavior?${params}`).catch(() => null);
      if (fresh?.run_dir) {
        STATE.behavior = fresh;
        mountBehaviorPanel(fresh);
      }
    } else if (action === "behavior-node") {
      const nodeId = target.dataset.id || "";
      STATE.behaviorDetailId = nodeId;
      $$(".bh-node").forEach((el) => el.classList.toggle("selected", el.dataset.id === nodeId));
      const panel = $("#bh-detail-panel");
      if (panel) panel.innerHTML = renderBehaviorDetail(STATE.behavior, nodeId);
    } else if (action === "behavior-zoom") {
      const value = target.dataset.zoom || "fit";
      STATE.behaviorZoom = value === "fit" ? "fit" : Number(value);
      $$('[data-action="behavior-zoom"]').forEach((el) => {
        const isActive = (el.dataset.zoom === "fit" && STATE.behaviorZoom === "fit")
          || (el.dataset.zoom !== "fit" && Number(el.dataset.zoom) === STATE.behaviorZoom);
        el.classList.toggle("primary", isActive);
        el.classList.toggle("ghost", !isActive);
      });
      applyBehaviorZoom();
    } else if (action === "filter-app") {
      STATE.app = target.dataset.app || "";
      await loadAppOptions();
      persistFilters();
      await render();
    } else if (action === "clear-app-filter") {
      STATE.app = "";
      await loadAppOptions();
      persistFilters();
      await render();
    } else if (action === "open-run") {
      event.preventDefault();
      go(`#/runs/${encodeURIComponent(target.dataset.id)}`);
    } else if (action === "open-exp") {
      event.preventDefault();
      go(`#/experiments/${encodeURIComponent(target.dataset.id)}`);
    } else if (action === "open-disc") {
      event.preventDefault();
      go(`#/discover/${encodeURIComponent(target.dataset.id)}`);
    } else if (action === "back-disc") {
      go("#/discover");
    } else if (action === "toggle-coverage") {
      const id = target.dataset.id;
      STATE.expandedCoverageNode = STATE.expandedCoverageNode === id ? "" : id;
      STATE.coverageSnapshot = null;
      await render();
      if (STATE.expandedCoverageNode === id) {
        const node = (STATE.coverage?.nodes ?? []).find((item) => item.id === id);
        if (node?.snapshot) {
          STATE.coverageSnapshot = await api(`/files?path=${encodeURIComponent(node.snapshot)}`).catch(() => null);
          const panel = $(".cov-detail");
          if (panel) panel.innerHTML = renderCoverageSnapshot(STATE.coverageSnapshot ?? { captured_at: "", outcome: "unknown", error: "快照读取失败" });
        }
      }
    } else if (action === "focus-coverage") {
      const id = target.dataset.id || "";
      STATE.expandedCoverageNode = id;
      STATE.coverageSnapshot = null;
      await render();
      const node = (STATE.coverage?.nodes ?? []).find((item) => item.id === id);
      if (node?.snapshot) {
        STATE.coverageSnapshot = await api(`/files?path=${encodeURIComponent(node.snapshot)}`).catch(() => null);
        const panel = $(".cov-detail");
        if (panel) panel.innerHTML = renderCoverageSnapshot(STATE.coverageSnapshot ?? { captured_at: "", outcome: "unknown", error: "快照读取失败" });
      }
    } else if (action === "retest-node") {
      const nodeId = target.dataset.id;
      const app = target.dataset.app;
      await startNodeRetest(nodeId, app);
    } else if (action === "copy-run-link") {
      const url = `${location.origin}${location.pathname}#/runs/${encodeURIComponent(target.dataset.id || "")}`;
      navigator.clipboard?.writeText(url).then(() => toast("已复制运行链接"), () => toast(url, false));
    } else if (action === "close-detail") {
      go("#/runs");
    } else if (action === "close-exp") {
      go("#/experiments");
    } else if (action === "refresh") {
      render();
    } else if (action === "sort-runs") {
      const key = target.dataset.key;
      if (!RUN_SORTS[key]) return;
      if (STATE.runSort.key === key) {
        STATE.runSort.dir = STATE.runSort.dir === "desc" ? "asc" : "desc";
      } else {
        STATE.runSort.key = key;
        STATE.runSort.dir = "desc";
      }
      persistFilters();
      await render();
    } else if (action === "more-runs") {
      // The table scrolls inside its own pane; re-rendering throws that position away, which
      // used to drop the reader back at row one every 100 rows.
      const pane = document.querySelector(".table-wrap");
      const offset = pane?.scrollTop ?? 0;
      STATE.runFilters.limit = normalizeRunLimit(STATE.runFilters.limit + 100);
      persistFilters();
      await render();
      const next = document.querySelector(".table-wrap");
      if (next) next.scrollTop = offset;
    } else if (action === "filter-attribution") {
      // One-click shortcut from the "非达成 ≠ 产品失败" banner. Empty value clears the filter.
      STATE.runFilters.attribution = target.dataset.value || "";
      STATE.runFilters.limit = 100;
      persistFilters();
      await render();
    } else if (action === "copy") {
      navigator.clipboard?.writeText(target.dataset.text || "").then(() => toast("已复制"), () => toast("复制失败", true));
    } else if (action === "run-scenario") {
      event.preventDefault();
      if (!STATE.scenarios) STATE.scenarios = await api("/api/scenarios").catch(() => []);
      await openRunModal(target.dataset.id);
    } else if (action === "start-full") {
      event.preventDefault();
      await startFullTest(target.dataset.app);
    } else if (action === "pick-scenario") {
      event.preventDefault();
      await openPickScenarioModal(target.dataset.app);
    } else if (action === "pick-experiment") {
      event.preventDefault();
      await openExperimentModal(target.dataset.app);
    } else if (action === "delete-target") {
      event.preventDefault();
      event.stopPropagation();
      await deleteTargetFlow(target.dataset.id);
    } else if (action === "confirm-experiment") {
      await confirmExperiment(target.dataset.app);
    } else if (action === "new-scenario") {
      await openNewScenarioModal();
    } else if (action === "edit-scenario") {
      await openEditScenarioModal(target.dataset.id);
    } else if (action === "add-assert") {
      event.preventDefault();
      addAssertRow();
    } else if (action === "remove-assert") {
      event.preventDefault();
      target.closest(".assert-row")?.remove();
      syncAssertEmpty();
    } else if (action === "add-step") {
      event.preventDefault();
      addStepRow();
    } else if (action === "remove-step") {
      event.preventDefault();
      target.closest(".step-row")?.remove();
      syncStepEmpty();
      syncStepNumbers();
    } else if (action === "submit-scenario-edit") {
      await submitScenarioEdit(target.dataset.id);
    } else if (action === "delete-scenario") {
      const id = target.dataset.id;
      if (!window.confirm(`删除场景 ${id}？历史运行记录会保留。`)) return;
      try {
        await api(`/api/scenarios/${encodeURIComponent(id)}`, { method: "DELETE" });
        toast(`场景 ${id} 已删除`);
        await renderScenarios();
      } catch (error) {
        toast(error.message, true);
      }
    } else if (action === "submit-scenario") {
      await submitScenario();
    } else if (action === "confirm-pick-run") {
      await confirmPickRun();
    } else if (action === "confirm-run") {
      await confirmRun(target.dataset.id);
    } else if (action === "repro-run") {
      await startRepro(target.dataset.id);
    } else if (action === "save-baseline") {
      await saveBaselineForRun(target.dataset.id);
    } else if (action === "regress-run") {
      await compareCurrentRun(target.dataset.id);
    } else if (action === "verify-finding") {
      await startVerifyFinding(target.dataset.id, target.dataset.file, Number(target.dataset.n) || 3);
    } else if (action === "finding-status") {
      await setFindingStatus(target.dataset.id, target.dataset.file, target.dataset.status);
    } else if (action === "feedback-status") {
      await setFeedbackStatus(target.dataset.id, target.dataset.status);
    } else if (action === "toggle-goal") {
      target.classList.toggle("open");
    } else if (action === "close-modal") {
      $("#modal").classList.add("hidden");
    } else if (action === "report-target") {
      await openReport("target", target.dataset.id);
    } else if (action === "report-run") {
      await openReport("run", target.dataset.id);
    } else if (action === "export-report") {
      exportCurrentReport();
    } else if (action === "report-jump") {
      document.getElementById(target.dataset.target || "")?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (action === "build-all-services") {
      const services = await api("/api/services").catch(() => []);
      const apps = services.map((service) => service.app);
      target.disabled = true;
      let done = 0;
      for (const app of apps) {
        target.textContent = `重建 ${++done}/${apps.length}…`;
        await api(`/api/services/${encodeURIComponent(app)}/tree`, { method: "POST" }).catch((error) => toast(`${app}: ${error.message}`, true));
      }
      await renderTrees();
      toast(`已重建 ${apps.length} 个服务的树`);
    } else if (action === "cancel-job") {
      await api(`/api/jobs/${encodeURIComponent(target.dataset.id)}/cancel`, { method: "POST" }).catch((error) => toast(error.message, true));
      await pollJobs();
    } else if (action === "login-continue") {
      await resumeLogin(target.dataset.id);
    } else if (action === "refresh-feedback") {
      await renderFeedback(true);
      toast("需求池已重新汇总");
    }
  });

  $("#refresh").addEventListener("click", () => render());

  // Keyboard behaviour for the modal: focus moves inside it, Tab cycles within, and focus goes
  // back to the button that opened it. Dialogs re-render their body (skeleton → report), so this
  // also re-claims focus when the replacement knocks it out to <body>.
  const modalNode = $("#modal");
  let modalReturnFocus = null;
  const modalFocusables = () => [...modalNode.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.disabled && el.offsetParent !== null);
  new MutationObserver(() => {
    if (modalNode.classList.contains("hidden")) {
      if (modalReturnFocus) {
        modalReturnFocus.focus?.({ preventScroll: true });
        modalReturnFocus = null;
      }
      return;
    }
    // Each dialog has a different title; keep the accessible name in sync with what is on screen.
    const heading = modalNode.querySelector(".modal-head strong");
    if (heading) modalNode.setAttribute("aria-label", heading.textContent?.trim() || "对话框");
    if (modalReturnFocus === null) {
      modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (!modalNode.contains(document.activeElement)) {
      // Forms should start in the first field, not on the close button.
      const field = modalNode.querySelector(".modal-body input:not([type=hidden]), .modal-body select, .modal-body textarea");
      (field ?? modalFocusables()[0] ?? modalNode).focus?.({ preventScroll: true });
    }
  }).observe(modalNode, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && !modalNode.classList.contains("hidden")) {
      const items = modalFocusables();
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key === "Escape") {
      if (!modalNode.classList.contains("hidden")) {
        modalNode.classList.add("hidden");
        return;
      }
      if (STATE.route.name === "runs") go("#/runs");
      if (STATE.route.name === "experiments") go("#/experiments");
      if (STATE.route.name === "discover" && STATE.route.id) go("#/discover");
    }
  });
  $("#jobdock-toggle").addEventListener("click", () => $("#jobdock-panel").classList.toggle("hidden"));

  document.addEventListener("change", async (event) => {
    if (event.target.id === "global-app") {
      STATE.app = event.target.value;
      await loadAppOptions();
      persistFilters();
      await render();
      return;
    }
    if (event.target.id === "tf-kind") {
      syncTargetFields();
      return;
    }
    if (event.target.id === "sf-kind") {
      const goal = $("#sf-goal");
      if (goal && event.target.value === "full" && !goal.value.trim()) {
        goal.value = "尽可能覆盖被测对象当前可见的全部功能：逐界面执行主流程、校验、搜索、空态、增删改与导航测试，并生成覆盖树状图。";
      }
      return;
    }
    if (event.target.id === "pick-scenario") {
      const wrap = document.getElementById("pick-custom-wrap");
      if (wrap) wrap.classList.toggle("hidden", event.target.value !== "__custom__");
      if (event.target.value === "__custom__") $("#pick-custom-goal")?.focus();
      return;
    }
    if (event.target.id === "exp-kind") {
      syncExperimentFields();
      return;
    }
    if (event.target.id === "exp-config") {
      updateExperimentHypothesis();
      return;
    }
    const ownerField = event.target.closest("input.owner-input");
    if (ownerField && ownerField.dataset.owner) {
      const scenarioId = ownerField.dataset.owner;
      const owner = ownerField.value.trim();
      try {
        await api("/api/stability/owner", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scenario_id: scenarioId, owner }),
        });
        const pool = STATE.stability;
        if (pool) {
          for (const row of [...(pool.scenarios ?? []), ...(pool.quarantined ?? []), ...(pool.unstable ?? [])]) {
            if (row.scenario_id === scenarioId) row.owner = owner;
          }
        }
        toast(owner ? `${scenarioId} 已指派给 ${owner}` : `${scenarioId} 已取消指派`);
      } catch (error) {
        toast(error.message, true);
      }
      return;
    }
    if (event.target.dataset.stability === "days") {
      STATE.stabilityDays = Number(event.target.value) || 14;
      await renderStability();
      return;
    }
    const filter = event.target.dataset.filter;
    if (filter) {
      STATE.runFilters[filter] = event.target.value;
      STATE.runFilters.limit = 100;
      persistFilters();
      render();
      return;
    }
    const feedbackFilter = event.target.dataset.fb;
    if (feedbackFilter) {
      STATE.feedbackFilters[feedbackFilter] = event.target.value;
      paintFeedback();
      return;
    }
    const scenarioFilter = event.target.dataset.scenarioFilter;
    if (scenarioFilter) {
      STATE.scenarioFilters[scenarioFilter] = event.target.type === "checkbox" ? event.target.checked : event.target.value;
      renderScenarios();
    }
  });

  let searchTimer;
  document.addEventListener("input", (event) => {
    const filter = event.target.dataset.filter;
    const scenarioFilter = event.target.dataset.scenarioFilter;
    const feedbackFilter = event.target.dataset.fb;
    if (!filter && !scenarioFilter && !feedbackFilter) return;
    if (event.target.type === "checkbox") return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const value = event.target.value;
      const caret = event.target.selectionStart ?? value.length;
      if (filter) {
        STATE.runFilters[filter] = value;
        STATE.runFilters.limit = 100;
        persistFilters();
        await render();
      } else if (feedbackFilter) {
        STATE.feedbackFilters[feedbackFilter] = value;
        paintFeedback();
      } else {
        STATE.scenarioFilters[scenarioFilter] = value;
        await renderScenarios();
      }
      // Re-rendering replaces the input; restore focus so typing stays continuous.
      const selector = filter ? `[data-filter="${filter}"]`
        : feedbackFilter ? `[data-fb="${feedbackFilter}"]`
          : `[data-scenario-filter="${scenarioFilter}"]`;
      const next = document.querySelector(selector);
      if (next) {
        next.focus();
        if (next.setSelectionRange) next.setSelectionRange(caret, caret);
      }
    }, 220);
  });

  setInterval(() => {
    $("#clock").textContent = new Date().toLocaleString("zh-CN", { hour12: false });
  }, 1000);
  $("#clock").textContent = new Date().toLocaleString("zh-CN", { hour12: false });

  setInterval(pollJobs, 3000);
  pollJobs();
}

boot().catch((error) => {
  $("#content").innerHTML = `<div class="card"><div class="empty">后台加载失败：${esc(error.message)}</div></div>`;
});
