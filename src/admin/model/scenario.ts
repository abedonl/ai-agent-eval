import { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { ROOT } from "../../config/load.ts";
import { assertOracleHasExpects, ORACLES, parseExpects, readExpects } from "../../scenarios/assertions.ts";
import { ScenarioInputError } from "../../scenarios/messages.ts";
import { parseSteps, readSteps, type Step } from "../../scenarios/steps.ts";
import { EVAL_DIR, relFromRoot } from "../paths.ts";
import type { Expect } from "../../config/schema.ts";

/** Read model for the scenario library: one row per scenario entry in a YAML file. */

export type ScenarioTier = "generic" | "curated" | "generated";

export interface ScenarioInfo {
  id: string;
  app: string;
  platform: string;
  mode: string;
  oracle: string;
  goal: string;
  tags: string[];
  seeds: number;
  persona: string;
  file: string;
  /** generic = reusable (app: *) · curated = hand-written or console-created · generated = discover plan. */
  tier: ScenarioTier;
  generated: boolean;
  /** For an experiment variant, the base scenario id it is derived from ("x-ab", "x-assertions", …). */
  base?: string;
  /** Which dimension this variant changes, shown next to the base in the library. */
  variant_of?: string;
  /** How many hard assertions the scenario declares; 0 means the model judge decides alone. */
  expect_count: number;
  /** Non-zero means this scenario runs a fixed script instead of an exploratory agent. */
  step_count: number;
}

/** The library is generic-first: reusable scenarios, then human-written ones, then discover plans. */
function tierOf(raw: Record<string, unknown>, file: string): ScenarioTier {
  const rel = file.split(path.sep).join("/");
  if (rel.includes("/generated/")) return "generated";
  return raw.app === "*" ? "generic" : "curated";
}

const TIER_RANK = new Map<ScenarioTier, number>([["generic", 0], ["curated", 1], ["generated", 2]]);

/**
 * Experiment variants keep a base scenario's goal verbatim and differ only in the harness
 * dimension (oracle, mode, app, action_mode). Without this, the library shows a wall of
 * identical goal text; the console groups them under the base instead.
 */
function markVariants(list: ScenarioInfo[]): void {
  // 同一句业务目标常被拆成多条场景（换 oracle / mode / app 的 harness 变体），平铺时看起来像
  // "同一文案出现很多次"。按归一化 goal 文案分组折叠：组内选一条作基准，其余标成变体并注明
  // 它改了哪一维。归一化去掉 planner 附在 goal 末尾的「判定要点：…」尾巴（那是给 judge 的提示，
  // 不影响这条场景的业务意图），其余空白也压成单格。
  const norm = (goal: string): string =>
    goal.replace(/\s+/g, " ").replace(/\s*判定要点[:：].*$/, "").trim();
  const families = new Map<string, ScenarioInfo[]>();
  for (const row of list) {
    const key = norm(row.goal);
    if (!key) continue;
    families.set(key, [...(families.get(key) ?? []), row]);
  }
  for (const family of families.values()) {
    if (family.length < 2) continue;
    // 基准 = id 最短的一条（变体 id 通常更长：create-ab / create-assertions / …）。
    const base = family.reduce((shortest, row) => (row.id.length < shortest.id.length ? row : shortest));
    for (const row of family) {
      if (row === base) continue;
      const parts: string[] = [];
      if (row.oracle !== base.oracle) parts.push(`oracle=${row.oracle}`);
      if (row.mode !== base.mode) parts.push(`mode=${row.mode}`);
      if (row.app !== base.app) parts.push(`app=${row.app}`);
      row.base = base.id;
      row.variant_of = parts.length ? parts.join(" · ") : "同文案 · 判定差异";
    }
  }
}

let scenarioListCache: { at: number; list: ScenarioInfo[] } | null = null;

export async function listScenarios(force = false): Promise<ScenarioInfo[]> {
  if (!force && scenarioListCache && Date.now() - scenarioListCache.at < 10_000) return scenarioListCache.list;
  const dir = path.join(EVAL_DIR, "scenarios");
  const yamlFiles: string[] = [];
  async function collect(current: string, depth: number): Promise<void> {
    if (depth > 2) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name === "legacy") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await collect(full, depth + 1);
      else if (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")) yamlFiles.push(full);
    }
  }
  await collect(dir, 0);
  const list: ScenarioInfo[] = [];
  for (const file of yamlFiles) {
    let parsed;
    try {
      parsed = YAML.parse(await readFile(file, "utf8")) as { scenarios?: Array<Record<string, unknown>> };
    } catch {
      continue;
    }
    for (const raw of parsed.scenarios ?? []) {
      const tags = Array.isArray(raw.tags) ? (raw.tags as string[]) : [];
      const tier = tierOf(raw, file);
      list.push({
        id: String(raw.id ?? ""),
        app: String(raw.app ?? ""),
        platform: String(raw.platform ?? ""),
        mode: String(raw.mode ?? ""),
        oracle: typeof raw.oracle === "string" ? raw.oracle : "auto",
        goal: String(raw.goal ?? ""),
        tags,
        seeds: typeof raw.seed === "number" ? raw.seed : 0,
        persona: Array.isArray(raw.persona_refs) ? String((raw.persona_refs as string[])[0] ?? "") : "",
        file: relFromRoot(file),
        tier,
        generated: tier === "generated",
        expect_count: Array.isArray(raw.expect) ? raw.expect.length : 0,
        step_count: Array.isArray(raw.steps) ? raw.steps.length : 0,
      });
    }
  }
  const unique = new Map(list.map((scenario) => [scenario.id, scenario]));
  const result = [...unique.values()];
  markVariants(result);
  // Within one tier, a base scenario stays grouped with its experiment variants (base first,
  // then its variants in id order), so the library reads as blocks instead of a flat wall of
  // repeated goal text. Tiers keep their generic -> curated -> generated order.
  const noVariant: ScenarioInfo[] = result.filter((row) => !row.base);
  const slotOf = new Map<string, number>(noVariant.map((row, index) => [row.id, index]));
  const position = (row: ScenarioInfo): number => {
    if (row.base && slotOf.has(row.base)) return slotOf.get(row.base)! * 10 + 1;
    return (slotOf.get(row.id) ?? 0) * 10;
  };
  result.sort((a, b) =>
    TIER_RANK.get(a.tier)! - TIER_RANK.get(b.tier)! ||
    position(a) - position(b) ||
    (a.base ? 1 : 0) - (b.base ? 1 : 0) ||
    a.id.localeCompare(b.id));
  scenarioListCache = { at: Date.now(), list: result };
  return result;
}

