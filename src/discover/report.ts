import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadScenario } from "../config/load.ts";
import { buildTrees, mergeTrees, renderMergedHtml } from "../tree/tree.ts";
import type { DiscoveryReport, Surface } from "./types.ts";
import type { StateCoverageReport } from "../statecoverage/graph.ts";

/**
 * Roll-up of an autonomous discovery pass: a coverage matrix (surface x task x result) plus the
 * merged behaviour tree, so both "what did it test" and "how did it get there" are inspectable.
 */

interface RunJson {
  run_id?: string;
  outcome?: string;
  tools_called?: number;
  tool_errors?: number;
  duration_ms?: number;
  judge?: { achieved?: boolean; error?: string } | null;
  expect?: Array<{ ok?: boolean }>;
  scenario?: { id?: string };
}

export interface DiscoverRow {
  dir: string;
  scenario_id: string;
  surface_id: string;
  surface_label: string;
  kind: string;
  goal: string;
  outcome: string;
  judge: boolean | null;
  tools: number;
  errors: number;
  duration_ms: number;
}

export interface CoverageRow {
  surface_id: string;
  label: string;
  path: string;
  tasks: number;
  achieved: number;
  /** Functional tasks vs. navigation smoke checks; the two must never share one rate. */
  functional_tasks: number;
  functional_achieved: number;
  navigation_tasks: number;
  navigation_achieved: number;
  kinds: string[];
}

export interface DiscoverReport {
  rows: DiscoverRow[];
  /** Every task, functional and navigation. */
  achieved: number;
  total: number;
  /** Functional verdicts: the number that answers "does the product work". */
  functional: { total: number; achieved: number };
  /** Navigation smoke checks: proof a surface is reachable, not a feature claim. */
  navigation: { total: number; achieved: number };
  report_file: string;
  tree_file?: string;
  red_nodes?: number;
  coverage?: { surfaces: number; covered: number; uncovered: string[]; rows: CoverageRow[] };
}

/** Navigation tasks only confirm a page opens; counting them as features inflates coverage. */
export function isNavigationKind(kind: string): boolean {
  return kind === "navigation";
}

async function readRows(runsDir: string): Promise<DiscoverRow[]> {
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows: DiscoverRow[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))) {
    if (!entry.isDirectory()) continue;
    let run: RunJson;
    try {
      run = JSON.parse(await readFile(path.join(runsDir, entry.name, "run.json"), "utf8")) as RunJson;
    } catch {
      continue;
    }
    const scenarioId = run.scenario?.id ?? entry.name;
    const scenario = await loadScenario(scenarioId).catch(() => null);
    rows.push({
      dir: entry.name,
      scenario_id: scenarioId,
      surface_id: scenario?.tags?.[2] ?? "",
      surface_label: scenario?.tags?.[2] ?? "",
      kind: scenario?.tags?.[1] ?? "",
      goal: scenario?.goal ?? "",
      outcome: run.outcome ?? "unknown",
      judge: run.judge ? run.judge.achieved === true : null,
      tools: run.tools_called ?? 0,
      errors: run.tool_errors ?? 0,
      duration_ms: run.duration_ms ?? 0,
    });
  }
  return rows;
}

export function buildCoverage(surfaces: Surface[], rows: DiscoverRow[]): CoverageRow[] {
  return surfaces.map((surface) => {
    const surfaceRows = rows.filter((row) => row.surface_id === surface.id);
    const functional = surfaceRows.filter((row) => !isNavigationKind(row.kind));
    const navigation = surfaceRows.filter((row) => isNavigationKind(row.kind));
    return {
      surface_id: surface.id,
      label: surface.label,
      path: surface.path.join(" > ") || "入口",
      tasks: surfaceRows.length,
      achieved: surfaceRows.filter((row) => row.outcome === "achieved").length,
      functional_tasks: functional.length,
      functional_achieved: functional.filter((row) => row.outcome === "achieved").length,
      navigation_tasks: navigation.length,
      navigation_achieved: navigation.filter((row) => row.outcome === "achieved").length,
      kinds: [...new Set(surfaceRows.map((row) => row.kind).filter(Boolean))],
    };
  });
}

