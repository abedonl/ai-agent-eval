import { readFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { walkFiles } from "../../util/walk.ts";
import { EVAL_DIR, SKIP_DIRS, numberOrNull, relFromEval, relFromRoot } from "../paths.ts";

/**
 * Read model for experiment summaries: A/B variants (`eval/experiments/**`), harness ablations
 * (`eval/ab/**`) and compatibility matrices (`eval/matrix/**`) share one list shape.
 */

export type ExperimentKind = "variant" | "ablation" | "matrix";

export interface ExperimentSummary {
  id: string;
  /**
   * variant  = product A/B (src/experiment, `eval/experiments/**`): does B fail less than A?
   * ablation = motor/pacing ablation (src/ablation, `eval/ab/**`): is the defect an artifact of
   *            how the harness drives the UI? Different question, different summary shape.
   */
  kind: ExperimentKind;
  experiment_id: string;
  batch: string;
  tier: string;
  started_at: string;
  duration_ms: number;
  runs: number;
  arms: Array<{
    arm: string;
    n: number;
    /** Null for variant summaries: they report not-achieved directly. */
    achieved_rate: number | null;
    not_achieved_rate: number;
    duplicate_submit_rate: number;
    abandon_max_steps_rate: number;
  }>;
  decision: {
    label: string;
    point_estimate: number;
    ci: [number, number];
    favors_winner: boolean;
    winner: string;
    /** Ablation only: which metric the verdict was computed on. */
    metric: string | null;
  } | null;
  /** Null when the experiment type has no guardrail concept (ablation). */
  guardrails_pass: boolean | null;
  /** Test target the experiment belongs to; empty when an old summary has no app evidence. */
  app: string;
  source: string;
}

/** App is not always top-level: variant summaries keep it under config.variants.<arm>.app. */
function experimentApp(raw: Record<string, unknown>): string {
  if (typeof raw.app === "string" && raw.app) return raw.app;
  const scenario = (raw.scenario ?? {}) as Record<string, unknown>;
  if (typeof scenario.app === "string" && scenario.app) return scenario.app;
  const config = (raw.config ?? {}) as Record<string, unknown>;
  const variants = (config.variants ?? {}) as Record<string, Record<string, unknown>>;
  for (const arm of Object.values(variants)) {
    if (typeof arm.app === "string" && arm.app) return arm.app;
  }
  return "";
}

function isAblationSummary(raw: Record<string, unknown>): boolean {
  if ("pacing_window_ms" in raw) return true;
  const arms = (raw.arms ?? {}) as Record<string, Record<string, unknown>>;
  return Object.values(arms).some((arm) => "achieved_rate" in arm);
}

function isMatrixSummary(raw: Record<string, unknown>): boolean {
  // Only matrix summaries have a `cells` array of {browser, viewport}; experiments use `arms`.
  const cells = raw.cells;
  return Array.isArray(cells) && typeof raw.app_id === "string"
    && cells.every((cell) => typeof cell === "object" && cell !== null
      && typeof (cell as Record<string, unknown>).browser === "string"
      && typeof (cell as Record<string, unknown>).viewport === "string");
}

/** Map a compatibility-matrix summary onto the shared experiment list shape. */
export function summarizeMatrix(raw: Record<string, unknown>, file: string): ExperimentSummary {
  const cells = (raw.cells ?? []) as Array<Record<string, unknown>>;
  const spread = typeof raw.achieved_rate_spread === "number" ? raw.achieved_rate_spread : null;
  const divergent = Array.isArray(raw.divergent_cells) ? raw.divergent_cells.map(String) : [];
  return {
    id: relFromEval(path.dirname(file)),
    kind: "matrix",
    experiment_id: `${raw.app_id ?? "?"} / ${raw.scenario_id ?? "?"}`,
    batch: path.basename(path.dirname(file)),
    tier: "兼容性矩阵",
    started_at: typeof raw.started_at === "string" ? raw.started_at : "",
    duration_ms: numberOrNull(raw.duration_ms) ?? 0,
    runs: cells.reduce((sum, cell) => sum + (numberOrNull(cell.runs) ?? 0), 0),
    arms: cells.map((cell) => ({
      arm: `${cell.browser}@${cell.viewport}`,
      n: numberOrNull(cell.runs) ?? 0,
      achieved_rate: numberOrNull(cell.achieved_rate),
      not_achieved_rate: 1 - (numberOrNull(cell.achieved_rate) ?? 0),
      duplicate_submit_rate: 0,
      abandon_max_steps_rate: 0,
    })),
    decision: {
      label: spread === null ? "no_data" : divergent.length ? "divergent" : "consistent",
      point_estimate: spread ?? 0,
      ci: [0, 0],
      favors_winner: false,
      winner: divergent.join(", "),
      metric: "achieved_rate_spread",
    },
    guardrails_pass: null,
    app: typeof raw.app_id === "string" ? raw.app_id : "",
    source: file,
  };
}

export function summarizeExperiment(raw: Record<string, unknown>, file: string): ExperimentSummary {
  const decision = (raw.decision ?? {}) as Record<string, unknown>;
  const armEntries = Object.entries((raw.arms ?? {}) as Record<string, Record<string, unknown>>);
  const kind: ExperimentKind = isAblationSummary(raw) ? "ablation" : "variant";
  const rate = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    id: relFromEval(path.dirname(file)),
    kind,
    experiment_id: typeof raw.experiment_id === "string"
      ? raw.experiment_id
      : typeof raw.scenario_id === "string"
        ? `${raw.scenario_id} (消融)`
        : path.basename(path.dirname(file)),
    batch: path.basename(path.dirname(file)),
    tier: typeof raw.experiment_tier === "string" ? raw.experiment_tier : "",
    started_at: typeof raw.started_at === "string" ? raw.started_at : "",
    duration_ms: numberOrNull(raw.duration_ms) ?? 0,
    runs: Array.isArray(raw.runs) ? raw.runs.length : 0,
    arms: armEntries.map(([arm, value]) => {
      const achieved = rate(value.achieved_rate);
      const n = numberOrNull(value.n) ?? 0;
      // Ablation arms report duplicate_submits as a count; variant arms report a rate.
      const duplicates = rate(value.duplicate_submit_rate)
        ?? (n > 0 && numberOrNull(value.duplicate_submits) !== null ? numberOrNull(value.duplicate_submits)! / n : 0);
      return {
        arm,
        n,
        achieved_rate: achieved,
        // Ablation arms only report achieved_rate; derive the complement instead of showing 0%.
        not_achieved_rate: rate(value.not_achieved_rate) ?? (achieved === null ? 0 : 1 - achieved),
        duplicate_submit_rate: duplicates,
        abandon_max_steps_rate: rate(value.abandon_max_steps_rate) ?? 0,
      };
    }),
    decision: typeof decision.label === "string"
      ? {
          label: decision.label,
          point_estimate: numberOrNull(decision.point_estimate) ?? 0,
          ci: Array.isArray(decision.ci) ? [Number(decision.ci[0]) || 0, Number(decision.ci[1]) || 0] : [0, 0],
          favors_winner: decision.favors_winner === true,
          winner: typeof decision.winner === "string" ? decision.winner : "",
          metric: typeof decision.metric === "string" ? decision.metric : null,
        }
      : typeof decision.verdict === "string"
        ? (() => {
            // Current ablation summaries carry an explicit direction; older ones keyed counts
            // directly by arm ({metric, fast: 1, human: 0, verdict}) and cannot tell which arm
            // the hypothesis expected, so a signed difference would be misleading.
            const directed = typeof decision.expected_arm === "string" && typeof decision.control_arm === "string";
            const expected = numberOrNull(decision.expected) ?? 0;
            const control = numberOrNull(decision.control) ?? 0;
            return {
              label: decision.verdict as string,
              point_estimate: directed ? expected - control : 0,
              ci: [0, 0] as [number, number],
              favors_winner: directed && (decision.verdict === "clear" || decision.verdict === "tendency"),
              winner: directed ? (decision.expected_arm as string) : "",
              metric: typeof decision.metric === "string" ? decision.metric : null,
            };
          })()
        : null,
    guardrails_pass: kind === "variant" ? ((raw.guardrails ?? {}) as Record<string, unknown>).pass === true : null,
    app: experimentApp(raw),
    source: relFromRoot(path.dirname(file)),
  };
}

