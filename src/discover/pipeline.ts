import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { ROOT } from "../config/load.ts";
import { runExplore } from "../run/explore.ts";
import { launchApp } from "./desktop.ts";
import { buildScenarios, planTasks, writeScenarios } from "./plan.ts";
import { writeDiscoverReport } from "./report.ts";
import { scanTarget, type DiscoverTarget } from "./target.ts";
import type { CapabilityTask, DiscoveryReport, Surface } from "./types.ts";
import { buildStateCoverage, writeStateCoverage, type StateCoverageReport, type StateRun } from "../statecoverage/graph.ts";
import {
  buildCoverageSnapshot,
  buildCoverageTree,
  completeCoverageTree,
  coverageFile,
  finishCoverageTask,
  noteCoverageBacktrack,
  pickBacktrackScenario,
  saveCoverageTree,
  startCoverageTask,
  writeCoverageSnapshot,
} from "../tree/coverage.ts";

/**
 * One autonomous pass over an arbitrary target:
 * scan surfaces -> plan capability tasks -> (optionally) execute them -> coverage report + tree.
 * Every step is target-agnostic; a new app needs a URL or an executable, not a new scanner.
 */

export interface DiscoveryOptions {
  target: DiscoverTarget;
  outDir?: string;
  plan?: boolean;
  run?: boolean;
  seed?: number;
  persona?: string;
  maxSurfaces?: number;
  budgetMs?: number;
  changeTimeoutMs?: number;
  /** Reuse a previous pages.json instead of scanning again. */
  fromFile?: string;
  /** Cap executed scenarios (smoke runs); planning still covers every surface. */
  limit?: number;
  /** Goal from the full-suite scenario; steers task planning without changing target identity. */
  goal?: string;
  /** Existing coverage node to re-run in place; all other tasks stay pending. */
  retestNodeId?: string;
  /** Sibling branches planned per surface; widens the coverage tree. */
  taskWidth?: number;
  /** Hard cap on planned tasks / tree leaves. */
  maxTasks?: number;
  /** How many sibling branches to try after failures; 0 disables backtracking. */
  maxBacktracks?: number;
  /** Emit a state/transition graph with gaps and safe state-transition tasks. Default true. */
  stateCoverage?: boolean;
}

export interface DiscoveryResult {
  app: string;
  platform: "web" | "desktop";
  surfaces: number;
  tasks: CapabilityTask[];
  scenarios: string[];
  runs: Array<{ scenario_id: string; outcome: string }>;
  achieved: number;
  /** Functional task verdicts, separate from navigation smoke checks. */
  functional: { total: number; achieved: number };
  navigation: { total: number; achieved: number };
  report: string;
  tree?: string;
  coverage: { surfaces: number; covered: number; uncovered: string[] };
  skipped: number;
  state_graph?: string;
  state_coverage?: {
    states: StateCoverageReport["coverage"]["states"];
    transitions: StateCoverageReport["coverage"]["transitions"];
    paths: StateCoverageReport["coverage"]["paths"];
    gaps: number;
  };
}

function renderPagesMarkdown(report: DiscoveryReport): string {
  return [
    `# ${report.app} 功能扫描`,
    "",
    `- 类型：${report.platform === "web" ? "Web 网站" : "Windows 桌面程序"}`,
    `- 入口：${report.entry_url}`,
    `- 登录：${report.auth.detail}`,
    `- 界面：${report.surfaces.length}，跳过：${report.skipped.length}`,
    `- 扫描耗时：${(report.budget.elapsed_ms / 1000).toFixed(1)}s${report.budget.exhausted ? "（达到预算上限）" : ""}`,
    "",
    ...report.surfaces.map((surface, index) => [
      `## ${index + 1}. ${surface.label}`,
      `- 路径：${surface.path.join(" > ") || "入口"}`,
      `- 地址：${surface.url || "（桌面窗口）"}`,
      `- 字段：${surface.fields.map((field) => field.label || "(未命名)").join("、") || "无"}`,
      `- 按钮：${surface.buttons.slice(0, 12).join("、") || "无"}`,
      `- 文本：${surface.text.slice(0, 400)}`,
    ].join("\n")),
    ...(report.skipped.length
      ? ["", "## 未纳入的入口", "", ...report.skipped.map((item) => `- ${item.label}：${item.reason}`)]
      : []),
  ].join("\n");
}

async function loadScan(file: string): Promise<DiscoveryReport> {
  return JSON.parse(await readFile(file, "utf8")) as DiscoveryReport;
}

