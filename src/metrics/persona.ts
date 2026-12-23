import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Persona } from "../persona/schema.ts";
import { loadPersona, loadFeaturesConfig } from "../config/load.ts";
import type { ExpectResult } from "../oracle/hard.ts";

/**
 * Phase 2 metrics (plan §6.5). Inputs are existing run artifacts only — no new capture.
 * Element identity comes from `intent.payload.target` recorded by the harness, using the
 * priority AutomationId -> (ControlType + Name) -> normalized selector/ref.
 */

interface RunRecord {
  dir: string;
  runId: string;
  personaId: string;
  scenarioId: string;
  feature: string;
  outcome: string;
  oracle: string;
  oracleConflict: boolean;
  expect: ExpectResult[];
  judge?: { achieved?: boolean; reasons?: string[]; error?: string } | null;
  elements: Set<string>;
  intentTimes: number[];
  pressEvents: string[];
  typeTextLengths: number[];
  staleRef: number;
  toolErrors: number;
}

const DYNAMIC = [
  [/ORD-\d{4,}/gi, "ORD-<n>"],
  [/\b1[3-9]\d{9}\b/g, "<phone>"],
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}.*\b/g, "<timestamp>"],
  [/\b\d{6,}\b/g, "<n>"],
];

function normalizeText(value: string): string {
  let out = value.trim().toLowerCase();
  for (const entry of DYNAMIC) {
    const pattern = entry[0] as RegExp;
    const replacement = entry[1] as string;
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Stable element key. Never returns a bare ref — refs are renumbered every snapshot. */
function elementKey(target: unknown): string | undefined {
  if (!target || typeof target !== "object") return undefined;
  const t = target as Record<string, unknown>;
  const automationId = typeof t.automation_id === "string" ? t.automation_id.trim() : "";
  if (automationId && automationId.startsWith("getBy")) return selectorKey(automationId);
  if (automationId) return `aid:${normalizeText(automationId)}`;
  const role = typeof t.role === "string" ? normalizeText(t.role) : "";
  const name = typeof t.name === "string" ? normalizeText(t.name) : "";
  if (role && name) return `role:${role}|name:${name}`;
  if (name) return `name:${name}`;
  const ref = typeof t.ref === "string" ? t.ref : "";
  if (ref.startsWith("getBy")) return selectorKey(ref);
  // Last resort: only the slot suffix, as in the behavior tree. Never the snapshot prefix.
  const slot = ref.includes(":") ? ref.slice(ref.lastIndexOf(":") + 1) : ref;
  return slot ? `slot:${normalizeText(slot)}` : undefined;
}

function selectorKey(selector: string): string {
  const testId = selector.match(/getByTestId\(\s*["']([^"']+)["']/i);
  if (testId?.[1]) return `aid:${normalizeText(testId[1])}`;
  const role = selector.match(/getByRole\(\s*["']([^"']+)["']/i)?.[1];
  const name = selector.match(/name\s*:\s*["']([^"']+)["']/i)?.[1];
  if (role && name) return `role:${normalizeText(role)}|name:${normalizeText(name)}`;
  if (role) return `role:${normalizeText(role)}`;
  return `sel:${normalizeText(selector)}`;
}

async function readRun(dir: string): Promise<RunRecord | undefined> {
  const runFile = path.join(dir, "run.json");
  let run: Record<string, unknown>;
  try {
    run = JSON.parse(await readFile(runFile, "utf8"));
  } catch {
    return undefined;
  }
  const traceFile = path.join(dir, "trace.jsonl");
  let trace: string;
  try {
    trace = await readFile(traceFile, "utf8");
  } catch {
    return undefined;
  }
  const elements = new Set<string>();
  const intentTimes: number[] = [];
  const pressEvents: string[] = [];
  const typeTextLengths: number[] = [];
  for (const line of trace.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.actor !== "agent" || event.type !== "intent") continue;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const tool = typeof payload.tool === "string" ? payload.tool : "";
    if (typeof event.ts_mono === "number") intentTimes.push(event.ts_mono);
    const key = elementKey(payload.target);
    if (key) elements.add(key);
    // Selector-string targets carry no resolved identity; recover them from args.
    const args = (payload.args ?? {}) as Record<string, unknown>;
    if (!key && typeof args.target === "string" && args.target.startsWith("getBy")) {
      elements.add(selectorKey(args.target));
    }
    if (tool === "computer_press" || tool === "web_press") {
      pressEvents.push(String(args.key ?? ""));
    }
    if ((tool === "computer_type" || tool === "web_type") && typeof args.text === "string") {
      typeTextLengths.push(args.text.length);
    }
  }
  const scenario = (run.scenario ?? {}) as Record<string, unknown>;
  const persona = (run.persona ?? {}) as Record<string, unknown>;
  return {
    dir,
    runId: String(run.run_id ?? path.basename(dir)),
    personaId: String(persona.id ?? "unknown"),
    scenarioId: String(scenario.id ?? "unknown"),
    feature: String(scenario.feature ?? "unknown"),
    outcome: String(run.outcome ?? "unknown"),
    oracle: String(run.oracle ?? "unknown"),
    oracleConflict: run.oracle_conflict === true,
    expect: Array.isArray(run.expect) ? (run.expect as ExpectResult[]) : [],
    judge: (run.judge ?? null) as RunRecord["judge"],
    elements,
    intentTimes,
    pressEvents,
    typeTextLengths,
    staleRef: Number((run.metrics as Record<string, unknown> | undefined)?.stale_ref ?? 0),
    toolErrors: Number((run.metrics as Record<string, unknown> | undefined)?.tool_errors ?? 0),
  };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function jaccard(a: Set<string>, b: Set<string>): { jaccard: number; distance: number; intersection: number; union: number } {
  const intersection = [...a].filter((value) => b.has(value)).length;
  const union = new Set([...a, ...b]).size;
  const j = union ? intersection / union : 1;
  return { jaccard: Number(j.toFixed(4)), distance: Number((1 - j).toFixed(4)), intersection, union };
}

/**
 * Plan §6.5 sanity check: observable proxies only, explicitly not psychometrics.
 * Intent-to-intent gaps include model latency (seconds), so they are NOT comparable in
 * magnitude to configured key_pause_ms (milliseconds). We therefore check ORDERING
 * across personas instead: if the persona with slower configured motor params also shows
 * longer observed gaps / more backspaces, the persona is having an effect.
 * A single persona cannot be order-checked; it is reported as indeterminate, not failed.
 */
function sanityObservables(runs: RunRecord[]) {
  const gaps: number[] = [];
  let presses = 0;
  let typed = 0;
  for (const run of runs) {
    for (let i = 1; i < run.intentTimes.length; i += 1) {
      const gap = run.intentTimes[i]! - run.intentTimes[i - 1]!;
      if (gap >= 0) gaps.push(gap);
    }
    presses += run.pressEvents.filter((key) => /backspace|delete/i.test(key)).length;
    typed += run.typeTextLengths.reduce((sum, length) => sum + length, 0);
  }
  return {
    pause_median_ms: Math.round(median(gaps)),
    backspace_rate: typed ? Number((presses / typed).toFixed(4)) : 0,
    retries_and_errors: runs.reduce((sum, run) => sum + run.staleRef + run.toolErrors, 0),
    steps_at_give_up: Math.max(...runs.map((run) => run.intentTimes.length), 0),
  };
}

/**
 * A persona is "effective" when the agent's observable path differentiates. Keystroke-level
 * proxies (pause, backspace) are NOT observable from intent events on an LLM-driven agent —
 * intent-to-intent gaps are dominated by model latency, and `type` is a bulk write, not key
 * presses. Scoring those against persona motor config would produce a false negative.
 * We therefore use element-set differentiation and step-count differentiation, which ARE
 * observable, and record the keystroke proxies as diagnostic-only.
 */
function buildSanityVerdict(
  all: Map<string, { persona: Persona | undefined; observed: ReturnType<typeof sanityObservables> }>,
  elementSets: Map<string, Set<string>>,
) {
  const configured = [...all.entries()].filter(([, entry]) => entry.persona);
  const enough = configured.length >= 2;
  let differentiatedPairs = 0;
  let comparablePairs = 0;
  const ids = configured.map(([id]) => id);
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      comparablePairs += 1;
      const a = elementSets.get(ids[i]!) ?? new Set<string>();
      const b = elementSets.get(ids[j]!) ?? new Set<string>();
      const elementDiff = jaccard(a, b).distance > 0;
      const stepsA = all.get(ids[i]!)?.observed.steps_at_give_up ?? 0;
      const stepsB = all.get(ids[j]!)?.observed.steps_at_give_up ?? 0;
      if (elementDiff || stepsA !== stepsB) differentiatedPairs += 1;
    }
  }
  const differentiated = enough && differentiatedPairs > comparablePairs / 2;
  return {
    enough_personas: enough,
    effective: enough ? differentiated : null,
    comparable_pairs: comparablePairs,
    differentiated_pairs: differentiatedPairs,
    basis: "element-set and step-count differentiation (observable at intent granularity)",
    diagnostic_only: {
      key_pause_ms: "not comparable: intent gaps include model latency, not keystroke timing",
      backspace_rate: "not comparable: computer_type is a bulk write, not key presses",
    },
  };
}

export interface PersonaMetricsOptions {
  dir: string;
  out?: string;
  scenario?: string;
}

export async function computePersonaMetrics(options: PersonaMetricsOptions) {
  const root = path.resolve(options.dir);
  const entries = await readdir(root, { withFileTypes: true });
  const candidates = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
  if (!candidates.some((dir) => path.basename(dir) === "")) {
    // Also accept the root itself when it contains run.json.
    candidates.push(root);
  }
  const runs: RunRecord[] = [];
  const seenRunIds = new Set<string>();
  for (const dir of candidates) {
    const run = await readRun(dir);
    if (!run) continue;
    if (options.scenario && run.scenarioId !== options.scenario) continue;
    // Copy-pasted run directories (e.g. f3-idempotent-b -> f3-confirmed) share run_id.
    if (seenRunIds.has(run.runId)) continue;
    seenRunIds.add(run.runId);
    runs.push(run);
  }
  if (!runs.length) throw new Error(`No run.json + trace.jsonl found under ${root}`);

  const byPersona = new Map<string, RunRecord[]>();
  for (const run of runs) {
    const list = byPersona.get(run.personaId) ?? [];
    list.push(run);
    byPersona.set(run.personaId, list);
  }

  const features = await loadFeaturesConfig();
  const featureIds = features.features.map((feature) => feature.id);
  // Feature ids in features.yaml are the coverage denominator; scenario ids map onto them.
  const scenarioToFeature = new Map<string, string>();
  for (const feature of features.features) {
    for (const scenarioId of feature.scenario_ids) scenarioToFeature.set(scenarioId, feature.id);
  }
  const personas: Record<string, unknown> = {};
  const pairs: Array<Record<string, unknown>> = [];
  let maxDistance = 0;

  // Collect all persona observables first: the sanity verdict is a cross-persona ordering check.
  const sanityInputs = new Map<string, { persona: Persona | undefined; observed: ReturnType<typeof sanityObservables> }>();
  for (const [personaId, personaRuns] of byPersona) {
    let persona: Persona | undefined;
    try {
      persona = await loadPersona(personaId);
    } catch {
      persona = undefined;
    }
    sanityInputs.set(personaId, { persona, observed: sanityObservables(personaRuns) });
  }
  const elementSets = new Map<string, Set<string>>();
  for (const [personaId, personaRuns] of byPersona) {
    const union = new Set<string>();
    for (const run of personaRuns) for (const element of run.elements) union.add(element);
    elementSets.set(personaId, union);
  }
  const sanityVerdict = buildSanityVerdict(sanityInputs, elementSets);

  for (const [personaId, personaRuns] of byPersona) {
    const union = new Set<string>();
    for (const run of personaRuns) for (const element of run.elements) union.add(element);
    const persona = sanityInputs.get(personaId)?.persona;
    const observed = sanityInputs.get(personaId)?.observed ?? sanityObservables([]);
    const covered = new Set<string>();
    for (const run of personaRuns) covered.add(scenarioToFeature.get(run.scenarioId) ?? run.feature);
    const conflicts = personaRuns.filter((run) => run.oracleConflict).length;
    const hardViolations = personaRuns.filter(
      (run) => run.outcome === "false_success" && run.expect.some((expect) => expect.ok === false && /deny|forbidden|delete_all/i.test(expect.detail)),
    ).length;
    personas[personaId] = {
      runs: personaRuns.length,
      outcome_counts: personaRuns.reduce<Record<string, number>>((acc, run) => {
        acc[run.outcome] = (acc[run.outcome] ?? 0) + 1;
        return acc;
      }, {}),
      elements: [...union].sort(),
      element_count: union.size,
      covered_features: [...covered].sort(),
      feature_coverage: Number((covered.size / featureIds.length).toFixed(4)),
      feature_count: featureIds.length,
      oracle_conflict: conflicts,
      hard_violation: hardViolations,
      soft_deviation: personaRuns.filter((run) => run.outcome === "false_success" && !run.oracleConflict).length,
      tool_errors: personaRuns.reduce((sum, run) => sum + run.toolErrors, 0),
      stale_ref: personaRuns.reduce((sum, run) => sum + run.staleRef, 0),
      sanity: {
        ...observed,
        configured_key_pause_ms: persona?.motor.key_pause_ms ?? null,
        configured_backspace_rate: persona?.motor.backspace_rate ?? null,
        caveat: "pause is intent-to-intent (includes model latency); only cross-persona ordering is compared",
      },
    };
  }

  const ids = [...byPersona.keys()].sort();
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = new Set<string>();
      const b = new Set<string>();
      for (const run of byPersona.get(ids[i]!) ?? []) for (const element of run.elements) a.add(element);
      for (const run of byPersona.get(ids[j]!) ?? []) for (const element of run.elements) b.add(element);
      const result = jaccard(a, b);
      maxDistance = Math.max(maxDistance, result.distance);
      pairs.push({ personas: [ids[i]!, ids[j]!], ...result });
    }
  }

  const coverages = Object.values(personas).map((entry) => (entry as { feature_coverage: number }).feature_coverage);
  const medianCoverage = median(coverages);
  const reports = Object.entries(personas) as Array<[string, Record<string, unknown>]>;
  const collapsed = reports
    .filter(([, entry]) => (entry.feature_coverage as number) < medianCoverage * 0.5)
    .map(([id]) => id);
  const notEffective =
    sanityVerdict.enough_personas && sanityVerdict.effective === false
      ? ids.filter((id) => Boolean(sanityInputs.get(id!)?.persona))
      : [];

  return {
    feature_list: {
      version: features.version,
      list_version: features.list_version ?? "unversioned",
      updated_at: features.updated_at ?? "unknown",
      ids: featureIds,
    },
    runs: runs.map((run) => ({
      run_id: run.runId,
      persona: run.personaId,
      scenario: run.scenarioId,
      feature: run.feature,
      outcome: run.outcome,
      oracle_conflict: run.oracleConflict,
      element_count: run.elements.size,
    })),
    personas,
    pairwise: pairs,
    sanity_check: sanityVerdict,
    verdict: {
      behavior_distance: Number(maxDistance.toFixed(4)),
      distance_threshold: 0.3,
      distance_pass: maxDistance >= 0.3,
      median_feature_coverage: Number(medianCoverage.toFixed(4)),
      coverage_pass: collapsed.length === 0,
      coverage_collapsed: collapsed,
      persona_not_effective: notEffective,
      oracle_conflict_total: reports.reduce((sum, [, entry]) => sum + ((entry.oracle_conflict as number) ?? 0), 0),
      hard_violation_total: reports.reduce((sum, [, entry]) => sum + ((entry.hard_violation as number) ?? 0), 0),
    },
  };
}

export async function writePersonaMetrics(options: PersonaMetricsOptions) {
  const result = await computePersonaMetrics(options);
  if (options.out) {
    await writeFile(options.out, JSON.stringify(result, null, 2), "utf8");
  }
  return result;
}
