import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import YAML from "yaml";
import type { Finding } from "./findings.ts";

/**
 * Defect lifecycle beyond "it is open" (testing-gaps P1-8): owner, priority, root-cause class.
 *
 * Two rules keep this honest:
 *   1. A priority computed from severity is marked `priority_source: "derived"`, so a backlog of
 *      auto-prioritised items is never mistaken for a triaged one.
 *   2. Root cause is a *class* (`product` / `harness` / `test` / `env`), not prose. "不确定" is an
 *      allowed answer and is counted — a defect attributed to the harness must not be filed as a
 *      product bug, and vice versa.
 *
 * Terminal states (P1-8 follow-up) are deliberately *decisions*, never evidence: `wontfix`,
 * `duplicate`, `accepted_risk`, `not_reproducible`. "Fixed" is not among them — that word belongs
 * to `findings.status` and only `verify` or `finding fix` may write it. Collapsing the two would
 * let someone close a defect by clicking a dropdown instead of re-running the scenario, which is
 * exactly the fake-green failure this harness exists to prevent.
 */

export const TriagePrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type TriagePriority = z.infer<typeof TriagePrioritySchema>;

export const RootCauseSchema = z.enum(["product", "harness", "test", "env", "unknown"]);
export type RootCause = z.infer<typeof RootCauseSchema>;

/** Why a defect will not be fixed. Absence means it is still actionable. */
export const TriageResolutionSchema = z.enum(["wontfix", "duplicate", "accepted_risk", "not_reproducible"]);
export type TriageResolution = z.infer<typeof TriageResolutionSchema>;

const DateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式必须是 YYYY-MM-DD");

export const TriageRecordSchema = z.object({
  /** `stable_id` when the finding has one, else the legacy `finding_id`. */
  key: z.string().min(1),
  owner: z.string().min(1).optional(),
  priority: TriagePrioritySchema.optional(),
  root_cause: RootCauseSchema.optional(),
  /** Free text: the 5-whys answer, the ticket link, whatever the team uses. */
  notes: z.string().min(1).optional(),
  links: z.array(z.string().min(1)).default([]),
  updated_at: z.string().min(1).optional(),
  /** A decision to stop working on it; omitted while the defect is still expected to be fixed. */
  resolution: TriageResolutionSchema.optional(),
  /** Why. Required whenever `resolution` is set: an unexplained closure is an accidental sweep. */
  resolution_note: z.string().min(1).optional(),
  /** Key of the defect this one duplicates (same key space as `key`). */
  duplicate_of: z.string().min(1).optional(),
  /** Revisit date for `accepted_risk`; without one, "accepted" silently means "forever". */
  review_by: DateOnlySchema.optional(),
}).superRefine((record, ctx) => {
  if (record.resolution && !record.resolution_note) {
    ctx.addIssue({ code: "custom", path: ["resolution_note"], message: "标记终结必须写明理由（resolution_note）：没有理由的关闭等于悄悄抹掉缺陷" });
  }
  if (!record.resolution && (record.resolution_note || record.duplicate_of || record.review_by)) {
    ctx.addIssue({ code: "custom", path: ["resolution"], message: "写了终结理由/重复/复审日期，却没有 resolution：这条缺陷到底是开着还是关了" });
  }
  if (record.duplicate_of && record.resolution !== "duplicate") {
    ctx.addIssue({ code: "custom", path: ["duplicate_of"], message: "duplicate_of 只在 resolution: duplicate 时有意义" });
  }
  if (record.resolution === "duplicate" && !record.duplicate_of) {
    ctx.addIssue({ code: "custom", path: ["duplicate_of"], message: "resolution: duplicate 必须写出重复的缺陷 key" });
  }
  if (record.resolution === "accepted_risk" && !record.review_by) {
    ctx.addIssue({ code: "custom", path: ["review_by"], message: "接受风险必须给复审日期（review_by）：否则没人会再看它" });
  }
  if (record.review_by && record.resolution !== "accepted_risk") {
    ctx.addIssue({ code: "custom", path: ["review_by"], message: "review_by 只用于 accepted_risk" });
  }
});

export type TriageRecord = z.infer<typeof TriageRecordSchema>;

export const TriageFileSchema = z.object({
  version: z.literal(1),
  updated_at: z.string().optional(),
  records: z.array(TriageRecordSchema).default([]),
});

export type TriageFile = z.infer<typeof TriageFileSchema>;

export const findingKey = (finding: Pick<Finding, "stable_id" | "finding_id">): string =>
  finding.stable_id && finding.stable_id.length > 0 ? finding.stable_id : finding.finding_id;