export interface ExperimentConfigInfo {
  id: string;
  /** Path relative to ROOT; passed back to the CLI via the job runner. */
  config_path: string;
  tier: string;
  hypothesis: string;
  direction: string;
  app_a: string;
  app_b: string;
  replicates: number;
  personas: number;
  scenarios: number;
}

/** Pre-registered experiment YAMLs available to start from the console. */
export async function listExperimentConfigs(): Promise<ExperimentConfigInfo[]> {
  const files = await walkFiles(path.join(EVAL_DIR, "experiments"), "experiment.yaml", {
    maxDepth: 3,
    skip: new Set(["runs", "node_modules", ".git"]),
  });
  const out: ExperimentConfigInfo[] = [];
  for (const file of files) {
    try {
      const raw = YAML.parse(await readFile(file, "utf8")) as Record<string, any>;
      if (raw?.variant_kind !== "app") continue;
      out.push({
        id: String(raw.id ?? path.basename(path.dirname(file))),
        config_path: relFromRoot(file),
        tier: String(raw.experiment_tier ?? ""),
        hypothesis: String(raw.hypothesis ?? ""),
        direction: String(raw.hypothesis_direction ?? ""),
        app_a: String(raw.variants?.A?.app ?? ""),
        app_b: String(raw.variants?.B?.app ?? ""),
        replicates: Number(raw.design?.replicates_per_cell ?? 0) || 0,
        personas: Array.isArray(raw.population?.personas) ? raw.population.personas.length : 0,
        scenarios: Array.isArray(raw.population?.scenarios) ? raw.population.scenarios.length : 0,
      });
    } catch {
      // A malformed draft config stays out of the picker rather than breaking the page.
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function listExperiments(): Promise<ExperimentSummary[]> {
  const files = [
    ...(await walkFiles(path.join(EVAL_DIR, "experiments"), "summary.json", { skip: SKIP_DIRS })),
    ...(await walkFiles(path.join(EVAL_DIR, "ab"), "summary.json", { skip: SKIP_DIRS })),
    ...(await walkFiles(path.join(EVAL_DIR, "matrix"), "summary.json", { skip: SKIP_DIRS })),
  ];
  const out: ExperimentSummary[] = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      out.push(isMatrixSummary(raw) ? summarizeMatrix(raw, file) : summarizeExperiment(raw, file));
    } catch {
      // ignore unreadable summaries
    }
  }
  return out.sort((a, b) => (b.started_at || b.id).localeCompare(a.started_at || a.id));
}

export async function getExperiment(id: string): Promise<Record<string, unknown> | null> {
  const file = path.resolve(EVAL_DIR, id, "summary.json");
  if (!file.startsWith(path.resolve(EVAL_DIR) + path.sep)) return null;
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
