import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadPersona } from "../src/config/load.ts";
import { compilePersona } from "../src/persona/compiler.ts";
import { generateData } from "../src/persona/generator.ts";
import { resolvePacing } from "../src/motor/profile.ts";
import { readRunForRegress } from "../src/regress/read-run.ts";
import {
  deriveRunSeed,
  MAX_SEED,
  parseSeedArg,
  resolveRunSeed,
  seedForRepro,
} from "../src/run/seed.ts";

describe("run_seed", () => {
  it("derives a stable 32-bit seed from scenario, persona and run index", () => {
    const input = { scenarioSeed: 20261126, personaSeed: 20261125, runIndex: 2 };
    const first = deriveRunSeed(input);
    expect(first).toBe(deriveRunSeed(input));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(MAX_SEED);
    expect(deriveRunSeed({ ...input, runIndex: 3 })).not.toBe(first);
    expect(deriveRunSeed({ ...input, scenarioSeed: 7 })).not.toBe(first);
    expect(deriveRunSeed({ ...input, personaSeed: 7 })).not.toBe(first);
  });

  it("lets an explicit seed win while keeping the replicate index", () => {
    const derived = resolveRunSeed({ scenarioSeed: 1, personaSeed: 2, runIndex: 4 });
    const overridden = resolveRunSeed({ scenarioSeed: 1, personaSeed: 2, runIndex: 4, seedOverride: 42 });
    expect(derived.source).toBe("derived");
    expect(overridden).toEqual({ value: 42, source: "override", run_index: 4 });
    expect(resolveRunSeed({ scenarioSeed: 1, personaSeed: 2, seedOverride: 42, seedSource: "legacy" }).source).toBe("legacy");
    expect(() => resolveRunSeed({ scenarioSeed: 1, personaSeed: 2, seedOverride: -1 })).toThrow();
  });

  it("parses CLI --seed values strictly", () => {
    expect(parseSeedArg(undefined)).toBeUndefined();
    expect(parseSeedArg(" 42 ")).toBe(42);
    expect(parseSeedArg("0")).toBe(0);
    expect(parseSeedArg(String(MAX_SEED))).toBe(MAX_SEED);
    for (const bad of ["-1", "1.5", "abc", "", String(MAX_SEED + 1)]) {
      expect(() => parseSeedArg(bad)).toThrow();
    }
  });

  it("uses the recorded seed on repro, falling back to a legacy run's actual seed", () => {
    expect(seedForRepro({ originalRunSeed: 777 })).toEqual({ value: 777, source: "run_seed" });
    expect(seedForRepro({ originalRunSeed: 777, seedOverride: 42 })).toEqual({ value: 42, source: "override" });
    expect(seedForRepro({ legacyDataSeed: 20261125 })).toEqual({ value: 20261125, source: "legacy_data" });
    expect(seedForRepro({ legacyPacingSeed: 20261125 })).toEqual({ value: 20261125, source: "legacy_pacing" });
    expect(seedForRepro({ originalRunSeed: 777, legacyDataSeed: 20261125 })).toEqual({ value: 777, source: "run_seed" });
    expect(seedForRepro({})).toEqual({ source: "derived" });
  });

  it("feeds the same seed into data generation, motor pacing and the prompt", async () => {
    const persona = await loadPersona("p-lowtech-lowpatience-search");
    const seeded = resolveRunSeed({ scenarioSeed: 99, personaSeed: persona.data.seed, seedOverride: 42 });
    const prompt = compilePersona(persona, seeded.value);
    expect(prompt.markdown).toContain("数据种子：42");
    expect(prompt.persona_hash).not.toBe(compilePersona(persona).persona_hash);
    expect(resolvePacing("human", persona, seeded.value).seed).toBe(42);
    expect(generateData({
      seed: seeded.value,
      generator: persona.data.generator,
      edge_inputs: persona.data.edge_inputs,
    }).seed).toBe(42);
    expect(generateData({
      seed: 43,
      generator: persona.data.generator,
      edge_inputs: persona.data.edge_inputs,
    }).phone).not.toBe(generateData({
      seed: 42,
      generator: persona.data.generator,
      edge_inputs: persona.data.edge_inputs,
    }).phone);
  });

  it("reads run_seed/seed_source/run_index back from run.json", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pi-eval-seed-"));
    try {
      await writeFile(
        path.join(dir, "run.json"),
        JSON.stringify({
          run_id: "r1",
          outcome: "achieved",
          run_seed: 1234,
          seed_source: "override",
          run_index: 3,
          data: { seed: 20261125 },
          pacing: { seed: 20261125 },
          scenario: { id: "s1" },
        }),
      );
      const { run } = await readRunForRegress(dir);
      expect(run.run_seed).toBe(1234);
      expect(run.seed_source).toBe("override");
      expect(run.run_index).toBe(3);
      expect(run.data?.seed).toBe(20261125);
      expect(run.pacing?.seed).toBe(20261125);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