/**
 * P0 is reserved for a human decision: it means "drop everything", which severity alone cannot
 * know. Mapping S1→P0 made an untriaged backlog 100% P0/P1 — the derived number looked like a
 * business commitment nobody had made, and every row screamed equally loud.
 *
 * The derived scale therefore tops out at P1 and keeps a full P1/P2/P3 spread. It exists so an
 * untriaged backlog sorts sensibly, never to replace judgement; `priority_source: "derived"`
 * stays on every row until someone actually assigns one.
 */
export function derivePriority(severity: Finding["severity"]): TriagePriority {
  if (severity === "S1") return "P1";
  if (severity === "S2") return "P2";
  return "P3";
}

export interface BacklogRow {
  key: string;
  finding_id: string;
  title: string;
  scenario_id: string;
  kind: string;
  severity: string;
  status: string;
  priority: TriagePriority;
  priority_source: "assigned" | "derived";
  owner: string | null;
  root_cause: RootCause | "untriaged";
  notes: string | null;
  links: string[];
  /** Terminal decision, if any. Null means the defect is still expected to be fixed. */
  resolution: TriageResolution | null;
  resolution_note: string | null;
  duplicate_of: string | null;
  review_by: string | null;
  /** `accepted_risk` whose revisit date has passed. */
  review_overdue: boolean;
  /** Closed by decision, so it no longer counts as open work (but is still listed). */
  decided: boolean;
  seen_runs: number;
  first_seen: string;
  last_seen: string;
  age_days: number | null;
}

export interface Backlog {
  rows: BacklogRow[];
  totals: {
    /** Actionable open defects: not fixed by evidence, not closed by decision. */
    open: number;
    /** Fixed by evidence (`verify` / `finding fix`), still listed for traceability. */
    fixed: number;
    /** Closed by a triage decision: wontfix / duplicate / accepted_risk / not_reproducible. */
    decided: number;
    assigned: number;
    unassigned: number;
    triaged: number;
    untriaged: number;
    /** Open rows whose priority came from severity, not from an explicit human decision. */
    derived_priority: number;
    by_priority: Record<TriagePriority, number>;
    /** Open defects blamed on the harness/test/env rather than the product. */
    non_product: number;
    /** `accepted_risk` rows whose review date has passed. */
    review_overdue: number;
  };
  notes: string[];
}

const daysSince = (iso: string, now: number): number | null => {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.floor((now - time) / 86_400_000));
};

const PRIORITY_ORDER: TriagePriority[] = ["P0", "P1", "P2", "P3"];

