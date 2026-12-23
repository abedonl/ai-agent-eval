import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { walkFiles } from "../util/walk.ts";
import {
  FEEDBACK_KIND_LABEL,
  SEVERITY_RANK,
  dedupeFeedback,
  type FeedbackKind,
  type FeedbackRecord,
  type FeedbackSeverity,
} from "./schema.ts";

/**
 * Aggregates per-run notes into one requirement pool. Grouping is by `feedback_id`
 * (kind + normalized wording), so the same complaint across runs and apps is one line item,
 * and the reader sees how often it hurt and where.
 */

export interface FeedbackOccurrence extends FeedbackRecord {
  run_id: string;
  outcome: string;
  started_at: string;
}

export interface FeedbackGroup {
  key: string;
  kind: FeedbackKind;
  severity: FeedbackSeverity;
  summary: string;
  occurrences: number;
  apps: string[];
  scenarios: string[];
  run_ids: string[];
  details: string[];
  suggestions: string[];
  where: string[];
  first_seen: string;
  last_seen: string;
}

export interface FeedbackStats {
  records: number;
  groups: number;
  friction: number;
  feature: number;
  blocker: number;
  major: number;
  minor: number;
  runs: number;
  apps: number;
}

export interface FeedbackPool {
  version: 1;
  generated_at: string;
  stats: FeedbackStats;
  groups: FeedbackGroup[];
}

const SKIP = new Set(["node_modules", ".git"]);
const SEVERITY_LABEL: Record<FeedbackSeverity, string> = { blocker: "阻断", major: "主要", minor: "次要" };
const MAX_EVIDENCE = 5;

function uniquePush(list: string[], value: string | undefined): void {
  if (!value || list.includes(value)) return;
  list.push(value);
}

export function groupFeedback(items: FeedbackOccurrence[]): FeedbackGroup[] {
  const groups = new Map<string, FeedbackGroup>();
  const ordered = [...items].sort((a, b) => a.at.localeCompare(b.at));
  for (const item of ordered) {
    let group = groups.get(item.feedback_id);
    if (!group) {
      group = {
        key: item.feedback_id,
        kind: item.kind,
        severity: item.severity,
        summary: item.summary,
        occurrences: 0,
        apps: [],
        scenarios: [],
        run_ids: [],
        details: [],
        suggestions: [],
        where: [],
        first_seen: item.at,
        last_seen: item.at,
      };
      groups.set(item.feedback_id, group);
    }
    group.occurrences += 1;
    if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[group.severity]) group.severity = item.severity;
    uniquePush(group.apps, item.app);
    uniquePush(group.scenarios, item.scenario_id);
    uniquePush(group.run_ids, item.run_id);
    if (group.details.length < MAX_EVIDENCE) uniquePush(group.details, item.detail);
    if (group.suggestions.length < MAX_EVIDENCE) uniquePush(group.suggestions, item.suggestion);
    uniquePush(group.where, item.where);
    if (item.at > group.last_seen) group.last_seen = item.at;
  }
  return [...groups.values()].sort((a, b) => (
    SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
    || b.occurrences - a.occurrences
    || b.last_seen.localeCompare(a.last_seen)
    || a.summary.localeCompare(b.summary)
  ));
}

function statsOf(items: FeedbackOccurrence[], groups: FeedbackGroup[]): FeedbackStats {
  return {
    records: items.length,
    groups: groups.length,
    friction: groups.filter((group) => group.kind === "friction").length,
    feature: groups.filter((group) => group.kind === "feature").length,
    blocker: groups.filter((group) => group.severity === "blocker").length,
    major: groups.filter((group) => group.severity === "major").length,
    minor: groups.filter((group) => group.severity === "minor").length,
    runs: new Set(items.map((item) => item.run_id)).size,
    apps: new Set(items.map((item) => item.app).filter(Boolean)).size,
  };
}

/**
 * Reads `feedback` straight out of run.json. Nothing is duplicated on disk, so the pool can
 * never drift from the runs it came from.
 */
export async function collectFeedback(options: { evalDir?: string } = {}): Promise<{
  items: FeedbackOccurrence[];
  groups: FeedbackGroup[];
  stats: FeedbackStats;
}> {
  const evalDir = options.evalDir ?? path.join(ROOT, "eval");
  const files = await walkFiles(evalDir, "run.json", { maxDepth: 12, skip: SKIP });
  const items: FeedbackOccurrence[] = [];
  for (const file of files) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const list = Array.isArray(raw.feedback) ? (raw.feedback as FeedbackRecord[]) : [];
    if (!list.length) continue;
    const runId = typeof raw.run_id === "string" ? raw.run_id : path.basename(path.dirname(file));
    const outcome = typeof raw.outcome === "string" ? raw.outcome : "unknown";
    const startedAt = typeof raw.started_at === "string" ? raw.started_at : "";
    const scenario = (raw.scenario ?? {}) as Record<string, unknown>;
    for (const record of dedupeFeedback(list)) {
      items.push({
        ...record,
        app: record.app ?? (typeof raw.app === "string" ? raw.app : undefined),
        scenario_id: record.scenario_id ?? (typeof scenario.id === "string" ? scenario.id : undefined),
        run_id: runId,
        outcome,
        started_at: startedAt,
      });
    }
  }
  const groups = groupFeedback(items);
  return { items, groups, stats: statsOf(items, groups) };
}

