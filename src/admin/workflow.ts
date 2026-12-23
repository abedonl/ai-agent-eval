import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { EVAL_DIR, getRunDetail, listScenarios } from "./data.ts";
import { walkFiles } from "../util/walk.ts";
import { loadFindings, saveFindings, type FindingStatus } from "../findings/findings.ts";
import { buildTrees, mergeTrees } from "../tree/tree.ts";
import { latestPassing, saveBaseline, type BaselineRecord } from "../baseline/baseline.ts";
import { readRunForRegress } from "../regress/read-run.ts";
import { compareRegress, type RegressComparison } from "../regress/compare.ts";

/**
 * The red-node workflow the CLI already had, exposed as console operations:
 * save a passing run as a baseline, compare a later run against it, and list/action findings.
 * Every function reads or writes the same files the CLI uses — no second source of truth.
 */

const SKIP_DIRS = new Set(["node_modules", ".git", "probe-ui", "baselines", "fixtures", "personas", "config", "canary", "gate-smoke"]);

export class WorkflowError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface FindingView {
  finding_id: string;
  stable_id: string;
  title: string;
  defect?: string;
  kind: string;
  severity: string;
  status: FindingStatus;
  scenario_id: string;
  app: string;
  seen_runs: number;
  last_seen: string;
  sample_runs: string[];
  fail_count: number;
  drops: number;
  verification_verdict: string | null;
  verification_at: string | null;
  criterion: string | null;
  trials: number;
  file: string;
}

