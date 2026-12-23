import type { Experiment } from "./schema.ts";
import type { GuardrailResult } from "./guardrails.ts";
import type { ArmStat, BootstrapResult } from "./stats.ts";

export type PilotLabel = "signal" | "no_signal" | "inconclusive";

export interface PilotDecision {
  label: PilotLabel;
  winner: "A" | "B" | null;
  /** Pilot never emits ship labels (plan §4.5 / §6.7). */
  ship_label: null;
  point_estimate: number;
  ci: [number, number];
  favors_winner: boolean;
  ci_excludes_zero_in_favorable_direction: boolean;
  reasons: string[];
  evaluation_trace: string[];
}

/** Short-circuit evaluation with one unique label; pilot is diagnostics only. */
export function decidePilot(input: {
  experiment: Experiment;
  arms: Record<"A" | "B", ArmStat>;
  bootstrap: BootstrapResult;
  guardrails: GuardrailResult;
  hypothesis_form_ok: boolean;
}): PilotDecision {
  const { experiment, arms, bootstrap, guardrails } = input;
  const reasons: string[] = [];
  const trace: string[] = [];
  const winner = experiment.hypothesis_direction === "two_sided" ? null : experiment.hypothesis_direction.replace("_better", "") as "A" | "B";

  trace.push(experiment.hypothesis_direction === "two_sided" ? "hypothesis_form: two_sided_diagnostic" : "hypothesis_form: pass");
  if (!input.hypothesis_form_ok) {
    reasons.push("hypothesis_form_incomplete");
    return {
      label: "inconclusive", winner: null, ship_label: null,
      point_estimate: bootstrap.point_estimate, ci: bootstrap.ci,
      favors_winner: false, ci_excludes_zero_in_favorable_direction: false,
      reasons, evaluation_trace: [...trace, "hypothesis_form: fail"],
    };
  }

  const harmFailures = guardrails.checks.filter((entry) => entry.category === "harm" && !entry.pass);
  if (harmFailures.length) {
    reasons.push(...harmFailures.map((entry) => `guardrail_harm:${entry.key}`));
    return {
      label: "inconclusive", winner, ship_label: null,
      point_estimate: bootstrap.point_estimate, ci: bootstrap.ci,
      favors_winner: false, ci_excludes_zero_in_favorable_direction: false,
      reasons, evaluation_trace: [...trace, "harm_guardrails: fail", ...guardrails.checks.filter((e) => e.category === "harm").map((e) => `${e.key}: ${e.pass ? "pass" : "fail"}`)],
    };
  }
  trace.push("harm_guardrails: pass");

  const suffFailures = guardrails.checks.filter((entry) => entry.category === "sufficiency" && !entry.pass);
  if (suffFailures.length) {
    reasons.push(...suffFailures.map((entry) => `guardrail_sufficiency:${entry.key}`));
    return {
      label: "inconclusive", winner, ship_label: null,
      point_estimate: bootstrap.point_estimate, ci: bootstrap.ci,
      favors_winner: false, ci_excludes_zero_in_favorable_direction: false,
      reasons, evaluation_trace: [...trace, "sufficiency: fail", ...suffFailures.map((e) => `${e.key}: fail`)],
    };
  }
  trace.push("sufficiency: pass");

  // Sensitivity: if valid-only and all-executed point estimates disagree, the direction is not robust.
  const validDiff = arms.A.not_achieved_rate - arms.B.not_achieved_rate;
  const allExecutedDiff = arms.A.not_achieved_rate_all_executed - arms.B.not_achieved_rate_all_executed;
  if (validDiff * allExecutedDiff < 0) {
    reasons.push("sensitivity_direction_mismatch");
    return {
      label: "inconclusive", winner, ship_label: null,
      point_estimate: bootstrap.point_estimate, ci: bootstrap.ci,
      favors_winner: false, ci_excludes_zero_in_favorable_direction: false,
      reasons, evaluation_trace: [...trace, "sensitivity: direction_mismatch"],
    };
  }
  trace.push("sensitivity: aligned");

  const diff = bootstrap.point_estimate;
  const [lower, upper] = bootstrap.ci;
  if (winner === null) {
    const labelled: PilotLabel = bootstrap.ci_excludes_zero ? "signal" : "no_signal";
    if (labelled === "no_signal") reasons.push("two_sided_ci_includes_zero");
    return {
      label: labelled, winner: null, ship_label: null,
      point_estimate: diff, ci: bootstrap.ci,
      favors_winner: false,
      ci_excludes_zero_in_favorable_direction: bootstrap.ci_excludes_zero,
      reasons, evaluation_trace: [...trace, `two_sided: ${labelled}`],
    };
  }

  const favorsWinner = winner === "B" ? diff > 0 : diff < 0;
  const ciFavorable = winner === "B" ? lower > 0 : upper < 0;
  const labelled: PilotLabel = favorsWinner && ciFavorable ? "signal" : "no_signal";
  if (labelled === "no_signal") {
    reasons.push(!favorsWinner ? "point_estimate_not_favoring_winner" : "ci_includes_zero_or_wrong_direction");
  }
  return {
    label: labelled, winner, ship_label: null,
    point_estimate: diff, ci: bootstrap.ci,
    favors_winner: favorsWinner,
    ci_excludes_zero_in_favorable_direction: ciFavorable,
    reasons, evaluation_trace: [...trace, `pilot_signal: ${labelled}`],
  };
}
