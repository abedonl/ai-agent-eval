import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { SuitesConfigSchema } from "./plan.ts";

/**
 * Editing suites.yaml without losing what makes it readable.
 *
 * `suites.yaml` is mostly comments — each suite explains why a scenario is *not* in it. Rewriting
 * the file from a plain JS object would delete exactly the reasoning that keeps people from
 * adding the wrong scenario, so this edits the YAML document in place: existing nodes and their
 * comments are untouched, only the one scenario list grows.
 */

/** Suite that every generated regression scenario lands in. */
export const REGRESSION_SUITE = "regressions";

/** Weekly: a regression case that is never re-run is a file, not a test. */
export const REGRESSION_SUITE_DEFAULTS = {
  description: "由缺陷生成的固定回归用例（保证据、不探索；进了这条套件就表示承诺定期重跑）",
  cadence_hours: 168,
  required: true,
} as const;

const TEMPLATE = `version: 1
# 套件与周期（testing-gaps P1-9）
#
# 一条套件就是一句承诺：「这些问题在 N 小时内至少被跑过一次」。\`npm run suites\` 只回答
# 「哪句承诺现在断了」——超期、从未跑、指向已删除的场景。它不排期、不自动重跑：
# 一个会偷偷补跑的调度器，恰好会掩盖「没人看」这个真实故障。
#
# cadence_hours: 0 表示「按需手动跑」，永不判超期。
# required: false 只报告不判失败。
suites: []
`;

export interface EnsureSuiteOptions {
  suiteId?: string;
  description?: string;
  cadenceHours?: number;
  required?: boolean;
}

export interface EnsureSuiteResult {
  file: string;
  suite_id: string;
  /** False when the scenario was already listed (or the file already agreed). */
  changed: boolean;
  /** True when the suite itself had to be created. */
  created_suite: boolean;
  /** True when the scenario id was appended to an existing suite. */
  added: boolean;
  scenarios: number;
}

/**
 * Makes sure `scenarioId` is listed in the given suite, creating the suite if needed.
 *
 * Idempotent on purpose: regenerating a scenario from the same finding must not add a second copy,
 * and `--force` re-writing the YAML must not disturb the suite at all.
 */
export async function ensureSuiteScenario(
  file: string,
  scenarioId: string,
  options: EnsureSuiteOptions = {},
): Promise<EnsureSuiteResult> {
  const suiteId = options.suiteId ?? REGRESSION_SUITE;
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    text = TEMPLATE;
  }
  const doc = YAML.parseDocument(text);
  if (doc.errors.length > 0) {
    // Refuse rather than "fix": a suites.yaml that does not parse may hold promises nobody can see.
    throw new Error(`suites.yaml 解析失败，未改动：${doc.errors[0]!.message}`);
  }
  const existing = doc.get("suites");
  if (existing === null || existing === undefined) {
    doc.set("suites", doc.createNode([]));
  } else if (!YAML.isSeq(existing)) {
    throw new Error("suites.yaml 的 `suites` 必须是列表，未改动");
  }
  const suites = doc.get("suites");
  if (!YAML.isSeq(suites)) throw new Error("suites.yaml 的 `suites` 必须是列表，未改动");

  let item: unknown = null;
  for (const entry of suites.items) {
    if (YAML.isMap(entry) && entry.get("id") === suiteId) {
      item = entry;
      break;
    }
  }

  let createdSuite = false;
  let added = false;
  if (item === null) {
    suites.add(doc.createNode({
      id: suiteId,
      description: options.description ?? REGRESSION_SUITE_DEFAULTS.description,
      cadence_hours: options.cadenceHours ?? REGRESSION_SUITE_DEFAULTS.cadence_hours,
      required: options.required ?? REGRESSION_SUITE_DEFAULTS.required,
      scenarios: [scenarioId],
    }));
    createdSuite = true;
    added = true;
  } else {
    if (!YAML.isMap(item)) throw new Error(`套件 ${suiteId} 不是映射，未改动`);
    const scenarios = item.get("scenarios");
    if (scenarios === null || scenarios === undefined) {
      item.set("scenarios", doc.createNode([scenarioId]));
      added = true;
    } else {
      if (!YAML.isSeq(scenarios)) throw new Error(`套件 ${suiteId} 的 scenarios 必须是列表，未改动`);
      const listed = scenarios.items.some((entry) => (YAML.isScalar(entry) ? entry.value : entry) === scenarioId);
      if (!listed) {
        scenarios.add(scenarioId);
        added = true;
      }
    }
  }

  const output = doc.toString({ lineWidth: 0 });
  // Validate before writing: appending to a suite whose shape is wrong elsewhere would leave a file
  // that `npm run suites` refuses to read, i.e. a broken promise tracker.
  const parsed = SuitesConfigSchema.parse(doc.toJS());
  const suite = parsed.suites.find((entry) => entry.id === suiteId);
  if (!suite || !suite.scenarios.includes(scenarioId)) {
    throw new Error(`写入后 ${suiteId} 里仍没有 ${scenarioId}，已放弃（这是程序缺陷，不是配置问题）`);
  }
  const changed = output !== text;
  if (changed) {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, output, "utf8");
    await rename(tmp, file);
  }
  return {
    file,
    suite_id: suiteId,
    changed,
    created_suite: createdSuite,
    added,
    scenarios: suite.scenarios.length,
  };
}
