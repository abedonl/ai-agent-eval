import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { runStateOf, type RunState } from "../../run/state.ts";
import { walkFiles } from "../../util/walk.ts";
import { EVAL_DIR, SKIP_DIRS, numberOrNull, redact } from "../paths.ts";
import { scenarioMeta } from "./scenario.ts";
import { loadStateCoverage, type StateCoverageReport } from "../../statecoverage/graph.ts";

/**
 * Read model for discovery scans (`eval/discover/<id>/`): the surfaces a scan found, the runs it
 * spawned, and how much of the surface map each task actually touched.
 */

export interface NormalizedSurface {
  id: string;
  label: string;
  path: string[];
  url: string;
  fields: string[];
  buttons: string[];
  text: string;
}

export interface DiscoveryRunRow {
  run_id: string;
  scenario_id: string;
  surface_id: string;
  kind: string;
  goal: string;
  /** Legacy field; `state` is what the page prints. */
  outcome: string;
  state: RunState;
  judge: boolean | null;
  duration_ms: number;
}

export interface DiscoveryCoverage {
  surface_id: string;
  label: string;
  path: string;
  tasks: number;
  achieved: number;
  /** Functional tasks vs. navigation smoke checks; never blended into one rate. */
  functional_tasks: number;
  functional_achieved: number;
  navigation_tasks: number;
  navigation_achieved: number;
  kinds: string[];
}

export interface DiscoverySummary {
  id: string;
  app: string;
  platform: string;
  entry: string;
  auth: string;
  started_at: string;
  surfaces: number;
  skipped: number;
  runs: number;
  achieved: number;
  functional: { total: number; achieved: number };
  navigation: { total: number; achieved: number };
  coverage: DiscoveryCoverage[];
  uncovered: number;
  tree: string | null;
  report: string | null;
  source: string;
}

export interface DiscoveryDetail extends DiscoverySummary {
  surface_rows: NormalizedSurface[];
  run_rows: DiscoveryRunRow[];
  skipped_rows: Array<{ label: string; reason: string }>;
  budget: Record<string, unknown> | null;
  state_graph: StateCoverageReport | null;
}

/** Old scans wrote `pages`; newer ones write `surfaces`. Both must render in the console. */
export function normalizeSurfaces(raw: Record<string, unknown>): NormalizedSurface[] {
  const surfaces = Array.isArray(raw.surfaces) ? raw.surfaces : [];
  const pages = Array.isArray(raw.pages) ? raw.pages : [];
  return [...surfaces, ...pages].map((entry) => {
    const item = entry as Record<string, unknown>;
    const fields = Array.isArray(item.fields)
      ? (item.fields as Array<Record<string, unknown>>).map((field) => String(field.label ?? "")).filter(Boolean)
      : [];
    return {
      id: String(item.id ?? ""),
      label: String(item.label ?? ""),
      path: Array.isArray(item.path) ? (item.path as string[]) : [],
      url: String(item.url ?? ""),
      fields,
      buttons: Array.isArray(item.buttons) ? (item.buttons as string[]).slice(0, 12) : [],
      text: String(item.text ?? "").slice(0, 400),
    };
  });
}

async function discoveryRows(dir: string): Promise<DiscoveryRunRow[]> {
  const meta = await scenarioMeta();
  const rows: DiscoveryRunRow[] = [];
  const runsRoot = path.join(dir, "runs");
  for (const file of await walkFiles(runsRoot, "run.json", { skip: SKIP_DIRS })) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      const scenarioId = String((raw.scenario as Record<string, unknown> | undefined)?.id ?? "");
      const known = meta.get(scenarioId);
      const judge = raw.judge as { achieved?: boolean } | null | undefined;
      const outcome = String(raw.outcome ?? "unknown");
      rows.push({
        run_id: String(raw.run_id ?? path.basename(path.dirname(file))),
        scenario_id: scenarioId,
        surface_id: known?.surface ?? "",
        kind: known?.kind ?? "",
        goal: known?.goal ?? "",
        outcome,
        state: runStateOf({
          outcome,
          product_verdict: typeof raw.product_verdict === "string" ? raw.product_verdict : null,
          harness_status: typeof raw.harness_status === "string" ? raw.harness_status : null,
          agent_claim: typeof raw.agent_claim === "string" ? raw.agent_claim : "",
          budget_exceeded: typeof raw.budget_exceeded === "string" ? raw.budget_exceeded : null,
        }),
        judge: judge && typeof judge.achieved === "boolean" ? judge.achieved : null,
        duration_ms: numberOrNull(raw.duration_ms) ?? 0,
      });
    } catch {
      // ignore
    }
  }
  return rows;
}