/**
 * Remove one scenario from the console-writable dirs. Built-in curated YAML is read-only here;
 * generated plans can hold several scenarios, so delete only the selected entry and keep the file
 * when siblings remain. Historical runs keep their scenario_id and stay readable.
 */
export async function deleteScenario(id: string): Promise<{ id: string; file: string; removedFile: boolean }> {
  const scenario = (await listScenarios(true)).find((row) => row.id === id);
  if (!scenario) throw new ScenarioInputError(`场景不存在：${id}`, 404);
  const file = path.resolve(ROOT, scenario.file);
  const rel = relFromRoot(file);
  if (!rel.startsWith("eval/scenarios/custom/") && !rel.startsWith("eval/scenarios/generated/")) {
    throw new ScenarioInputError("内置场景不可删除，只能删除自定义或自动发现的场景", 403);
  }
  if (!rel.startsWith("eval/scenarios/") || rel.includes("..")) {
    throw new ScenarioInputError("非法场景路径", 400);
  }
  const parsed = YAML.parse(await readFile(file, "utf8")) as { scenarios?: Array<Record<string, unknown>> };
  const rows = parsed.scenarios ?? [];
  const remaining = rows.filter((row) => String(row.id ?? "") !== id);
  if (remaining.length === rows.length) throw new ScenarioInputError(`场景中找不到 ${id}`, 404);
  parsed.scenarios = remaining;
  if (remaining.length === 0) await unlink(file);
  else await writeFile(file, YAML.stringify(parsed), "utf8");
  scenarioListCache = null;
  return { id, file: rel, removedFile: remaining.length === 0 };
}

/** Full scenario row for the console editor: assertions and oracle are not in the list model. */
export interface ScenarioDetail {
  id: string;
  file: string;
  goal: string;
  platform: string;
  mode: string;
  /** Explicit `oracle:` from the file; empty string when the file leaves it implicit. */
  oracle: string;
  goal_judge_enabled: boolean;
  expects: Expect[];
  /** Hand-written asserts this editor cannot round-trip; editing stays blocked until fixed. */
  unparsed_expects: number;
  /** Fixed script shown in the same editor; empty means the scenario is exploratory. */
  steps: Step[];
  unparsed_steps: number;
  editable: boolean;
}

async function loadRow(id: string): Promise<{
  scenario: ScenarioInfo;
  file: string;
  rel: string;
  row: Record<string, unknown>;
  doc: { scenarios?: Array<Record<string, unknown>> };
}> {
  const scenario = (await listScenarios(true)).find((entry) => entry.id === id);
  if (!scenario) throw new ScenarioInputError(`场景不存在：${id}`, 404);
  const file = path.resolve(ROOT, scenario.file);
  const doc = YAML.parse(await readFile(file, "utf8")) as { scenarios?: Array<Record<string, unknown>> };
  const row = (doc.scenarios ?? []).find((entry) => String(entry.id ?? "") === id);
  if (!row) throw new ScenarioInputError(`场景中找不到 ${id}`, 404);
  return { scenario, file, rel: relFromRoot(file), row, doc };
}

