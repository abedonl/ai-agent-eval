import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "../util/hash.ts";
import { loadAppConfig, loadScenario } from "../config/load.ts";
import { isDuplicateSubmitDefect } from "./duplicate.ts";
import { clipText } from "../admin/public/text-fit.js";

export type NodeStatus = "ok" | "warn" | "fail" | "unvisited";
export type NodeKind = "root" | "observe" | "act" | "signal" | "outcome";

export interface TreeNode {
  id: string;
  parent_id: string | null;
  kind: NodeKind;
  label: string;
  status: NodeStatus;
  metrics: { duration_ms: number; attempts: number; drops: number; stale_ref: number };
  evidence: { run_id: string; ts_mono: number; expect?: string; signal_ref?: number };
}

export interface RunTree {
  run_id: string;
  arm: string;
  outcome: string;
  duration_ms: number;
  tools: number;
  drops: number;
  scenario_id: string;
  goal: string;
  persona_id: string;
  defect?: string;
  expects: Array<{ text: string; ok: boolean; detail: string }>;
  judge?: { achieved: boolean; reasons: string[] };
  nodes: TreeNode[];
}

export const OBSERVE = new Set([
  "computer_read",
  "computer_search",
  "computer_wait",
  "computer_view",
  "computer_timeline",
  "web_snapshot",
  "web_wait",
]);

export const expectText = (expect: { type?: string; by?: { automationId?: string }; matches?: string; method?: string; url?: string; json_path?: string; gte?: number } | undefined): string => {
  if (!expect) return "unknown expect";
  if (expect.type === "element_text") return `${expect.by?.automationId ?? "元素"} 匹配 ${expect.matches ?? ""}`.trim();
  if (expect.type === "http_check") return `${expect.method ?? "GET"} ${expect.url ?? ""} ${expect.json_path ?? ""} ≥ ${expect.gte ?? "?"}`.trim();
  if (expect.type === "web_text") return `页面匹配 ${expect.matches ?? ""}`.trim();
  return expect.type ?? "unknown expect";
};

/** Hints carry a per-snapshot prefix (`4:d`); only the element slot is stable across runs. */
const normalizeTarget = (target: string) => {
  const slot = target.includes(":") ? target.slice(target.lastIndexOf(":") + 1) : target;
  return slot;
};

export function describe(
  tool: string,
  args: Record<string, unknown> | undefined,
  target: { role?: string | null; name?: string | null; automation_id?: string | null } | null | undefined,
  labels: Record<string, string>,
): string {
  const raw = typeof args?.target === "string" ? args.target : typeof args?.ref === "string" ? args.ref : "";
  const slot = raw ? normalizeTarget(raw) : "";
  // UIA name/role is the application's own vocabulary; the configured label is only a fallback.
  const named = typeof target?.name === "string" ? target.name.trim() : "";
  const role = typeof target?.role === "string" ? target.role.trim() : "";
  const biz = named || (slot ? labels[slot] ?? "" : "") || role || slot;
  const target_ = biz ? ` ${biz}` : "";
  if (tool === "computer_type" || tool === "web_type") {
    const text = typeof args?.text === "string" ? args.text : "";
    return args?.replace ? `写入「${biz}」` : `输入「${biz}」（${text.length} 字）`;
  }
  if (tool === "computer_click" || tool === "web_click") return `点击「${biz}」`;
  if (tool === "computer_press" || tool === "web_press") return `按键 ${String(args?.key ?? "")}${target_}`;
  if (tool === "computer_wait") return `等待 ${String(args?.ms ?? args?.seconds ?? "")}`;
  if (tool === "web_wait") return `等待 ${String(args?.ms ?? "")} ms`;
  if (tool === "web_navigate") return `打开 ${String(args?.url ?? "")}`;
  if (tool === "note_feedback") {
    const kind = args?.kind === "feature" ? "功能需求" : "体验摩擦";
    const summary = typeof args?.summary === "string" ? args.summary : "";
    return `${kind}「${summary.slice(0, 24)}」`;
  }
  return `${biz || tool}${biz ? `（${tool}）` : ""}`;
}

export function signature(tool: string, args: Record<string, unknown> | undefined): string {
  const raw = typeof args?.target === "string" ? args.target : typeof args?.ref === "string" ? args.ref : "";
  const target = raw ? normalizeTarget(raw) : "";
  if (tool === "computer_type" || tool === "web_type") {
    const text = typeof args?.text === "string" ? args.text : "";
    return `${tool}|${target}|len:${text.length}${args?.replace ? "|replace" : ""}`;
  }
  if (tool === "computer_press" || tool === "web_press") return `${tool}|${target}|key:${String(args?.key ?? "")}`;
  if (tool === "web_navigate") return `${tool}|${String(args?.url ?? "")}`;
  if (tool === "note_feedback") {
    return `${tool}|${String(args?.kind ?? "")}|${String(args?.summary ?? "")}`;
  }
  // Wait duration is part of the behaviour: a 5s and an 8s wait are different choices.
  if (tool === "computer_wait" || tool === "web_wait") {
    return `${tool}|ms:${String(args?.ms ?? args?.seconds ?? "")}`;
  }
  return `${tool}|${target}`;
}

interface TraceLine {
  actor?: string;
  type?: string;
  ts_mono?: number;
  payload?: {
    tool?: string;
    args?: Record<string, unknown>;
    target?: { role?: string | null; name?: string | null; automation_id?: string | null } | null;
    is_error?: boolean;
    duration_ms?: number;
    attempts_total?: number;
    outcome?: string;
    expect?: Array<{ ok?: boolean; detail?: unknown; expect?: unknown }>;
  };
}

/**
 * One run is a path through behaviour space. Nodes are deduplicated by
 * sha256(parent | action signature), so runs that take the same path share nodes
 * and divergence shows up as a branch when trees are merged.
 */
