import { describe, expect, it } from "vitest";
import { summarize } from "../src/probe/gates.ts";
import type { ProbeResult } from "../src/probe/types.ts";

function probe(id: string, status: ProbeResult["status"]): ProbeResult {
  return { id, name: id, level: "hard", status, evidence: {}, notes: [] };
}

describe("Phase 0 gate summary", () => {
  it("passes only when every hard probe passes", () => {
    const summary = summarize([
      probe("package_pin", "pass"),
      probe("model_facts", "pass"),
      probe("e2e_min_run", "skipped"),
    ]);
    expect(summary.passed).toBe(false);
    expect(summary.hard_failures).toContain("e2e_min_run");
  });

  it("lets a soft probe be limited without failing the run", () => {
    const summary = summarize([
      probe("package_pin", "pass"),
      probe("model_facts", "pass"),
      probe("semantic_control", "limited"),
    ]);
    expect(summary.passed).toBe(true);
    expect(summary.limited).toBe(1);
  });

  it("treats blocked hard probes as failures", () => {
    const summary = summarize([probe("package_pin", "pass"), probe("e2e_min_run", "blocked")]);
    expect(summary.passed).toBe(false);
    expect(summary.blocked).toBe(1);
  });
});
