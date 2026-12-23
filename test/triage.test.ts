import { describe, expect, it } from "vitest";
import {
  applyTriage,
  backlogCsv,
  backlogMarkdown,
  buildBacklog,
  derivePriority,
  findingKey,
  TriageFileSchema,
  TriageRecordSchema,
} from "../src/findings/triage.ts";
import type { Finding } from "../src/findings/findings.ts";

const finding = (over: Partial<Finding> = {}): Finding => ({
  finding_id: "F-0001",
  stable_id: "SF-0001",
  node_ids: ["n1"],
  title: "duplicate submit",
  kind: "signal",
  severity: "S1",
  status: "open",
  scenario_id: "desktop-order-idempotent",
  first_seen: "2026-12-01T00:00:00.000Z",
  last_seen: "2026-12-05T00:00:00.000Z",
  seen_runs: 2,
  seen_arms: ["human"],
  evidence: { fail_count: 2, ok_count: 0, warn_count: 0, drops: 0, sample_runs: [] },
  ...over,
});

const NOW = new Date("2026-12-11T00:00:00.000Z").getTime();

describe("priority", () => {
  it("derives from severity without spending P0", () => {
    expect(derivePriority("S1")).toBe("P1");
    expect(derivePriority("S2")).toBe("P2");
    expect(derivePriority("S3")).toBe("P3");
  });

  it("marks a derived priority as derived", () => {
    const backlog = buildBacklog([finding()], [], { now: NOW });
    expect(backlog.rows[0]!.priority).toBe("P1");
    expect(backlog.rows[0]!.priority_source).toBe("derived");
    expect(backlog.totals.derived_priority).toBe(1);
    expect(backlog.notes.join()).toContain("P0 只由人工指定");
  });

  it("marks an assigned priority as assigned", () => {
    const backlog = buildBacklog([finding()], [{ key: "SF-0001", priority: "P2", links: [] }], { now: NOW });
    expect(backlog.rows[0]!.priority).toBe("P2");
    expect(backlog.rows[0]!.priority_source).toBe("assigned");
  });
});

describe("identity", () => {
  it("prefers stable_id and falls back to finding_id for legacy files", () => {
    expect(findingKey(finding())).toBe("SF-0001");
    expect(findingKey(finding({ stable_id: "" }))).toBe("F-0001");
  });
});

describe("backlog totals", () => {
  it("counts unassigned and untriaged separately from open", () => {
    const backlog = buildBacklog([
      finding({ stable_id: "SF-1" }),
      finding({ stable_id: "SF-2", title: "input dropped", severity: "S2" }),
      finding({ stable_id: "SF-3", title: "old one", status: "fixed" }),
    ], [{ key: "SF-1", owner: "张伟", root_cause: "product", links: [] }], { now: NOW });
    expect(backlog.totals.open).toBe(2);
    expect(backlog.totals.assigned).toBe(1);
    expect(backlog.totals.unassigned).toBe(1);
    expect(backlog.totals.triaged).toBe(1);
    expect(backlog.totals.untriaged).toBe(1);
    expect(backlog.totals.by_priority).toMatchObject({ P1: 1, P2: 1 });
  });

  it("excludes fixed findings from the open counts", () => {
    const backlog = buildBacklog([finding({ status: "fixed" })], [], { now: NOW });
    expect(backlog.totals.open).toBe(0);
    expect(backlog.rows).toHaveLength(1);
  });

  it("keeps not_seen findings in the open backlog", () => {
    // "not seen in the last run" is not fixed; only an explicit verification closes a finding.
    const backlog = buildBacklog([finding({ status: "not_seen" })], [], { now: NOW });
    expect(backlog.totals.open).toBe(1);
  });

  it("separates harness-attributed defects from product ones", () => {
    const backlog = buildBacklog([finding({ stable_id: "SF-1" }), finding({ stable_id: "SF-2", title: "flaky" })], [
      { key: "SF-1", root_cause: "product", links: [] },
      { key: "SF-2", root_cause: "harness", links: [] },
    ], { now: NOW });
    expect(backlog.totals.non_product).toBe(1);
    expect(backlog.notes.join()).toContain("根因不在产品");
  });

  it("sorts unassigned first within the same priority, then oldest first", () => {
    const backlog = buildBacklog([
      finding({ stable_id: "SF-1", title: "assigned" }),
      finding({ stable_id: "SF-2", title: "unassigned" }),
    ], [{ key: "SF-1", owner: "李雷", priority: "P1", links: [] }], { now: NOW });
    expect(backlog.rows.map((row) => row.title)).toEqual(["unassigned", "assigned"]);
  });

  it("computes age from first_seen", () => {
    const backlog = buildBacklog([finding()], [], { now: NOW });
    expect(backlog.rows[0]!.age_days).toBe(10);
  });

  it("leaves age null when first_seen is unreadable", () => {
    const backlog = buildBacklog([finding({ first_seen: "nope" })], [], { now: NOW });
    expect(backlog.rows[0]!.age_days).toBeNull();
  });
});

