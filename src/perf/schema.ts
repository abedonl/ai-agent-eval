import { z } from "zod";

/**
 * Performance budget (testing-gaps P1-4).
 *
 * Dependency-free on purpose: `persona/schema` imports this module, and that one must not pull
 * Playwright or the filesystem in.
 *
 * Every key is optional. A budget you did not declare is a metric you do not gate on — and an
 * empty budget does not silently mean "everything is fine", it means "nothing is enforced".
 */

export const PERF_BUDGET_KEYS = [
  "ttfb_ms",
  "dom_content_loaded_ms",
  "load_ms",
  "lcp_ms",
  "cls",
  "resource_p95_ms",
  "transfer_kb",
  "long_task_total_ms",
] as const;

export type PerfBudgetKey = (typeof PERF_BUDGET_KEYS)[number];

/** Human labels used in both the report and the console; the key alone reads like a variable. */
export const PERF_BUDGET_LABELS: Record<PerfBudgetKey, string> = {
  ttfb_ms: "首字节 (TTFB)",
  dom_content_loaded_ms: "DOMContentLoaded",
  load_ms: "load 事件",
  lcp_ms: "最大内容绘制 (LCP)",
  cls: "累积布局偏移 (CLS)",
  resource_p95_ms: "资源耗时 p95",
  transfer_kb: "传输体积",
  long_task_total_ms: "长任务总时长",
};

export const PERF_BUDGET_UNITS: Record<PerfBudgetKey, string> = {
  ttfb_ms: "ms",
  dom_content_loaded_ms: "ms",
  load_ms: "ms",
  lcp_ms: "ms",
  cls: "",
  resource_p95_ms: "ms",
  transfer_kb: "KB",
  long_task_total_ms: "ms",
};

const budgetShape = Object.fromEntries(
  PERF_BUDGET_KEYS.map((key) => [key, z.number().min(0).optional()]),
) as unknown as Record<PerfBudgetKey, z.ZodOptional<z.ZodNumber>>;

export const PerfConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Web runs measure by default; a budget is what turns a measurement into a gate. */
    budget: z.object(budgetShape).strict().default({}),
    /**
     * Whether a breached budget fails the product. Default true: declaring a budget and then
     * only writing it into a report is how a budget becomes decoration.
     */
    enforce: z.boolean().default(true),
    /** Slow requests kept in the detail file, descending by duration. */
    slow_resource_limit: z.number().int().min(0).max(50).default(5),
    /** Substring patterns for requests to leave out (analytics beacons skew p95 badly). */
    ignore_urls: z.array(z.string().min(1)).default([]),
    /** Cap kept resources so a 900-request page does not produce a 900-line JSON. */
    max_resources: z.number().int().min(1).max(2000).default(200),
  })
  .superRefine((config, ctx) => {
    // An empty budget with `enforce: true` is allowed and does nothing. Rejecting it at parse
    // time would also reject the default config (which must have no budget), and a run without
    // a budget is a legitimate "measure, do not gate" choice. The run reports it as a note.
    // CLS is a unitless ratio; 1.0 means "the page moved a full viewport". A value like 0.1
    // written as `cls: 100` is almost always a unit mix-up with milliseconds.
    if (config.budget.cls !== undefined && config.budget.cls > 10) {
      ctx.addIssue({
        code: "custom",
        path: ["budget", "cls"],
        message: "CLS 是无量纲比值（良好 < 0.1），不接受 > 10 的值；确认没和毫秒混用",
      });
    }
  });

export type PerfConfig = z.infer<typeof PerfConfigSchema>;

export const DEFAULT_PERF_CONFIG: PerfConfig = PerfConfigSchema.parse({});

/**
 * Effective perf config for a scenario.
 *
 * Web runs always *measure* (it costs one evaluate and gives a baseline for trends), but only
 * an explicit budget can fail a run. Desktop and API runs get nothing: there is no page.
 */
export function resolvePerfConfig(
  scenario: { perf?: PerfConfig; platform: "desktop" | "web" },
  platform: "desktop" | "web" = scenario.platform,
): PerfConfig | null {
  if (platform !== "web") return null;
  return scenario.perf ?? DEFAULT_PERF_CONFIG;
}

export function budgetKeys(config: PerfConfig): PerfBudgetKey[] {
  return (Object.keys(config.budget) as PerfBudgetKey[]).filter((key) => config.budget[key] !== undefined);
}
