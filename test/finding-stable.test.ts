import { describe, expect, it } from "vitest";
import {
  deriveFindings, markFindingFixed, stableFindingId, statusAfterVerdict, upsertFindings,
  type Finding, type FindingsFile,
} from "../src/findings/findings.ts";
import type { MergedTree } from "../src/tree/tree.ts";

const tree = (defect?: string): MergedTree => ({
  nodes: [{
    id: "n1", parent_id: null, kind: "signal", label: "duplicate submit #", status: "fail",
    occurrences: [{ run_id: "r1", arm: "human", status: "fail", ts_mono: 0 }],
    ok_count: 0, warn_count: 0, fail_count: 1, drops: 0,
  }],
  run_count: 1, red_nodes: 1, scenario_id: "s1", goal: "", persona_id: "p", defect,
});

describe("finding stable_id (Phase 3)", () => {
  it("stable_id ignores defect salt and run numbers", () => {
    const a = stableFindingId("s1", "signal", "duplicate submit 2");
    const b = stableFindingId("s1", "signal", "duplicate submit 3");
    const c = stableFindingId("s1", "signal", "backend attempts 5");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith("SF-")).toBe(true);
  });

  it("finding_id drifts with defect but stable_id does not", () => {
    const f1 = deriveFindings(tree("duplicate_submit"))[0]!;
    const f2 = deriveFindings(tree(undefined))[0]!;
    expect(f1.finding_id).not.toBe(f2.finding_id);
    expect(f1.stable_id).toBe(f2.stable_id);
  });

  it("upsert matches by stable_id and preserves fixed status after finding_id drift", () => {
    const original = deriveFindings(tree("duplicate_submit"))[0]!;
    const fixed = markFindingFixed([original], { stable_id: original.stable_id })[0]!;
    expect(fixed.status).toBe("fixed");
    const rediscovered = deriveFindings(tree(undefined))[0]!; // new finding_id, same stable_id
    const merged = upsertFindings([fixed], [rediscovered]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.stable_id).toBe(original.stable_id);
    expect(merged[0]!.status).toBe("regressed"); // fixed + reappeared = regressed, not open
  });

  it("legacy findings without stable_id still match by finding_id", () => {
    const legacy = deriveFindings(tree("duplicate_submit"))[0]!;
    const withoutStable = { ...legacy, stable_id: undefined } as unknown as Finding;
    const rediscovered = deriveFindings(tree("duplicate_submit"))[0]!;
    const merged = upsertFindings([withoutStable], [rediscovered]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.first_seen).toBe(legacy.first_seen);
  });

  it("mark-fixed throws on unknown selector", () => {
    const f = deriveFindings(tree())[0]!;
    expect(() => markFindingFixed([f], { stable_id: "missing" })).toThrow(/not found/i);
  });

  it("findings file round-trips with stable_id", () => {
    const f = deriveFindings(tree())[0]!;
    const payload: FindingsFile = { version: 1, scenario_id: "s1", updated_at: "", findings: [f] };
    expect(JSON.parse(JSON.stringify(payload)).findings[0].stable_id).toBe(f.stable_id);
  });
});

describe("finding workflow status after verification", () => {
  it("a fix that still reproduces becomes regressed, not fixed", () => {
    expect(statusAfterVerdict("fixed", "confirmed")).toBe("regressed");
  });
  it("refuted evidence closes an open finding without claiming a fix", () => {
    expect(statusAfterVerdict("open", "refuted")).toBe("not_seen");
    expect(statusAfterVerdict("regressed", "refuted")).toBe("not_seen");
    // A verified fix stays fixed; refuted is exactly what "fixed" needs to remain true.
    expect(statusAfterVerdict("fixed", "refuted")).toBe("fixed");
  });
  it("reappearance reopens a not_seen finding, and inconclusive changes nothing", () => {
    expect(statusAfterVerdict("not_seen", "confirmed")).toBe("open");
    expect(statusAfterVerdict("fixed", "inconclusive")).toBe("fixed");
    expect(statusAfterVerdict("open", "inconclusive")).toBe("open");
  });

  it("a regressed finding stays regressed while it keeps reproducing", () => {
    const derived = deriveFindings(tree())[0]!;
    const regressed: Finding = { ...derived, status: "regressed" };
    expect(upsertFindings([regressed], deriveFindings(tree()))[0]!.status).toBe("regressed");
    const open: Finding = { ...derived, status: "open" };
    expect(upsertFindings([open], deriveFindings(tree()))[0]!.status).toBe("open");
    const fixed: Finding = { ...derived, status: "fixed" };
    expect(upsertFindings([fixed], deriveFindings(tree()))[0]!.status).toBe("regressed");
  });
});