/** Old tree builders left bare `#` placeholders in finding titles; keep those archives readable. */
function readableFindingTitle(title: string): string {
  return title
    .replace(/（#\s*条验收未通过）/, "（验收未通过）")
    .replace(/≥\s*#/, "≥ 预期值")
    .replace(/attempts=#/, "attempts 异常")
    .replace(/duplicate submit #/, "duplicate submit")
    .replace(/input dropped # chars/, "input dropped（字符数未记录）");
}

export async function listFindings(): Promise<FindingView[]> {
  const [files, scenarios] = await Promise.all([
    walkFiles(EVAL_DIR, "findings.json", { skip: SKIP_DIRS }),
    listScenarios(),
  ]);
  const appByScenario = new Map(scenarios.map((scenario) => [scenario.id, scenario.app]));
  const out: FindingView[] = [];
  for (const file of files) {
    for (const finding of await loadFindings(file)) {
      out.push({
        finding_id: finding.finding_id,
        stable_id: finding.stable_id,
        title: readableFindingTitle(finding.title),
        defect: finding.defect,
        kind: finding.kind,
        severity: finding.severity,
        status: finding.status,
        scenario_id: finding.scenario_id,
        app: appByScenario.get(finding.scenario_id) ?? "",
        seen_runs: finding.seen_runs,
        last_seen: finding.last_seen,
        sample_runs: finding.evidence.sample_runs,
        fail_count: finding.evidence.fail_count,
        drops: finding.evidence.drops,
        verification_verdict: finding.verification?.verdict ?? null,
        verification_at: finding.verification?.verified_at ?? null,
        criterion: finding.verification?.criterion ?? null,
        trials: finding.verification?.trials.length ?? 0,
        file: path.relative(ROOT, file).replace(/\\/g, "/"),
      });
    }
  }
  return out.sort((a, b) => b.last_seen.localeCompare(a.last_seen));
}

/** Validate a console-supplied findings path: it must be an existing findings.json inside eval/. */
export async function resolveFindingsFile(rel: string): Promise<string> {
  if (!rel || path.basename(rel) !== "findings.json") {
    throw new WorkflowError("findings_file 必须是 findings.json", 400);
  }
  const requested = path.resolve(ROOT, rel);
  const real = await realpath(requested).catch(() => null);
  const root = await realpath(EVAL_DIR);
  if (!real || !real.startsWith(root + path.sep)) {
    throw new WorkflowError("findings_file 必须位于 eval/ 内", 403);
  }
  return real;
}

async function runDirOf(runId: string): Promise<{ dir: string; id: string; scenarioId: string }> {
  const detail = await getRunDetail(runId).catch(() => null);
  if (!detail) throw new WorkflowError(`未知运行：${runId}`, 404);
  return {
    dir: path.join(ROOT, detail.summary.dir),
    id: detail.summary.run_id || detail.summary.id,
    scenarioId: detail.summary.scenario_id,
  };
}

/** Same semantics as `baseline save`: keyed by harness_version, append-only, red nodes from tree. */
export async function saveBaselineForRun(runId: string): Promise<{ record: BaselineRecord; key: string }> {
  const run = await runDirOf(runId);
  const raw = JSON.parse(await readFile(path.join(run.dir, "run.json"), "utf8")) as {
    run_id?: string;
    outcome?: string;
    scenario?: { id?: string };
    persona?: { id?: string };
    harness_version?: string;
    model_fingerprint?: string;
  };
  const key = raw.harness_version;
  if (!key) {
    throw new WorkflowError("该 run 没有 harness_version，无法作为回归基线（老 run 需手动指定）", 400);
  }
  const trees = await buildTrees(path.dirname(run.dir), raw.scenario?.id ?? run.scenarioId).catch(() => []);
  const merged = mergeTrees(trees);
  let findingStates: Record<string, string> = {};
  try {
    const file = JSON.parse(await readFile(path.join(run.dir, "findings.json"), "utf8")) as {
      findings?: Array<{ finding_id: string; status: string }>;
    };
    findingStates = Object.fromEntries((file.findings ?? []).map((item) => [item.finding_id, item.status]));
  } catch {
    findingStates = {};
  }
  const record = await saveBaseline(ROOT, {
    key,
    scenario_id: raw.scenario?.id ?? merged.scenario_id ?? run.scenarioId,
    persona_id: raw.persona?.id ?? merged.persona_id,
    run_id: raw.run_id ?? run.id,
    outcome: raw.outcome ?? "unknown",
    model_fingerprint: raw.model_fingerprint,
    merged,
    finding_states: findingStates,
  });
  return { record, key };
}

export async function compareRunToBaseline(runId: string, key?: string): Promise<RegressComparison & {
  key: string;
  baseline_run: string;
  current_run: string;
}> {
  const run = await runDirOf(runId);
  const current = await readRunForRegress(run.dir);
  const resolvedKey = key || current.run.harness_version;
  if (!resolvedKey) throw new WorkflowError("无法从 run 推断基线 key，请显式传入 key", 400);
  // key 只是 harness_version，同一版本下可能有多个场景的基线，必须按当前 run 的场景收窄，
  // 否则会拿另一个场景的基线做对比（红节点 id 完全不同，结论不可信）。
  const baseline = await latestPassing(ROOT, resolvedKey, {
    scenario_id: current.run.scenario?.id ?? run.scenarioId,
    persona_id: current.run.persona?.id,
  });
  if (!baseline) {
    throw new WorkflowError(`还没有 ${resolvedKey} 在该场景下的通过基线：先在该 run 上保存基线`, 409);
  }
  const comparison = compareRegress({
    baseline,
    current: {
      outcome: current.run.outcome,
      finding_states: current.finding_states,
      action_sequence: current.action_sequence,
    },
  });
  return {
    key: resolvedKey,
    baseline_run: baseline.run_id,
    current_run: current.run.run_id,
    ...comparison,
  };
}

const STATUSES = new Set<FindingStatus>(["open", "regressed", "fixed", "not_seen"]);

export async function setFindingStatus(
  rel: string,
  findingId: string,
  status: string,
): Promise<{ finding_id: string; status: FindingStatus; file: string }> {
  if (!STATUSES.has(status as FindingStatus)) {
    throw new WorkflowError("状态只能是 open / regressed / fixed / not_seen", 400);
  }
  const file = await resolveFindingsFile(rel);
  const raw = JSON.parse(await readFile(file, "utf8")) as { scenario_id?: string };
  const findings = await loadFindings(file);
  const target = findings.find((item) => item.finding_id === findingId);
  if (!target) throw new WorkflowError(`findings 中没有 ${findingId}`, 404);
  const updated = findings.map((item) => item.finding_id === findingId ? { ...item, status: status as FindingStatus } : item);
  await saveFindings(file, raw.scenario_id ?? target.scenario_id, updated);
  return { finding_id: findingId, status: status as FindingStatus, file: rel };
}
