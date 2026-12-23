import type { PerfSample } from "./collect.ts";
import {
  PERF_BUDGET_LABELS,
  PERF_BUDGET_UNITS,
  budgetKeys,
  type PerfBudgetKey,
  type PerfConfig,
} from "./schema.ts";

/**
 * Pure performance logic: sample in, report out. No Playwright, no filesystem — the tests for
 * budget arithmetic must not need a browser.
 */

export interface PerfMetrics {
  ttfb_ms: number | null;
  dom_content_loaded_ms: number | null;
  load_ms: number | null;
  lcp_ms: number | null;
  cls: number | null;
  resource_p50_ms: number | null;
  resource_p95_ms: number | null;
  transfer_kb: number;
  long_task_total_ms: number;
  long_task_count: number;
  request_count: number;
}

export interface PerfViolation {
  metric: PerfBudgetKey;
  label: string;
  actual: number;
  budget: number;
  unit: string;
  over_by: number;
  over_pct: number;
}

export interface PerfUnmeasured {
  metric: PerfBudgetKey;
  label: string;
  reason: string;
}

export type PerfStatus = "pass" | "fail" | "warn" | "skipped" | "error";

export interface PerfReport {
  enabled: boolean;
  status: PerfStatus;
  enforced: boolean;
  budget: Partial<Record<PerfBudgetKey, number>>;
  metrics: PerfMetrics | null;
  violations: PerfViolation[];
  /** Budgets that could not be checked because the metric was never collected. */
  unmeasured: PerfUnmeasured[];
  slow_resources: PerfSample["resources"];
  environment: { url: string | null; documents: number; observer_installed: boolean } | null;
  notes: string[];
  file: string | null;
  duration_ms: number;
  unsupported_reason?: string;
  detail?: string;
}

/** Nearest-rank percentile: for 20 resources p95 is the 19th, not an interpolation nobody can audit. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  const value = sorted[index] ?? sorted[sorted.length - 1] ?? 0;
  return Math.round(value * 100) / 100;
}

export function buildMetrics(sample: PerfSample): PerfMetrics {
  const durations = sample.resources.map((resource) => resource.duration_ms);
  return {
    ttfb_ms: sample.navigation?.ttfb_ms ?? null,
    dom_content_loaded_ms: sample.navigation?.dom_content_loaded_ms ?? null,
    load_ms: sample.navigation?.load_ms ?? null,
    lcp_ms: sample.lcp_ms,
    cls: sample.cls,
    resource_p50_ms: percentile(durations, 50),
    resource_p95_ms: percentile(durations, 95),
    transfer_kb: sample.transfer_kb,
    long_task_total_ms: sample.long_task_total_ms,
    long_task_count: sample.long_task_count,
    request_count: sample.resource_count,
  };
}

function metricValue(metrics: PerfMetrics, key: PerfBudgetKey): number | null {
  switch (key) {
    case "ttfb_ms": return metrics.ttfb_ms;
    case "dom_content_loaded_ms": return metrics.dom_content_loaded_ms;
    case "load_ms": return metrics.load_ms;
    case "lcp_ms": return metrics.lcp_ms;
    case "cls": return metrics.cls;
    case "resource_p95_ms": return metrics.resource_p95_ms;
    case "transfer_kb": return metrics.transfer_kb;
    case "long_task_total_ms": return metrics.long_task_total_ms;
    default: return null;
  }
}

/**
 * Compare metrics against the declared budget.
 *
 * A declared budget with a missing metric is reported as `unmeasured`, not as a pass: "we did
 * not look" and "it is within budget" are different statements, and only one of them is true.
 */
export function evaluateBudget(
  config: PerfConfig,
  metrics: PerfMetrics,
  options: { observerInstalled: boolean; loadUnfinished: boolean },
): { violations: PerfViolation[]; unmeasured: PerfUnmeasured[] } {
  const violations: PerfViolation[] = [];
  const unmeasured: PerfUnmeasured[] = [];
  for (const key of budgetKeys(config)) {
    const budget = config.budget[key];
    if (budget === undefined) continue;
    const actual = metricValue(metrics, key);
    if (actual === null) {
      unmeasured.push({
        metric: key,
        label: PERF_BUDGET_LABELS[key],
        reason: reasonForMissing(key, metrics, options),
      });
      continue;
    }
    if (actual > budget) {
      violations.push({
        metric: key,
        label: PERF_BUDGET_LABELS[key],
        actual,
        budget,
        unit: PERF_BUDGET_UNITS[key],
        over_by: Math.round((actual - budget) * 100) / 100,
        over_pct: budget > 0 ? Math.round(((actual - budget) / budget) * 1000) / 10 : 0,
      });
    }
  }
  return { violations, unmeasured };
}

function reasonForMissing(
  key: PerfBudgetKey,
  metrics: PerfMetrics,
  options: { observerInstalled: boolean; loadUnfinished: boolean },
): string {
  if (key === "lcp_ms" || key === "cls" || key === "long_task_total_ms") {
    return options.observerInstalled
      ? "观察器已安装但本页没有产生该条目（无绘制/无布局偏移/无长任务）"
      : "观察器未在首次导航前安装，LCP/CLS/长任务无法事后补采";
  }
  if (key === "load_ms" && options.loadUnfinished) {
    return "文档仍在加载（loadEventEnd=0），本次无法判定";
  }
  if (metrics.request_count === 0) {
    return "本页没有资源条目（可能是静态 HTML 或全内存渲染）";
  }
  return "本次没有采集到该指标";
}

/**
 * `warn` is a real state, not a softened failure: it means the budget was breached but the
 * scenario set `enforce: false`. Folding it into `pass` would hide the breach; folding it into
 * `fail` would ignore the declared choice.
 */
export function deriveStatus(input: {
  enabled: boolean;
  enforced: boolean;
  violations: PerfViolation[];
  unmeasured: PerfUnmeasured[];
  error?: string | null;
}): PerfStatus {
  if (input.error) return "error";
  if (!input.enabled) return "skipped";
  const breached = input.violations.length > 0 || input.unmeasured.length > 0;
  if (!breached) return "pass";
  return input.enforced ? "fail" : "warn";
}

/** One-line reason for the run verdict, so a `fail` never arrives without a number. */
export function violationSummary(report: PerfReport): string | null {
  if (report.status !== "fail") return null;
  const parts = report.violations.map(
    (item) => `${item.label} ${item.actual}${item.unit} > 预算 ${item.budget}${item.unit}（超 ${item.over_pct}%）`,
  );
  const missing = report.unmeasured.map((item) => `${item.label} 未采集：${item.reason}`);
  return [...parts, ...missing].join("；");
}

/** Keeps `run.json` greppable: no per-request list, only the summary and the slowest few. */
export function compactPerf(report: PerfReport): Omit<PerfReport, "slow_resources"> & {
  slow_resources: Array<{ url: string; duration_ms: number; transfer_kb: number }>;
} {
  return {
    ...report,
    slow_resources: report.slow_resources.map((resource) => ({
      url: resource.url,
      duration_ms: resource.duration_ms,
      transfer_kb: resource.transfer_kb,
    })),
  };
}