export function buildCoverage(surfaces: NormalizedSurface[], rows: DiscoveryRunRow[]): DiscoveryCoverage[] {
  return surfaces.map((surface) => {
    // Old scans tagged the surface label while new ones tag its id; accept both.
    const mine = rows.filter((row) => row.surface_id === surface.id || row.surface_id === surface.label);
    const functional = mine.filter((row) => row.kind !== "navigation");
    const navigation = mine.filter((row) => row.kind === "navigation");
    return {
      surface_id: surface.id,
      label: surface.label,
      path: surface.path.join(" > "),
      tasks: mine.length,
      achieved: mine.filter((row) => row.state === "achieved").length,
      functional_tasks: functional.length,
      functional_achieved: functional.filter((row) => row.state === "achieved").length,
      navigation_tasks: navigation.length,
      navigation_achieved: navigation.filter((row) => row.state === "achieved").length,
      kinds: [...new Set(mine.map((row) => row.kind).filter(Boolean))],
    };
  });
}

async function summarizeDiscovery(id: string): Promise<DiscoveryDetail | null> {
  const dir = path.join(EVAL_DIR, "discover", id);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(path.join(dir, "pages.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const surfaces = normalizeSurfaces(raw);
  const rows = await discoveryRows(dir);
  const coverage = buildCoverage(surfaces, rows);
  const functionalRows = rows.filter((row) => row.kind !== "navigation");
  const navigationRows = rows.filter((row) => row.kind === "navigation");
  const achievedIn = (list: DiscoveryRunRow[]): number => list.filter((row) => row.outcome === "achieved").length;
  const auth = (raw.auth ?? {}) as Record<string, unknown>;
  const budget = (raw.budget ?? null) as Record<string, unknown> | null;
  const treePath = path.join(dir, "tree.html");
  const reportPath = path.join(dir, "report.md");
  const hasTree = await stat(treePath).then((info) => info.isFile()).catch(() => false);
  const hasReport = await stat(reportPath).then((info) => info.isFile()).catch(() => false);
  const stateGraph = await loadStateCoverage(dir);
  return {
    id,
    app: String(raw.app ?? id),
    platform: String(raw.platform ?? (Array.isArray(raw.pages) ? "web" : "")),
    entry: redact(String(raw.entry_url ?? raw.login_url ?? "")),
    auth: redact(typeof auth.detail === "string" ? auth.detail : ""),
    started_at: String(raw.started_at ?? ""),
    surfaces: surfaces.length,
    skipped: Array.isArray(raw.skipped) ? (raw.skipped as unknown[]).length : 0,
    runs: rows.length,
    achieved: achievedIn(rows),
    functional: { total: functionalRows.length, achieved: achievedIn(functionalRows) },
    navigation: { total: navigationRows.length, achieved: achievedIn(navigationRows) },
    coverage,
    uncovered: coverage.filter((row) => row.tasks === 0).length,
    tree: hasTree ? `eval/discover/${id}/tree.html` : null,
    report: hasReport ? `eval/discover/${id}/report.md` : null,
    source: `eval/discover/${id}`,
    surface_rows: surfaces,
    run_rows: rows,
    skipped_rows: Array.isArray(raw.skipped)
      ? (raw.skipped as Array<Record<string, unknown>>).map((item) => ({ label: String(item.label ?? ""), reason: String(item.reason ?? "") }))
      : [],
    budget,
    state_graph: stateGraph,
  };
}

export async function listDiscoveries(): Promise<DiscoverySummary[]> {
  const out: DiscoverySummary[] = [];
  let entries;
  try {
    entries = await readdir(path.join(EVAL_DIR, "discover"), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const detail = await summarizeDiscovery(entry.name);
    if (detail) {
      const { surface_rows, run_rows, skipped_rows, budget, state_graph, ...summary } = detail;
      out.push(summary);
    }
  }
  return out.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export async function getDiscovery(id: string): Promise<DiscoveryDetail | null> {
  if (id.includes("..") || id.includes("/") || id.includes("\\")) return null;
  return summarizeDiscovery(id);
}
