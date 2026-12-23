import { describe, expect, it } from "vitest";
import { loadPersona, loadScenario } from "../src/config/load.ts";
import { compilePersona } from "../src/persona/compiler.ts";
import { PersonaSchema } from "../src/persona/schema.ts";

describe("persona", () => {
  it("loads and compiles to a deterministic block", async () => {
    const persona = await loadPersona("p-lowtech-lowpatience-search");
    const first = compilePersona(persona);
    const second = compilePersona(persona);
    expect(first.markdown).toBe(second.markdown);
    expect(first.persona_hash).toBe(second.persona_hash);
    expect(first.version).toBe("p-lowtech-lowpatience-search@1");
    expect(first.markdown).toContain("耐心阈值");
    // Motor numbers stay harness-side; exposing them would let the model self-pace.
    expect(first.markdown).not.toContain("字/分");
    // Constraints must be visible to the agent, not just stored in harness metadata.
    expect(first.markdown).toContain("动作上限：40 步");
    expect(first.markdown).toContain("禁止操作：delete_all");
  });

  it("hash changes when a behavioural field changes", async () => {
    const persona = await loadPersona("p-lowtech-lowpatience-search");
    const changed = PersonaSchema.parse({
      ...persona,
      motor: { ...persona.motor, typing_speed_cpm: 121 },
    });
    expect(compilePersona(changed).persona_hash).not.toBe(compilePersona(persona).persona_hash);
  });

  it("rejects out-of-range capability", async () => {
    const persona = await loadPersona("p-lowtech-lowpatience-search");
    expect(() =>
      PersonaSchema.parse({ ...persona, capability: { ...persona.capability, technical_comfort: 9 } }),
    ).toThrow();
  });
});

describe("scenario", () => {
  it("loads the phase-1 scenario with a timing hypothesis", async () => {
    const scenario = await loadScenario("desktop-order-create");
    expect(scenario.app).toBe("demo-desktop");
    expect(scenario.action_mode).toBe("physical");
    expect(scenario.expect).toHaveLength(2);
    expect(scenario.timing_hypothesis?.signal_capture.source).toBe("backend_attempts");
    expect(scenario.goal_judge.enabled).toBe(false);
  });
});
