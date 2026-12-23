import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { ScenarioSchema, type Scenario } from "../persona/schema.ts";
import type { Finding } from "./findings.ts";
import { stableFindingId } from "./findings.ts";

/**
 * Closing the loop from defect back to test asset (testing-gaps P1-8, the missing last hop).
 *
 * Triage and verify answer "is this defect real and who owns it". Nothing answered
 * "and what stops it from coming back": the run that caught it was a one-off, and the next
 * refactor had no test to fail. This drafts a regression scenario from the scenario that
 * caught the defect, keeping the assertions that were already proven to fail on the broken
 * build — a new assertion nobody has ever seen fail is not evidence of anything.
 *
 * Deliberately not generated here: `timing_hypothesis` (that is a defect hypothesis, not a
 * regression target) and `visual.gate` (a threshold inherited by accident can block releases
 * for a reason unrelated to the defect).
 */

export interface RegressionDraftInput {
  finding: Finding;
  /** The scenario that produced the finding; its assertions become the regression oracle. */
  source: Scenario;
  /** Defaults to `regress-<stable id>`; pass one to keep the file name readable. */
  id?: string;
  generatedAt?: string;
}

export interface RegressionDraft {
  scenario: Scenario;
  /** Honest caveats about how strong this regression case actually is. */
  notes: string[];
}

/** `SF-0a1b2c3d4e5f` → `regress-0a1b2c3d4e5f`: one defect, one file, stable across regenerations. */
export function regressionScenarioId(stableId: string): string {
  return `regress-${stableId.replace(/^SF-/, "").toLowerCase()}`;
}

const clone = <T>(value: T): T => structuredClone(value);

export function draftRegressionScenario(input: RegressionDraftInput): RegressionDraft {
  const { finding, source } = input;
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const notes: string[] = [];
  // Legacy findings files predate stable_id. Recompute it from the same tuple instead of
  // emitting `regress-` (one nameless file that every legacy defect would collide with).
  const stableId = finding.stable_id
    || stableFindingId(finding.scenario_id, finding.kind, finding.title);
  if (!finding.stable_id) notes.push("该 finding 没有 stable_id，已按 场景/类型/标题 重算");
  const id = input.id ?? regressionScenarioId(stableId);

  const expect = clone(source.expect);
  const steps = clone(source.steps);
  const api = clone(source.api);
  const hasHard = expect.length > 0 || steps.length > 0 || api.length > 0;

  if (!hasHard && !source.goal_judge.enabled) {
    // Refuse rather than emit a file that can only pass because nothing checks anything.
    throw new Error(
      `finding ${stableId} 来自场景 ${source.id}，它既没有硬断言也没有 goal_judge：没有可固化的判据`,
    );
  }
  if (!hasHard) {
    notes.push("源场景只有 goal_judge：这条回归用例的判定仍依赖模型自述，比硬断言弱");
  }
  if (steps.length === 0 && (source.mode === "explore" || source.mode === "ab")) {
    notes.push("源场景由 agent 探索执行：同 goal 重跑路径可能不同，复现性依赖原 persona 与 seed");
  }

  const scenario = ScenarioSchema.parse({
    id,
    app: source.app,
    feature: source.feature,
    platform: source.platform,
    mode: "regress",
    persona_refs: [...source.persona_refs],
    seed: source.seed,
    goal: source.goal,
    action_mode: source.action_mode,
    ...(source.data_override ? { data_override: clone(source.data_override) } : {}),
    expect,
    steps,
    api,
    ...(source.invariants ? { invariants: clone(source.invariants) } : {}),
    ...(source.oracle ? { oracle: source.oracle } : {}),
    goal_judge: { ...source.goal_judge },
    tags: [...new Set([...source.tags, "regression", "from-finding"])],
    requirements: [...source.requirements],
    source_finding: {
      stable_id: stableId,
      finding_id: finding.finding_id,
      title: finding.title,
      severity: finding.severity,
      seen_runs: finding.seen_runs,
      first_seen: finding.first_seen,
      source_scenario: source.id,
      generated_at: generatedAt,
    },
  });

  return { scenario, notes };
}

export function regressionScenarioYaml(draft: RegressionDraft): string {
  const source = draft.scenario.source_finding;
  const header = [
    "# 由 finding 自动生成的回归用例：expect 是抓到这个缺陷时用的判据，不要手改。",
    `# 源缺陷：${source?.stable_id ?? "?"}${source?.title ? `（${source.title}）` : ""}`,
    `# 源场景：${source?.source_scenario ?? "?"}　生成时间：${source?.generated_at ?? "?"}`,
    ...draft.notes.map((note) => `# 注意：${note}`),
    "",
  ].join("\n");
  // lineWidth: 0 keeps goal text on one line so a long Chinese goal is not wrapped mid-sentence.
  return `${header}${YAML.stringify({ version: 1, scenarios: [draft.scenario] }, { lineWidth: 0 })}`;
}

export interface WriteRegressionOptions {
  /** Overwrite an existing draft. Off by default: a silent overwrite would rewrite evidence. */
  force?: boolean;
}

export async function writeRegressionScenario(
  file: string,
  yaml: string,
  options: WriteRegressionOptions = {},
): Promise<{ file: string; overwritten: boolean }> {
  const exists = await readFile(file, "utf8").then(
    () => true,
    () => false,
  );
  if (exists && !options.force) {
    throw new Error(`${file} 已存在（确需覆盖请加 --force；重复生成同一条缺陷不会产生新证据）`);
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, yaml, "utf8");
  return { file, overwritten: exists };
}
