import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { EVAL_DIR } from "../admin/data.ts";
import { loadAppConfig, ROOT } from "../config/load.ts";
import { walkFiles } from "../util/walk.ts";
import { sha256Hex } from "../util/hash.ts";
import { describe, OBSERVE } from "./tree.ts";

/**
 * Live view of one behaviour space. Unlike `tree.ts` (which needs a finished run.json),
 * this reads trace.jsonl while the agent is still working, so the test-target page can
 * show the current action chain, agent notes and tool errors as they are appended.
 *
 * It is a read model only: no file is written, and every node comes from the same trace
 * the offline behaviour tree uses.
 */

export type LiveNodeStatus = "ok" | "warn" | "fail" | "running";
export type LiveNodeKind = "root" | "observe" | "act" | "note" | "feedback" | "signal" | "outcome" | "running";

export interface LiveNode {
  id: string;
  parent_id: string | null;
  kind: LiveNodeKind;
  label: string;
  status: LiveNodeStatus;
  detail?: string;
  duration_ms?: number;
  at?: string;
  /** How many runs walked through this node. */
  runs?: number;
  /** True when this node came from the run the panel is currently showing. */
  current?: boolean;
}

export interface LiveVerdict {
  outcome: string;
  product_verdict: string;
  agent_claim: string;
  harness_status: string;
  judge: boolean | null;
  reasons: string[];
  attribution: "product" | "harness" | "unknown" | "pass";
}

export interface LiveBehavior {
  app: string;
  status: "running" | "done" | "interrupted" | "none";
  run_dir: string;
  run_id: string;
  scenario_id: string;
  updated_at: string;
  events: number;
  nodes: LiveNode[];
  verdict: LiveVerdict | null;
  recent: Array<{ run_dir: string; status: string; updated_at: string }>;
  /** How many runs were merged into this tree. */
  merged_runs?: number;
}

interface TraceLine {
  type?: string;
  run_id?: string;
  ts_wall?: string;
  payload?: {
    tool?: string;
    args?: Record<string, unknown>;
    target?: { role?: string | null; name?: string | null; automation_id?: string | null } | null;
    is_error?: boolean;
    duration_ms?: number;
    error?: string;
    text?: string;
    summary?: string;
    detail?: string;
    kind?: string;
    url?: string;
    title?: string;
    step?: number;
    outcome?: string;
    product_verdict?: string;
    agent_claim?: string;
    harness_status?: string;
    judge?: { achieved?: boolean; reasons?: string[] } | null;
    expect?: Array<{ ok?: boolean }>;
  };
}

interface RunCandidate {
  dir: string;
  trace: string;
  mtime: number;
  status: "running" | "done" | "interrupted";
}

/** How many recent runs of one app are merged into a single behaviour tree. */
const MERGE_LIMIT = 12;

/** Worst status wins when several runs share one node. */
const STATUS_RANK: Record<LiveNodeStatus, number> = { ok: 0, running: 1, warn: 2, fail: 3 };

/** Tool errors are trimmed: one noisy stack trace must not blow up the payload. */
const DETAIL_LIMIT = 400;

/** How long the run index stays warm before it is rebuilt from disk. */
const INDEX_TTL_MS = 60_000;

/** A half-written trace line is normal while the agent is streaming; skip it. */
function readTrace(text: string): TraceLine[] {
  const lines: TraceLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      lines.push(JSON.parse(line) as TraceLine);
    } catch {
      // Partial last line: the next poll will see the complete event.
    }
  }
  return lines;
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const key of ["t", "token", "code", "session", "sessionid", "auth"]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "redacted");
    }
    return url.toString();
  } catch {
    return value.slice(0, 240);
  }
}

function oneLine(value: string, limit = 180): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

function attributionOf(verdict: Omit<LiveVerdict, "attribution">): LiveVerdict["attribution"] {
  if (verdict.harness_status && verdict.harness_status !== "completed") return "harness";
  if (verdict.product_verdict === "pass" && verdict.judge !== false) return "pass";
  if (verdict.product_verdict === "fail") return "product";
  return "unknown";
}

function verdictFrom(lines: TraceLine[]): LiveVerdict | null {
  const outcome = [...lines].reverse().find((line) => line.type === "outcome")?.payload;
  if (!outcome?.outcome) return null;
  const base: Omit<LiveVerdict, "attribution"> = {
    outcome: String(outcome.outcome),
    product_verdict: String(outcome.product_verdict ?? "unknown"),
    agent_claim: String(outcome.agent_claim ?? "none"),
    harness_status: String(outcome.harness_status ?? "completed"),
    judge: typeof outcome.judge?.achieved === "boolean" ? outcome.judge.achieved : null,
    reasons: (outcome.judge?.reasons ?? []).map((reason) => oneLine(reason, 400)),
  };
  return { ...base, attribution: attributionOf(base) };
}

