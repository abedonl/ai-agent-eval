import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { loadAppConfig, ROOT } from "../config/load.ts";
import { walkFiles } from "../util/walk.ts";
import { buildTree, mergeTrees, renderServiceHtml, type RunTree } from "./tree.ts";

/**
 * Service-level behaviour trees.
 *
 * A run tree answers "what did this one attempt do". A service tree answers "what does this
 * tested system look like", by merging every run of every scenario the service has. One file
 * per service, rebuilt on demand, so every tested service always has a tree to open.
 */

export const EVAL_ROOT = path.join(ROOT, "eval");
export const TREES_DIR = path.join(EVAL_ROOT, "trees");
const SKIP_DIRS = new Set(["node_modules", ".git", "config", "baselines", "fixtures", "personas", "probe-ui", "canary", "gate-smoke"]);

export interface ServiceRunRef {
  dir: string;
  app: string;
  platform: string;
  scenario_id: string;
  run_id: string;
  outcome: string;
  started_at: string;
}

export interface ServiceInfo {
  app: string;
  platform: string;
  runs: number;
  scenarios: string[];
  achieved: number;
  /** Relative to the project root, or null when no tree exists yet. */
  tree: string | null;
  tree_bytes: number | null;
  tree_mtime: string | null;
  red_nodes: number | null;
  /** True when a run is newer than the tree, i.e. the picture is behind the data. */
  stale: boolean;
}

function appOf(raw: Record<string, unknown>): string {
  const scenario = (raw.scenario ?? {}) as Record<string, unknown>;
  return typeof raw.app === "string" && raw.app ? raw.app : typeof scenario.app === "string" ? scenario.app : "";
}

export async function listServiceRuns(): Promise<ServiceRunRef[]> {
  const files = await walkFiles(EVAL_ROOT, "run.json", { skip: SKIP_DIRS });
  const runs: ServiceRunRef[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      const app = appOf(raw);
      if (!app) continue;
      const scenario = (raw.scenario ?? {}) as Record<string, unknown>;
      runs.push({
        dir: path.dirname(file),
        app,
        platform: typeof raw.platform === "string" ? raw.platform : "",
        scenario_id: typeof scenario.id === "string" ? scenario.id : "",
        run_id: typeof raw.run_id === "string" ? raw.run_id : path.basename(path.dirname(file)),
        outcome: typeof raw.outcome === "string" ? raw.outcome : "unknown",
        started_at: typeof raw.started_at === "string" ? raw.started_at : "",
      });
    } catch {
      // A half-written run.json belongs to a job that is still going.
    }
  }
  return runs;
}

export function treeFileOf(app: string): string {
  return path.join(TREES_DIR, `service-${app}.html`);
}

/** `red_nodes` is embedded in the rendered header; reading it back avoids rebuilding on list. */
function readTreeMeta(html: string): { red: number | null } {
  const match = /(\d+) 红 · 生成于/.exec(html);
  return { red: match ? Number(match[1]) : null };
}

/** A few older runs recorded no platform; the app config still knows what it is. */
async function platformOf(app: string, runs: ServiceRunRef[]): Promise<string> {
  const recorded = runs.find((run) => run.platform)?.platform;
  if (recorded) return recorded;
  const config = await loadAppConfig(app).catch(() => null);
  // App configs call the desktop runner "winforms"; the run records call it "desktop".
  return config ? (config.kind === "winforms" ? "desktop" : config.kind) : "";
}

export async function listServices(): Promise<ServiceInfo[]> {
  const runs = await listServiceRuns();
  const byApp = new Map<string, ServiceRunRef[]>();
  for (const run of runs) {
    const list = byApp.get(run.app) ?? [];
    list.push(run);
    byApp.set(run.app, list);
  }
  const out: ServiceInfo[] = [];
  for (const [app, own] of byApp) {
    const file = treeFileOf(app);
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    const info = await stat(file).catch(() => null);
    let red: number | null = null;
    if (info?.isFile()) {
      const html = await readFile(file, "utf8").catch(() => "");
      red = readTreeMeta(html).red;
    }
    const newestRun = own.reduce((latest, run) => (run.started_at > latest ? run.started_at : latest), "");
    out.push({
      app,
      platform: await platformOf(app, own),
      runs: own.length,
      scenarios: [...new Set(own.map((run) => run.scenario_id).filter(Boolean))],
      achieved: own.filter((run) => run.outcome === "achieved").length,
      tree: info?.isFile() ? rel : null,
      tree_bytes: info?.isFile() ? info.size : null,
      tree_mtime: info?.isFile() ? info.mtime.toISOString() : null,
      red_nodes: red,
      stale: Boolean(info?.isFile() && newestRun && info.mtime.toISOString() < newestRun),
    });
  }
  return out.sort((a, b) => b.runs - a.runs || a.app.localeCompare(b.app));
}

/** The tree is opened locally, so its stamp must read in the same clock as the console. */
function localStamp(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().replace("T", " ").slice(0, 19);
}

export interface BuildServiceResult {
  app: string;
  platform: string;
  out: string;
  runs: number;
  scenarios: number;
  nodes: number;
  red_nodes: number;
  /** Run directories whose trace could not be turned into a tree. */
  skipped: string[];
}

export async function buildServiceTree(app: string, outFile = treeFileOf(app)): Promise<BuildServiceResult> {
  const refs = (await listServiceRuns()).filter((run) => run.app === app);
  if (!refs.length) throw Object.assign(new Error(`没有 ${app} 的运行记录`), { status: 404 });
  const byScenario = new Map<string, RunTree[]>();
  const allTrees: RunTree[] = [];
  const skipped: string[] = [];
  for (const ref of refs) {
    try {
      const tree = await buildTree(ref.dir);
      const key = tree.scenario_id || ref.scenario_id || "unknown";
      const list = byScenario.get(key) ?? [];
      list.push(tree);
      byScenario.set(key, list);
      allTrees.push(tree);
    } catch {
      skipped.push(path.relative(ROOT, ref.dir).replace(/\\/g, "/"));
    }
  }
  const sections = [...byScenario.entries()].map(([scenarioId, trees]) => {
    const merged = mergeTrees(trees);
    return { scenario_id: scenarioId, goal: merged.goal, merged };
  });
  // One tree over every scenario: the root then fans out into the paths the service
  // actually took, instead of one flat chain per scenario.
  const overview = allTrees.length
    ? {
        scenario_id: "全部场景合并",
        goal: `该服务 ${allTrees.length} 次运行、${byScenario.size} 个场景的行为空间：根节点散发出每条真实走过的路径`,
        merged: mergeTrees(allTrees),
      }
    : undefined;
  const platform = await platformOf(app, refs);
  const rendered = await renderServiceHtml(
    {
      app,
      platform,
      runs: refs.length,
      sections,
      ...(overview ? { overview } : {}),
      generated_at: localStamp(new Date()),
    },
    outFile,
  );
  return {
    app,
    platform,
    out: path.relative(ROOT, outFile).replace(/\\/g, "/"),
    runs: refs.length,
    scenarios: sections.length,
    nodes: rendered.nodes,
    red_nodes: rendered.redNodes,
    skipped,
  };
}
