import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "../util/hash.ts";
import type { MergedTree } from "../tree/tree.ts";

export type FindingStatus = "open" | "regressed" | "fixed" | "not_seen";

export interface Finding {
  finding_id: string;
  /**
   * Cross-run stable identity (plan §7): sha256(scenario|kind|normalized label),
   * deliberately WITHOUT the timing_hypothesis.defect salt. Element refs, run
   * numbers and defect wording may drift across fixes; stable_id does not.
   * CI red-node gates and regress compare stable_id, not finding_id.
   */
  stable_id: string;
  /** Every red node that belongs to this defect; branches differ but the defect is one. */
  node_ids: string[];
  title: string;
  defect?: string;
  kind: "signal" | "outcome" | "act" | "observe" | "root";
  severity: "S1" | "S2" | "S3";
  status: FindingStatus;
  scenario_id: string;
  first_seen: string;
  last_seen: string;
  seen_runs: number;
  seen_arms: string[];
  evidence: { fail_count: number; ok_count: number; warn_count: number; drops: number; sample_runs: string[] };
  /** Set only by a verifier rerun; existence of the defect is not the same as "fixed". */
  verification?: {
    verdict: "confirmed" | "refuted" | "inconclusive";
    verified_at: string;
    criterion: string;
    trials: Array<{ run_id: string; drops: number; outcome: string; duration_ms: number; error?: string }>;
  };
}

export interface FindingsFile {
  version: 1;
  scenario_id: string;
  updated_at: string;
  findings: Finding[];
}

/** Run-specific numbers stay out of identity: "dropped 30 chars" and "dropped 21" are one defect. */
const defectKey = (label: string) => label.replace(/\d+/g, "#");
const findingId = (key: string, defect: string | undefined) =>
  `F-${sha256Hex(`${key}|${defect ?? ""}`).slice(0, 8)}`;
/** Stable identity excludes defect salt and run-specific numbers. */
export const stableFindingId = (scenarioId: string, kind: string, label: string) =>
  `SF-${sha256Hex(`${scenarioId}|${kind}|${defectKey(label)}`).slice(0, 12)}`;

/** Red nodes become findings, grouped by (defect, normalized label) so branches share one record. */
export function deriveFindings(merged: MergedTree): Finding[] {
  const now = new Date().toISOString();
  const groups = new Map<string, Finding>();
  for (const node of merged.nodes) {
    if (node.status !== "fail") continue;
    const key = `${node.kind}|${defectKey(node.label)}`;
    const failed = node.occurrences.filter((item) => item.status === "fail");
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        finding_id: findingId(key, merged.defect),
        stable_id: stableFindingId(merged.scenario_id, node.kind, node.label),
        node_ids: [node.id],
        title: defectKey(node.label),
        defect: merged.defect,
        kind: node.kind,
        severity: node.kind === "outcome" ? "S1" : "S2",
        status: "open",
        scenario_id: merged.scenario_id,
        first_seen: now,
        last_seen: now,
        seen_runs: failed.length,
        seen_arms: [...new Set(failed.map((item) => item.arm))],
        evidence: {
          fail_count: node.fail_count,
          ok_count: node.ok_count,
          warn_count: node.warn_count,
          drops: node.drops,
          sample_runs: failed.slice(0, 3).map((item) => item.run_id),
        },
      });
    } else {
      group.node_ids.push(node.id);
      group.seen_runs += node.fail_count;
      group.seen_arms = [...new Set([...group.seen_arms, ...failed.map((item) => item.arm)])];
      group.evidence.fail_count += node.fail_count;
      group.evidence.ok_count += node.ok_count;
      group.evidence.warn_count += node.warn_count;
      group.evidence.drops = Math.max(group.evidence.drops, node.drops);
      group.evidence.sample_runs.push(...failed.slice(0, 3).map((item) => item.run_id));
    }
  }
  for (const group of groups.values()) group.evidence.sample_runs = [...new Set(group.evidence.sample_runs)].slice(0, 5);
  return [...groups.values()];
}

/**
 * Findings are only auto-marked open/regressed/not_seen. "fixed" is never inferred:
 * it needs a verifier rerun, so an explicit fixed record stays fixed unless it reappears.
 */
