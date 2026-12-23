import type { BaselineRecord } from "../baseline/baseline.ts";

/**
 * Phase 3 regress consistency (plan §7):
 *  - terminal outcome must match;
 *  - every old finding stable_id keeps its state (still present / fixed);
 *  - a new stable_id caused by an element_ref change after a fix is reported
 *    separately, NOT counted as inconsistency;
 *  - action-sequence edit distance is auxiliary only (never a pass/fail gate).
 */

export interface RegressInput {
  baseline: BaselineRecord;
  current: {
    outcome: string;
    finding_states: Record<string, string>; // stable_id -> status
    action_sequence?: string[];
  };
  baseline_action_sequence?: string[];
}

export interface RegressComparison {
  consistent: boolean;
  outcome_match: boolean;
  baseline_outcome: string;
  current_outcome: string;
  /** stable_ids present in baseline with matching state. */
  stable_matches: string[];
  /** baseline stable_id whose state changed (e.g. open -> not_seen without fix). */
  stable_state_changes: Array<{ stable_id: string; baseline: string; current: string }>;
  /** baseline stable_id missing from current; fixed baseline state counts as consistent. */
  stable_missing: string[];
  /** new stable_ids in current not in baseline (reported, not a failure). */
  new_ids: string[];
  /** Normalized edit distance of action sequences, auxiliary only. */
  action_similarity: number | null;
  reasons: string[];
}

/** Normalized Levenshtein similarity in [0,1]; 1 = identical. */
export function sequenceSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!;
  }
  return 1 - prev[b.length]! / Math.max(a.length, b.length);
}

const isResolvedState = (state: string) => state === "fixed" || state === "not_seen";

export function compareRegress(input: RegressInput): RegressComparison {
  const { baseline, current } = input;
  const baselineStates = baseline.finding_states;
  const currentStates = current.finding_states;

  const outcomeMatch = baseline.outcome === current.outcome;
  const stableMatches: string[] = [];
  const stableStateChanges: Array<{ stable_id: string; baseline: string; current: string }> = [];
  const stableMissing: string[] = [];

  for (const [sid, baseState] of Object.entries(baselineStates)) {
    const curState = currentStates[sid];
    if (curState === undefined) {
      stableMissing.push(sid);
      // A baseline finding that was fixed/resolved and disappeared is consistent.
      if (!isResolvedState(baseState)) {
        stableStateChanges.push({ stable_id: sid, baseline: baseState, current: "missing" });
      }
      continue;
    }
    if (curState === baseState) stableMatches.push(sid);
    else stableStateChanges.push({ stable_id: sid, baseline: baseState, current: curState });
  }

  const newIds = Object.keys(currentStates).filter((sid) => !(sid in baselineStates));
  const reasons: string[] = [];
  if (!outcomeMatch) reasons.push(`outcome ${baseline.outcome} -> ${current.outcome}`);
  if (stableStateChanges.length) {
    reasons.push(`${stableStateChanges.length} finding state change(s)`);
  }
  // Missing resolved findings are expected after a fix; report but don't fail.
  const resolvedMissing = stableMissing.filter((sid) => isResolvedState(baselineStates[sid]!));
  if (resolvedMissing.length) reasons.push(`${resolvedMissing.length} resolved finding(s) no longer present`);
  if (newIds.length) reasons.push(`${newIds.length} new stable_id(s) reported separately`);

  const consistent = outcomeMatch && stableStateChanges.length === 0;
  return {
    consistent,
    outcome_match: outcomeMatch,
    baseline_outcome: baseline.outcome,
    current_outcome: current.outcome,
    stable_matches: stableMatches,
    stable_state_changes: stableStateChanges,
    stable_missing: stableMissing,
    new_ids: newIds,
    action_similarity: input.baseline_action_sequence && current.action_sequence
      ? Number(sequenceSimilarity(input.baseline_action_sequence, current.action_sequence).toFixed(4))
      : null,
    reasons,
  };
}