function evidenceLine(group: FeedbackGroup): string {
  const parts = [`出现 **${group.occurrences}** 次`];
  if (group.scenarios.length) parts.push(`${group.scenarios.length} 个场景`);
  if (group.apps.length) parts.push(group.apps.join("、"));
  return parts.join(" · ");
}

export function renderFeedbackMarkdown(
  groups: FeedbackGroup[],
  stats: FeedbackStats,
  generatedAt = new Date().toISOString(),
): string {
  const lines = [
    "# 需求池",
    "",
    `- 生成时间：${generatedAt}`,
    `- 来源：${stats.runs} 次运行 · ${stats.apps} 个应用`,
    `- 条目：${stats.groups} 条（体验摩擦 ${stats.friction} · 功能缺失 ${stats.feature}）`,
    `- 严重度：阻断 ${stats.blocker} · 主要 ${stats.major} · 次要 ${stats.minor}`,
    "",
    "> 由 agent 在运行中通过 `note_feedback` 记录，按「类型 + 归一化措辞」去重合并。",
  ];
  if (!groups.length) {
    lines.push("", "暂无记录。运行中的 agent 遇到体验问题或缺失功能时会自动写入。");
    return `${lines.join("\n")}\n`;
  }
  // Requirements can be shared by several apps (the same wording dedupes across targets),
  // so the per-target table counts hits, not distinct groups.
  const byApp = new Map<string, { groups: number; hits: number; blocker: number; major: number; minor: number }>();
  for (const group of groups) {
    for (const app of group.apps.length ? group.apps : ["(未标注)"]) {
      const acc = byApp.get(app) ?? { groups: 0, hits: 0, blocker: 0, major: 0, minor: 0 };
      acc.groups += 1;
      acc.hits += group.occurrences;
      if (group.severity === "blocker") acc.blocker += 1;
      if (group.severity === "major") acc.major += 1;
      if (group.severity === "minor") acc.minor += 1;
      byApp.set(app, acc);
    }
  }
  lines.push(
    "",
    "## 按测试对象",
    "",
    "| 测试对象 | 命中条目 | 记录次数 | 阻断 | 主要 | 次要 |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...[...byApp.entries()].sort((a, b) => b[1].hits - a[1].hits)
      .map(([app, acc]) => `| ${app} | ${acc.groups} | ${acc.hits} | ${acc.blocker} | ${acc.major} | ${acc.minor} |`),
  );
  for (const kind of ["friction", "feature"] as const) {
    const rows = groups.filter((group) => group.kind === kind);
    lines.push("", `## ${FEEDBACK_KIND_LABEL[kind]}（${rows.length}）`);
    if (!rows.length) {
      lines.push("", "暂无。");
      continue;
    }
    for (const group of rows) {
      lines.push("", `### [${SEVERITY_LABEL[group.severity]}] ${group.summary}`, "", `- ${evidenceLine(group)}`, `- 测试对象：${group.apps.join("、") || "未标注"}`);
      if (group.where.length) lines.push(`- 位置：${group.where.join("、")}`);
      for (const detail of group.details.slice(0, 2)) lines.push(`- 场景还原：${detail}`);
      for (const suggestion of group.suggestions.slice(0, 2)) lines.push(`- 期望：${suggestion}`);
      lines.push(`- 证据：${group.run_ids.slice(0, 8).map((id) => `\`${id}\``).join(" ") || "—"}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Writes pool.json (for the console) and pool.md (for humans and issue trackers). */
export async function writeFeedbackPool(options: {
  evalDir?: string;
  outDir?: string;
  now?: Date;
} = {}): Promise<{
  out: string;
  markdown: string;
  stats: FeedbackStats;
  groups: FeedbackGroup[];
}> {
  const evalDir = options.evalDir ?? path.join(ROOT, "eval");
  const outDir = options.outDir ?? path.join(evalDir, "feedback");
  const { groups, stats } = await collectFeedback({ evalDir });
  const generatedAt = (options.now ?? new Date()).toISOString();
  const payload: FeedbackPool = { version: 1, generated_at: generatedAt, stats, groups };
  const jsonFile = path.join(outDir, "pool.json");
  const mdFile = path.join(outDir, "pool.md");
  await mkdir(outDir, { recursive: true });
  await writeFile(jsonFile, JSON.stringify(payload, null, 2));
  await writeFile(mdFile, renderFeedbackMarkdown(groups, stats, generatedAt));
  return { out: jsonFile, markdown: mdFile, stats, groups };
}
