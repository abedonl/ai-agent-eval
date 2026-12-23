import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { ScenarioSchema, type Scenario } from "../src/persona/schema.ts";
import type { Finding } from "../src/findings/findings.ts";
import {
  draftRegressionScenario,
  regressionScenarioId,
  regressionScenarioYaml,
  writeRegressionScenario,
} from "../src/findings/regression.ts";

const tmpDirs: string[] = [];

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "regression-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  tmpDirs.length = 0;
});

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    finding_id: "F-1234abcd",
    stable_id: "SF-0A1B2C3D4E5F",
    node_ids: ["n1"],
    title: "订单数量 # 条",
    kind: "signal",
    severity: "S1",
    status: "open",
    scenario_id: "desktop-order-idempotent",
    first_seen: "2026-12-07T10:00:00.000Z",
    last_seen: "2026-12-07T11:00:00.000Z",
    seen_runs: 4,
    seen_arms: ["human"],
    evidence: { fail_count: 4, ok_count: 0, warn_count: 0, drops: 0, sample_runs: ["r1"] },
    ...overrides,
  };
}

function source(overrides: Record<string, unknown> = {}): Scenario {
  return ScenarioSchema.parse({
    id: "desktop-order-idempotent",
    app: "demo-desktop",
    feature: "order.create",
    platform: "desktop",
    mode: "explore",
    persona_refs: ["p-lowtech-lowpatience-search"],
    seed: 20261125,
    goal: "连续点击两次提交，确认只产生一条订单",
    action_mode: "physical",
    expect: [
      { type: "element_text", by: { automationId: "txt_order_no" }, matches: "ORD-\\d+" },
      { type: "http_check", method: "GET", url: "/api/orders", json_path: "$.total", gte: 1, eq: 1 },
    ],
    tags: ["phase2", "idempotency"],
    requirements: ["REQ-order.idempotent"],
    ...overrides,
  });
}

describe("regression scenario naming", () => {
  it("derives one stable file name per stable_id", () => {
    expect(regressionScenarioId("SF-0A1B2C3D4E5F")).toBe("regress-0a1b2c3d4e5f");
    expect(regressionScenarioId("SF-0A1B2C3D4E5F")).toBe(regressionScenarioId("SF-0A1B2C3D4E5F"));
  });
});

