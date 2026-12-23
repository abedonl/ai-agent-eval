import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureSuiteScenario, REGRESSION_SUITE } from "../src/suites/edit.ts";
import { SuitesConfigSchema } from "../src/suites/plan.ts";

const SEED = `version: 1
# 注释必须活下来：它解释了为什么某些场景不在套件里
suites:
  - id: contract
    description: 后端契约
    cadence_hours: 24
    required: true
    scenarios:
      - api-demo-contract
`;

describe("ensureSuiteScenario", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "suites-edit-"));
    file = path.join(dir, "suites.yaml");
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("creates the regression suite on first use", async () => {
    await writeFile(file, SEED, "utf8");
    const result = await ensureSuiteScenario(file, "regress-abc");
    expect(result).toMatchObject({ suite_id: REGRESSION_SUITE, created_suite: true, added: true, changed: true, scenarios: 1 });
    const config = SuitesConfigSchema.parse(await readYaml(file));
    const suite = config.suites.find((entry) => entry.id === REGRESSION_SUITE)!;
    expect(suite.scenarios).toEqual(["regress-abc"]);
    expect(suite.required).toBe(true);
    expect(suite.cadence_hours).toBe(168);
  });

  it("keeps every comment in the file", async () => {
    await writeFile(file, SEED, "utf8");
    await ensureSuiteScenario(file, "regress-abc");
    const text = await readFile(file, "utf8");
    expect(text).toContain("# 注释必须活下来");
    expect(text).toContain("description: 后端契约");
    expect(text).toContain("- api-demo-contract");
  });

  it("is idempotent: the second call changes nothing", async () => {
    await writeFile(file, SEED, "utf8");
    await ensureSuiteScenario(file, "regress-abc");
    const after = await readFile(file, "utf8");
    const again = await ensureSuiteScenario(file, "regress-abc");
    expect(again).toMatchObject({ changed: false, created_suite: false, added: false, scenarios: 1 });
    expect(await readFile(file, "utf8")).toBe(after);
  });

  it("appends to an existing suite instead of creating another one", async () => {
    await writeFile(file, SEED, "utf8");
    const result = await ensureSuiteScenario(file, "api-demo-idempotent", { suiteId: "contract" });
    expect(result).toMatchObject({ created_suite: false, added: true, scenarios: 2 });
    const config = SuitesConfigSchema.parse(await readYaml(file));
    expect(config.suites.find((entry) => entry.id === "contract")!.scenarios).toEqual(["api-demo-contract", "api-demo-idempotent"]);
    expect(config.suites.find((entry) => entry.id === REGRESSION_SUITE)).toBeUndefined();
  });

  it("builds the file from scratch when it does not exist", async () => {
    const result = await ensureSuiteScenario(file, "regress-new");
    expect(result).toMatchObject({ created_suite: true, scenarios: 1 });
    const text = await readFile(file, "utf8");
    expect(text).toContain("version: 1");
    expect(text).toContain("# cadence_hours: 0 表示「按需手动跑」，永不判超期。");
    expect(SuitesConfigSchema.parse(await readYaml(file)).suites).toHaveLength(1);
  });

  it("adds a suite to a file that has no suites key at all", async () => {
    await writeFile(file, "version: 1\n", "utf8");
    const result = await ensureSuiteScenario(file, "regress-abc");
    expect(result.created_suite).toBe(true);
    expect(SuitesConfigSchema.parse(await readYaml(file)).suites[0]!.scenarios).toEqual(["regress-abc"]);
  });

  it("refuses a malformed file rather than rewriting it", async () => {
    const broken = "version: 1\nsuites:\n  - id: contract\n   bad: indent\n";
    await writeFile(file, broken, "utf8");
    await expect(ensureSuiteScenario(file, "regress-abc")).rejects.toThrow(/解析失败/);
    expect(await readFile(file, "utf8")).toBe(broken);
  });

  it("refuses a non-list scenarios value and leaves the file alone", async () => {
    const odd = "version: 1\nsuites:\n  - id: contract\n    scenarios: nope\n";
    await writeFile(file, odd, "utf8");
    await expect(ensureSuiteScenario(file, "regress-abc", { suiteId: "contract" })).rejects.toThrow(/scenarios 必须是列表/);
    expect(await readFile(file, "utf8")).toBe(odd);
  });

  it("refuses a suites value that is not a list", async () => {
    await writeFile(file, "version: 1\nsuites: {}\n", "utf8");
    await expect(ensureSuiteScenario(file, "regress-abc")).rejects.toThrow(/必须是列表/);
  });

  it("keeps the suite schema valid even when the scenario id repeats elsewhere", async () => {
    const text = SEED.replace("      - api-demo-contract\n", "      - api-demo-contract\n      - regress-abc\n");
    await writeFile(file, text, "utf8");
    const result = await ensureSuiteScenario(file, "regress-abc", { suiteId: "contract" });
    expect(result.added).toBe(false);
    const config = SuitesConfigSchema.parse(await readYaml(file));
    // One id inside one suite only: a duplicate would make the plan report the suite as broken.
    expect(config.suites.find((entry) => entry.id === "contract")!.scenarios).toEqual(["api-demo-contract", "regress-abc"]);
  });
});

async function readYaml(file: string): Promise<unknown> {
  const YAML = (await import("yaml")).default;
  return YAML.parse(await readFile(file, "utf8"));
}
