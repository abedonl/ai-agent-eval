import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDestructive } from "../discover/nav.ts";
import type { CapabilityTask, DiscoveryReport, Surface } from "../discover/types.ts";

/**
 * State/path coverage for discovery passes.
 *
 * A surface list answers "what was reachable"; it does not answer "which states of the same
 * surface were exercised". A cart with zero items and the same route with a checkout button are
 * different states, and the second one is easy to miss in a scan. This module turns the scan into
 * a small state graph: surfaces are states, clicked breadcrumbs are transitions, and surfaces that
 * share a route but expose different controls are state variants. Coverage is only credited when
 * an executed task actually reached the state / transition, never just because the scanner saw it.
 */

export type CoverageStatus = "covered" | "attempted" | "uncovered";

export interface StateNode {
  id: string;
  surface_id: string;
  label: string;
  path: string[];
  url: string;
  signature: string;
  kind: "entry" | "surface" | "variant";
  controls: string[];
  buttons: string[];
  fields: string[];
  /** Controls this state exposes that the base state of the same route does not. */
  conditional_controls: string[];
  variant_of: string | null;
  reached_by: string;
  status: CoverageStatus;
}

export interface StateTransition {
  id: string;
  from: string;
  to: string;
  from_label: string;
  to_label: string;
  action: string;
  /** `navigation` comes from the breadcrumb; `state_action` comes from a same-route variant. */
  kind: "navigation" | "state_action";
  critical: boolean;
  observed: boolean;
  status: CoverageStatus;
  note?: string;
  evidence: string[];
}

export interface StateVariant {
  key: string;
  url: string;
  base_state: string;
  states: string[];
  gained_controls: string[];
  lost_controls: string[];
}

export interface StatePath {
  id: string;
  label: string;
  states: string[];
  transitions: string[];
  critical: boolean;
  status: CoverageStatus;
}

export interface StateGap {
  id: string;
  type: "uncovered_transition" | "conditional_control_unseen" | "state_variant_unreached" | "missing_incoming_transition";
  severity: "high" | "medium" | "low";
  detail: string;
  from?: string;
  to?: string;
  control?: string;
  /** True for flows a human must authorise before an unattended run may execute them. */
  requires_authorization?: boolean;
}

export interface StateRun {
  scenario_id?: string;
  surface_id?: string;
  kind?: string;
  goal?: string;
  outcome?: string;
}

export interface StateCoverageInput {
  report: DiscoveryReport;
  tasks?: CapabilityTask[];
  runs?: StateRun[];
  maxSuggestedTasks?: number;
}

export interface StateCoverageReport {
  app: string;
  platform: "web" | "desktop";
  generated_at: string;
  states: StateNode[];
  transitions: StateTransition[];
  variants: StateVariant[];
  paths: StatePath[];
  coverage: {
    states: { total: number; covered: number; percent: number; uncovered: string[] };
    transitions: { total: number; covered: number; percent: number; uncovered: string[] };
    paths: { total: number; covered: number; percent: number; uncovered: string[] };
  };
  gaps: StateGap[];
  suggested_tasks: CapabilityTask[];
}

const CRITICAL = /(结账|结算|提交订单|下单|支付|付款|购买|预约|保存|发布|删除|清空|加入购物车|加入购物袋|checkout|submit\s*order|place\s*order|pay\b|purchase|save|delete|clear)/i;

function cleanLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim();
}

function controlName(control: string): string {
  const value = cleanLabel(control);
  const separator = value.indexOf(":");
  return separator >= 0 ? cleanLabel(value.slice(separator + 1)) : value;
}

function interactiveLabels(surface: Surface): string[] {
  const out = [
    ...surface.buttons,
    ...surface.fields.map((field) => field.label),
    ...surface.controls.map(controlName),
    ...surface.columns.flat(),
  ].map(cleanLabel).filter(Boolean);
  return [...new Set(out)];
}