export function buildBacklog(findings: Finding[], records: TriageRecord[], options: { now?: number } = {}): Backlog {
  const now = options.now ?? Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const byKey = new Map(records.map((record) => [record.key, record]));
  const rows: BacklogRow[] = findings.map((finding): BacklogRow => {
    const key = findingKey(finding);
    const record = byKey.get(key);
    const priority = record?.priority ?? derivePriority(finding.severity);
    const resolution = record?.resolution ?? null;
    const reviewBy = record?.review_by ?? null;
    return {
      key,
      finding_id: finding.finding_id,
      title: finding.title,
      scenario_id: finding.scenario_id,
      kind: finding.kind,
      severity: finding.severity,
      status: finding.status,
      priority,
      priority_source: (record?.priority ? "assigned" : "derived") as "assigned" | "derived",
      owner: record?.owner ?? null,
      root_cause: record?.root_cause ?? "untriaged",
      notes: record?.notes ?? null,
      links: record?.links ?? [],
      resolution,
      resolution_note: record?.resolution_note ?? null,
      duplicate_of: record?.duplicate_of ?? null,
      review_by: reviewBy,
      // A date, not a timestamp: the review is late once the day has started.
      review_overdue: resolution === "accepted_risk" && reviewBy !== null && reviewBy < today,
      decided: resolution !== null,
      seen_runs: finding.seen_runs,
      first_seen: finding.first_seen,
      last_seen: finding.last_seen,
      age_days: daysSince(finding.first_seen, now),
    };
  }).sort((a, b) => {
    // Unassigned first inside the same priority: those are the ones nobody is working on.
    const byPriority = PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority);
    if (byPriority !== 0) return byPriority;
    const aAssigned = a.owner === null ? 0 : 1;
    const bAssigned = b.owner === null ? 0 : 1;
    if (aAssigned !== bAssigned) return aAssigned - bAssigned;
    return (b.age_days ?? 0) - (a.age_days ?? 0);
  });

  const fixedRows = rows.filter((row) => row.status === "fixed");
  const decidedRows = rows.filter((row) => row.status !== "fixed" && row.decided);
  // Open means "somebody still owes a fix". A decided row is not work; a fixed row is not work.
  const openRows = rows.filter((row) => row.status !== "fixed" && !row.decided);
  const by_priority = { P0: 0, P1: 0, P2: 0, P3: 0 } as Record<TriagePriority, number>;
  for (const row of openRows) by_priority[row.priority] += 1;

  const unassigned = openRows.filter((row) => row.owner === null).length;
  const untriaged = openRows.filter((row) => row.root_cause === "untriaged").length;
  const nonProduct = openRows.filter((row) => row.root_cause === "harness" || row.root_cause === "test" || row.root_cause === "env").length;
  const reviewOverdue = decidedRows.filter((row) => row.review_overdue).length;

  const notes: string[] = [];
  if (unassigned > 0) notes.push(`${unassigned}/${openRows.length} 条未关闭缺陷没有 owner：没人认领的缺陷不会被修`);
  if (untriaged > 0) notes.push(`${untriaged} 条未关闭缺陷没有根因归类，其中被记为产品缺陷的可能其实是环境问题`);
  if (nonProduct > 0) notes.push(`${nonProduct} 条缺陷根因不在产品（harness/test/env）：它们不应计入产品质量指标`);
  const derivedPriority = openRows.filter((row) => row.priority_source === "derived").length;
  if (derivedPriority > 0) {
    notes.push(`${derivedPriority}/${openRows.length} 条未关闭缺陷的优先级来自 severity 推导（最高 P1），P0 只由人工指定；请先分诊再拿优先级排期`);
  }
  if (decidedRows.length > 0) {
    const byResolution = new Map<string, number>();
    for (const row of decidedRows) byResolution.set(row.resolution!, (byResolution.get(row.resolution!) ?? 0) + 1);
    notes.push(
      `${decidedRows.length} 条缺陷已按决定关闭（不修/重复/接受风险/无法复现）：${[...byResolution].map(([value, count]) => `${value} ${count}`).join(" / ")}；`
      + `它们仍留在 findings 里，未关闭计数已排除`,
    );
  }
  if (reviewOverdue > 0) {
    const late = decidedRows.filter((row) => row.review_overdue).map((row) => `${row.key}@${row.review_by}`);
    notes.push(`${reviewOverdue} 条「接受风险」已过复审日期：${late.join(", ")}（没人复审的风险接受等于永久接受）`);
  }
  // The two sources of truth disagreeing is worth saying out loud: one of them is wrong, and
  // silently preferring either one is how a backlog starts lying.
  const contradictory = rows.filter((row) => row.status === "fixed" && row.decided);
  if (contradictory.length > 0) {
    notes.push(
      `${contradictory.length} 条缺陷已由证据判为修复，但分诊记录仍写着「不修」：${contradictory.map((row) => row.key).join(", ")}`
      + `（以 findings 状态为准，建议清掉 resolution）`,
    );
  }

  return {
    rows,
    totals: {
      open: openRows.length,
      fixed: fixedRows.length,
      decided: decidedRows.length,
      assigned: openRows.length - unassigned,
      unassigned,
      triaged: openRows.length - untriaged,
      untriaged,
      derived_priority: derivedPriority,
      by_priority,
      non_product: nonProduct,
      review_overdue: reviewOverdue,
    },
    notes,
  };
}

