import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CapabilityTask, DiscoveryReport, Surface } from "../discover/types.ts";
import type { Scenario } from "../persona/schema.ts";

/**
 * Functional coverage tree — distinct from the behaviour tree in `tree.ts`.
 *
 * The behaviour tree is reconstructed *after* a run from tool traces (nodes are actions).
 * This tree is written *during* an autonomous pass: nodes are testable capabilities, so a
 * node can be clicked and re-run on its own. Statuses move pending -> running -> pass/fail
 * as each scenario finishes, which is what makes progress visible while the suite runs.
 */

export type CoverageStatus = "pending" | "running" | "pass" | "fail" | "error";
export type CoverageKind = "app" | "surface" | "task";

export interface CoverageNode {
  /** Stable id: `app`, `surface:<surface_id>`, `task:<surface_id>:<index>`. */
  id: string;
  parent_id: string | null;
  kind: CoverageKind;
  label: string;
  status: CoverageStatus;
  /** Path breadcrumb / kind hint shown in the UI. */
  hint?: string;
  /** Scenario that tests this node; present on task nodes. */
  scenario_id?: string;
  /** Task kind from the planner (happy_path, validation, ...). */
  task_kind?: string;
  surface_id?: string;
  /** Run directory relative to eval, and its id, once executed. */
  run_dir?: string;
  run_id?: string;
  /** Snapshot sidecar relative to eval, once executed. */
  snapshot?: string;
  outcome?: string;
  duration_ms?: number;
  tools?: number;
  error?: string;
  started_at?: string;
  ended_at?: string;
  /** Set when this node was re-run individually. */
  retests: number;
  /** This branch was tried after a sibling failed; points at that failed node. */
  backtracked_from?: string;
  /** Failed branch that triggered the retry (kept for the UI tooltip). */
  backtrack_reason?: string;
  /** This branch failed and the pass moved back to the parent surface to try this node. */
  backtrack_to?: string;
}

export interface CoverageTree {
  app: string;
  platform: "web" | "desktop";
  /** Goal from the full-suite scenario that steered planning. */
  goal?: string;
  started_at: string;
  updated_at: string;
  /** `running` while scenarios execute; `done` once the pass ends. */
  status: "running" | "done";
  nodes: CoverageNode[];
  totals: {
    tasks: number;
    pending: number;
    running: number;
    pass: number;
    fail: number;
    error: number;
  };
}

export interface CoverageInput {
  app: string;
  platform: "web" | "desktop";
  goal?: string;
  scan: DiscoveryReport;
  tasks: CapabilityTask[];
  /** Scenarios built from `tasks`, in the same order (see buildScenarios). */
  scenarios: Scenario[];
  /** Run directory names, when continuing an existing pass. */
  runDirs?: string[];
}

function labelOf(surface: Surface): string {
  return surface.label || surface.title || surface.id;
}

