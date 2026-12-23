import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { EVAL_DIR } from "../admin/paths.ts";
import { loadScenario } from "../config/load.ts";
import { scenarioApp } from "../persona/schema.ts";

/**
 * Contract coverage: which backends have API cases, which status classes they exercise, and
 * which are still only covered through the UI. Without this, "we test the API" means "we
 * happened to write a GET", and nobody can see the 4xx matrix is missing.
 */

export interface ContractCaseCoverage {
  id: string;
  method: string;
  url: string;
  expected_status: number[];
  idempotency: boolean;
}

export interface ContractScenarioCoverage {
  scenario: string;
  app: string;
  cases: ContractCaseCoverage[];
  /** Status classes present, e.g. [2, 4]. */
  status_classes: number[];
}

export interface ContractCoverage {
  scenarios: ContractScenarioCoverage[];
  totals: {
    scenarios: number;
    cases: number;
    by_method: Record<string, number>;
    by_status: Record<string, number>;
    with_idempotency: number;
  };
  /** Test targets that have UI scenarios but no contract case. */
  apps_without_contract: string[];
  /** Plain-language gaps, tied to the numbers above. */
  gaps: string[];
}

async function scenarioFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 2) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === "legacy") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await scenarioFiles(full, depth + 1));
    else if (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")) files.push(full);
  }
  return files;
}

/** Read every scenario file's ids, so coverage can be computed without running anything. */
export async function contractCoverage(): Promise<ContractCoverage> {
  const dir = path.join(EVAL_DIR, "scenarios");
  const files = await scenarioFiles(dir);
  const uiApps = new Set<string>();
  const contractRows: ContractScenarioCoverage[] = [];
  const byMethod: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let cases = 0;
  let withIdempotency = 0;

  for (const file of files) {
    let doc: { scenarios?: Array<Record<string, unknown>> };
    try {
      doc = YAML.parse(await readFile(file, "utf8")) as { scenarios?: Array<Record<string, unknown>> };
    } catch {
      continue;
    }
    for (const row of doc.scenarios ?? []) {
      const id = typeof row.id === "string" ? row.id : "";
      if (!id) continue;
      let scenario;
      try {
        scenario = await loadScenario(id);
      } catch {
        // A generated draft that does not validate yet is not coverage; skip it.
        continue;
      }
      const app = scenarioApp(scenario) ?? "*";
      if (scenario.api.length === 0) {
        if (app !== "*") uiApps.add(app);
        continue;
      }
      const list: ContractCaseCoverage[] = scenario.api.map((item) => ({
        id: item.id,
        method: item.request.method,
        url: item.request.url,
        expected_status: Array.isArray(item.expect.status) ? item.expect.status : [item.expect.status],
        idempotency: Boolean(item.idempotency),
      }));
      for (const item of list) {
        cases += 1;
        byMethod[item.method] = (byMethod[item.method] ?? 0) + 1;
        for (const status of item.expected_status) {
          const key = String(status);
          byStatus[key] = (byStatus[key] ?? 0) + 1;
        }
        if (item.idempotency) withIdempotency += 1;
      }
      contractRows.push({
        scenario: scenario.id,
        app,
        cases: list,
        status_classes: [...new Set(list.flatMap((item) => item.expected_status.map((status) => Math.floor(status / 100))))].sort(),
      });
    }
  }

  const covered = new Set(contractRows.map((row) => row.app));
  const appsWithout = [...uiApps].filter((app) => !covered.has(app)).sort();
  const gaps: string[] = [];
  if (!contractRows.length) gaps.push("没有任何 API 契约场景");
  // A suite that only asserts 200 proves the happy path and nothing about input validation.
  if (contractRows.length && !Object.keys(byStatus).some((status) => status.startsWith("4"))) {
    gaps.push("没有 4xx 用例：非法输入与未知路由没有任何契约约束");
  }
  if (contractRows.length && !Object.keys(byStatus).some((status) => status.startsWith("5"))) {
    gaps.push("没有 5xx 用例：后端错误路径只有 UI 层的一手观察，没有直接约束");
  }
  if (contractRows.length && withIdempotency === 0) {
    gaps.push("没有幂等用例：重复提交是否创建第二个资源无人断言");
  }
  if (appsWithout.length) {
    gaps.push(`${appsWithout.length} 个测试对象只有界面场景、没有 API 契约：${appsWithout.join(", ")}`);
  }

  return {
    scenarios: contractRows,
    totals: { scenarios: contractRows.length, cases, by_method: byMethod, by_status: byStatus, with_idempotency: withIdempotency },
    apps_without_contract: appsWithout,
    gaps,
  };
}