const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function backlogCsv(backlog: Backlog): string {
  const header = ["key", "finding_id", "title", "scenario", "severity", "status", "priority", "priority_source", "owner", "root_cause", "resolution", "resolution_note", "duplicate_of", "review_by", "seen_runs", "age_days", "notes", "links"];
  const lines = [header.join(",")];
  for (const row of backlog.rows) {
    lines.push([
      row.key, row.finding_id, row.title, row.scenario_id, row.severity, row.status,
      row.priority, row.priority_source, row.owner ?? "", row.root_cause,
      row.resolution ?? "", row.resolution_note ?? "", row.duplicate_of ?? "", row.review_by ?? "",
      row.seen_runs, row.age_days ?? "", row.notes ?? "", row.links.join(" "),
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export function backlogMarkdown(backlog: Backlog): string {
  const lines = [
    `# 缺陷台账`,
    "",
    `未关闭 ${backlog.totals.open} 条：P0 ${backlog.totals.by_priority.P0} / P1 ${backlog.totals.by_priority.P1} / P2 ${backlog.totals.by_priority.P2} / P3 ${backlog.totals.by_priority.P3}`,
    `已分派 ${backlog.totals.assigned} 条，未分派 ${backlog.totals.unassigned} 条；已归因 ${backlog.totals.triaged} 条，未归因 ${backlog.totals.untriaged} 条`,
    `其中 ${backlog.totals.derived_priority} 条优先级由 severity 推导（最高 P1），P0 只由人工指定`,
    `已按决定关闭 ${backlog.totals.decided} 条，已由证据判为修复 ${backlog.totals.fixed} 条（都不计入未关闭）`,
    "",
    "| 优先级 | 状态 | 未关闭 | 结论 | 负责人 | 根因 | 天数 | 场景 | 标题 |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const row of backlog.rows) {
    const verdict = row.resolution === null
      ? "—"
      : row.resolution + (row.review_by ? `@${row.review_by}${row.review_overdue ? "!" : ""}` : "") + (row.duplicate_of ? `→${row.duplicate_of}` : "");
    lines.push([
      row.priority + (row.priority_source === "derived" ? "*" : ""),
      row.status,
      String(row.seen_runs),
      verdict,
      row.owner ?? "—",
      row.root_cause,
      row.age_days === null ? "—" : String(row.age_days),
      row.scenario_id,
      row.title.replace(/\|/g, "\\|"),
    ].map((cell) => ` ${cell} `).join("|").replace(/^/, "|").concat("|"));
  }
  if (backlog.notes.length > 0) {
    lines.push("", "## 注意", "");
    for (const note of backlog.notes) lines.push(`- ${note}`);
  }
  lines.push("", "\\* 优先级由 severity 推导，未经人工分诊（最高 P1；P0 需人工指定）。", "「结论」列不带 ! 的 @ 日期是待复审日，带 ! 表示已过期；→ 指向被重复的缺陷 key。");
  return `${lines.join("\n")}\n`;
}

export async function loadTriage(file: string): Promise<TriageRecord[]> {
  try {
    const parsed = TriageFileSchema.parse(YAML.parse(await readFile(file, "utf8")) ?? { version: 1 });
    return parsed.records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function saveTriage(file: string, records: TriageRecord[]): Promise<void> {
  const payload: TriageFile = { version: 1, updated_at: new Date().toISOString(), records };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, YAML.stringify(payload, { lineWidth: 0 }), "utf8");
}

/** Applies a partial update, creating the record when absent. `null` clears a field. */
export function applyTriage(
  records: TriageRecord[],
  key: string,
  patch: {
    owner?: string | null;
    priority?: TriagePriority | null;
    root_cause?: RootCause | null;
    notes?: string | null;
    links?: string[];
    resolution?: TriageResolution | null;
    resolution_note?: string | null;
    duplicate_of?: string | null;
    review_by?: string | null;
  },
): TriageRecord[] {
  const existing = records.find((record) => record.key === key);
  // `null` means "clear this field", `undefined` means "leave it alone" — the difference matters
  // when someone un-assigns an owner by mistake and then wants to undo it.
  const owner = patch.owner === null ? undefined : patch.owner ?? existing?.owner;
  const priority = patch.priority === null ? undefined : patch.priority ?? existing?.priority;
  const rootCause = patch.root_cause === null ? undefined : patch.root_cause ?? existing?.root_cause;
  const notes = patch.notes === null ? undefined : patch.notes ?? existing?.notes;
  const resolution = patch.resolution === null ? undefined : patch.resolution ?? existing?.resolution;
  // Clearing the terminal state clears its baggage too. Keeping `review_by` after someone reopens
  // a defect would make the schema reject the file on the next read — and, worse, would leave a
  // stale date implying a decision that no longer exists.
  const resolutionNote = resolution === undefined
    ? undefined
    : patch.resolution_note === null ? undefined : patch.resolution_note ?? existing?.resolution_note;
  const duplicateOf = resolution === undefined || resolution !== "duplicate"
    ? undefined
    : patch.duplicate_of === null ? undefined : patch.duplicate_of ?? existing?.duplicate_of;
  const reviewBy = resolution === undefined || resolution !== "accepted_risk"
    ? undefined
    : patch.review_by === null ? undefined : patch.review_by ?? existing?.review_by;
  const merged: TriageRecord = {
    key,
    links: patch.links ?? existing?.links ?? [],
    updated_at: new Date().toISOString(),
    ...(owner ? { owner } : {}),
    ...(priority ? { priority } : {}),
    ...(rootCause ? { root_cause: rootCause } : {}),
    ...(notes ? { notes } : {}),
    ...(resolution ? { resolution } : {}),
    ...(resolutionNote ? { resolution_note: resolutionNote } : {}),
    ...(duplicateOf ? { duplicate_of: duplicateOf } : {}),
    ...(reviewBy ? { review_by: reviewBy } : {}),
  };
  // Validated here, not at save time: a record that only fails when read back would leave a file
  // that the next `npm run triage` cannot parse at all.
  TriageRecordSchema.parse(merged);
  const others = records.filter((record) => record.key !== key);
  return [...others, merged].sort((a, b) => a.key.localeCompare(b.key));
}