describe("exports", () => {
  it("quotes csv cells that need it", () => {
    const backlog = buildBacklog([finding({ title: 'tricky, "quoted"\ntitle' })], [], { now: NOW });
    const csv = backlogCsv(backlog);
    const dataRow = csv.split("\n")[1]!;
    expect(csv.split("\n")[0]).toContain("priority_source");
    expect(dataRow).toContain('"tricky, ""quoted""');
  });

  it("marks derived priorities in markdown", () => {
    const backlog = buildBacklog([finding()], [], { now: NOW });
    const md = backlogMarkdown(backlog);
    expect(md).toContain("P1*");
    expect(md).toContain("优先级由 severity 推导");
  });

  it("escapes pipes in titles", () => {
    const backlog = buildBacklog([finding({ title: "a | b" })], [], { now: NOW });
    expect(backlogMarkdown(backlog)).toContain("a \\| b");
  });
});

describe("applyTriage", () => {
  it("creates a record when absent", () => {
    const records = applyTriage([], "SF-1", { owner: "张伟", priority: "P0", root_cause: "product" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ key: "SF-1", owner: "张伟", priority: "P0", root_cause: "product", links: [] });
  });

  it("leaves untouched fields alone", () => {
    const records = applyTriage([{ key: "SF-1", owner: "张伟", priority: "P0", links: [] }], "SF-1", { root_cause: "harness" });
    expect(records[0]).toMatchObject({ owner: "张伟", priority: "P0", root_cause: "harness" });
  });

  it("clears a field with null", () => {
    const records = applyTriage([{ key: "SF-1", owner: "张伟", priority: "P0", links: [] }], "SF-1", { owner: null });
    expect(records[0]!.owner).toBeUndefined();
    expect(records[0]!.priority).toBe("P0");
  });

  it("keeps keys unique", () => {
    const once = applyTriage([], "SF-1", { owner: "A" });
    const twice = applyTriage(once, "SF-1", { owner: "B" });
    expect(twice).toHaveLength(1);
    expect(twice[0]!.owner).toBe("B");
  });
});

describe("file schema", () => {
  it("defaults an empty file", () => {
    expect(TriageFileSchema.parse({ version: 1 }).records).toEqual([]);
  });

  it("rejects an unknown root cause instead of storing prose", () => {
    expect(TriageRecordSchema.safeParse({ key: "SF-1", root_cause: "it broke" }).success).toBe(false);
  });
});

