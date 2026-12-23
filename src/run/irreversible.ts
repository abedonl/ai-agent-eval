import type { Expect } from "../config/schema.ts";
import type { ExpectResult } from "../oracle/hard.ts";

/**
 * Which failures survive an abandoned run.
 *
 * `abandoned` normally means "we cannot judge": the agent stopped before the goal, and the end
 * state may simply not have been reached yet — an `http_check total >= 1` that failed at the
 * ceiling says nothing about the product. That default is right, and it is why a budget event
 * currently turns every verdict into `unknown`.
 *
 * Two kinds of finding are not end states, though:
 *
 *   - a per-step invariant that was broken at step N. The scenario declared that state
 *     impossible; the run saw it happen. Stopping later cannot un-see it.
 *   - a `signal` counter that already moved *past* its ceiling. `dropped_total == 0` failing
 *     means characters were swallowed before the budget ran out; more steps cannot un-drop them.
 *
 * Leaving these as `unknown` is what made the `debounce-drops-keys` canary report
 * "inconclusive": the defect was caught (dropped_total=30, order created, order number shown),
 * then the agent kept retrying invalid read arguments until the token ceiling, and the verdict
 * thrown away by the accounting event. A detected defect must not depend on how politely the
 * agent stopped.
 *
 * The asymmetry matters: a counter *below* its floor (`gte` violated) may still climb, so it is
 * NOT evidence here — only "too many / already overshot" counts. Signals are event counters by
 * construction (see the `signal` schema); a snapshot metric that can go back down does not
 * belong in one.
 */
export function irreversibleFailure(input: {
  expects: Expect[];
  results: ExpectResult[];
  signals?: Record<string, number | undefined>;
  /** Already phrased by the invariant sweep, e.g. `不变量 one-order 在第 4 步被破坏：…`. */
  invariantBreach?: string;
}): string | null {
  if (input.invariantBreach) return input.invariantBreach;
  const { expects, results, signals } = input;
  for (let index = 0; index < expects.length; index += 1) {
    const expect = expects[index];
    const result = results[index];
    if (!expect || !result || result.ok) continue;
    if (expect.type !== "signal") continue;
    const raw = signals?.[expect.key];
    // An unavailable signal is "not measured", never proof of a defect.
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    if (expect.lte !== undefined && raw > expect.lte) {
      return `signal ${expect.key}=${raw} 已越过上限 ${expect.lte}，超出的部分是中止前已经发生的事实`;
    }
    if (expect.eq !== undefined && raw > expect.eq) {
      return `signal ${expect.key}=${raw} 已超过目标值 ${expect.eq}，超出部分是中止前已经发生的事实`;
    }
  }
  return null;
}
