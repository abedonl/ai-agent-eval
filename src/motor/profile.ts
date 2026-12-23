import type { Persona } from "../persona/schema.ts";

export type PacingName = "human" | "fast" | "semantic";
export type ActionMode = "physical" | "semantic";

export interface PacingConfig {
  name: PacingName;
  /** How the arm delivers input: real keystrokes/click or UIA semantic actions. */
  action_mode: ActionMode;
  /** Per-character typing cost, sent as computer_type.delay_ms in physical mode. */
  type_delay_ms: number;
  /** Pre-click hesitation range, sampled per click. */
  click_hesitation_ms: [number, number];
  /** Pause before observations, standing in for the time it takes to read a window. */
  read_pause_ms: number;
  seed: number;
}

/**
 * Pacing is the independent variable of the Phase 1 ablation: the same persona, same scenario,
 * same model, only the motor timing (and, for the semantic control arm, the input path) differs.
 */
export function resolvePacing(name: PacingName, persona: Persona, seedOverride?: number): PacingConfig {
  const seed = seedOverride ?? persona.data.seed;
  if (name === "semantic") {
    return { name, action_mode: "semantic", type_delay_ms: 0, click_hesitation_ms: [0, 0], read_pause_ms: 0, seed };
  }
  if (name === "fast") {
    return { name, action_mode: "physical", type_delay_ms: 0, click_hesitation_ms: [0, 0], read_pause_ms: 0, seed };
  }
  const motor = persona.motor;
  return {
    name,
    action_mode: "physical",
    type_delay_ms: Math.min(200, Math.round((motor.key_pause_ms[0] + motor.key_pause_ms[1]) / 2)),
    click_hesitation_ms: motor.hesitation_ms,
    read_pause_ms: motor.reading_pause_per_100_chars_ms,
    seed,
  };
}
