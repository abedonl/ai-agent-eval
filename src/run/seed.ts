import { canonicalJson, sha256Hex } from "../util/hash.ts";

export const MAX_SEED = 0xffffffff;

/** Plan §6.4: run_seed = hash(scenario.seed, persona.seed, run_index). */
export function deriveRunSeed(input: {
  scenarioSeed: number;
  personaSeed: number;
  runIndex?: number;
}): number {
  const digest = sha256Hex(
    canonicalJson([input.scenarioSeed, input.personaSeed, input.runIndex ?? 0]),
  );
  return Number.parseInt(digest.slice(0, 8), 16);
}

export type SeedSource = "override" | "derived" | "legacy";

export interface ResolvedRunSeed {
  value: number;
  source: SeedSource;
  run_index: number;
}

function assertSeed(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_SEED) {
    throw new Error(`${label} must be an integer in [0, ${MAX_SEED}]`);
  }
}

/** CLI --seed wins; otherwise derive a stable seed from the configured inputs. */
export function resolveRunSeed(input: {
  scenarioSeed: number;
  personaSeed: number;
  runIndex?: number;
  seedOverride?: number;
  /** Repro can supply an inferred legacy seed; it is explicit, but not a CLI --seed. */
  seedSource?: Exclude<SeedSource, "derived">;
}): ResolvedRunSeed {
  const runIndex = input.runIndex ?? 0;
  if (input.seedOverride !== undefined) {
    assertSeed(input.seedOverride, "--seed");
    return {
      value: input.seedOverride,
      source: input.seedSource ?? "override",
      run_index: runIndex,
    };
  }
  return {
    value: deriveRunSeed({
      scenarioSeed: input.scenarioSeed,
      personaSeed: input.personaSeed,
      runIndex,
    }),
    source: "derived",
    run_index: runIndex,
  };
}

/** Parse the CLI value; callers decide how to report a missing flag. */
export function parseSeedArg(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`--seed must be a non-negative integer, got "${raw}"`);
  }
  const value = Number(text);
  assertSeed(value, "--seed");
  return value;
}

export interface ReproSeed {
  value?: number;
  source: "override" | "run_seed" | "legacy_data" | "legacy_pacing" | "derived";
}

/**
 * Repro preference: CLI --seed > recorded run_seed > the seed an old run actually used
 * (data.seed, then pacing.seed). Only runs with none of these fall back to derived.
 */
export function seedForRepro(input: {
  originalRunSeed?: number;
  legacyDataSeed?: number;
  legacyPacingSeed?: number;
  seedOverride?: number;
}): ReproSeed {
  if (input.seedOverride !== undefined) {
    assertSeed(input.seedOverride, "--seed");
    return { value: input.seedOverride, source: "override" };
  }
  if (input.originalRunSeed !== undefined) {
    assertSeed(input.originalRunSeed, "run.run_seed");
    return { value: input.originalRunSeed, source: "run_seed" };
  }
  if (input.legacyDataSeed !== undefined) {
    assertSeed(input.legacyDataSeed, "run.data.seed");
    return { value: input.legacyDataSeed, source: "legacy_data" };
  }
  if (input.legacyPacingSeed !== undefined) {
    assertSeed(input.legacyPacingSeed, "run.pacing.seed");
    return { value: input.legacyPacingSeed, source: "legacy_pacing" };
  }
  return { source: "derived" };
}