describe("draftRegressionScenario", () => {
  it("keeps the assertions that were proven to fail on the broken build", () => {
    const draft = draftRegressionScenario({ finding: finding(), source: source(), generatedAt: "2026-12-08T00:00:00.000Z" });

    expect(draft.scenario.id).toBe("regress-0a1b2c3d4e5f");
    expect(draft.scenario.mode).toBe("regress");
    expect(draft.scenario.expect).toHaveLength(2);
    expect(draft.scenario.expect[1]).toMatchObject({ type: "http_check", eq: 1 });
    expect(draft.scenario.requirements).toEqual(["REQ-order.idempotent"]);
    expect(draft.scenario.tags).toEqual(expect.arrayContaining(["regression", "from-finding"]));
    expect(draft.scenario.source_finding).toMatchObject({
      stable_id: "SF-0A1B2C3D4E5F",
      finding_id: "F-1234abcd",
      source_scenario: "desktop-order-idempotent",
      seen_runs: 4,
      generated_at: "2026-12-08T00:00:00.000Z",
    });
  });

  it("copies expect by value, so editing the draft cannot mutate the source scenario", () => {
    const origin = source();
    const draft = draftRegressionScenario({ finding: finding(), source: origin });
    (draft.scenario.expect[0] as { matches: string }).matches = "CHANGED";
    expect((origin.expect[0] as { matches: string }).matches).toBe("ORD-\\d+");
  });

  it("drops the defect hypothesis: a regression case targets the rule, not the theory", () => {
    const withHypothesis = source({
      timing_hypothesis: {
        defect: "duplicate_submit",
        mechanism: "按钮未禁用",
        required_intervals_ms: [0, 4000],
        expected_signals: ["backend_attempts_gt_1"],
        pacing_profiles: ["fast"],
        signal_capture: { mode: "event_stream", source: "backend_attempts", poll_interval_ms: 50, burst_ms: 2000 },
        require_backend_non_idempotent: true,
      },
    });
    const draft = draftRegressionScenario({ finding: finding(), source: withHypothesis });
    expect(draft.scenario.timing_hypothesis).toBeUndefined();
  });

  it("warns that an explore-driven source may not replay the same path", () => {
    const draft = draftRegressionScenario({ finding: finding(), source: source() });
    expect(draft.notes.join("\n")).toContain("路径可能不同");
  });

  it("does not warn about replay when the source has fixed steps", () => {
    const fixed = source({
      steps: [{ action: "click", by: { automationId: "btn_submit" } }],
    });
    const draft = draftRegressionScenario({ finding: finding(), source: fixed });
    expect(draft.scenario.steps).toHaveLength(1);
    expect(draft.notes.join("\n")).not.toContain("路径可能不同");
  });

  it("keeps a judge-only source, but says the verdict is weaker than a hard assertion", () => {
    const judgeOnly = source({
      expect: [],
      oracle: "goal_judge",
      goal_judge: { enabled: true, prompt_version: 4, model: "same_as_agent" },
    });
    const draft = draftRegressionScenario({ finding: finding(), source: judgeOnly });
    expect(draft.scenario.goal_judge.enabled).toBe(true);
    expect(draft.notes.join("\n")).toContain("goal_judge");
  });

  it("refuses to draft when there is nothing to assert", () => {
    // Such a scenario cannot come out of the schema (hard oracle needs an expect), so this
    // guards the contract for callers that construct one by hand or after the schema loosens.
    const empty = {
      ...source(),
      expect: [],
      steps: [],
      api: [],
      oracle: "hard",
      goal_judge: { enabled: false, prompt_version: "none", model: "same_as_agent", diagnostic_only: false, consistency: "single" },
    } as unknown as Scenario;
    expect(() => draftRegressionScenario({ finding: finding(), source: empty })).toThrow(/没有可固化的判据/);
  });

  it("accepts an explicit scenario id", () => {
    const draft = draftRegressionScenario({ finding: finding(), source: source(), id: "desktop-order-idempotent-regress" });
    expect(draft.scenario.id).toBe("desktop-order-idempotent-regress");
  });
});

describe("regressionScenarioYaml", () => {
  it("round-trips through the scenario schema and explains its provenance in the header", () => {
    const draft = draftRegressionScenario({
      finding: finding(),
      source: source(),
      generatedAt: "2026-12-08T00:00:00.000Z",
    });
    const text = regressionScenarioYaml(draft);

    expect(text).toContain("# 由 finding 自动生成的回归用例");
    expect(text).toContain("# 源缺陷：SF-0A1B2C3D4E5F");
    const parsed = YAML.parse(text) as { version: number; scenarios: unknown[] };
    expect(parsed.version).toBe(1);
    const scenario = ScenarioSchema.parse(parsed.scenarios[0]);
    expect(scenario.id).toBe("regress-0a1b2c3d4e5f");
    expect(scenario.source_finding?.generated_at).toBe("2026-12-08T00:00:00.000Z");
  });

  it("keeps a long Chinese goal on one line", () => {
    const longGoal = "填写给定手机号后连续点击两次提交按钮并确认订单只产生一条，同时检查页面没有错误提示。".repeat(3);
    const draft = draftRegressionScenario({ finding: finding(), source: source({ goal: longGoal }) });
    expect(regressionScenarioYaml(draft)).toContain(longGoal);
  });
});

describe("writeRegressionScenario", () => {
  it("writes the file and refuses a silent overwrite", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "regress-x.yaml");
    await writeFile(file, "old", "utf8");

    await expect(writeRegressionScenario(file, "new")).rejects.toThrow(/已存在/);
    expect(await readFile(file, "utf8")).toBe("old");

    const result = await writeRegressionScenario(file, "new", { force: true });
    expect(result.overwritten).toBe(true);
    expect(await readFile(file, "utf8")).toBe("new");
  });

  it("creates the directory when the target does not exist", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "nested", "regress-y.yaml");
    const result = await writeRegressionScenario(file, "body");
    expect(result.overwritten).toBe(false);
    expect(await readFile(file, "utf8")).toBe("body");
  });
});
