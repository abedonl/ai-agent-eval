import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  applyQuarantineOverrides,
  judgeOverride,
  loadQuarantineOverrides,
  QuarantineFileSchema,
  QuarantineOverrideSchema,
  removeOverride,
  saveQuarantineOverrides,
  upsertOverride,
  type QuarantineOverride,
} from "../src/flake/quarantine.ts";
import { buildFlakeReport, type FlakeRunInput } from "../src/flake/pool.ts";

const NOW = new Date("2026-12-08T12:00:00.000Z");

const override = (over: Partial<QuarantineOverride> = {}): QuarantineOverride => ({
  scenario: "desktop-order-debounce",
  action: "release",
  reason: "已修 debounce",
  claimed_at: "2026-12-08T00:00:00.000Z",
  ...over,
});

function flakyBatch(scenario: string, id: string, startedAt: string): FlakeRunInput[] {
  return ["pass", "fail"].map((verdict, index) => ({
    run_id: `${id}-r${index}`,
    scenario_id: scenario,
    app: "demo-desktop",
    platform: "desktop",
    source: `runs/${id}`,
    batch_id: id,
    started_at: new Date(Date.parse(startedAt) + index * 60_000).toISOString(),
    product_verdict: verdict as "pass" | "fail",
    harness_status: "completed" as const,
    repeat_total: 2,
    duration_ms: 20_000,
    harness_version: "harness-v1",
  }));
}

describe("override schema", () => {
  it("refuses an override without a reason", () => {
    expect(QuarantineOverrideSchema.safeParse({ scenario: "s", action: "release", claimed_at: "2026-12-08T00:00:00.000Z" }).success).toBe(false);
    expect(QuarantineOverrideSchema.safeParse({ scenario: "s", action: "release", reason: "", claimed_at: "2026-12-08T00:00:00.000Z" }).success).toBe(false);
  });

  it("refuses an unparseable claim time", () => {
    expect(QuarantineOverrideSchema.safeParse(override({ claimed_at: "上周三" })).success).toBe(false);
  });

  it("refuses a hold with an expiry date", () => {
    // "hold until Friday" has no meaning: the release of a hold is deleting it.
    expect(QuarantineOverrideSchema.safeParse(override({ action: "hold", until: "2026-12-20" })).success).toBe(false);
  });

  it("refuses two claims about one scenario", () => {
    expect(QuarantineFileSchema.safeParse({
      version: 1,
      overrides: [override(), override({ action: "hold" })],
    }).success).toBe(false);
  });

  it("accepts a well-formed release with expiry", () => {
    expect(QuarantineOverrideSchema.safeParse(override({ until: "2026-12-20" })).success).toBe(true);
  });
});

describe("judgeOverride", () => {
  it("suppresses quarantine while a release holds", () => {
    const verdict = judgeOverride(override(), { automatic: true, flakyAfterClaim: 0, now: NOW });
    expect(verdict.state).toBe("active");
    expect(verdict.quarantined).toBe(false);
    expect(verdict.automatic).toBe(true);
  });

  it("re-arms as soon as one flaky batch lands after the claim", () => {
    const verdict = judgeOverride(override(), { automatic: true, flakyAfterClaim: 1, now: NOW });
    expect(verdict.state).toBe("falsified");
    expect(verdict.quarantined).toBe(true);
  });

  it("hands the decision back to the rule once the release expires", () => {
    const expired = override({ until: "2026-12-01" });
    expect(judgeOverride(expired, { automatic: true, flakyAfterClaim: 0, now: NOW }).quarantined).toBe(true);
    expect(judgeOverride(expired, { automatic: false, flakyAfterClaim: 0, now: NOW }).quarantined).toBe(false);
    expect(judgeOverride(expired, { automatic: true, flakyAfterClaim: 0, now: NOW }).state).toBe("expired");
  });

  it("keeps a hold quarantined even when the window looks clean", () => {
    const verdict = judgeOverride(override({ action: "hold", until: undefined }), { automatic: false, flakyAfterClaim: 0, now: NOW });
    expect(verdict.state).toBe("active");
    expect(verdict.quarantined).toBe(true);
    expect(verdict.automatic).toBe(false);
  });
});

describe("applyQuarantineOverrides", () => {
  const rows = [{ scenario_id: "desktop-order-debounce", quarantined: true }];

  it("counts only flaky batches that ended after the claim", () => {
    const verdicts = applyQuarantineOverrides(rows, [
      { scenario_id: "desktop-order-debounce", flaky: true, ended_at: "2026-12-01T00:00:00.000Z" },
      { scenario_id: "desktop-order-debounce", flaky: true, ended_at: "2026-12-09T00:00:00.000Z" },
      { scenario_id: "desktop-order-debounce", flaky: false, ended_at: "2026-12-09T00:00:00.000Z" },
    ], [override()], { now: NOW });
    expect(verdicts.get("desktop-order-debounce")!.flaky_after_claim).toBe(1);
    expect(verdicts.get("desktop-order-debounce")!.state).toBe("falsified");
  });

  it("ignores a claim about a scenario the window never saw", () => {
    // The claim stays in the file; it just cannot produce a verdict without runs.
    expect(applyQuarantineOverrides(rows, [], [override({ scenario: "ghost" })], { now: NOW }).size).toBe(0);
  });
});