function urlKey(url: string): string {
  if (!url) return "";
  const withoutHash = url.split("#")[0] ?? "";
  try {
    const parsed = new URL(withoutHash, "http://state.local");
    return `${parsed.host.toLowerCase()}${parsed.pathname}`;
  } catch {
    return withoutHash;
  }
}

function sameOrContains(label: string, action: string): boolean {
  const a = cleanLabel(label).toLowerCase();
  const b = cleanLabel(action).toLowerCase().replace(/^点击|^打开|^进入/, "").trim();
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function runPassed(outcome: string | undefined): boolean {
  return /^(achieved|pass|passed|success)$/i.test(cleanLabel(outcome ?? ""));
}

function percent(covered: number, total: number): number {
  return total === 0 ? 0 : Math.round((covered / total) * 1000) / 10;
}

function coverage(marked: Array<{ id: string; status: CoverageStatus }>) {
  const covered = marked.filter((item) => item.status === "covered");
  return {
    total: marked.length,
    covered: covered.length,
    percent: percent(covered.length, marked.length),
    uncovered: marked.filter((item) => item.status !== "covered").map((item) => item.id),
  };
}

function findParentSurface(surfaces: Surface[], surface: Surface): Surface | undefined {
  if (surface.path.length <= 1) {
    return surfaces.find((candidate) => candidate.id !== surface.id && (candidate.path.length === 0 || candidate.via === "entry"))
      ?? surfaces.find((candidate) => candidate.id !== surface.id);
  }
  const prefix = surface.path.slice(0, -1);
  const exact = surfaces.find((candidate) => candidate.id !== surface.id && candidate.path.join(" > ") === prefix.join(" > "));
  if (exact) return exact;
  for (let length = prefix.length - 1; length > 0; length -= 1) {
    const shorter = prefix.slice(0, length);
    const parent = surfaces.find((candidate) => candidate.id !== surface.id && candidate.path.join(" > ") === shorter.join(" > "));
    if (parent) return parent;
  }
  return surfaces.find((candidate) => candidate.id !== surface.id && (candidate.path.length === 0 || candidate.via === "entry"))
    ?? surfaces[0];
}

function stateId(surfaceId: string): string {
  return `state:${surfaceId}`;
}

/** Old scans wrote `pages` and omitted several arrays; make them safe for the graph builder. */
export function coerceDiscoveryReport(raw: Record<string, unknown>): DiscoveryReport {
  const rawSurfaces = Array.isArray(raw.surfaces)
    ? raw.surfaces
    : Array.isArray(raw.pages) ? raw.pages : [];
  const surfaces: Surface[] = rawSurfaces.map((entry, index) => {
    const item = entry as Record<string, unknown>;
    const fields = Array.isArray(item.fields)
      ? (item.fields as Array<Record<string, unknown>>).map((field) => ({
          label: String(field.label ?? ""),
          role: String(field.role ?? "unknown"),
          input_type: String(field.input_type ?? "unknown"),
          required: field.required === true,
        }))
      : [];
    return {
      id: String(item.id ?? `surface-${index + 1}`),
      label: String(item.label ?? item.title ?? `界面 ${index + 1}`),
      kind: "page",
      path: Array.isArray(item.path) ? (item.path as unknown[]).map((value) => String(value)) : [],
      url: String(item.url ?? ""),
      title: String(item.title ?? ""),
      headings: Array.isArray(item.headings) ? (item.headings as unknown[]).map((value) => String(value)) : [],
      text: String(item.text ?? ""),
      controls: Array.isArray(item.controls) ? (item.controls as unknown[]).map((value) => String(value)) : [],
      fields,
      buttons: Array.isArray(item.buttons) ? (item.buttons as unknown[]).map((value) => String(value)) : [],
      columns: Array.isArray(item.columns)
        ? (item.columns as unknown[]).map((row) => Array.isArray(row) ? (row as unknown[]).map((value) => String(value)) : [])
        : [],
      alerts: Array.isArray(item.alerts) ? (item.alerts as unknown[]).map((value) => String(value)) : [],
      via: String(item.via ?? "entry"),
      navigable: item.navigable !== false,
      signature: typeof item.signature === "string" ? item.signature : undefined,
    };
  });
  const auth = (raw.auth ?? {}) as Record<string, unknown>;
  const budget = (raw.budget ?? {}) as Record<string, unknown>;
  return {
    app: String(raw.app ?? "app"),
    platform: raw.platform === "desktop" ? "desktop" : "web",
    started_at: String(raw.started_at ?? ""),
    entry_url: String(raw.entry_url ?? raw.login_url ?? ""),
    account: typeof raw.account === "string" ? raw.account : null,
    auth: {
      attempted: auth.attempted === true,
      ok: auth.ok === true,
      detail: String(auth.detail ?? ""),
    },
    surfaces,
    skipped: Array.isArray(raw.skipped)
      ? (raw.skipped as Array<Record<string, unknown>>).map((item) => ({ label: String(item.label ?? ""), reason: String(item.reason ?? "") }))
      : [],
    budget: {
      max_surfaces: Number(budget.max_surfaces ?? 0),
      elapsed_ms: Number(budget.elapsed_ms ?? 0),
      exhausted: budget.exhausted === true,
    },
  };
}

/**
 * Build the graph from a scan plus optional execution evidence. `tasks` mark attempts; `runs`
 * are the only source of coverage credit. Without runs every transition is deliberately reported
 * as uncovered even when the scan walked the link once.
 */
export function buildStateCoverage(input: StateCoverageInput): StateCoverageReport {
  const surfaces = input.report.surfaces ?? [];
  const tasks = input.tasks ?? [];
  const runs = input.runs ?? [];
  const now = new Date().toISOString();
  const surfaceById = new Map(surfaces.map((surface) => [surface.id, surface]));

  const passedRuns = runs.filter((run) => runPassed(run.outcome));
  const attemptedRuns = runs;
  const labelsById = new Map(surfaces.map((surface) => [surface.id, interactiveLabels(surface)]));

  const states: StateNode[] = surfaces.map((surface) => {
    const executed = passedRuns.some((run) => run.surface_id === surface.id);
    const attempted = executed || attemptedRuns.some((run) => run.surface_id === surface.id)
      || tasks.some((task) => task.surface_id === surface.id);
    const entry = surface.via === "entry" || surface.path.length === 0;
    return {
      id: stateId(surface.id),
      surface_id: surface.id,
      label: cleanLabel(surface.label || surface.title || surface.id),
      path: surface.path,
      url: surface.url,
      signature: surface.signature ?? "",
      kind: entry ? "entry" : "surface",
      controls: surface.controls,
      buttons: surface.buttons,
      fields: surface.fields.map((field) => field.label).filter(Boolean),
      conditional_controls: [],
      variant_of: null,
      reached_by: surface.via || "entry",
      status: executed ? "covered" : attempted ? "attempted" : "uncovered",
    };
  });
  const entrySurface = surfaces.find((surface) => surface.via === "entry" || surface.path.length === 0) ?? surfaces[0];

  // Same route, different controls: the scanner dedupes by signature, so a second surface with
  // the same URL is a state variant rather than a separate feature. Compare against the least
  // privileged variant (fewest controls) so controls that only appear later are visible.
  const variants: StateVariant[] = [];
  const groups = new Map<string, Surface[]>();
  for (const surface of surfaces) {
    const key = urlKey(surface.url);
    if (!key) continue;
    const bucket = groups.get(key) ?? [];
    bucket.push(surface);
    groups.set(key, bucket);
  }
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => interactiveLabels(a).length - interactiveLabels(b).length);
    const base = sorted[0]!;
    const baseLabels = interactiveLabels(base);
    const gained = new Set<string>();
    const lost = new Set<string>();
    const stateIds: string[] = [];
    for (const surface of group) {
      const id = stateId(surface.id);
      stateIds.push(id);
      const labels = interactiveLabels(surface);
      if (surface.id === base.id) continue;
      const node = states.find((item) => item.id === id);
      if (node) {
        node.kind = "variant";
        node.variant_of = key;
        node.conditional_controls = labels.filter((label) => !baseLabels.some((baseLabel) => sameOrContains(label, baseLabel)));
      }
      for (const label of labels) {
        if (!baseLabels.some((baseLabel) => sameOrContains(label, baseLabel))) gained.add(label);
      }
      for (const label of baseLabels) {
        if (!labels.some((candidate) => sameOrContains(candidate, label))) lost.add(label);
      }
    }
    variants.push({
      key,
      url: base.url,
      base_state: stateId(base.id),
      states: stateIds,
      gained_controls: [...gained],
      lost_controls: [...lost],
    });
  }

  const transitions: StateTransition[] = [];
  const seenTransitions = new Set<string>();
  const addTransition = (transition: Omit<StateTransition, "id" | "evidence" | "status"> & { evidence?: string[]; status?: CoverageStatus }) => {
    // A breadcrumb edge and a same-route state variant can share both endpoints and action
    // ("加入购物车" is how you got there and what changed the state). They are different facts:
    // one proves navigation, the other proves a conditional control appeared.
    const id = `${transition.kind}:${transition.from}->${transition.to}:${cleanLabel(transition.action)}`;
    if (seenTransitions.has(id) || transition.from === transition.to) return;
    seenTransitions.add(id);
    transitions.push({ ...transition, id, evidence: transition.evidence ?? [], status: transition.status ?? "uncovered" });
  };

  for (const surface of surfaces) {
    if (surface.via === "entry" || !entrySurface) continue;
    const parent = findParentSurface(surfaces, surface);
    if (!parent) continue;
    const sourceLabels = labelsById.get(parent.id) ?? [];
    const exposed = sourceLabels.some((label) => sameOrContains(label, surface.via));
    const matchingTasks = tasks.filter((task) => task.surface_id === parent.id && task.goal.includes(surface.via));
    const matchingRuns = runs.filter((run) => run.surface_id === parent.id && (run.goal?.includes(surface.via) || matchingTasks.some((task) => task.goal === run.goal)));
    const status: CoverageStatus = matchingRuns.some((run) => runPassed(run.outcome))
      ? "covered"
      : matchingRuns.length || matchingTasks.length ? "attempted" : "uncovered";
    addTransition({
      from: stateId(parent.id),
      to: stateId(surface.id),
      from_label: parent.label || parent.title || parent.id,
      to_label: surface.label || surface.title || surface.id,
      action: cleanLabel(surface.via),
      kind: "navigation",
      critical: CRITICAL.test(surface.via),
      observed: true,
      status,
      note: exposed ? undefined : `来源界面「${parent.label || parent.id}」没有暴露入口「${surface.via}」，不能据此生成可执行任务`,
      evidence: matchingRuns.filter((run) => runPassed(run.outcome)).map((run) => run.scenario_id ?? run.goal ?? "run"),
    });
  }

  for (const variant of variants) {
    const baseSurface = surfaceById.get(variant.base_state.slice("state:".length));
    for (const id of variant.states) {
      if (id === variant.base_state) continue;
      const targetSurface = surfaceById.get(id.slice("state:".length));
      if (!baseSurface || !targetSurface) continue;
      const action = targetSurface.via && targetSurface.via !== "entry"
        ? cleanLabel(targetSurface.via)
        : `进入状态「${targetSurface.label || targetSurface.id}」`;
      const sourceLabels = labelsById.get(baseSurface.id) ?? [];
      const exposed = sourceLabels.some((label) => sameOrContains(label, action));
      const node = states.find((item) => item.id === id);
      const gained = node?.conditional_controls ?? [];
      const matchingTasks = tasks.filter((task) => task.surface_id === baseSurface.id && (
        task.goal.includes(action) || gained.some((label) => task.goal.includes(label))
      ));
      const matchingRuns = runs.filter((run) => run.surface_id === baseSurface.id && (
        (run.goal ? matchingTasks.some((task) => task.goal === run.goal) || run.goal.includes(action) : false)
      ));
      const status: CoverageStatus = matchingRuns.some((run) => runPassed(run.outcome))
        ? "covered"
        : matchingRuns.length || matchingTasks.length ? "attempted" : "uncovered";
      addTransition({
        from: variant.base_state,
        to: id,
        from_label: baseSurface.label || baseSurface.title || baseSurface.id,
        to_label: targetSurface.label || targetSurface.title || targetSurface.id,
        action,
        kind: "state_action",
        critical: CRITICAL.test(action) || gained.some((label) => CRITICAL.test(label)) || variant.lost_controls.some((label) => CRITICAL.test(label)),
        observed: true,
        status,
        note: exposed ? undefined : `状态切换动作「${action}」未在基础状态暴露，只作为缺口记录`,
        evidence: matchingRuns.filter((run) => runPassed(run.outcome)).map((run) => run.scenario_id ?? run.goal ?? "run"),
      });
    }
  }

  const paths: StatePath[] = [];
  const seenPaths = new Set<string>();
  for (const surface of surfaces) {
    const chain: Surface[] = [];
    let current: Surface | undefined = surface;
    const guard = new Set<string>();
    while (current && !guard.has(current.id)) {
      guard.add(current.id);
      chain.unshift(current);
      if (current.via === "entry" || current.path.length === 0) break;
      const parent = findParentSurface(surfaces, current);
      if (!parent || parent.id === current.id) break;
      current = parent;
    }
    const transitionIds: string[] = [];
    for (let index = 1; index < chain.length; index += 1) {
      const from = stateId(chain[index - 1]!.id);
      const to = stateId(chain[index]!.id);
      const edge = transitions.find((item) => item.from === from && item.to === to && item.kind === "navigation")
        ?? transitions.find((item) => item.from === from && item.to === to);
      if (edge && !transitionIds.includes(edge.id)) transitionIds.push(edge.id);
    }
    const key = transitionIds.join(">");
    if (!key || seenPaths.has(key)) continue;
    seenPaths.add(key);
    const edges = transitionIds.map((id) => transitions.find((item) => item.id === id)!).filter(Boolean);
    const finalState = states.find((item) => item.id === stateId(surface.id));
    const status: CoverageStatus = edges.every((edge) => edge.status === "covered") && finalState?.status === "covered"
      ? "covered"
      : edges.some((edge) => edge.status !== "uncovered") || finalState?.status !== "uncovered" ? "attempted" : "uncovered";
    paths.push({
      id: `path:${key}`,
      label: chain.map((item) => item.label || item.id).join(" → "),
      states: chain.map((item) => stateId(item.id)),
      transitions: transitionIds,
      critical: edges.some((edge) => edge.critical) || (finalState?.conditional_controls ?? []).some((label) => CRITICAL.test(label)),
      status,
    });
  }

  const gaps: StateGap[] = [];
  for (const transition of transitions) {
    if (transition.status === "covered") continue;
    gaps.push({
      id: `gap:transition:${transition.id}`,
      type: "uncovered_transition",
      severity: transition.critical ? "high" : "medium",
      detail: `${transition.from_label} → ${transition.to_label} 的「${transition.action}」尚未由通过的任务覆盖${transition.note ? `；${transition.note}` : ""}`,
      from: transition.from,
      to: transition.to,
      requires_authorization: isDestructive(transition.action),
    });
  }
  for (const variant of variants) {
    for (const control of variant.gained_controls) {
      if (!CRITICAL.test(control)) continue;
      const covered = passedRuns.some((run) => (run.goal ?? "").includes(control));
      if (covered) continue;
      gaps.push({
        id: `gap:control:${variant.key}:${control}`,
        type: "conditional_control_unseen",
        severity: "high",
        detail: `同一路由的不同状态出现控件「${control}」，但没有运行证据证明进入过该状态`,
        control,
        requires_authorization: isDestructive(control),
      });
    }
    for (const id of variant.states) {
      if (id === variant.base_state) continue;
      const node = states.find((item) => item.id === id);
      if (!node || node.status === "covered") continue;
      gaps.push({
        id: `gap:variant:${id}`,
        type: "state_variant_unreached",
        severity: "medium",
        detail: `状态变体「${node.label}」只被扫描到，没有任务在通过状态到达`,
        to: id,
      });
    }
  }
  for (const surface of surfaces) {
    if (surface.via === "entry" || !entrySurface) continue;
    const incoming = transitions.some((transition) => transition.to === stateId(surface.id));
    if (incoming) continue;
    gaps.push({
      id: `gap:incoming:${surface.id}`,
      type: "missing_incoming_transition",
      severity: "low",
      detail: `界面「${surface.label || surface.id}」没有可解释的进入动作，状态图只把它当作孤立入口`,
      to: stateId(surface.id),
    });
  }

  const suggested_tasks = suggestStateTasks({ report: input.report, states, transitions, gaps, runs, maxSuggestedTasks: input.maxSuggestedTasks ?? 8 });

  return {
    app: input.report.app,
    platform: input.report.platform,
    generated_at: now,
    states,
    transitions,
    variants,
    paths,
    coverage: {
      states: coverage(states),
      transitions: coverage(transitions),
      paths: coverage(paths),
    },
    gaps,
    suggested_tasks,
  };
}