export async function buildTree(runDir: string): Promise<RunTree> {
  const run = JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8")) as {
    run_id: string;
    outcome: string;
    app?: string;
    scenario?: { id?: string; goal?: string };
    persona?: { id?: string };
    pacing?: { name?: string };
    duration_ms?: number;
    tools_called?: number;
    input_drops?: number;
    product_verdict?: "pass" | "fail" | "unknown";
    harness_status?: "completed" | "abandoned" | "error";
    harness_reason?: string;
    expect?: Array<{ ok: boolean; detail?: string }>;
    judge?: { achieved?: boolean; reasons?: string[]; evidence?: string[]; error?: string } | null;
    signal?: { attempts_seen?: number } | null;
    orders_total?: number;
    rejected_total?: number;
  };
  const duplicateDefect = isDuplicateSubmitDefect({
    attempts_seen: run.signal?.attempts_seen,
    orders_total: run.orders_total,
    expect_ok: (run.expect ?? []).map((item) => item.ok),
    outcome: run.outcome,
  });
  // A red node means "product defect, confirmed". That requires a settled negative verdict:
  // `product_verdict === "fail"` (harness finished, oracle said no) or a legacy run with no
  // verdict whose `false_success` still meant the hard oracle ran and failed. Everything else —
  // an `unknown` verdict, a harness-aborted run, a missing oracle — gets a warn node, because
  // "the product failed" simply was not established. Signal nodes below gate on this.
  const knownProductFailure =
    run.product_verdict === "fail" ||
    (run.product_verdict === undefined && run.outcome === "false_success");
  // A scenario file can outlive its runs — or not: a curated scenario may be deleted while
  // old run dirs (and their traces) remain. The tree is still buildable from what run.json
  // itself carries; only the hard-expect text degrades.
  let scenario;
  try {
    scenario = await loadScenario(run.scenario?.id ?? "desktop-order-create");
  } catch {
    scenario = {
      id: run.scenario?.id ?? "missing",
      app: run.app ?? "",
      goal: run.scenario?.goal ?? "",
      persona_refs: [],
      expect: [],
    } as unknown as (typeof scenario & { expect?: Array<Parameters<typeof expectText>[0]> });
  }
  const app = await loadAppConfig(run.app ?? scenario.app);
  const labels = app.ui_labels;
  const trace = (await readFile(path.join(runDir, "trace.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceLine);

  const nodes: TreeNode[] = [];
  let parent: string | null = null;
  const pending = new Map<string, string[]>();
  const push = (node: TreeNode) => {
    nodes.push(node);
    parent = node.id;
    if (node.kind !== "root" && node.kind !== "outcome") {
      const queue = pending.get(node.label) ?? [];
      pending.set(node.label, queue);
    }
    return node;
  };
  const stable = (parentId: string | null, sig: string) =>
    sha256Hex(`${parentId ?? "root"}|${sig}`).slice(0, 16);

  push({
    id: "root",
    parent_id: null,
    kind: "root",
    label: "start",
    status: "ok",
    metrics: { duration_ms: 0, attempts: 0, drops: 0, stale_ref: 0 },
    evidence: { run_id: run.run_id, ts_mono: 0 },
  });

  const toolQueue = new Map<string, string[]>();
  for (const line of trace) {
    if (line.type === "intent" && line.payload?.tool) {
      const tool = line.payload.tool;
      const args = line.payload.args;
      const label = describe(tool, args, line.payload.target, labels);
      const node: TreeNode = {
        id: stable(parent, signature(tool, args)),
        parent_id: parent,
        kind: OBSERVE.has(tool) ? "observe" : "act",
        label,
        status: "ok",
        metrics: { duration_ms: 0, attempts: 0, drops: 0, stale_ref: 0 },
        evidence: { run_id: run.run_id, ts_mono: Math.round(line.ts_mono ?? 0) },
      };
      push(node);
      const queue = toolQueue.get(tool) ?? [];
      queue.push(node.id);
      toolQueue.set(tool, queue);
    } else if (line.type === "receipt" && line.payload?.tool) {
      const id = toolQueue.get(line.payload.tool)?.shift();
      const node = nodes.find((candidate) => candidate.id === id);
      if (node) {
        node.metrics.duration_ms = Math.round(line.payload.duration_ms ?? 0);
        if (line.payload.is_error) node.status = "warn";
      }
    } else if (line.type === "signal") {
      const attempts = line.payload?.attempts_total ?? 0;
      const node: TreeNode = {
        id: stable(parent, `signal|attempts:${attempts}|ts:${line.ts_mono ?? 0}`),
        parent_id: parent,
        kind: "signal",
        label: `backend attempts=${attempts}`,
        status: attempts > 1 && duplicateDefect && knownProductFailure ? "fail" : "ok",
        metrics: { duration_ms: 0, attempts, drops: 0, stale_ref: 0 },
        evidence: { run_id: run.run_id, ts_mono: Math.round(line.ts_mono ?? 0), signal_ref: attempts },
      };
      push(node);
    }
  }

  // Run-level signals that have no single owning action become explicit red nodes — but only
  // when the negative verdict is actually settled. A timed-out run can still show a stale
  // `dropped_total` from the backend (the order half-landed before the harness bailed); that is
  // a harness finding, not a confirmed defect.
  if ((run.input_drops ?? 0) > 0) {
    push({
      id: stable(parent, `dropped:${run.input_drops}`),
      parent_id: parent,
      kind: "signal",
      label: `input dropped ${run.input_drops} chars`,
      status: knownProductFailure ? "fail" : "warn",
      metrics: { duration_ms: 0, attempts: 0, drops: run.input_drops ?? 0, stale_ref: 0 },
      evidence: { run_id: run.run_id, ts_mono: 0, signal_ref: run.input_drops },
    });
  }
  if ((run.signal?.attempts_seen ?? 0) > 1 && duplicateDefect) {
    push({
      id: stable(parent, `duplicate:${run.signal?.attempts_seen}`),
      parent_id: parent,
      kind: "signal",
      label: `duplicate submit ${run.signal?.attempts_seen}`,
      status: knownProductFailure ? "fail" : "warn",
      metrics: { duration_ms: 0, attempts: run.signal?.attempts_seen ?? 0, drops: 0, stale_ref: 0 },
      evidence: { run_id: run.run_id, ts_mono: 0, signal_ref: run.signal?.attempts_seen },
    });
  }

  const hardExpects = (run.expect ?? []).map((result, index) => ({
    text: expectText(scenario.expect[index] as Parameters<typeof expectText>[0]),
    ok: result.ok,
    detail: result.detail ?? "",
  }));
  const judgeItem = run.judge
    ? {
        text: "goal_judge",
        ok: run.judge.achieved === true,
        detail: [
          run.judge.error ? `error: ${run.judge.error}` : "",
          ...(run.judge.reasons ?? []),
          ...(run.judge.evidence ?? []),
        ]
          .filter(Boolean)
          .join("；"),
      }
    : undefined;
  const expects = judgeItem ? [...hardExpects, judgeItem] : hardExpects;
  const failedCount = expects.filter((item) => !item.ok).length;
  const outcomeParent = parent;
  const outcomeId = stable(outcomeParent, `outcome|${run.outcome}`);
  // A harness error is not a product failure: mark it warn so it never becomes a defect finding.
  const harnessIncomplete = !knownProductFailure && !(run.outcome === "achieved" && failedCount === 0);
  const outcomeStatus = knownProductFailure ? "fail" : run.outcome === "achieved" && failedCount === 0 ? "ok" : "warn";
  // When the harness stopped short, surface *why* (from the run's own attribution fields) rather
  // than a blank "归因待定": the reader should see "URL detour / blocked input / budget", not a guess.
  const harnessTag = !harnessIncomplete ? "" : run.harness_reason ? `（harness 未完成：${run.harness_reason}）` : "（harness 未完成，归因待定）";
  push({
    id: outcomeId,
    parent_id: outcomeParent,
    kind: "outcome",
    label: `结果：${run.outcome}${failedCount ? `（${failedCount} 条验收未通过）` : "（验收全过）"}${harnessTag}`,
    status: outcomeStatus,
    metrics: { duration_ms: run.duration_ms ?? 0, attempts: run.signal?.attempts_seen ?? 0, drops: run.input_drops ?? 0, stale_ref: 0 },
    evidence: { run_id: run.run_id, ts_mono: 0, expect: failedCount ? `${failedCount} failed` : undefined },
  });
  for (const item of expects) {
    nodes.push({
      id: stable(outcomeId, `expect|${item.text}|${item.ok}`),
      parent_id: outcomeId,
      kind: "outcome",
      label: `验收：${item.text} ${item.ok ? "✓" : "✗"}${!item.ok && !knownProductFailure ? harnessTag : ""}`,
      status: item.ok ? "ok" : knownProductFailure ? "fail" : "warn",
      metrics: { duration_ms: 0, attempts: 0, drops: 0, stale_ref: 0 },
      evidence: { run_id: run.run_id, ts_mono: 0, expect: item.detail },
    });
  }

  return {
    run_id: run.run_id,
    arm: run.pacing?.name ?? "unknown",
    outcome: run.outcome,
    duration_ms: run.duration_ms ?? 0,
    tools: run.tools_called ?? 0,
    drops: run.input_drops ?? 0,
    scenario_id: scenario.id,
    goal: scenario.goal,
    persona_id: run.persona?.id ?? scenario.persona_refs[0] ?? "",
    defect: scenario.timing_hypothesis?.defect,
    expects,
    judge: run.judge ? { achieved: run.judge.achieved === true, reasons: run.judge.reasons ?? [] } : undefined,
    nodes,
  };
}

export async function buildTrees(dir: string, scenarioId?: string): Promise<RunTree[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const trees: RunTree[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = path.join(dir, entry.name);
    try {
      const tree = await buildTree(runDir);
      if (!scenarioId || tree.scenario_id === scenarioId) trees.push(tree);
    } catch {
      // A directory without run.json is not a finished run.
    }
  }
  const armOrder: Record<string, number> = { fast: 0, human: 1, semantic: 2 };
  return trees.sort((a, b) => (armOrder[a.arm] ?? 9) - (armOrder[b.arm] ?? 9) || a.run_id.localeCompare(b.run_id));
}

const FLOW = { width: 152, height: 50, row: 74, col: 196 };
/** Horizontal padding between the node border and its text. */
const FLOW_PAD_X = 9;
/** Width actually available for text inside a node. */
const FLOW_TEXT_W = FLOW.width - FLOW_PAD_X * 2;
const FLOW_TITLE_FS = 11;
const FLOW_CODE_FS = 9.5;

const FLOW_CSS = `
  .node{cursor:pointer}
  .node rect,.node polygon{transition:stroke-width .12s ease,filter .12s ease}
  .node:hover rect,.node:hover polygon{stroke-width:2.6;filter:drop-shadow(0 2px 3px rgba(15,23,42,.22))}
  .node text{pointer-events:none;font-family:"Segoe UI",system-ui,"Microsoft YaHei",sans-serif}
  .flow-code{font-size:9.5px;font-weight:600}
  .flow-label{font-size:11px}
  .flow-badge{font-size:9.5px;font-weight:600;fill:#fff}
`;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

interface FlowNode {
  id: string;
  parent_id: string | null;
  kind: NodeKind;
  label: string;
  status: NodeStatus;
}

interface FlowPlaced<T extends FlowNode> {
  node: T;
  x: number;
  y: number;
  code: string;
}

/** Orthogonal left-to-right layout: depth is a column, each branch gets its own row. */
function flowLayout<T extends FlowNode>(nodes: T[]): { placed: FlowPlaced<T>[]; width: number; height: number } {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, T[]>();
  for (const node of nodes) {
    if (!node.parent_id || !byId.has(node.parent_id)) continue;
    const list = children.get(node.parent_id) ?? [];
    list.push(node);
    children.set(node.parent_id, list);
  }
  const depth = new Map<string, number>();
  const resolveDepth = (node: T, seen = new Set<string>()): number => {
    if (depth.has(node.id)) return depth.get(node.id)!;
    if (seen.has(node.id)) return 0;
    seen.add(node.id);
    const value = node.parent_id && byId.has(node.parent_id)
      ? resolveDepth(byId.get(node.parent_id)!, seen) + 1
      : 0;
    depth.set(node.id, value);
    return value;
  };
  const row = new Map<string, number>();
  let nextRow = 0;
  const place = (node: T, seen = new Set<string>()): void => {
    if (row.has(node.id) || seen.has(node.id)) return;
    seen.add(node.id);
    const kids = (children.get(node.id) ?? []).filter((kid) => !seen.has(kid.id));

    if (!kids.length) {
      row.set(node.id, nextRow++);
      return;
    }
    for (const kid of kids) place(kid, seen);
    const rows = kids.map((kid) => row.get(kid.id) ?? 0);
    row.set(node.id, (rows[0]! + rows[rows.length - 1]!) / 2);
  };
  for (const node of nodes) resolveDepth(node);
  for (const node of nodes) if (!node.parent_id || !byId.has(node.parent_id)) place(node, new Set());
  for (const node of nodes) if (!row.has(node.id)) place(node, new Set());
  // Averaging nested child rows produces fractions; whole rows keep the labels
  // on a pixel boundary and stop two nodes on the same depth from overlapping.
  const byDepth = new Map<string, string[]>();
  for (const node of nodes) {
    const d = String(depth.get(node.id) ?? 0);
    byDepth.set(d, [...(byDepth.get(d) ?? []), node.id]);
  }
  const finalRow = new Map<string, number>();
  for (const group of byDepth.values()) {
    group.sort((a, b) => (row.get(a) ?? 0) - (row.get(b) ?? 0) || a.localeCompare(b));
    let previous = -Infinity;
    for (const id of group) {
      let value = Math.round(row.get(id) ?? 0);
      if (value <= previous) value = previous + 1;
      finalRow.set(id, value);
      previous = value;
    }
  }
  const placed = nodes.map((node, index) => ({
    node,
    x: (depth.get(node.id) ?? 0) * FLOW.col,
    y: (finalRow.get(node.id) ?? 0) * FLOW.row + 12,
    code: String(index + 1).padStart(2, "0"),
  }));
  return {
    placed,
    width: Math.max(FLOW.width + 32, ...placed.map((item) => item.x + FLOW.width + 32)),
    height: Math.max(FLOW.height + 24, ...placed.map((item) => item.y + FLOW.height + 24)),
  };
}

function flowPalette(status: NodeStatus): { fill: string; stroke: string; text: string; edge: string } {
  if (status === "fail") return { fill: "#fef3f2", stroke: "#b42318", text: "#7a271a", edge: "#b42318" };
  if (status === "warn") return { fill: "#fffaeb", stroke: "#b54708", text: "#7a2e0e", edge: "#b54708" };
  return { fill: "#ffffff", stroke: "#15803d", text: "#263238", edge: "#94a3b8" };
}

const FLOW_KIND: Record<NodeKind, string> = {
  root: "入口", observe: "观察", act: "操作", signal: "信号", outcome: "判定",
};

function flowSvg<T extends FlowNode>(
  nodes: T[],
  options: {
    dataOf?: (node: T) => string;
    titleOf?: (node: T) => string;
    badgeOf?: (node: T) => string;
  } = {},
): string {
  const { placed, width, height } = flowLayout(nodes);
  if (!placed.length) return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg"></svg>`;
  const byId = new Map(placed.map((item) => [item.node.id, item]));
  const markerId = `flow-arrow-${sha256Hex(nodes.map((node) => node.id).join("|")).slice(0, 8)}`;
  const links = placed
    .filter((item) => item.node.parent_id && byId.has(item.node.parent_id))
    .map((item) => {
      const parent = byId.get(item.node.parent_id!)!;
      const px = parent.x + FLOW.width;
      const py = parent.y + FLOW.height / 2;
      const cx = item.x;
      const cy = item.y + FLOW.height / 2;
      const mid = px + Math.max(26, (cx - px) / 2);
      const d = Math.abs(py - cy) < 1
        ? `M${px},${py} L${cx},${cy}`
        : `M${px},${py} L${mid},${py} L${mid},${cy} L${cx},${cy}`;
      return `<path d="${d}" fill="none" stroke="${flowPalette(item.node.status).edge}" stroke-width="1.5" marker-end="url(#${markerId})"/>`;
    })
    .join("");
  const boxes = placed
    .map(({ node, x, y, code }) => {
      const palette = flowPalette(node.status);
      // Terminal "判定/结果" nodes used to be diamonds, but a 152×50 diamond cannot hold the
      // two text lines (kind + result) plus the red badge — the text spilled off the slanted
      // edges, which read as a misalignment. A pill reads as "terminal" and fits cleanly.
      const radius = node.kind === "root" ? 18 : node.kind === "outcome" ? 14 : 5;
      const shape = `<rect x="${x}" y="${y}" width="${FLOW.width}" height="${FLOW.height}" rx="${radius}" fill="${palette.fill}" stroke="${palette.stroke}" stroke-width="1.6"/>`;
      // A badge would sit on top of the title text, so it goes next to the code line
      // instead, and both lines are clipped to the width left inside the box.
      const badge = options.badgeOf?.(node) ?? "";
      const badgeText = badge ? clipText(badge, 46, FLOW_CODE_FS) : "";
      const codeText = clipText(`${code} · ${FLOW_KIND[node.kind]}`, FLOW_TEXT_W - (badgeText ? 52 : 0), FLOW_CODE_FS);
      const label = clipText(node.label, FLOW_TEXT_W, FLOW_TITLE_FS);
      const data = options.dataOf?.(node) ?? JSON.stringify({ id: node.id, label: node.label, status: node.status });
      const title = options.titleOf?.(node) ?? `${node.label} · ${node.status}`;
      const badgeSvg = badgeText
        ? `<rect x="${x + FLOW.width - 50}" y="${y + 7.5}" rx="7" width="44" height="14" fill="${palette.stroke}"/><text class="flow-badge" x="${x + FLOW.width - 46}" y="${y + 17.5}">${escapeHtml(badgeText)}</text>`
        : "";
      return [
        `<g class="node" data-node='${escapeHtml(data)}'>`,
        `<title>${escapeHtml(title)}</title>`,
        shape,
        `<text class="flow-code" x="${x + FLOW_PAD_X}" y="${y + 18.5}" fill="${palette.stroke}">${escapeHtml(codeText)}</text>`,
        `<text class="flow-label" x="${x + FLOW_PAD_X}" y="${y + 38.5}" fill="${palette.text}">${escapeHtml(label)}</text>`,
        badgeSvg,
        `</g>`,
      ].join("");
    })
    .join("");
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <defs><marker id="${markerId}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="#94a3b8"/></marker></defs>
    ${links}${boxes}
  </svg>`;
}

function renderTreeSvg(tree: RunTree): string {
  return flowSvg(tree.nodes, {
    dataOf: (node) => JSON.stringify({
      id: node.id,
      label: node.label,
      status: node.status,
      metrics: node.metrics,
      evidence: node.evidence,
    }),
  });
}

export interface MergedTreeNode {
  id: string;
  parent_id: string | null;
  kind: NodeKind;
  label: string;
  status: NodeStatus;
  occurrences: Array<{ run_id: string; arm: string; status: NodeStatus; ts_mono: number }>;
  ok_count: number;
  warn_count: number;
  fail_count: number;
  drops: number;
  finding_id?: string;
  finding_status?: string;
  severity?: string;
}

export interface MergedTree {
  nodes: MergedTreeNode[];
  run_count: number;
  red_nodes: number;
  scenario_id: string;
  goal: string;
  persona_id: string;
  defect?: string;
}

const WORSE: Record<NodeStatus, number> = { ok: 0, unvisited: 1, warn: 2, fail: 3 };

/** One behaviour space, not one tree per run: nodes shared by several runs collapse into one. */
export function mergeTrees(trees: RunTree[]): MergedTree {
  const byId = new Map<string, MergedTreeNode>();
  for (const tree of trees) {
    for (const node of tree.nodes) {
      let merged = byId.get(node.id);
      if (!merged) {
        merged = {
          id: node.id,
          parent_id: node.parent_id,
          kind: node.kind,
          label: node.label,
          status: "ok",
          occurrences: [],
          ok_count: 0,
          warn_count: 0,
          fail_count: 0,
          drops: 0,
        };
        byId.set(node.id, merged);
      }
      merged.occurrences.push({ run_id: tree.run_id, arm: tree.arm, status: node.status, ts_mono: node.evidence.ts_mono });
      if (node.status === "fail") merged.fail_count += 1;
      else if (node.status === "warn") merged.warn_count += 1;
      else merged.ok_count += 1;
      merged.drops = Math.max(merged.drops, node.metrics.drops);
      if (WORSE[node.status] > WORSE[merged.status]) merged.status = node.status;
    }
  }
  const nodes = [...byId.values()];
  const first = trees[0];
  return {
    nodes,
    run_count: trees.length,
    red_nodes: nodes.filter((node) => node.status === "fail").length,
    scenario_id: first?.scenario_id ?? "",
    goal: first?.goal ?? "",
    persona_id: first?.persona_id ?? "",
    defect: first?.defect,
  };
}

export type TreeOrientation = "horizontal" | "vertical";

/** Draw one merged behaviour space as a standalone SVG (no page chrome, no zoom). */
function renderSvg(merged: MergedTree, _vertical: boolean): string {
  return flowSvg(merged.nodes, {
    dataOf: (node) => JSON.stringify({
      id: node.id,
      label: node.label,
      status: node.status,
      ok: node.ok_count,
      warn: node.warn_count,
      fail: node.fail_count,
      drops: node.drops,
      finding: node.finding_id ? `${node.finding_id} (${node.finding_status ?? "open"}, ${node.severity ?? ""})` : undefined,
      runs: node.occurrences,
    }),
    titleOf: (node) => {
      const seen = node.ok_count + node.warn_count + node.fail_count;
      return `${node.label} · ${node.status}${seen > 1 ? ` (${node.fail_count}/${seen} 失败)` : ""}`;
    },
    badgeOf: (node) => {
      const seen = node.ok_count + node.warn_count + node.fail_count;
      return node.fail_count > 0 ? `${node.finding_id ?? "红"} ${node.fail_count}/${seen}` : "";
    },
  });
}

export async function renderMergedHtml(
  merged: MergedTree,
  outFile: string,
  findings?: Array<{ finding_id: string; title: string; status: string; severity: string; seen_runs: number; seen_arms: string[]; node_ids: string[]; verification?: { verdict: string } }>,
  options?: { title?: string; meta?: string; goal?: string; orientation?: TreeOrientation },
): Promise<{ redNodes: number }> {
  const vertical = options?.orientation === "vertical";
  const redList = (findings?.length
    ? findings.map(
        (finding) =>
          `<li><b>${escapeHtml(finding.finding_id)} · ${escapeHtml(finding.title)}</b> — ${finding.seen_runs}/${merged.run_count} runs · ${finding.node_ids.length} branch(es)
        <span class="status ${escapeHtml(finding.status)}">${escapeHtml(finding.status)}</span>
        ${finding.verification ? `<span class="status verified">verifier: ${escapeHtml(finding.verification.verdict)}</span>` : ""}
        <small>${escapeHtml(finding.severity)} · ${escapeHtml(finding.seen_arms.join(", "))}</small></li>`,
      )
    : merged.nodes
        .filter((node) => node.status === "fail")
        .map(
          (node) =>
            `<li><b>${node.finding_id ? `${escapeHtml(node.finding_id)} · ` : ""}${escapeHtml(node.label)}</b> — ${node.fail_count}/${node.ok_count + node.warn_count + node.fail_count} runs
        ${node.finding_status ? `<span class="status ${escapeHtml(node.finding_status)}">${escapeHtml(node.finding_status)}</span>` : ""}
        <small>${escapeHtml([...new Set(node.occurrences.filter((item) => item.status === "fail").map((item) => item.arm))].join(", "))}</small></li>`,
        )
  ).join("");
  const svg = renderSvg(merged, vertical);
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Behaviour test tree</title>
<style>
  body{font-family:"Segoe UI",system-ui,sans-serif;margin:0;background:#f5f7f8;color:#263238}
  header{padding:18px 24px;background:#fff;border-bottom:1px solid #e0e6e8;position:relative}
  h1{font-size:18px;margin:0 0 6px}
  .legend{display:flex;gap:16px;font-size:12px;color:#546e7a}
  .meta{font-size:13px;color:#37474f;margin-bottom:8px}
  .meta code{background:#eceff1;padding:1px 5px;border-radius:3px}
  .goal{color:#607d8b;margin-top:3px}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px}
  .canvas{margin:16px 24px;background:#fff;border:1px solid #e0e6e8;border-radius:8px;overflow:auto;padding:8px}
  ${FLOW_CSS}
  .reds{margin:0 24px 24px;background:#fff;border:1px solid #ffcdd2;border-radius:8px;padding:12px 16px}
  .reds h2{margin:0 0 8px;font-size:13px;color:#c62828}
  .reds li{font-size:12px;margin:4px 0}
  .reds small{color:#78909c}
  .status{padding:1px 7px;border-radius:9px;font-size:10px;color:#fff;margin:0 4px}
  .status.open,.status.regressed{background:#c62828}
  .status.not_seen{background:#90a4ae}
  .status.fixed{background:#2e7d32}
  .status.verified{background:#1565c0}
  #panel{position:fixed;right:0;top:0;bottom:0;width:380px;background:#1e272e;color:#eceff1;padding:16px;font:12px/1.6 Consolas,monospace;overflow:auto;transform:translateX(100%);transition:transform .18s;white-space:pre-wrap;z-index:9}
  #panel.open{transform:none}
  .zoom{position:absolute;right:24px;top:18px;display:flex;gap:6px;align-items:center}
  .zoom button{font:11px/1 "Segoe UI",sans-serif;padding:4px 8px;border:1px solid #cfd8dc;background:#fff;color:#37474f;border-radius:4px;cursor:pointer}
  .zoom button:hover{background:#eceff1}
  .zoom button.active{background:#37474f;border-color:#37474f;color:#fff}
  .zoom span{font:11px/1 "Segoe UI",sans-serif;color:#78909c;min-width:34px}
</style></head><body>
<header><h1>${escapeHtml(options?.title ?? "Behaviour test tree")}</h1>
<div class="zoom">
  <button data-zoom="fit" class="active">适应宽度</button>
  <button data-zoom="1">100%</button>
  <button data-zoom="0.7">70%</button>
  <button data-zoom="0.45">45%</button>
  <span id="zoom-label"></span>
</div>
<div class="meta">
  ${options?.meta
    ? escapeHtml(options.meta)
    : `<b>${escapeHtml(merged.scenario_id)}</b> · 画像 ${escapeHtml(merged.persona_id)}${merged.defect ? ` · 缺陷假设 <code>${escapeHtml(merged.defect)}</code>` : ""}`}
  <div class="goal">目标：${escapeHtml(options?.goal ?? merged.goal)}</div>
</div>
<div class="legend">
  <span><i class="dot" style="background:#2e7d32"></i>ok</span>
  <span><i class="dot" style="background:#f9a825"></i>warn</span>
  <span><i class="dot" style="background:#c62828"></i>fail</span>
  <span>${merged.run_count} runs merged · ${merged.nodes.length} nodes · ${merged.red_nodes} red · 适应宽度看全树 · 点节点看每个 run 的证据</span>
</div></header>
<div class="canvas">${svg}</div>
<section class="reds"><h2>Red nodes</h2><ul>${redList || "<li>none</li>"}</ul></section>
<div id="panel">Click a node.</div>
<script>
  const panel = document.getElementById('panel');
  const canvas = document.querySelector('.canvas');
  const svg = canvas ? canvas.querySelector('svg') : null;
  const zoomLabel = document.getElementById('zoom-label');
  const setZoom = (z) => {
    if (!svg) return;
    svg.style.zoom = z;
    if (zoomLabel) zoomLabel.textContent = Math.round(z * 100) + '%';
  };
  const fitZoom = () => {
    const available = (canvas ? canvas.clientWidth : 0) - 24;
    const width = svg && svg.viewBox.baseVal ? svg.viewBox.baseVal.width : 0;
    if (!available || !width) return;
    setZoom(Math.min(1, available / width));
  };
  document.querySelectorAll('.zoom button').forEach((button) => {
    button.addEventListener('click', () => {
      document.querySelectorAll('.zoom button').forEach((item) => item.classList.remove('active'));
      button.classList.add('active');
      if (button.dataset.zoom === 'fit') fitZoom();
      else setZoom(Number(button.dataset.zoom));
    });
  });
  fitZoom();
  window.addEventListener('resize', () => {
    const active = document.querySelector('.zoom button.active');
    if (active && active.dataset.zoom === 'fit') fitZoom();
  });
  document.querySelectorAll('.node').forEach((el) => {
    el.addEventListener('click', () => {
      panel.textContent = JSON.stringify(JSON.parse(el.dataset.node), null, 2);
      panel.classList.add('open');
    });
  });
</script>
</body></html>`;
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, html, "utf8");
  return { redNodes: merged.red_nodes };
}

export async function renderTreesHtml(trees: RunTree[], outFile: string): Promise<{ redNodes: number; html: string }> {
  const redNodes = trees.reduce((sum, tree) => sum + tree.nodes.filter((node) => node.status === "fail").length, 0);
  const sections = trees
    .map((tree) => {
      const failed = tree.nodes.filter((node) => node.status === "fail").length;
      return `<section class="run ${failed ? "has-red" : ""}">
  <h2><span class="arm arm-${escapeHtml(tree.arm)}">${escapeHtml(tree.arm)}</span> ${escapeHtml(tree.run_id.slice(-24))}
    <small>${escapeHtml(tree.outcome)} · ${tree.duration_ms}ms · ${tree.tools} tools · drops ${tree.drops}${failed ? ` · <b class="red">${failed} red</b>` : ""}</small></h2>
  <div class="canvas">${renderTreeSvg(tree)}</div>
</section>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Behaviour test tree</title>
<style>
  body{font-family:"Segoe UI",system-ui,sans-serif;margin:0;background:#f5f7f8;color:#263238}
  header{padding:18px 24px;background:#fff;border-bottom:1px solid #e0e6e8}
  h1{font-size:18px;margin:0 0 6px}
  h2{font-size:13px;margin:0;padding:12px 16px;background:#fff;border-bottom:1px solid #eceff1;display:flex;align-items:center;gap:8px}
  h2 small{color:#78909c;font-weight:400}
  .arm{padding:1px 8px;border-radius:10px;font-size:11px;color:#fff}
  .arm-fast{background:#1565c0}.arm-human{background:#6a1b9a}.arm-semantic{background:#00838f}
  .red{color:#c62828}
  .run{margin:16px 24px;background:#fff;border:1px solid #e0e6e8;border-radius:8px;overflow:hidden}
  .run.has-red{border-color:#ef9a9a;box-shadow:0 0 0 1px #ffcdd2 inset}
  .canvas{overflow:auto;padding:8px}
  ${FLOW_CSS}
  .legend{display:flex;gap:16px;font-size:12px;color:#546e7a;padding:0 24px 8px}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px}
  #panel{position:fixed;right:0;top:0;bottom:0;width:360px;background:#1e272e;color:#eceff1;padding:16px;font:12px/1.6 Consolas,monospace;overflow:auto;transform:translateX(100%);transition:transform .18s;white-space:pre-wrap}
  #panel.open{transform:none}
  #panel h3{margin:0 0 8px;font:600 13px "Segoe UI",sans-serif}
</style></head><body>
<header><h1>Behaviour test tree</h1>
<div class="legend">
  <span><i class="dot" style="background:#2e7d32"></i>ok</span>
  <span><i class="dot" style="background:#f9a825"></i>warn</span>
  <span><i class="dot" style="background:#c62828"></i>fail</span>
  <span>${trees.length} runs · ${redNodes} red nodes · click any node for evidence</span>
</div></header>
${sections}
<div id="panel"><h3>Evidence</h3><div id="panel-body">Click a node.</div></div>
<script>
  const panel = document.getElementById('panel');
  const body = document.getElementById('panel-body');
  document.querySelectorAll('.node').forEach((el) => {
    el.addEventListener('click', () => {
      body.textContent = JSON.stringify(JSON.parse(el.dataset.node), null, 2);
      panel.classList.add('open');
    });
  });
</script>
</body></html>`;
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, html, "utf8");
  return { redNodes, html };
}

export interface ServiceSection {
  scenario_id: string;
  goal: string;
  merged: MergedTree;
}

export interface ServiceTreeInput {
  app: string;
  platform: string;
  /** All runs behind this tree, including the ones too short to produce nodes. */
  runs: number;
  sections: ServiceSection[];
  /** One tree over every scenario of the service — the root fans out into them. */
  overview?: ServiceSection;
  generated_at: string;
}

/**
 * One page per tested service: a table of contents over its scenarios, each rendered as its
 * own merged tree. Stacking every scenario into a single SVG would produce an unreadable
 * forest, so a service tree is a document of trees rather than one giant graph.
 */
/**
 * Read-only screen nodes dominate a long trace and carry no action, so a service view hides
 * the healthy ones and re-parents their children. Failing reads stay visible: they are signal.
 */
export function compactObserve(merged: MergedTree): { merged: MergedTree; hidden: number } {
  const SCREEN = /^computer_(read|search|view)$/;
  const dropped = new Set(
    merged.nodes.filter((node) => node.kind === "observe" && SCREEN.test(node.label) && node.status === "ok").map((node) => node.id),
  );
  if (!dropped.size) return { merged, hidden: 0 };
  const byId = new Map(merged.nodes.map((node) => [node.id, node]));
  const nearestKept = (parentId: string | null): string | null => {
    let current = parentId;
    while (current) {
      if (!dropped.has(current)) return current;
      current = byId.get(current)?.parent_id ?? null;
    }
    return null;
  };
  const nodes = merged.nodes
    .filter((node) => !dropped.has(node.id))
    .map((node) => ({ ...node, parent_id: nearestKept(node.parent_id) }));
  return { merged: { ...merged, nodes }, hidden: dropped.size };
}

export async function renderServiceHtml(
  input: ServiceTreeInput,
  outFile: string,
): Promise<{ redNodes: number; nodes: number }> {
  const order = [...input.sections].sort((a, b) => b.merged.red_nodes - a.merged.red_nodes || b.merged.run_count - a.merged.run_count);
  const prepared = order.map((section) => ({ ...section, compacted: compactObserve(section.merged) }));
  // The overview merges every scenario into one tree: the root then fans out into the
  // paths the service actually took, instead of leaving one flat chain per scenario.
  const overview = input.overview ? { ...input.overview, compacted: compactObserve(input.overview.merged) } : null;
  const nodes = prepared.reduce((sum, section) => sum + section.compacted.merged.nodes.length, 0)
    + (overview ? overview.compacted.merged.nodes.length : 0);
  const redNodes = prepared.reduce((sum, section) => sum + section.merged.red_nodes, 0)
    + (overview ? overview.merged.red_nodes : 0);
  const hiddenTotal = prepared.reduce((sum, section) => sum + section.compacted.hidden, 0)
    + (overview ? overview.compacted.hidden : 0);
  const toc = prepared
    .map((section, index) => {
      const red = section.merged.red_nodes;
      return `<a class="toc-item${red ? " has-red" : ""}" href="#scene-${index}">
  <span class="toc-name">${escapeHtml(section.scenario_id)}</span>
  <span class="toc-goal">${escapeHtml(section.goal.slice(0, 80))}</span>
  <span class="toc-meta">${section.merged.run_count} runs · ${section.compacted.merged.nodes.length} 节点${red ? ` · <b>${red} 红</b>` : ""}</span>
</a>`;
    })
    .join("");
  const overviewToc = overview
    ? `<a class="toc-item toc-overview" href="#scene-overview">
  <span class="toc-name">全部场景合并</span>
  <span class="toc-goal">该服务所有场景的行为空间：根节点散发出每条真实走过的路径</span>
  <span class="toc-meta">${overview.merged.run_count} runs · ${overview.compacted.merged.nodes.length} 节点${overview.merged.red_nodes ? ` · <b>${overview.merged.red_nodes} 红</b>` : ""}</span>
</a>`
    : "";
  const overviewHtml = overview
    ? `<section id="scene-overview" class="scene overview">
  <h2>全部场景合并<span class="h2-meta">${overview.merged.run_count} runs · ${overview.compacted.merged.nodes.length} 节点${overview.merged.red_nodes ? ` · ${overview.merged.red_nodes} 红` : ""}${overview.compacted.hidden ? ` · 已折叠 ${overview.compacted.hidden} 个读屏节点` : ""}</span></h2>
  <div class="goal">${escapeHtml(overview.goal)}</div>
  <div class="canvas">${renderSvg(overview.compacted.merged, true)}</div>
</section>`
    : "";
  const sections = prepared
    .map((section, index) => {
      const { compacted } = section;
      const svg = renderSvg(compacted.merged, true);
      const reds = compacted.merged.nodes
        .filter((node) => node.status === "fail")
        .map((node) => {
          const seen = node.ok_count + node.warn_count + node.fail_count;
          return `<li><b>${escapeHtml(node.label)}</b> — ${node.fail_count}/${seen} runs 失败</li>`;
        })
        .join("");
      return `<section id="scene-${index}" class="scene">
  <h2>${escapeHtml(section.scenario_id)}<span class="h2-meta">${section.merged.run_count} runs · ${compacted.merged.nodes.length} 节点${section.merged.red_nodes ? ` · ${section.merged.red_nodes} 红` : ""}${compacted.hidden ? ` · 已折叠 ${compacted.hidden} 个读屏节点` : ""}</span></h2>
  <div class="goal">${escapeHtml(section.goal)}</div>
  <div class="canvas">${svg}</div>
  ${reds ? `<div class="reds"><h3>红色节点</h3><ul>${reds}</ul></div>` : ""}
</section>`;
    })
    .join("");
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(input.app)} · 服务行为树</title>
<style>
  body{font-family:"Segoe UI",system-ui,sans-serif;margin:0;background:#f5f7f8;color:#263238}
  header{padding:20px 24px;background:#fff;border-bottom:1px solid #e0e6e8;position:sticky;top:0;z-index:8}
  h1{font-size:19px;margin:0 0 6px}
  .meta{font-size:13px;color:#37474f}
  .legend{display:flex;gap:16px;font-size:12px;color:#546e7a;margin-top:8px;align-items:center;flex-wrap:wrap}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px}
  .toolbar{margin-left:auto;display:flex;gap:6px}
  .toolbar button{font:11px/1 "Segoe UI",sans-serif;padding:5px 9px;border:1px solid #cfd8dc;background:#fff;color:#37474f;border-radius:4px;cursor:pointer}
  .toolbar button:hover{background:#eceff1}
  .toolbar button.active{background:#37474f;border-color:#37474f;color:#fff}
  main{padding:16px 24px 60px}
  .toc{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px;margin-bottom:22px}
  .toc-item{display:flex;flex-direction:column;gap:3px;padding:12px 14px;background:#fff;border:1px solid #e0e6e8;border-left:3px solid #90a4ae;border-radius:8px;text-decoration:none;color:inherit}
  .toc-item.has-red{border-left-color:#c62828}
  .toc-item:hover{box-shadow:0 6px 18px -12px rgba(15,23,42,.5)}
  .toc-name{font:600 13px/1.3 Consolas,monospace;color:#263238;word-break:break-all}
  .toc-overview{border-left-color:#1565c0;background:#f4f8ff}
  .scene.overview{border-color:#bbdefb;box-shadow:0 0 0 1px #e3f2fd inset}
  .toc-goal{font-size:12px;color:#607d8b}
  .toc-meta{font-size:11px;color:#78909c}
  .scene{background:#fff;border:1px solid #e0e6e8;border-radius:10px;padding:16px 18px;margin-bottom:18px}
  .scene h2{font-size:14px;margin:0 0 4px;font-family:Consolas,monospace;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
  .h2-meta{font:11px/1 "Segoe UI",sans-serif;color:#78909c}
  .scene .goal{font-size:12px;color:#607d8b;margin-bottom:10px}
  .canvas{overflow:auto;padding:4px}
  .canvas svg{display:block;max-width:100%;height:auto}
  body.actual .canvas svg{max-width:none}
  ${FLOW_CSS}
  .reds{margin-top:10px;background:#fff5f5;border:1px solid #ffcdd2;border-radius:8px;padding:10px 14px}
  .reds h3{margin:0 0 6px;font-size:12px;color:#c62828}
  .reds li{font-size:12px;margin:3px 0}
  #panel{position:fixed;right:0;top:0;bottom:0;width:380px;background:#1e272e;color:#eceff1;padding:16px;font:12px/1.6 Consolas,monospace;overflow:auto;transform:translateX(100%);transition:transform .18s;white-space:pre-wrap;z-index:9}
  #panel.open{transform:none}
</style></head><body>
<header><h1>${escapeHtml(input.app)} · 服务行为树</h1>
<div class="meta">${escapeHtml(input.platform || "—")} · ${input.runs} runs · ${order.length} 个场景 · ${nodes} 节点 · ${redNodes} 红 · 生成于 ${escapeHtml(input.generated_at)}</div>
<div class="meta" style="font-size:12px;color:#78909c;margin-top:4px">${hiddenTotal ? `已折叠 ${hiddenTotal} 个正常的读屏节点（computer_read/search/view），失败与等待节点保留` : "包含全部节点"}</div>
<div class="legend">
  <span><i class="dot" style="background:#2e7d32"></i>ok</span>
  <span><i class="dot" style="background:#f9a825"></i>warn</span>
  <span><i class="dot" style="background:#c62828"></i>fail</span>
  <span>悬停看完整节点名，点节点看每个 run 的证据</span>
  <span class="toolbar"><button data-view="fit" class="active">适应宽度</button><button data-view="actual">原始大小</button></span>
</div></header>
<main><div class="toc">${overviewToc}${toc || '<div class="empty">该服务还没有可用轨迹</div>'}</div>${overviewHtml}${sections}</main>
<div id="panel">Click a node.</div>
<script>
  const panel = document.getElementById('panel');
  document.querySelectorAll('.toolbar button').forEach((button) => {
    button.addEventListener('click', () => {
      document.querySelectorAll('.toolbar button').forEach((item) => item.classList.remove('active'));
      button.classList.add('active');
      document.body.classList.toggle('actual', button.dataset.view === 'actual');
    });
  });
  document.querySelectorAll('.node').forEach((el) => {
    el.addEventListener('click', () => {
      panel.textContent = JSON.stringify(JSON.parse(el.dataset.node), null, 2);
      panel.classList.add('open');
    });
  });
</script>
</body></html>`;
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, html, "utf8");
  return { redNodes, nodes };
}
