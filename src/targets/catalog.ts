import {
  getStability,
  listDiscoveries,
  listExperiments,
  listFeedback,
  listScenarios,
  listTrees,
  loadRunIndex,
  type RunSummary,
  type TreeFile,
} from "../admin/data.ts";
import type { FeedbackGroup } from "../feedback/pool.ts";
import { defaultStorageStateFile, storageStatePath } from "../web/auth-state.ts";
import { stat } from "node:fs/promises";
import { listTargets, findTarget, type TargetRecord } from "./registry.ts";
import { isConsoleItself } from "./console.ts";

/**
 * Read-only roll-up: group every artifact the harness has written by the test target it
 * belongs to. Runs carry `app` explicitly; scenarios, discoveries, feedback, experiments
 * and trees are mapped back through their own app fields / naming conventions.
 */

export interface TargetStats {
  runs: number;
  achieved: number;
  /** Null when no runs exist yet. */
  pass_rate: number | null;
  last_run_at: string | null;
  scenarios: number;
  experiments: number;
  discoveries: number;
  feedback_groups: number;
  trees: number;
  quarantined: number;
  flaky_batches: number;
}

export interface TargetWithStats extends TargetRecord {
  stats: TargetStats;
}

export interface TargetCatalog {
  generated_at: string;
  targets: TargetWithStats[];
  /** App ids seen in run.json but missing from apps.yaml / apps.adhoc.yaml. */
  unregistered: string[];
}

export interface TargetDetail {
  target: TargetRecord;
  stats: TargetStats;
  recent_runs: RunSummary[];
  scenario_ids: string[];
  experiment_ids: string[];
  discovery_ids: string[];
  feedback_groups: FeedbackGroup[];
  trees: TreeFile[];
  stability: {
    batches: number;
    flaky_batches: number;
    quarantined: number;
    flake_rate: number | null;
    effective_pass_rate: number | null;
  };
}

function treeApp(name: string, group: string): string {
  const match = /^service-(.+)\.html$/.exec(name);
  if (match?.[1]) return match[1];
  const parts = group.split("/");
  if (parts[0] === "discover" && parts[1]) return parts[1];
  return "";
}

export async function getTargetCatalog(): Promise<TargetCatalog> {
  const [targets, index, scenarios, experiments, discoveries, feedback, trees, stability] = await Promise.all([
    listTargets(),
    loadRunIndex(),
    listScenarios(),
    listExperiments(),
    listDiscoveries(),
    listFeedback(),
    listTrees(),
    getStability(14),
  ]);
  const runs = index.runs;
  const visible = targets.filter((target) => !isConsoleItself(target));
  const configured = new Set(visible.map((target) => target.id));

  const byApp = new Map<string, RunSummary[]>();
  for (const run of runs) {
    const key = run.app || "(未标注)";
    const list = byApp.get(key) ?? [];
    list.push(run);
    byApp.set(key, list);
  }

  // A login window saves into eval/auth/<app>.json without editing the target yaml; the run
  // reuses that file automatically, so the console must show the same truth as the runner.
  const captured = await Promise.all(
    visible.map(async (target) => {
      if (target.auth_configured || target.platform !== "web") return false;
      try {
        await stat(storageStatePath(defaultStorageStateFile(target.id)));
        return true;
      } catch {
        return false;
      }
    }),
  );

  const result: TargetWithStats[] = visible.map((target, index) => {
    const own = byApp.get(target.id) ?? [];
    const achieved = own.filter((run) => run.state === "achieved").length;
    const scenariosOwn = scenarios.filter((scenario) => scenario.app === target.id);
    const experimentsOwn = experiments.filter((experiment) => experiment.app === target.id);
    const discoveriesOwn = discoveries.filter((discovery) => discovery.app === target.id);
    const feedbackOwn = feedback.groups.filter((group) => group.apps.includes(target.id));
    const treesOwn = trees.filter((tree) => treeApp(tree.name, tree.group) === target.id);
    const flakeOwn = stability.by_app.find((row) => row.app === target.id);
    return {
      ...target,
      auth_configured: target.auth_configured || Boolean(captured[index]),
      stats: {
        runs: own.length,
        achieved,
        pass_rate: own.length ? achieved / own.length : null,
        last_run_at: own[0]?.started_at ?? null,
        scenarios: scenariosOwn.length,
        experiments: experimentsOwn.length,
        discoveries: discoveriesOwn.length,
        feedback_groups: feedbackOwn.length,
        trees: treesOwn.length,
        quarantined: flakeOwn?.quarantined ? 1 : 0,
        flaky_batches: flakeOwn?.flaky_batches ?? 0,
      },
    };
  });

  const unregistered = [...new Set(runs.map((run) => run.app).filter((app) => app && !configured.has(app)))].sort();
  return { generated_at: new Date().toISOString(), targets: result, unregistered };
}

export async function getTargetDetail(id: string): Promise<TargetDetail | null> {
  const [catalog, index, scenarios, experiments, discoveries, feedback, trees, stability] = await Promise.all([
    getTargetCatalog(),
    loadRunIndex(),
    listScenarios(),
    listExperiments(),
    listDiscoveries(),
    listFeedback(),
    listTrees(),
    getStability(14),
  ]);
  const found = await findTarget(id);
  const stats = catalog.targets.find((entry) => entry.id === id)?.stats;
  if (!found || !stats) return null;
  // Mirror the catalog: a captured default session counts as configured even without yaml.
  const target = {
    ...found,
    auth_configured: found.auth_configured || Boolean(catalog.targets.find((entry) => entry.id === id)?.auth_configured),
  };

  const ownRuns = index.runs.filter((run) => run.app === id);
  const scenarioIds = scenarios.filter((scenario) => scenario.app === id).map((scenario) => scenario.id);
  const flakeOwn = stability.by_app.find((row) => row.app === id);
  const decided = (flakeOwn?.stable_pass_batches ?? 0) + (flakeOwn?.stable_fail_batches ?? 0);

  return {
    target,
    stats,
    recent_runs: ownRuns.slice(0, 20),
    scenario_ids: scenarioIds,
    experiment_ids: experiments.filter((experiment) => experiment.app === id).map((experiment) => experiment.id),
    discovery_ids: discoveries.filter((discovery) => discovery.app === id).map((discovery) => discovery.id),
    feedback_groups: feedback.groups.filter((group) => group.apps.includes(id)),
    trees: trees.filter((tree) => treeApp(tree.name, tree.group) === id),
    stability: {
      batches: flakeOwn?.batches ?? 0,
      flaky_batches: flakeOwn?.flaky_batches ?? 0,
      quarantined: flakeOwn?.quarantined ? 1 : 0,
      flake_rate: flakeOwn?.judged ? flakeOwn.flake_rate : null,
      effective_pass_rate: decided ? (flakeOwn?.effective_pass_rate ?? null) : null,
    },
  };
}