/** Trace run ids embed the scenario id before the persona/seed suffix. */
function scenarioOf(lines: TraceLine[], runId: string): string {
  return String(lines[0]?.run_id ?? runId).replace(/-p-[a-z0-9].*?-\d{10,}$/i, "");
}

/**
 * A node is addressed by the action that produced it, not by its position in a run.
 * Two runs that perform the same step land on the same node, so a divergence shows
 * up as two siblings instead of two disconnected chains.
 */
function stableId(parentId: string | null, sig: string): string {
  return sha256Hex(`${parentId ?? "root"}|${sig}`).slice(0, 16);
}

interface RunNodes {
  nodes: LiveNode[];
  /** The last action node of the run — where a failed run stopped. */
  lastActionId: string | null;
  /** The page the run started on, when the harness reported one. */
  entry: string;
}

/**
 * Turn one trace into nodes. Notes and feedback are folded into the detail of the
 * step they announce: as separate leaves they doubled the height of every chain and
 * buried the real branches under annotation noise.
 */
function buildRunNodes(
  lines: TraceLine[],
  options: { notes: boolean; outcome: boolean; labels: Record<string, string> },
): RunNodes {
  const nodes: LiveNode[] = [];
  // The synthetic root is shared by every run, so the first action of each run is a
  // child of it — that is the point the tree fans out from.
  let parent: string | null = "root";
  let pendingNote: string[] = [];
  let lastActionId: string | null = null;
  let entry = "";
  const toolQueue = new Map<string, string[]>();

  const appendDetail = (node: LiveNode, text: string) => {
    node.detail = node.detail ? `${node.detail}\n${text}` : text;
  };

  for (const line of lines) {
    const payload = line.payload;
    if (line.type === "observe" && !entry && (payload?.url || payload?.title)) {
      const title = oneLine(payload.title ?? "", 60);
      const url = payload.url ? safeUrl(payload.url) : "";
      entry = title && url ? `${title} — ${url}` : title || url;
      continue;
    }
    if (line.type === "intent" && payload?.tool) {
      const tool = payload.tool;
      const args = payload.args;
      const label = describe(tool, args, payload.target, options.labels) || tool;
      const node: LiveNode = {
        // The signature is semantic ("点击「提交订单」"), not the accessibility ref:
        // refs are re-numbered per snapshot, so raw ids would split identical steps.
        id: stableId(parent, `${tool}|${label}`),
        parent_id: parent,
        kind: OBSERVE.has(tool) ? "observe" : "act",
        label,
        status: "ok",
        ...(line.ts_wall ? { at: line.ts_wall } : {}),
      };
      if (pendingNote.length) {
        appendDetail(node, pendingNote.join("\n"));
        pendingNote = [];
      }
      nodes.push(node);
      parent = node.id;
      lastActionId = node.id;
      const queue = toolQueue.get(tool) ?? [];
      queue.push(node.id);
      toolQueue.set(tool, queue);
      continue;
    }
    if (line.type === "receipt" && payload?.tool) {
      const id = toolQueue.get(payload.tool)?.shift();
      const node = nodes.find((candidate) => candidate.id === id);
      if (node) {
        if (typeof payload.duration_ms === "number") node.duration_ms = Math.round(payload.duration_ms);
        if (payload.is_error) {
          node.status = "warn";
          const message = oneLine(payload.error ?? "", DETAIL_LIMIT);
          if (message) appendDetail(node, message);
        }
      }
      continue;
    }
    if (options.notes && line.type === "note" && payload?.text) {
      pendingNote.push(`备注：${oneLine(payload.text, 240)}`);
      continue;
    }
    if (options.notes && line.type === "feedback" && payload?.summary) {
      pendingNote.push(`反馈：${oneLine(payload.summary, 240)}`);
      continue;
    }
    if (options.outcome && line.type === "outcome" && payload?.outcome) {
      const product = String(payload.product_verdict ?? "unknown");
      const harness = String(payload.harness_status ?? "completed");
      const reasons = (payload.judge?.reasons ?? []).map((reason) => oneLine(reason, 240));
      const node: LiveNode = {
        id: stableId(parent, `outcome|${payload.outcome}|${product}`),
        parent_id: parent,
        kind: "outcome",
        label: `结果 · 产品判定=${product}`,
        status: harness !== "completed" ? "warn" : product === "fail" ? "fail" : product === "pass" ? "ok" : "warn",
        ...(reasons.length ? { detail: reasons.join("\n") } : {}),
      };
      nodes.push(node);
      continue;
    }
  }

  // A trailing note with no step after it still deserves a home.
  if (pendingNote.length) {
    const node = nodes.find((candidate) => candidate.id === lastActionId);
    if (node) appendDetail(node, pendingNote.join("\n"));
  }
  return { nodes, lastActionId, entry };
}

