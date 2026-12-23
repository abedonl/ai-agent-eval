import type { A11yConfig, A11yImpact } from "./schema.ts";
import type { AxeRawResult, AxeRuleRaw, KeyboardTrace } from "./scan.ts";
import { coverageForRun, criteriaFromRuleTags, type WcagCoverage } from "./wcag.ts";

/**
 * Pure report shaping for the accessibility scan.
 *
 * Kept free of Playwright so the judgement (what is a violation, what fails, what coverage
 * means) can be tested without a browser — and so nobody "fixes" a test by touching the page.
 */

export type A11yStatus = "pass" | "fail" | "skipped" | "error";

const IMPACT_ORDER: A11yImpact[] = ["minor", "moderate", "serious", "critical"];

export interface A11yNode {
  target: string;
  html: string;
  failure: string;
}

export interface A11yIssue {
  id: string;
  impact: A11yImpact;
  help: string;
  help_url: string;
  wcag: string[];
  nodes_count: number;
  /** Nodes are capped: a broken list yields one entry with 400 nodes and no extra information. */
  nodes: A11yNode[];
  truncated: boolean;
}

export interface A11ySummary {
  violations: number;
  /** Violations at or above the configured `fail_on` floor. */
  failing: number;
  by_impact: Record<A11yImpact, number>;
  /** axe could not decide; a human has to look. Counted separately, never as a pass. */
  incomplete: number;
  rules_checked: number;
  keyboard: {
    /** False when the probe could not read focus: "0 stops" would otherwise look like a result. */
    ok: boolean;
    tab_stops: number;
    /** Focusable controls present. `tab_stops: 0` only means something against this number. */
    tabbable_expected: number;
    no_indicator: number;
    obscured: number;
    off_screen: number;
    lost_focus: boolean;
    truncated: boolean;
  } | null;
}

export interface A11yReport {
  enabled: boolean;
  status: A11yStatus;
  config_hash: string;
  tags: string[];
  engine: { name: string; version: string };
  summary: A11ySummary;
  violations: A11yIssue[];
  incomplete: A11yIssue[];
  keyboard: KeyboardTrace | null;
  coverage: WcagCoverage;
  /** Path to the detailed JSON (nodes + full keyboard trace), relative to the repo root. */
  file: string | null;
  unsupported_reason?: string;
  detail?: string;
  duration_ms: number;
}

function normalizeImpact(raw: string | null): A11yImpact {
  return raw === "critical" || raw === "serious" || raw === "moderate" ? raw : "minor";
}

/** True when `impact` is at or above any configured floor. Floors are levels, not exact matches. */
export function impactFails(impact: A11yImpact, failOn: A11yImpact[]): boolean {
  const index = IMPACT_ORDER.indexOf(impact);
  return failOn.some((floor) => index >= IMPACT_ORDER.indexOf(floor));
}