export function upsertFindings(existing: Finding[], derived: Finding[]): Finding[] {
  const now = new Date().toISOString();
  // Match by stable_id first (finding_id carries the defect salt and drifts after a fix).
  // Legacy files without stable_id still match by finding_id.
  const byStable = new Map(existing.filter((f) => f.stable_id).map((f) => [f.stable_id, f]));
  const byLegacy = new Map(existing.filter((f) => !f.stable_id).map((f) => [f.finding_id, f]));
  const merged: Finding[] = [];
  for (const finding of derived) {
    const previous = byStable.get(finding.stable_id) ?? byLegacy.get(finding.finding_id);
    if (previous) {
      byStable.delete(previous.stable_id);
      byLegacy.delete(previous.finding_id);
    }
    merged.push({
      ...finding,
      first_seen: previous?.first_seen ?? finding.first_seen,
      last_seen: now,
      // 仍然复现的发现：曾经修好过的保持 regressed（否则 verify 刚判出的「修复没保住」会被
      // 下一次普通运行抹成 open，这条信息只活一次运行），其余回到 open。
      status: previous && (previous.status === "fixed" || previous.status === "regressed")
        ? "regressed"
        : "open",
      verification: previous?.verification,
    });
  }
  for (const stale of [...byStable.values(), ...byLegacy.values()]) {
    merged.push({ ...stale, status: stale.status === "fixed" ? "fixed" : "not_seen" });
  }
  return merged.sort((a, b) => a.stable_id.localeCompare(b.stable_id));
}

/** Attaches finding identity back onto every red node so the tree and the file agree. */
export function attachFindings(merged: MergedTree, findings: Finding[]): void {
  const byNode = new Map<string, Finding>();
  for (const finding of findings) {
    for (const nodeId of finding.node_ids) byNode.set(nodeId, finding);
  }
  for (const node of merged.nodes) {
    const finding = byNode.get(node.id);
    if (!finding) continue;
    node.finding_id = finding.finding_id;
    node.finding_status = finding.status;
    node.severity = finding.severity;
  }
}

/**
 * Explicit "fix landed" entry (plan §7 finding → fix → regress → fixed).
 * Deliberately NOT part of verify/derive: only a human/CI regress pass may mark fixed.
 */
export function markFindingFixed(findings: Finding[], selector: { stable_id?: string; finding_id?: string }): Finding[] {
  let matched = false;
  const updated = findings.map((finding) => {
    const hit = (selector.stable_id && finding.stable_id === selector.stable_id)
      || (selector.finding_id && finding.finding_id === selector.finding_id);
    if (!hit) return finding;
    matched = true;
    return { ...finding, status: "fixed" as FindingStatus, last_seen: new Date().toISOString() };
  });
  if (!matched) {
    throw new Error(`Finding not found: ${selector.stable_id ?? selector.finding_id}`);
  }
  return updated;
}

/**
 * A verification rerun is evidence about existence, so it must also move the workflow state —
 * otherwise the table shows "未复现" next to "待处理" forever and the loop stays open in the UI.
 *
 * - confirmed on a fixed finding → the fix did not hold, i.e. a regression;
 * - confirmed on a not_seen finding → it is visible again;
 * - refuted keeps `fixed` (the fix was verified) and otherwise means "not seen any more";
 * - inconclusive evidence changes nothing.
 */
export function statusAfterVerdict(
  status: FindingStatus,
  verdict: "confirmed" | "refuted" | "inconclusive",
): FindingStatus {
  if (verdict === "inconclusive") return status;
  if (verdict === "confirmed") {
    if (status === "fixed") return "regressed";
    if (status === "not_seen") return "open";
    return status;
  }
  return status === "fixed" ? "fixed" : "not_seen";
}

export async function loadFindings(file: string): Promise<Finding[]> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as FindingsFile;
    return parsed.findings ?? [];
  } catch {
    return [];
  }
}

export async function saveFindings(file: string, scenarioId: string, findings: Finding[]): Promise<void> {
  const payload: FindingsFile = {
    version: 1,
    scenario_id: scenarioId,
    updated_at: new Date().toISOString(),
    findings,
  };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(payload, null, 2));
}