describe("file handling", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "quarantine-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("round-trips through yaml", async () => {
    const file = path.join(dir, "quarantine.yaml");
    await saveQuarantineOverrides(file, [override({ until: "2026-12-20" })]);
    const loaded = await loadQuarantineOverrides(file);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ scenario: "desktop-order-debounce", action: "release", until: "2026-12-20" });
  });

  it("treats a missing file as an empty override list", async () => {
    expect(await loadQuarantineOverrides(path.join(dir, "nope.yaml"))).toEqual([]);
  });

  it("refuses to persist an invalid file", async () => {
    await expect(saveQuarantineOverrides(path.join(dir, "q.yaml"), [override({ reason: "" })] as never)).rejects.toThrow();
  });

  it("replaces the entry for the same scenario and keeps the rest", async () => {
    const records = upsertOverride([override()], override({ scenario: "other" }));
    expect(records.map((entry) => entry.scenario)).toEqual(["desktop-order-debounce", "other"]);
    const replaced = upsertOverride(records, override({ reason: "换个理由" }));
    expect(replaced).toHaveLength(2);
    expect(replaced.find((entry) => entry.scenario === "desktop-order-debounce")!.reason).toBe("换个理由");
  });

  it("removes one override", () => {
    expect(removeOverride([override(), override({ scenario: "other" })], "other")).toHaveLength(1);
  });

  it("rejects a hand-edited file that the schema does not accept", async () => {
    const file = path.join(dir, "bad.yaml");
    await writeFile(file, "version: 1\noverrides:\n  - scenario: s\n    action: release\n", "utf8");
    await expect(loadQuarantineOverrides(file)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toContain("action: release");
  });
});

describe("integration with the flake report", () => {
  it("reports a release as active and lifts the quarantine", () => {
    // Two flaky batches: below that the automatic rule would not quarantine in the first place.
    const runs = [
      ...flakyBatch("desktop-order-debounce", "b1", "2026-12-05T08:00:00.000Z"),
      ...flakyBatch("desktop-order-debounce", "b2", "2026-12-06T08:00:00.000Z"),
    ];
    const automatic = buildFlakeReport(runs, { windowDays: 14, now: NOW });
    expect(automatic.quarantined.map((row) => row.scenario_id)).toEqual(["desktop-order-debounce"]);

    const released = buildFlakeReport(runs, { windowDays: 14, now: NOW, quarantineOverrides: [override()] });
    expect(released.quarantined).toEqual([]);
    expect(released.quarantine_overrides[0]).toMatchObject({ action: "release", state: "active", automatic: true, quarantined: false });
    expect(released.scenarios.find((row) => row.scenario_id === "desktop-order-debounce")!.quarantine_override!.state).toBe("active");
  });

  it("re-quarantines and says so when the release is falsified", () => {
    const runs = [
      ...flakyBatch("desktop-order-debounce", "b1", "2026-12-05T08:00:00.000Z"),
      ...flakyBatch("desktop-order-debounce", "b2", "2026-12-06T08:00:00.000Z"),
      ...flakyBatch("desktop-order-debounce", "b3", "2026-12-09T08:00:00.000Z"),
    ];
    const report = buildFlakeReport(runs, { windowDays: 14, now: NOW, quarantineOverrides: [override()] });
    expect(report.quarantine_overrides[0]).toMatchObject({ state: "falsified", flaky_after_claim: 1, quarantined: true });
    expect(report.quarantined.map((row) => row.scenario_id)).toEqual(["desktop-order-debounce"]);
    expect(report.notes.join("\n")).toContain("已被证伪");
  });

  it("shows an expired release as back under the automatic rule", () => {
    const runs = [
      ...flakyBatch("desktop-order-debounce", "b1", "2026-12-05T08:00:00.000Z"),
      ...flakyBatch("desktop-order-debounce", "b2", "2026-12-06T08:00:00.000Z"),
    ];
    const report = buildFlakeReport(runs, { windowDays: 14, now: NOW, quarantineOverrides: [override({ until: "2026-12-01" })] });
    expect(report.quarantine_overrides[0]!.state).toBe("expired");
    expect(report.quarantined.map((row) => row.scenario_id)).toEqual(["desktop-order-debounce"]);
  });

  it("quantifies the override count in the notes", () => {
    const runs = [...flakyBatch("desktop-order-debounce", "b1", "2026-12-05T08:00:00.000Z")];
    const report = buildFlakeReport(runs, { windowDays: 14, now: NOW, quarantineOverrides: [override()] });
    expect(report.notes.join("\n")).toContain("release 生效 1 条");
  });
});