/**
 * Turns graph gaps into deterministic capability tasks. Only actions actually exposed on the
 * source surface become tasks; destructive or authorization-gated flows stay in `gaps` as manual
 * work instead of being silently executed by an unattended discovery pass.
 */
export function suggestStateTasks(input: {
  report: DiscoveryReport;
  states: StateNode[];
  transitions: StateTransition[];
  gaps: StateGap[];
  runs?: StateRun[];
  maxSuggestedTasks?: number;
}): CapabilityTask[] {
  const surfaceById = new Map(input.report.surfaces.map((surface) => [surface.id, surface]));
  const stateById = new Map(input.states.map((state) => [state.id, state]));
  const passedRuns = (input.runs ?? []).filter((run) => runPassed(run.outcome));
  const candidates = [...input.transitions]
    .filter((transition) => transition.status !== "covered")
    .sort((a, b) => {
      const score = (item: StateTransition) => (item.critical ? 4 : 0) + (item.kind === "state_action" ? 2 : 0);
      return score(b) - score(a);
    });

  const out: CapabilityTask[] = [];
  const seen = new Set<string>();
  const limit = Math.max(0, Math.min(16, input.maxSuggestedTasks ?? 8));
  for (const transition of candidates) {
    if (out.length >= limit) break;
    const source = surfaceById.get(transition.from.slice("state:".length));
    const target = surfaceById.get(transition.to.slice("state:".length));
    if (!source || !target) continue;
    if (isDestructive(transition.action)) continue;
    const sourceLabels = interactiveLabels(source);
    if (!sourceLabels.some((label) => sameOrContains(label, transition.action))) continue;
    const targetState = stateById.get(transition.to);
    const gained = (targetState?.conditional_controls ?? []).slice(0, 4);
    // A discovered critical control is evidence for the gap, not permission to click it
    // unattended. Keep destructive controls out of generated goal/expect text entirely.
    const safeGained = gained.filter((label) => !isDestructive(label));
    const alreadyPassed = passedRuns.some((run) => run.surface_id === source.id && (
      (run.goal ?? "").includes(transition.action) || gained.some((label) => (run.goal ?? "").includes(label))
    ));
    if (alreadyPassed) continue;
    const key = `${source.id}|${transition.action}|${target.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const goal = `在「${source.label || source.id}」点击「${transition.action}」进入「${target.label || target.id}」`
      + (safeGained.length ? `，确认出现 ${safeGained.join("、")} 等目标状态控件` : "，确认目标状态可见")
      + "。";
    out.push({
      surface_id: source.id,
      surface_label: source.label || source.id,
      kind: "state_transition",
      goal,
      expect_hint: safeGained.length ? `目标状态应出现：${safeGained.join("、")}` : `目标界面「${target.label || target.id}」应可见`,
    });
  }
  return out;
}

export function renderStateCoverageMarkdown(report: StateCoverageReport): string {
  const lines = [
    `# ${report.app} 状态 / 路径覆盖`,
    "",
    `- 生成时间：${report.generated_at}`,
    `- 状态：${report.coverage.states.covered}/${report.coverage.states.total} 通过（${report.coverage.states.percent}%）`,
    `- 转移：${report.coverage.transitions.covered}/${report.coverage.transitions.total} 通过（${report.coverage.transitions.percent}%）`,
    `- 路径：${report.coverage.paths.covered}/${report.coverage.paths.total} 通过（${report.coverage.paths.percent}%）`,
    "",
    "## 状态变体",
    "",
    ...(report.variants.length
      ? report.variants.map((variant) => [
          `- **${variant.url || variant.key}**`,
          `  - 基础状态：${variant.base_state}`,
          `  - 新增控件：${variant.gained_controls.join("、") || "无"}`,
          `  - 消失控件：${variant.lost_controls.join("、") || "无"}`,
        ].join("\n"))
      : ["- 没有发现同路由不同控件的状态变体"]),
    "",
    "## 转移",
    "",
    "| 来源 | 动作 | 目标 | 类型 | 关键 | 覆盖 | 说明 |",
    "|---|---|---|---|---|---|---|",
    ...report.transitions.map((transition) => `| ${transition.from_label} | ${transition.action} | ${transition.to_label} | ${transition.kind} | ${transition.critical ? "是" : "否"} | ${transition.status} | ${(transition.note ?? "").replace(/\|/g, "｜")} |`),
    "",
    "## 缺口",
    "",
    ...(report.gaps.length
      ? report.gaps.map((gap) => `- [${gap.severity}] ${gap.detail}${gap.requires_authorization ? "（需人工授权后再写场景）" : ""}`)
      : ["- 没有发现状态/路径缺口"]),
    "",
    "## 建议任务",
    "",
    ...(report.suggested_tasks.length
      ? report.suggested_tasks.map((task, index) => `${index + 1}. [${task.kind}] ${task.goal}（判定：${task.expect_hint}）`)
      : ["- 没有可安全自动化的状态迁移任务；见上面的缺口清单"]),
    "",
  ];
  return lines.join("\n");
}

export async function writeStateCoverage(outDir: string, report: StateCoverageReport): Promise<{ json: string; md: string }> {
  await mkdir(outDir, { recursive: true });
  const json = path.join(outDir, "state-graph.json");
  const md = path.join(outDir, "state-coverage.md");
  await writeFile(json, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(md, `${renderStateCoverageMarkdown(report)}\n`, "utf8");
  return { json, md };
}

/** Read the graph written by a discovery pass; older scans without one return null. */
export async function loadStateCoverage(outDir: string): Promise<StateCoverageReport | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(outDir, "state-graph.json"), "utf8")) as StateCoverageReport;
    return raw && Array.isArray(raw.states) && Array.isArray(raw.transitions) ? raw : null;
  } catch {
    return null;
  }
}