/** Depth-first order with every parent before its children, so numbering reads top-down. */
function orderTree(nodes: LiveNode[]): LiveNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, LiveNode[]>();
  const roots: LiveNode[] = [];
  for (const node of nodes) {
    if (node.parent_id && byId.has(node.parent_id)) {
      const list = children.get(node.parent_id) ?? [];
      list.push(node);
      children.set(node.parent_id, list);
    } else {
      roots.push(node);
    }
  }
  const out: LiveNode[] = [];
  const seen = new Set<string>();
  const walk = (node: LiveNode) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    out.push(node);
    for (const kid of children.get(node.id) ?? []) walk(kid);
  };
  for (const root of roots) walk(root);
  for (const node of nodes) walk(node);
  return out;
}

/** App labels let the tree name a control the accessibility tree only numbers. */
async function labelsOf(app: string): Promise<Record<string, string>> {
  try {
    return (await loadAppConfig(app)).ui_labels ?? {};
  } catch {
    return {};
  }
}

/**
 * Runs of one app can live in several places: `eval/runs/<app>` for scenario runs,
 * `eval/discover/<app>/runs` for discovery runs, and `eval/canary/runs/<case>` for
 * canary controls. The last group only records the app inside run.json, so the index
 * is built from run.json and cached — a scan of the whole eval tree on every poll
 * would be far too slow.
 */
let indexCache: { at: number; byApp: Map<string, RunCandidate[]> } | null = null;

async function indexedRuns(): Promise<Map<string, RunCandidate[]>> {
  if (indexCache && Date.now() - indexCache.at < INDEX_TTL_MS) return indexCache.byApp;
  const byApp = new Map<string, RunCandidate[]>();
  const files = await walkFiles(EVAL_DIR, "run.json", { maxDepth: 12 });
  for (const file of files) {
    const dir = path.dirname(file);
    const trace = path.join(dir, "trace.jsonl");
    if (!(await access(trace).then(() => true).catch(() => false))) continue;
    const info = await stat(file).catch(() => null);
    if (!info) continue;
    const run = await readFile(file, "utf8").then(
      (text) => JSON.parse(text) as { app?: string },
      () => null,
    );
    const app = String(run?.app ?? "");
    if (!app) continue;
    const list = byApp.get(app) ?? [];
    list.push({ dir, trace, mtime: info.mtimeMs, status: "done" });
    byApp.set(app, list);
  }
  for (const list of byApp.values()) list.sort((a, b) => b.mtime - a.mtime);
  indexCache = { at: Date.now(), byApp };
  return byApp;
}