/** Build the initial tree: app -> surfaces -> planned tasks, all pending. */
export function buildCoverageTree(input: CoverageInput): CoverageTree {
  const now = new Date().toISOString();
  const nodes: CoverageNode[] = [
    {
      id: "app",
      parent_id: null,
      kind: "app",
      label: input.app,
      hint: input.platform === "web" ? "Web 网站" : "桌面程序",
      status: "pending",
      retests: 0,
    },
  ];

  const bySurface = new Map<string, CapabilityTask[]>();
  for (const task of input.tasks) {
    const bucket = bySurface.get(task.surface_id) ?? [];
    bucket.push(task);
    bySurface.set(task.surface_id, bucket);
  }

  for (const surface of input.scan.surfaces) {
    const surfaceId = `surface:${surface.id}`;
    nodes.push({
      id: surfaceId,
      parent_id: "app",
      kind: "surface",
      label: labelOf(surface),
      hint: surface.path.join(" > ") || surface.url || "入口",
      surface_id: surface.id,
      status: "pending",
      retests: 0,
    });
    const tasks = bySurface.get(surface.id) ?? [];
    for (const [index, task] of tasks.entries()) {
      const scenario = input.scenarios.find((item) => item.tags?.[2] === surface.id && item.tags?.[1] === task.kind);
      const runDir = input.runDirs?.find((dir) => dir.includes(scenario?.id ?? "__none__"));
      const node: CoverageNode = {
        id: `task:${surface.id}:${index}`,
        parent_id: surfaceId,
        kind: "task",
        label: task.goal.length > 80 ? `${task.goal.slice(0, 79)}…` : task.goal,
        hint: task.kind,
        status: "pending",
        surface_id: surface.id,
        scenario_id: scenario?.id,
        task_kind: task.kind,
        retests: 0,
      };
      if (runDir) node.run_dir = runDir;
      nodes.push(node);
    }
  }

  // Tasks whose surface was skipped in the scan still need a home: keep them under app.
  for (const task of input.tasks) {
    if (nodes.some((node) => node.kind === "task" && node.surface_id === task.surface_id && node.task_kind === task.kind)) continue;
    nodes.push({
      id: `task:orphan:${task.surface_id}:${nodes.length}`,
      parent_id: "app",
      kind: "task",
      label: task.goal.length > 80 ? `${task.goal.slice(0, 79)}…` : task.goal,
      hint: task.kind,
      status: "pending",
      surface_id: task.surface_id,
      task_kind: task.kind,
      retests: 0,
    });
  }

  return finalize({ app: input.app, platform: input.platform, goal: input.goal, started_at: now, updated_at: now, status: "running", nodes, totals: emptyTotals() });
}

function emptyTotals(): CoverageTree["totals"] {
  return { tasks: 0, pending: 0, running: 0, pass: 0, fail: 0, error: 0 };
}

function finalize(tree: CoverageTree): CoverageTree {
  const tasks = tree.nodes.filter((node) => node.kind === "task");
  const totals = emptyTotals();
  totals.tasks = tasks.length;
  for (const node of tasks) totals[node.status] += 1;

  // A parent is as healthy as its worst child; `pending` until all children have run.
  for (const node of tree.nodes) {
    if (node.kind === "task") continue;
    const children = tree.nodes.filter((child) => child.parent_id === node.id);
    if (!children.length) {
      node.status = "pending";
      continue;
    }
    if (children.some((child) => child.status === "running")) node.status = "running";
    else if (children.every((child) => child.status === "pass")) node.status = "pass";
    else if (children.some((child) => child.status === "error")) node.status = "error";
    else if (children.some((child) => child.status === "fail")) node.status = "fail";
    else if (children.every((child) => child.status === "pending")) node.status = "pending";
    else node.status = "fail";
  }
  tree.totals = totals;
  tree.updated_at = new Date().toISOString();
  return tree;
}

function findTask(tree: CoverageTree, scenarioId: string): CoverageNode | undefined {
  return tree.nodes.find((node) => node.kind === "task" && node.scenario_id === scenarioId);
}

/** Mark a task as executing. Written before the agent starts so the UI shows progress. */
export function startCoverageTask(tree: CoverageTree, scenarioId: string): CoverageNode | undefined {
  const node = findTask(tree, scenarioId);
  if (!node) return undefined;
  node.status = "running";
  node.started_at = new Date().toISOString();
  node.ended_at = undefined;
  node.outcome = undefined;
  return finalize(tree) && node;
}

export interface CoverageResult {
  outcome: string;
  run_id?: string;
  run_dir?: string;
  snapshot?: string;
  duration_ms?: number;
  tools?: number;
  error?: string;
}

/** Record the outcome of a task and recompute all parent statuses. */
export function finishCoverageTask(tree: CoverageTree, scenarioId: string, result: CoverageResult): CoverageNode | undefined {
  const node = findTask(tree, scenarioId);
  if (!node) return undefined;
  node.status = result.outcome === "achieved" ? "pass" : result.outcome === "error" || result.outcome.startsWith("error") ? "error" : "fail";
  node.outcome = result.outcome;
  node.run_id = result.run_id;
  node.run_dir = result.run_dir;
  node.snapshot = result.snapshot;
  node.duration_ms = result.duration_ms;
  node.tools = result.tools;
  node.error = result.error;
  node.ended_at = new Date().toISOString();
  return finalize(tree) && node;
}

