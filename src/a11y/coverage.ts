import { readFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { getRunStore } from "../store/run-store.ts";
import { WCAG22_A_AA } from "./wcag.ts";

/**
 * Accessibility coverage across runs: `npm run a11y` answers "what did we actually check, and
 * what did we never check" without opening a run.
 *
 * The second half is the point. A list of violations is a bug queue; the list of criteria no
 * run ever tested is the reason the queue is incomplete, and it cannot be derived from a
 * violation count.
 */

export interface A11yRuleRow {
  id: string;
  help: string;
  impact: string;
  /** Runs in which the rule fired. */
  runs: number;
  /** Nodes across those runs. */
  nodes: number;
  wcag: string[];
}

export interface A11yCoverageResult {
  runs_with_a11y: number;
  runs_scanned: number;
  by_status: Record<string, number>;
  by_impact: Record<string, number>;
  rules: A11yRuleRow[];
  keyboard: {
    runs: number;
    tab_stops: number;
    no_indicator: number;
    obscured: number;
    lost_focus_runs: number;
  };
  coverage: {
    criteria_total: number;
    automated: number;
    manual: number;
    automated_share: number;
    manual_list: Array<{ id: string; level: string; title: string }>;
  };
  gaps: string[];
}

interface RawA11y {
  status?: string;
  summary?: {
    violations?: number;
    failing?: number;
    by_impact?: Record<string, number>;
    incomplete?: number;
    keyboard?: { tab_stops?: number; no_indicator?: number; obscured?: number; lost_focus?: boolean } | null;
  };
  violations?: Array<{ id?: string; help?: string; impact?: string; nodes_count?: number; wcag?: string[] }>;
  coverage?: {
    automated_ids?: string[];
    manual_ids?: string[];
    manual_list?: Array<{ id?: string }>;
    criteria_total?: number;
  };
}

export async function a11yCoverage(): Promise<A11yCoverageResult> {
  const store = getRunStore();
  const files = await store.listRunFiles();
  const byStatus: Record<string, number> = {};
  const byImpact: Record<string, number> = {};
  const rules = new Map<string, A11yRuleRow>();
  const keyboard = { runs: 0, tab_stops: 0, no_indicator: 0, obscured: 0, lost_focus_runs: 0 };
  /**
   * Criteria that were manual-only in *every* run: the intersection of each run's manual list.
   * A union would be wrong — one run with narrow tags would make the whole suite look blind.
   */
  let manualEverywhere: Set<string> | null = null;
  let withA11y = 0;

  for (const file of files) {
    let raw: Record<string, unknown>;
    try {
      raw = await store.readRun(file);
    } catch {
      continue;
    }
    const a11y = raw.a11y as RawA11y | null | undefined;
    if (!a11y) continue;
    withA11y += 1;
    byStatus[a11y.status ?? "unknown"] = (byStatus[a11y.status ?? "unknown"] ?? 0) + 1;
    for (const [impact, count] of Object.entries(a11y.summary?.by_impact ?? {})) {
      byImpact[impact] = (byImpact[impact] ?? 0) + Number(count ?? 0);
    }
    for (const rule of a11y.violations ?? []) {
      if (!rule.id) continue;
      const row = rules.get(rule.id) ?? {
        id: rule.id,
        help: rule.help ?? "",
        impact: rule.impact ?? "minor",
        runs: 0,
        nodes: 0,
        wcag: rule.wcag ?? [],
      };
      row.runs += 1;
      row.nodes += Number(rule.nodes_count ?? 0);
      rules.set(rule.id, row);
    }
    const pad = a11y.summary?.keyboard;
    if (pad) {
      keyboard.runs += 1;
      keyboard.tab_stops += Number(pad.tab_stops ?? 0);
      keyboard.no_indicator += Number(pad.no_indicator ?? 0);
      keyboard.obscured += Number(pad.obscured ?? 0);
      if (pad.lost_focus) keyboard.lost_focus_runs += 1;
    }
    // run.json carries `manual_list` (with titles); older runs may only have `manual_ids`.
    const manualIds = (a11y.coverage?.manual_list ?? []).map((item) => item.id).filter((id): id is string => Boolean(id));
    if (manualIds.length === 0 && Array.isArray(a11y.coverage?.manual_ids)) manualIds.push(...(a11y.coverage!.manual_ids as string[]));
    if (manualIds.length > 0) {
      const current = new Set<string>(manualIds);
      manualEverywhere = manualEverywhere === null
        ? current
        : new Set<string>([...manualEverywhere].filter((id: string) => current.has(id)));
    }
  }

  const total = WCAG22_A_AA.length;
  const neverChecked = manualEverywhere ?? new Set(WCAG22_A_AA.map((criterion) => criterion.id));
  const manualList = WCAG22_A_AA.filter((criterion) => neverChecked.has(criterion.id));
  const automated = total - manualList.length;
  const rows = [...rules.values()].sort((a, b) => (b.runs - a.runs) || (b.nodes - a.nodes) || a.id.localeCompare(b.id));
  const gaps: string[] = [];
  if (withA11y === 0) {
    gaps.push("还没有任何带可访问性证据的运行：先跑一次 web 场景（默认会扫描）再看这里");
  } else {
    const failing = byStatus.fail ?? 0;
    if (failing > 0) gaps.push(`${failing} 次运行的可访问性状态为 fail（违规达到 fail_on 门槛，或焦点元素没有可见焦点指示）`);
    if (manualList.length > 0) {
      gaps.push(`有 ${manualList.length} 条 WCAG 2.2 A/AA 准则没有任何自动规则覆盖，必须人工检查：${manualList.map((item) => item.id).join("、")}`);
    }
    if (keyboard.runs === 0) gaps.push("键盘探测没有启用：焦点顺序与焦点可见性因此完全没有证据");
    else if (keyboard.no_indicator > 0) gaps.push(`键盘探测累计发现 ${keyboard.no_indicator} 个焦点元素没有可见的焦点指示`);
  }

  return {
    runs_with_a11y: withA11y,
    runs_scanned: files.length,
    by_status: byStatus,
    by_impact: byImpact,
    rules: rows,
    keyboard,
    coverage: {
      criteria_total: total,
      automated,
      manual: manualList.length,
      automated_share: Math.round((automated / total) * 1000) / 1000,
      manual_list: manualList.map((item) => ({ id: item.id, level: item.level, title: item.title })),
    },
    gaps,
  };
}

/** One run's detailed report, for `npm run a11y -- --run <dir>`. */
export async function readA11yDetail(dir: string): Promise<Record<string, unknown>> {
  const file = path.join(path.resolve(dir), "a11y.json");
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch (error) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    throw new Error(`读不到 ${rel}：${error instanceof Error ? error.message : String(error)}`);
  }
}