describe("terminal states", () => {
  const closed = (over: Partial<import("../src/findings/triage.ts").TriageRecord> = {}) => ([{
    key: "SF-0001",
    resolution: "wontfix" as const,
    resolution_note: "产品明确不做这个入口",
    links: [],
    ...over,
  }]);

  it("refuses a closure without a reason", () => {
    // A silent sweep is indistinguishable from "nobody looked".
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "wontfix" }).success).toBe(false);
  });

  it("requires the duplicate target", () => {
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "duplicate", resolution_note: "同上" }).success).toBe(false);
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "duplicate", resolution_note: "同上", duplicate_of: "SF-0" }).success).toBe(true);
  });

  it("requires a review date for accepted risk", () => {
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "accepted_risk", resolution_note: "低频" }).success).toBe(false);
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "accepted_risk", resolution_note: "低频", review_by: "2027-03-01" }).success).toBe(true);
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "accepted_risk", resolution_note: "低频", review_by: "下个月" }).success).toBe(false);
  });

  it("refuses terminal baggage without a terminal state", () => {
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution_note: "随手写的" }).success).toBe(false);
    expect(TriageRecordSchema.safeParse({ key: "SF-1", review_by: "2027-01-01" }).success).toBe(false);
  });

  it("does not offer 'fixed' as a decision", () => {
    // Only verify / `finding fix` may write that word; a dropdown must not be able to fake it.
    expect(TriageRecordSchema.safeParse({ key: "SF-1", resolution: "fixed", resolution_note: "我修好了" }).success).toBe(false);
  });

  it("moves decided defects out of the open count without hiding them", () => {
    const backlog = buildBacklog([finding()], closed(), { now: NOW });
    expect(backlog.totals.open).toBe(0);
    expect(backlog.totals.decided).toBe(1);
    expect(backlog.rows[0]!.decided).toBe(true);
    expect(backlog.rows[0]!.resolution).toBe("wontfix");
    expect(backlog.notes.join()).toContain("已按决定关闭");
  });

  it("flags an accepted risk whose review date has passed", () => {
    const backlog = buildBacklog([finding()], closed({ resolution: "accepted_risk", review_by: "2026-12-01" }), { now: NOW });
    expect(backlog.rows[0]!.review_overdue).toBe(true);
    expect(backlog.totals.review_overdue).toBe(1);
    expect(backlog.notes.join()).toContain("已过复审日期");
  });

  it("leaves a future review date alone", () => {
    const backlog = buildBacklog([finding()], closed({ resolution: "accepted_risk", review_by: "2026-12-20" }), { now: NOW });
    expect(backlog.rows[0]!.review_overdue).toBe(false);
    expect(backlog.totals.review_overdue).toBe(0);
  });

  it("surfaces the contradiction when evidence says fixed but triage says wontfix", () => {
    const backlog = buildBacklog([finding({ status: "fixed" })], closed(), { now: NOW });
    expect(backlog.totals.fixed).toBe(1);
    expect(backlog.totals.decided).toBe(0);
    expect(backlog.notes.join()).toContain("仍写着「不修」");
  });

  it("carries the decision into the csv", () => {
    const csv = backlogCsv(buildBacklog([finding()], closed({ resolution: "duplicate", duplicate_of: "SF-0000" }), { now: NOW }));
    const header = csv.split("\n")[0]!;
    const row = csv.split("\n")[1]!;
    expect(header).toContain("resolution_note");
    expect(row).toContain("duplicate");
    expect(row).toContain("SF-0000");
  });

  it("writes the decision into the markdown table", () => {
    const md = backlogMarkdown(buildBacklog([finding()], closed({
      resolution: "accepted_risk",
      review_by: "2026-12-01",
    }), { now: NOW }));
    expect(md).toContain("accepted_risk@2026-12-01!");
  });

  it("rejects an invalid patch instead of writing a file the next read cannot parse", () => {
    expect(() => applyTriage([], "SF-1", { resolution: "wontfix" })).toThrow(/resolution_note/);
  });

  it("clears the terminal baggage when the decision is withdrawn", () => {
    const closedRecord = closed({ resolution: "accepted_risk", review_by: "2026-12-01" });
    const reopened = applyTriage(closedRecord, "SF-0001", { resolution: null });
    expect(reopened).toHaveLength(1);
    expect(reopened[0]!.resolution).toBeUndefined();
    expect(reopened[0]!.review_by).toBeUndefined();
    expect(reopened[0]!.resolution_note).toBeUndefined();
    expect(TriageRecordSchema.safeParse(reopened[0]).success).toBe(true);
  });

  it("keeps the reason when only the duplicate target changes", () => {
    const records = applyTriage(closed({ resolution: "duplicate", duplicate_of: "SF-0000" }), "SF-0001", { duplicate_of: "SF-0009" });
    expect(records[0]).toMatchObject({ resolution: "duplicate", duplicate_of: "SF-0009", resolution_note: "产品明确不做这个入口" });
  });
});