export function toIssue(rule: AxeRuleRaw, maxNodes: number): A11yIssue {
  const nodes = rule.nodes.slice(0, maxNodes).map((node) => ({
    target: (node.target ?? []).join(" >> "),
    html: (node.html ?? "").slice(0, 300),
    failure: (node.failureSummary ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
  }));
  return {
    id: rule.id,
    impact: normalizeImpact(rule.impact),
    help: rule.help,
    help_url: rule.helpUrl,
    // Criterion ids ("1.4.3"), not axe's raw tags ("wcag143"): the console shows these next to
    // the manual list, and two spellings of the same criterion is a reader trap.
    wcag: criteriaFromRuleTags(rule.tags ?? []),
    nodes_count: rule.nodes.length,
    nodes,
    truncated: rule.nodes.length > nodes.length,
  };
}

export function sortIssues(issues: A11yIssue[]): A11yIssue[] {
  return [...issues].sort((a, b) => {
    const byImpact = IMPACT_ORDER.indexOf(b.impact) - IMPACT_ORDER.indexOf(a.impact);
    if (byImpact !== 0) return byImpact;
    if (b.nodes_count !== a.nodes_count) return b.nodes_count - a.nodes_count;
    return a.id.localeCompare(b.id);
  });
}

export function summarize(
  violations: A11yIssue[],
  incomplete: A11yIssue[],
  keyboard: KeyboardTrace | null,
  rulesChecked: number,
  failOn: A11yImpact[] = ["critical", "serious"],
): A11ySummary {
  const byImpact: Record<A11yImpact, number> = { minor: 0, moderate: 0, serious: 0, critical: 0 };
  for (const issue of violations) byImpact[issue.impact] += 1;
  return {
    violations: violations.length,
    failing: violations.filter((issue) => impactFails(issue.impact, failOn)).length,
    by_impact: byImpact,
    incomplete: incomplete.length,
    rules_checked: rulesChecked,
    keyboard: keyboard
      ? {
        ok: keyboard.ok,
        tab_stops: keyboard.tab_stops,
        tabbable_expected: keyboard.tabbable_expected,
        no_indicator: keyboard.no_indicator,
        obscured: keyboard.obscured,
        off_screen: keyboard.off_screen,
        lost_focus: keyboard.lost_focus,
        truncated: keyboard.truncated,
      }
      : null,
  };
}

/**
 * Fail on violations at/above the floor, and on two keyboard findings the browser can prove:
 *
 * - `no_indicator > 0`: the element takes focus but paints nothing different (outline cleared,
 *   no shadow, no style change). That is WCAG 2.4.7 and it is measured, not guessed.
 * - `tab_stops === 0` while the page has focusable controls: the page is unreachable by
 *   keyboard (WCAG 2.1.1). Comparing against `tabbable_expected` is what makes this provable —
 *   otherwise an empty walk is indistinguishable from a broken walk.
 *
 * `lost_focus` is deliberately not a failure: in Chromium focus leaves the document after the
 * last control, so failing on it would fail every correctly built page.
 */
export function deriveStatus(input: {
  config: Pick<A11yConfig, "fail_on">;
  summary: A11ySummary;
  keyboard: KeyboardTrace | null;
  error?: string | null;
}): A11yStatus {
  if (input.error) return "error";
  if (input.summary.failing > 0) return "fail";
  const keyboard = input.keyboard;
  if (keyboard?.ok) {
    if (keyboard.no_indicator > 0) return "fail";
    if (keyboard.tab_stops === 0 && keyboard.tabbable_expected > 0) return "fail";
  }
  return "pass";
}

/** Compact copy for `run.json`: no node HTML, no keyboard stops, no 55-line manual list. */
export function compactA11y(report: A11yReport): Record<string, unknown> {
  return {
    status: report.status,
    tags: report.tags,
    engine: report.engine,
    summary: report.summary,
    violations: report.violations.map((issue) => ({
      id: issue.id,
      impact: issue.impact,
      help: issue.help,
      help_url: issue.help_url,
      wcag: issue.wcag,
      nodes_count: issue.nodes_count,
    })),
    incomplete: report.incomplete.map((issue) => ({
      id: issue.id,
      impact: issue.impact,
      help: issue.help,
      nodes_count: issue.nodes_count,
    })),
    coverage: {
      criteria_total: report.coverage.criteria_total,
      automated: report.coverage.automated,
      manual: report.coverage.manual,
      automated_share: report.coverage.automated_share,
      // Titles travel with the ids: "1.2.1" alone tells a reader nothing, and the console must
      // not keep a second copy of the WCAG table that can drift from this one.
      manual_list: report.coverage.manual_list.map((item) => ({ id: item.id, level: item.level, title: item.title })),
      ...(report.coverage.note ? { note: report.coverage.note } : {}),
    },
    file: report.file,
    ...(report.unsupported_reason ? { unsupported_reason: report.unsupported_reason } : {}),
    ...(report.detail ? { detail: report.detail } : {}),
    duration_ms: report.duration_ms,
  };
}

export function buildIssues(raw: AxeRawResult, maxNodes: number): { violations: A11yIssue[]; incomplete: A11yIssue[] } {
  return {
    violations: sortIssues((raw.violations ?? []).map((rule) => toIssue(rule, maxNodes))),
    incomplete: sortIssues((raw.incomplete ?? []).map((rule) => toIssue(rule, maxNodes))),
  };
}

export function coverageFor(raw: AxeRawResult, note?: string): WcagCoverage {
  return coverageForRun(raw.ruleTags ?? [], note);
}