async function candidates(app: string): Promise<RunCandidate[]> {
  const roots = [
    path.join(EVAL_DIR, "runs", app),
    path.join(EVAL_DIR, "discover", app, "runs"),
  ];
  const traces: string[] = [];
  for (const root of roots) traces.push(...(await walkFiles(root, "trace.jsonl", { maxDepth: 6 })));
  const out: RunCandidate[] = [];
  for (const trace of traces) {
    const info = await stat(trace).catch(() => null);
    if (!info) continue;
    const dir = path.dirname(trace);
    const finished = await access(path.join(dir, "run.json")).then(() => true).catch(() => false);
    out.push({
      dir,
      trace,
      mtime: info.mtimeMs,
      status: finished ? "done" : Date.now() - info.mtimeMs < 2 * 60 * 60 * 1000 ? "running" : "interrupted",
    });
  }
  // Indexed runs cover layouts the path scan cannot see (canary controls).
  for (const run of (await indexedRuns()).get(app) ?? []) {
    if (out.some((item) => item.dir === run.dir)) continue;
    out.push(run);
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

async function resolveRequestedRun(rel: string): Promise<string | null> {
  const requested = path.resolve(ROOT, rel);
  const root = await realpath(EVAL_DIR).catch(() => EVAL_DIR);
  const real = await realpath(requested).catch(() => null);
  if (!real || !real.startsWith(root + path.sep)) return null;
  return real;
}

function empty(app: string): LiveBehavior {
  return {
    app,
    status: "none",
    run_dir: "",
    run_id: "",
    scenario_id: "",
    updated_at: "",
    events: 0,
    nodes: [],
    verdict: null,
    recent: [],
  };
}

/** Build the live tree from the most recent trace of `app`, or from an explicitly chosen run dir. */
export async function getLiveBehavior(app: string, runRel?: string): Promise<LiveBehavior> {
  if (!/^[A-Za-z0-9_-]+$/.test(app)) return empty(app);
  const list = await candidates(app);
  if (!list.length) return empty(app);
  let chosen = list[0]!;
  if (runRel) {
    const dir = await resolveRequestedRun(runRel);
    const match = dir ? list.find((item) => item.dir === dir) : undefined;
    if (match) chosen = match;
  }
  const text = await readFile(chosen.trace, "utf8").catch(() => "");
  const lines = readTrace(text);
  const lastAt = lines.reduce((acc, line) => (line.ts_wall ? line.ts_wall : acc), "");
  const runId = lines.find((line) => line.run_id)?.run_id ?? "";
  const labels = await labelsOf(app);

  // A single trace is one path, so it can only ever be a chain. The branches the
  // reader expects come from the app's other runs: a node is addressed by the
  // action that produced it, so runs that share a prefix share nodes and runs
  // that diverge become siblings under the last common step.
  const own = buildRunNodes(lines, { notes: true, outcome: true, labels });
  const merged = new Map<string, LiveNode>();
  const root: LiveNode = {
    id: "root",
    parent_id: null,
    kind: "root",
    label: `行为空间 · ${app}`,
    status: "ok",
    ...(own.entry ? { detail: `入口 · ${own.entry}` } : {}),
  };
  merged.set(root.id, root);
  for (const node of own.nodes) merged.set(node.id, { ...node, runs: 1, current: true });

  const others = list.filter((item) => item.dir !== chosen.dir).slice(0, MERGE_LIMIT - 1);
  for (const other of others) {
    const otherText = await readFile(other.trace, "utf8").catch(() => "");
    const otherLines = readTrace(otherText);
    const otherNodes = buildRunNodes(otherLines, { notes: false, outcome: false, labels });
    for (const node of otherNodes.nodes) {
      const existing = merged.get(node.id);
      if (!existing) {
        merged.set(node.id, { ...node, runs: 1, current: false });
        continue;
      }
      existing.runs = (existing.runs ?? 1) + 1;
      if (STATUS_RANK[node.status] > STATUS_RANK[existing.status]) existing.status = node.status;
      if (!existing.detail && node.detail) existing.detail = node.detail;
    }
    // Other runs contribute no outcome node, so a failed run would vanish from the
    // tree. Surface it on the step it died at.
    const otherVerdict = verdictFrom(otherLines);
    if (otherVerdict?.product_verdict === "fail" && otherNodes.lastActionId) {
      const last = merged.get(otherNodes.lastActionId);
      if (last && STATUS_RANK.fail > STATUS_RANK[last.status]) {
        last.status = "fail";
        last.detail = last.detail ?? "其他运行在此步未达成目标";
      }
    }
  }
  root.runs = others.length + 1;

  const nodes = orderTree([...merged.values()]);
  const verdict = verdictFrom(lines);
  if (!verdict && chosen.status !== "done") {
    nodes.push({
      id: "live-tail",
      parent_id: null,
      kind: "running",
      label: "正在执行…（新的工具调用会实时出现在这里）",
      status: "running",
      ...(lastAt ? { at: lastAt } : {}),
    });
  }

  return {
    app,
    status: chosen.status,
    run_dir: path.relative(ROOT, chosen.dir).replace(/\\/g, "/"),
    run_id: runId || path.basename(chosen.dir),
    scenario_id: scenarioOf(lines, runId),
    updated_at: lastAt || new Date(chosen.mtime).toISOString(),
    events: lines.length,
    nodes,
    verdict,
    merged_runs: others.length + 1,
    recent: list.slice(0, 6).map((item) => ({
      run_dir: path.relative(ROOT, item.dir).replace(/\\/g, "/"),
      status: item.status,
      updated_at: new Date(item.mtime).toISOString(),
    })),
  };
}
