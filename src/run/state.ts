/**
 * One human-facing terminal state per run, derived from the three-way verdict.
 *
 * `outcome` in run.json is a legacy projection: a product failure where the agent did not
 * claim success is written as `abandoned`, which reads as "the agent gave up" even though
 * the harness finished and the product was judged broken. Every page that prints a 终态
 * therefore shows a state derived here instead of echoing that field — otherwise the same
 * run says "放弃" in the list and "产品判定失败" in its own detail drawer.
 */

export type RunState =
  | "achieved"
  | "false_success"
  | "not_achieved"
  | "blocked"
  | "unknown"
  | "error";

export interface RunStateInput {
  /** Legacy projection; only used when the three-way fields are absent. */
  outcome?: string | null;
  product_verdict?: string | null;
  harness_status?: string | null;
  agent_claim?: string | null;
  /** Budget that stopped the run (`max_steps` / `max_minutes`); older files have no harness field. */
  budget_exceeded?: string | null;
}

/**
 * Precedence: harness status > verdict > agent claim.
 * - harness error/abandoned means the run never produced a product observation → error/blocked,
 *   even when the verdict field is missing (older files recorded `harness_status` first);
 * - a failed verdict with a "success" claim is a false success, otherwise a plain miss;
 * - an unknown verdict on a completed harness stays unknown (not counted as a failure);
 * - runs with neither field only know `outcome`, where `abandoned` means "goal not reached".
 */
export function runStateOf(run: RunStateInput): RunState {
  if (run.harness_status === "error") return "error";
  if (run.harness_status === "abandoned") return "blocked";
  const verdict = run.product_verdict;
  if (verdict === "pass" || verdict === "fail" || verdict === "unknown") {
    if (verdict === "pass") return "achieved";
    if (verdict === "fail") return run.agent_claim === "success" ? "false_success" : "not_achieved";
    return "unknown";
  }
  switch (run.outcome) {
    case "achieved":
      return "achieved";
    case "false_success":
      return "false_success";
    case "not_achieved":
      return "not_achieved";
    case "abandoned":
      // A legacy run that recorded a budget overrun is a harness stop, not an agent decision;
      // one with no such record can only be read as "goal not reached".
      return run.budget_exceeded ? "blocked" : "not_achieved";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

/** States that mean "the product was judged and did not work". */
export function isProductFailure(state: RunState): boolean {
  return state === "false_success" || state === "not_achieved";
}