/** Count one individual re-test; the outcome is recorded by finishCoverageTask. */
export function noteCoverageRetest(tree: CoverageTree, scenarioId: string): void {
  const node = findTask(tree, scenarioId);
  if (!node) return;
  node.retests += 1;
  finalize(tree);
}

/** Surface grouping is encoded in scenario tags: [discover, kind, surface_id]. */
export function scenarioSurface(scenario: Scenario): string {
  return scenario.tags?.[2] ?? "";
}

/** Depth-first fallback: after a red leaf, go back to the same parent and take its next branch. */
export function pickBacktrackScenario(scenarios: Scenario[], executed: Set<string>, failedId: string): Scenario | undefined {
  const failed = scenarios.find((scenario) => scenario.id === failedId);
  const surface = failed ? scenarioSurface(failed) : "";
  if (!surface) return undefined;
  return scenarios.find((scenario) => !executed.has(scenario.id) && scenarioSurface(scenario) === surface);
}

/** Record the backtrack edge on both nodes so the tree explains the detour. */
export function noteCoverageBacktrack(tree: CoverageTree, fromScenarioId: string, toScenarioId: string): void {
  const from = findTask(tree, fromScenarioId);
  const to = findTask(tree, toScenarioId);
  if (!from || !to) return;
  from.backtrack_to = to.id;
  to.backtracked_from = from.id;
  to.backtrack_reason = from.outcome ?? "未达成";
  finalize(tree);
}

export function completeCoverageTree(tree: CoverageTree): CoverageTree {
  tree.status = "done";
  return finalize(tree);
}

export function coverageFile(outDir: string): string {
  return path.join(outDir, "coverage.json");
}

export async function loadCoverageTree(file: string): Promise<CoverageTree | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as CoverageTree;
  } catch {
    return null;
  }
}

/** Atomic write: the console polls this file while a suite is running. */
export async function saveCoverageTree(file: string, tree: CoverageTree): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(tree, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

/** Snapshot sidecar: the final page state of one node, kept for later inspection. */
export interface CoverageSnapshot {
  captured_at: string;
  scenario_id: string;
  app: string;
  outcome: string;
  page?: {
    url: string;
    title: string;
    text: string;
    alerts: string[];
    console_errors: string[];
  };
  expect?: Array<{ type: string; ok: boolean; detail: string }>;
  judge?: { achieved: boolean; reasons: string[] } | null;
  agent_final_text?: string;
  /** Snapshot was taken after returning to the parent surface from a failed sibling. */
  backtracked_from?: string;
  duration_ms?: number;
  tools?: number;
  error?: string;
}

export interface SnapshotInput {
  scenarioId: string;
  app: string;
  outcome: string;
  page?: CoverageSnapshot["page"];
  expect?: CoverageSnapshot["expect"];
  judge?: CoverageSnapshot["judge"];
  agentFinalText?: string;
  backtrackedFrom?: string;
  durationMs?: number;
  tools?: number;
  error?: string;
}

export function buildCoverageSnapshot(input: SnapshotInput): CoverageSnapshot {
  return {
    captured_at: new Date().toISOString(),
    scenario_id: input.scenarioId,
    app: input.app,
    outcome: input.outcome,
    page: input.page,
    expect: input.expect,
    judge: input.judge,
    agent_final_text: input.agentFinalText?.slice(0, 4000),
    backtracked_from: input.backtrackedFrom,
    duration_ms: input.durationMs,
    tools: input.tools,
    error: input.error,
  };
}

export async function writeCoverageSnapshot(file: string, snapshot: CoverageSnapshot): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}