export async function getScenarioDetail(id: string): Promise<ScenarioDetail> {
  const { scenario, rel, row } = await loadRow(id);
  const raw = Array.isArray(row.expect) ? (row.expect as unknown[]) : [];
  const expects = readExpects(raw);
  const rawSteps = Array.isArray(row.steps) ? (row.steps as unknown[]) : [];
  const steps = readSteps(rawSteps);
  return {
    id,
    file: rel,
    goal: scenario.goal,
    platform: scenario.platform,
    mode: scenario.mode,
    oracle: typeof row.oracle === "string" ? row.oracle : "",
    goal_judge_enabled: Boolean((row.goal_judge as { enabled?: unknown } | undefined)?.enabled),
    expects,
    unparsed_expects: raw.length - expects.length,
    steps,
    unparsed_steps: rawSteps.length - steps.length,
    editable: rel.startsWith("eval/scenarios/custom/"),
  };
}

/**
 * Edit a custom scenario in place: the id stays, so historical runs still line up.
 * `goal`, the assertion list and the fixed-step script are edited independently; every write
 * goes through the same schemas the YAML files are validated with, so the console cannot
 * produce a file that fails to load.
 */
export async function updateScenario(
  id: string,
  input: { goal?: unknown; expect?: unknown; steps?: unknown; oracle?: unknown },
): Promise<{ id: string; file: string; oracle: string; expect_count: number; step_count: number }> {
  const { file, rel, row, doc } = await loadRow(id);
  if (!rel.startsWith("eval/scenarios/custom/")) {
    throw new ScenarioInputError("只能编辑后台创建的自定义场景；内置和自动发现场景请新建后替换", 403);
  }

  if (input.goal !== undefined) {
    const goal = typeof input.goal === "string" ? input.goal.trim() : "";
    if (goal.length < 8 || goal.length > 4000) {
      throw new ScenarioInputError("测试目标描述至少 8 个字、最多 4000 个字");
    }
    row.goal = goal;
  }

  if (input.expect !== undefined) {
    // Saving would rewrite the list from the form, so a hand-written assert the form cannot show
    // would be deleted silently. Refuse instead and point at the file.
    const raw = Array.isArray(row.expect) ? (row.expect as unknown[]) : [];
    if (readExpects(raw).length !== raw.length) {
      throw new ScenarioInputError(`这个场景有 ${raw.length - readExpects(raw).length} 条界面无法解析的断言（手写 YAML），请先手工修正`, 409);
    }
    row.expect = parseExpects(input.expect);
  }

  if (input.steps !== undefined) {
    // Same guard as assertions: saving an edited list would otherwise delete a hand-written
    // step the form cannot display. Empty list is allowed and turns the scenario exploratory.
    const rawSteps = Array.isArray(row.steps) ? (row.steps as unknown[]) : [];
    const parsedSteps = readSteps(rawSteps);
    if (parsedSteps.length !== rawSteps.length) {
      throw new ScenarioInputError(
        `这个场景有 ${rawSteps.length - parsedSteps.length} 步界面无法解析（手写 YAML），请先手工修正`, 409,
      );
    }
    row.steps = parseSteps(input.steps);
  }

  if (input.oracle !== undefined) {
    const oracle = typeof input.oracle === "string" ? input.oracle.trim() : "";
    if (!(ORACLES as readonly string[]).includes(oracle)) {
      throw new ScenarioInputError("判定方式只能是 goal_judge / hard / both");
    }
    // A goal_judge oracle with `goal_judge.enabled: false` loads as a broken scenario; keep the
    // file valid instead of writing it and failing at next scan.
    if (oracle !== "hard" && !(row.goal_judge as { enabled?: unknown } | undefined)?.enabled) {
      throw new ScenarioInputError("这个场景没有启用模型判定（goal_judge.enabled），只能保持 hard 或先手工补上判定配置");
    }
    row.oracle = oracle;
  }

  const expects = Array.isArray(row.expect) ? (row.expect as Expect[]) : [];
  const steps = Array.isArray(row.steps) ? (row.steps as Step[]) : [];
  if (input.expect !== undefined || input.oracle !== undefined || input.steps !== undefined) {
    // With no script the model judge/hard asserts decide the run; with a script the step
    // results decide it, so an empty assertion list is fine there.
    if (!steps.length) assertOracleHasExpects(typeof row.oracle === "string" ? row.oracle : undefined, expects);
  }

  doc.scenarios = doc.scenarios ?? [];
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, YAML.stringify(doc), "utf8");
  await rename(tmp, file);
  scenarioListCache = null;
  return {
    id,
    file: rel,
    oracle: typeof row.oracle === "string" ? row.oracle : "",
    expect_count: expects.length,
    step_count: steps.length,
  };
}

/** Trimmed index for run rows: only the three fields old runs need backfilled. */
const scenarioCache: { at: number; map: Map<string, { surface: string; kind: string; goal: string }> } = { at: 0, map: new Map() };

export async function scenarioMeta(): Promise<Map<string, { surface: string; kind: string; goal: string }>> {
  if (Date.now() - scenarioCache.at < 10_000 && scenarioCache.map.size) return scenarioCache.map;
  const map = new Map<string, { surface: string; kind: string; goal: string }>();
  for (const scenario of await listScenarios()) {
    map.set(scenario.id, {
      surface: scenario.tags[2] ?? "",
      kind: scenario.tags[1] ?? "",
      goal: scenario.goal,
    });
  }
  scenarioCache.at = Date.now();
  scenarioCache.map = map;
  return map;
}