export async function writeDiscoverReport(input: {
  runsDir: string;
  outFile: string;
  treeFile?: string;
  appId?: string;
  scan?: DiscoveryReport;
  stateGraph?: StateCoverageReport;
}): Promise<DiscoverReport> {
  const rows = await readRows(input.runsDir);
  const achieved = rows.filter((row) => row.outcome === "achieved").length;
  const functionalRows = rows.filter((row) => !isNavigationKind(row.kind));
  const navigationRows = rows.filter((row) => isNavigationKind(row.kind));
  const achievedIn = (list: DiscoverRow[]): number => list.filter((row) => row.outcome === "achieved").length;
  const surfaces = input.scan?.surfaces ?? [];
  const labelById = new Map(surfaces.map((surface) => [surface.id, surface.label]));
  const labelOf = (row: DiscoverRow): string => labelById.get(row.surface_id) ?? (row.surface_label || row.surface_id || "—");
  const coverageRows = buildCoverage(surfaces, rows);
  const uncovered = coverageRows.filter((row) => row.tasks === 0).map((row) => row.surface_id);

  const lines = [
    `# ${input.appId ?? ""} 自主发现测试汇总`,
    "",
    `- 目标类型：${input.scan?.platform === "desktop" ? "桌面程序" : "Web 网站"}`,
    `- 入口：${input.scan?.entry_url ?? "—"}`,
    `- 登录：${input.scan?.auth.detail ?? "—"}`,
    `- 识别界面：${surfaces.length}，任务：${rows.length}（功能 ${functionalRows.length} / 导航冒烟 ${navigationRows.length}）`,
    `- 功能任务：${functionalRows.length} 条，achieved：${achievedIn(functionalRows)}`,
    `- 导航冒烟：${navigationRows.length} 条，achieved：${achievedIn(navigationRows)}（只验证界面可达，不计入功能达成）`,
    `- 未覆盖界面：${uncovered.length}`,
    ...(input.stateGraph
      ? [
          `- 状态 / 转移 / 路径：${input.stateGraph.coverage.states.covered}/${input.stateGraph.coverage.states.total} · ${input.stateGraph.coverage.transitions.covered}/${input.stateGraph.coverage.transitions.total} · ${input.stateGraph.coverage.paths.covered}/${input.stateGraph.coverage.paths.total}`,
          `- 状态缺口：${input.stateGraph.gaps.length}（详见 state-coverage.md）`,
        ]
      : []),
    "",
    "## 覆盖矩阵",
    "",
    "| 界面 | 路径 | 功能任务 | 功能通过 | 导航冒烟 | 冒烟通过 | 能力类型 |",
    "|---|---|---:|---:|---:|---:|---|",
    ...(coverageRows.length
      ? coverageRows.map((row) => `| ${row.label} | ${row.path} | ${row.functional_tasks} | ${row.functional_achieved} | ${row.navigation_tasks} | ${row.navigation_achieved} | ${row.kinds.join("/") || "—"} |`)
      : ["| （无扫描数据） | — | 0 | 0 | 0 | 0 | — |"]),
    "",
    ...(input.scan?.skipped.length
      ? [
          "## 未纳入的入口",
          "",
          ...input.scan.skipped.map((item) => `- ${item.label}：${item.reason}`),
          "",
        ]
      : []),
    "## 任务明细",
    "",
    "| # | 界面 | 类型 | 结果 | judge | 工具 | 错误 | 耗时(s) | 任务 |",
    "|---:|---|---|---|---|---:|---:|---:|---|",
    ...rows.map((row, index) => {
      const verdict = row.judge === null ? "—" : row.judge ? "pass" : "fail";
      const goal = row.goal.replace(/\|/g, "｜");
      return `| ${index + 1} | ${labelOf(row)} | ${row.kind || "—"} | ${row.outcome} | ${verdict} | ${row.tools} | ${row.errors} | ${(row.duration_ms / 1000).toFixed(1)} | ${goal.slice(0, 90)}${goal.length > 90 ? "…" : ""} |`;
    }),
    "",
  ];

  await mkdir(path.dirname(input.outFile), { recursive: true });
  await writeFile(input.outFile, `${lines.join("\n")}\n`, "utf8");

  const result: DiscoverReport = {
    rows,
    achieved,
    total: rows.length,
    functional: { total: functionalRows.length, achieved: achievedIn(functionalRows) },
    navigation: { total: navigationRows.length, achieved: achievedIn(navigationRows) },
    report_file: input.outFile,
    coverage: { surfaces: surfaces.length, covered: surfaces.length - uncovered.length, uncovered, rows: coverageRows },
  };

  if (input.treeFile) {
    const trees = await buildTrees(input.runsDir);
    if (trees.length) {
      const merged = mergeTrees(trees);
      const rendered = await renderMergedHtml(merged, input.treeFile, undefined, {
        title: `${input.appId ?? ""} 自主发现行为树`,
        meta: `${trees.length} runs · ${merged.nodes.length} nodes · ${merged.red_nodes} red`,
        goal: "自动识别出的功能任务：每个 run 是一条路径，共享前缀折叠。",
        orientation: "vertical",
      });
      result.tree_file = input.treeFile;
      result.red_nodes = rendered.redNodes;
    }
  }

  return result;
}
