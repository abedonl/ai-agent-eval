import { walkFiles } from "../util/walk.ts";
import { EVAL_DIR } from "../admin/paths.ts";
import path from "node:path";
import { loadFindings, type Finding } from "./findings.ts";
import { buildBacklog, loadTriage, type Backlog } from "./triage.ts";

/**
 * Reads every `findings.json` under eval/ and merges the triage file on top.
 *
 * Skips the same directories the console skips: baselines and fixtures contain archived trees whose
 * findings are already represented by the live scenario, and counting them twice inflates the
 * backlog with defects that no longer exist.
 */
const SKIP_DIRS = new Set(["node_modules", ".git", "baselines", "fixtures", "personas", "config", "canary", "gate-smoke", "visual"]);

export const TRIAGE_FILE = path.join(EVAL_DIR, "triage", "triage.yaml");

export async function loadAllFindings(): Promise<Finding[]> {
  const files = await walkFiles(EVAL_DIR, "findings.json", { skip: SKIP_DIRS });
  const findings: Finding[] = [];
  for (const file of files) findings.push(...await loadFindings(file));
  return findings;
}

export async function currentBacklog(options: { now?: number } = {}): Promise<Backlog> {
  const [findings, records] = await Promise.all([loadAllFindings(), loadTriage(TRIAGE_FILE)]);
  return buildBacklog(findings, records, options);
}