export async function runDiscovery(options: DiscoveryOptions): Promise<DiscoveryResult> {
  const outDir = options.outDir ?? path.join(ROOT, "eval", "discover", options.target.app.id);
  const pagesFile = path.join(outDir, "pages.json");
  const reportFile = path.join(outDir, "report.md");
  const treeFile = path.join(outDir, "tree.html");
  const runsDir = path.join(outDir, "runs");
  await mkdir(outDir, { recursive: true });

  // A desktop run needs the window open across scan + execution; discovery alone launches and quits.
  let launched: ChildProcess | undefined;
  let stopSignals: (() => void) | undefined;
  const desktopWithRun = options.target.platform === "desktop" && options.run === true;
  if (desktopWithRun) {
    launched = launchApp(options.target.app.executable!, options.target.app.app_env ?? {});
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  try {
    const scan = options.fromFile
      ? await loadScan(path.resolve(process.cwd(), options.fromFile))
      : await scanTarget(options.target, {
          maxSurfaces: options.maxSurfaces,
          budgetMs: options.budgetMs,
          changeTimeoutMs: options.changeTimeoutMs,
          launch: desktopWithRun ? false : true,
        });
    await writeFile(pagesFile, `${JSON.stringify(scan, null, 2)}\n`, "utf8");
    await writeFile(path.join(outDir, "pages.md"), `${renderPagesMarkdown(scan)}\n`, "utf8");

    // State graph is computed before planning so safe state-transition tasks enter the same
    // coverage tree as model-suggested tasks. Destructive flows stay as manual gaps.
    const stateEnabled = options.stateCoverage !== false;
    const initialState = stateEnabled
      ? buildStateCoverage({ report: scan, maxSuggestedTasks: 8 })
      : null;
    if (initialState) await writeStateCoverage(outDir, initialState);

    const planned = options.plan === false ? [] : await planTasks(scan, options.goal, {
      perSurface: options.taskWidth,
      maxTasks: options.maxTasks,
      extraTasks: initialState?.suggested_tasks,
    });
    const tasks = options.limit ? planned.slice(0, Math.max(1, options.limit)) : planned;
    const scenarios = tasks.length
      ? buildScenarios({
          appId: options.target.app.id,
          platform: options.target.platform,
          actionMode: options.target.app.action_mode,
          tasks,
          seed: options.seed,
          persona: options.persona,
        })
      : [];
    const scenarioFiles = scenarios.length ? await writeScenarios(scenarios) : [];

    // Functional coverage tree, written incrementally so the console can show live progress.
    // A retest reuses the existing tree and only re-runs the selected node.
    const treePath = coverageFile(outDir);
    const prior = options.retestNodeId ? await (await import("../tree/coverage.ts")).loadCoverageTree(treePath) : null;
    if (prior) {
      // A pass killed mid-task leaves a node "running"; a retest starts from recorded evidence,
      // so close those nodes instead of showing progress forever.
      for (const node of prior.nodes) {
        if (node.status === "running" && node.scenario_id) {
          finishCoverageTask(prior, node.scenario_id, { outcome: "error", error: "上次运行被中断，未完成" });
        }
      }
    }
    const tree = prior ?? buildCoverageTree({
      app: options.target.app.id,
      platform: options.target.platform,
      goal: options.goal,
      scan,
      tasks,
      scenarios,
    });
    await saveCoverageTree(treePath, tree);
    // Ctrl+C / kill during a long pass must not leave coverage.json stuck at "running": close
    // the active task and the tree before exiting (the console polls this file live).
    const onInterrupt = (signal: string) => {
      for (const node of tree.nodes) {
        if (node.status === "running" && node.scenario_id) {
          finishCoverageTask(tree, node.scenario_id, { outcome: "error", error: `运行被中断（${signal}），未完成` });
        }
      }
      completeCoverageTree(tree);
      void saveCoverageTree(treePath, tree).finally(() => process.exit(130));
    };
    const onSigint = () => onInterrupt("SIGINT");
    const onSigterm = () => onInterrupt("SIGTERM");
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    stopSignals = () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };

    const runs: Array<{ scenario_id: string; outcome: string }> = [];
    if (options.run && scenarios.length) {
      await mkdir(runsDir, { recursive: true });
      const indexById = new Map(scenarios.map((scenario, index) => [scenario.id, index]));
      const queue = scenarios.map((scenario) => scenario.id);
      const executed = new Set<string>();
      const maxBacktracks = Math.min(8, Math.max(0, Math.floor(options.maxBacktracks ?? 2)));
      let backtracks = 0;
      while (queue.length) {
        const scenarioId = queue.shift()!;
        if (executed.has(scenarioId)) continue;
        // In a retest pass everything except the selected node is skipped.
        if (options.retestNodeId) {
          const targetNode = tree.nodes.find((node) => node.id === options.retestNodeId);
          if (!targetNode || targetNode.scenario_id !== scenarioId) continue;
        }
        const scenario = scenarios.find((item) => item.id === scenarioId);
        if (!scenario) continue;
        executed.add(scenarioId);
        const index = indexById.get(scenarioId) ?? 0;
        const runOutDir = path.join(runsDir, `${String(index + 1).padStart(2, "0")}-${scenario.id}`);
        // A retry starts from a clean app entry, i.e. back at the parent surface before
        // choosing the next sibling branch. The edge is recorded for the coverage tree.
        const backtrackedFrom = tree.nodes.find((node) => node.scenario_id === scenarioId)?.backtracked_from;
        startCoverageTask(tree, scenario.id);
        await saveCoverageTree(treePath, tree);
        let outcome = "error";
        try {
          const result = await runExplore({
            scenarioId: scenario.id,
            appId: options.target.app.id,
            seed: options.seed,
            outDir: runOutDir,
            // Discover tasks are smoke-level: a 40-step persona budget let one loading page burn
            // 10+ minutes. Cap steps/time here; explicit runs keep the persona's own limits.
            maxSteps: 10,
            maxMinutes: 6,
          });
          outcome = result.outcome;
          // Final page state lives in run.json, not in RunResult; read it for the snapshot.
          const runJson = JSON.parse(await readFile(result.run_file, "utf8")) as {
            web?: { final_url?: string | null; final_title?: string | null; final_text?: string | null; console_errors?: string[] };
          };
          const snapshot = buildCoverageSnapshot({
            scenarioId: scenario.id,
            app: options.target.app.id,
            outcome: result.outcome,
            backtrackedFrom,
            page: runJson.web ? {
              url: runJson.web.final_url ?? "",
              title: runJson.web.final_title ?? "",
              // Real final page text (recorded in run.json), not the agent's self-report: the
              // snapshot is evidence about the page and must not paraphrase it.
              text: runJson.web.final_text ?? "",
              alerts: [],
              console_errors: runJson.web.console_errors ?? [],
            } : undefined,
            expect: result.expect.map((item) => ({ type: item.type ?? "", ok: item.ok === true, detail: item.detail ?? "" })),
            judge: result.judge ? { achieved: result.judge.achieved, reasons: result.judge.reasons ?? [] } : null,
            agentFinalText: result.agent_final_text,
            durationMs: result.duration_ms,
            tools: result.tools_called,
            error: result.error,
          });
          const snapshotRel = path.relative(path.join(ROOT, "eval"), path.join(runOutDir, "snapshot.json")).replace(/\\/g, "/");
          await writeCoverageSnapshot(path.join(runOutDir, "snapshot.json"), snapshot);
          finishCoverageTask(tree, scenario.id, {
            outcome: result.outcome,
            run_id: result.run_id,
            run_dir: path.relative(path.join(ROOT, "eval"), runOutDir).replace(/\\/g, "/"),
            snapshot: snapshotRel,
            duration_ms: result.duration_ms,
            tools: result.tools_called,
            error: result.error,
          });
          if (options.retestNodeId) tree.nodes.find((node) => node.id === options.retestNodeId)!.retests += 1;
          await saveCoverageTree(treePath, tree);
          runs.push({ scenario_id: scenario.id, outcome: result.outcome });
        } catch (error) {
          const message = error instanceof Error ? error.message.slice(0, 120) : String(error);
          outcome = `error: ${message}`;
          finishCoverageTask(tree, scenario.id, { outcome, error: message });
          await saveCoverageTree(treePath, tree);
          runs.push({ scenario_id: scenario.id, outcome });
        }
        if (!options.retestNodeId && outcome !== "achieved" && backtracks < maxBacktracks) {
          const retry = pickBacktrackScenario(scenarios, executed, scenarioId);
          if (retry) {
            noteCoverageBacktrack(tree, scenarioId, retry.id);
            await saveCoverageTree(treePath, tree);
            queue.unshift(retry.id);
            backtracks += 1;
          }
        }
      }
    }

    if (options.run) completeCoverageTree(tree);
    await saveCoverageTree(treePath, tree);

    let finalState: StateCoverageReport | null = null;
    if (stateEnabled) {
      const scenarioById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
      const stateRuns: StateRun[] = runs.map((run) => {
        const scenario = scenarioById.get(run.scenario_id);
        return {
          scenario_id: run.scenario_id,
          surface_id: scenario?.tags?.[2] ?? "",
          kind: scenario?.tags?.[1] ?? "",
          goal: scenario?.goal ?? "",
          outcome: run.outcome,
        };
      });
      finalState = buildStateCoverage({
        report: scan,
        tasks,
        runs: stateRuns,
        maxSuggestedTasks: 8,
      });
      await writeStateCoverage(outDir, finalState);
    }

    const summary = await writeDiscoverReport({
      runsDir,
      outFile: reportFile,
      treeFile: options.run ? treeFile : undefined,
      appId: options.target.app.id,
      scan,
      stateGraph: finalState ?? undefined,
    });

    return {
      app: options.target.app.id,
      platform: options.target.platform,
      surfaces: scan.surfaces.length,
      tasks,
      scenarios: scenarioFiles,
      runs,
      achieved: summary.achieved,
      functional: summary.functional,
      navigation: summary.navigation,
      report: reportFile,
      tree: summary.tree_file,
      coverage: {
        surfaces: summary.coverage?.surfaces ?? scan.surfaces.length,
        covered: summary.coverage?.covered ?? 0,
        uncovered: summary.coverage?.uncovered ?? scan.surfaces.map((surface: Surface) => surface.id),
      },
      skipped: scan.skipped.length,
      ...(finalState ? {
        state_graph: path.join(outDir, "state-graph.json"),
        state_coverage: {
          states: finalState.coverage.states,
          transitions: finalState.coverage.transitions,
          paths: finalState.coverage.paths,
          gaps: finalState.gaps.length,
        },
      } : {}),
    };
  } finally {
    stopSignals?.();
    if (launched) launched.kill();
  }
}
