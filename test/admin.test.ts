import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request as httpRequest, type Server } from "node:http";
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { buildCoverage, buildOverview, deleteScenario, EVAL_DIR, getRunDetail, getScenarioDetail, loadRunIndex, normalizeSurfaces, parseRunSummary, summarizeExperiment, updateScenario, type DiscoveryRunRow, type RunSummary } from "../src/admin/data.ts";
import { startAdminServer } from "../src/admin/server.ts";
import { writeBatchReport } from "../src/report/test-report.ts";
import { runStateOf } from "../src/run/state.ts";

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  const base = {
    id: "run-1",
    short_id: "run-1",
    run_id: "run-1",
    source: "runs",
    scenario_id: "scenario-a",
    feature: "order.create",
    mode: "explore",
    goal: "创建一个订单并提交，确认订单出现在列表",
    app: "demo-desktop",
    platform: "desktop",
    outcome: "achieved",
    judge: true,
    oracle: "hard",
    oracle_source: "scenario",
    duration_ms: 30_000,
    env_ms: 4_000,
    agent_ms: 26_000,
    tool_duration_ms: null,
    tokens: null,
    tokens_total: null,
    tools_called: 8,
    steps: 6,
    tool_errors: 0,
    started_at: "2026-11-27T08:00:00.000Z",
    seed: 42,
    batch_id: "run-1",
    repeat_index: 0,
    repeat_total: 1,
    flake_class: "single",
    product_verdict: "pass",
    harness_status: "completed",
    harness_version: "harness-v1",
    model_profile: null,
    feedback_count: 0,
    feedback_ids: [],
    dir: "eval/runs/run-1",
    ...overrides,
  };
  return {
    ...base,
    // Fixtures set the verdicts, not the display state; derive it the way the read model does.
    state: overrides.state ?? runStateOf({
      outcome: base.outcome,
      product_verdict: base.product_verdict,
      harness_status: base.harness_status,
      agent_claim: (overrides as { agent_claim?: string }).agent_claim ?? "",
    }),
    agent_claim: (overrides as { agent_claim?: string }).agent_claim ?? "",
  } as RunSummary;
}

describe("admin read models", () => {
  it("keeps product-variant experiments on the not-achieved / guardrail path", () => {
    const summary = summarizeExperiment({
      experiment_id: "pilot-order-debounce",
      experiment_tier: "pilot",
      started_at: "2026-11-27T02:00:00.000Z",
      arms: {
        A: { n: 10, not_achieved_rate: 0.9, duplicate_submit_rate: 0.2, abandon_max_steps_rate: 0.1 },
        B: { n: 10, not_achieved_rate: 0.8, duplicate_submit_rate: 0.1, abandon_max_steps_rate: 0 },
      },
      decision: { label: "no_signal", point_estimate: 0.1, ci: [0, 0.25], favors_winner: false, winner: "A" },
      guardrails: { pass: true },
      runs: [{}, {}, {}],
    }, path.join(EVAL_DIR, "experiments", "pilot-order-debounce", "runs", "full-v1", "summary.json"));
    expect(summary.kind).toBe("variant");
    expect(summary.arms.find((arm) => arm.arm === "B")?.not_achieved_rate).toBe(0.8);
    expect(summary.guardrails_pass).toBe(true);
    expect(summary.decision?.label).toBe("no_signal");
  });

  it("normalizes an ablation summary instead of reporting 0% and a failed guardrail", () => {
    const summary = summarizeExperiment({
      scenario_id: "desktop-order-create",
      persona_id: "low-tech",
      n_per_arm: 3,
      pacing_window_ms: 800,
      arms: {
        fast: { n: 3, achieved_rate: 1, duplicate_submits: 1, drop_runs: 2 },
        human: { n: 3, achieved_rate: 2 / 3, duplicate_submits: 0, drop_runs: 0 },
      },
      decision: { metric: "duplicate_submits", expected_arm: "fast", control_arm: "human", expected: 1, control: 0, verdict: "tendency" },
      runs: [{}, {}, {}, {}, {}, {}],
    }, path.join(EVAL_DIR, "ab", "pacing-v5", "summary.json"));
    expect(summary.kind).toBe("ablation");
    expect(summary.experiment_id).toBe("desktop-order-create (消融)");
    expect(summary.arms.find((arm) => arm.arm === "fast")?.achieved_rate).toBe(1);
    expect(summary.arms.find((arm) => arm.arm === "human")?.not_achieved_rate).toBeCloseTo(1 / 3, 6);
    expect(summary.arms.find((arm) => arm.arm === "fast")?.duplicate_submit_rate).toBeCloseTo(1 / 3, 6);
    expect(summary.guardrails_pass).toBeNull();
    expect(summary.decision?.label).toBe("tendency");
    expect(summary.decision?.metric).toBe("duplicate_submits");
    expect(summary.decision?.point_estimate).toBe(1);
  });

  it("normalizes a run.json into a list row", () => {
    const summary = parseRunSummary({
      run_id: "run-9",
      scenario: { id: "scenario-9", feature: "auth.login", mode: "explore", goal: "在登录页输入账号密码并登录，确认进入工作台" },
      app: "rag-web",
      platform: "web",
      outcome: "achieved",
      judge: { achieved: true },
      duration_ms: 1234,
      env_ms: 234,
      agent_ms: 1000,
      tools_called: 4,
      steps: 3,
      metrics: { tool_errors: 1 },
      started_at: "2026-11-27T09:00:00.000Z",
      data: { seed: 7 },
    }, path.join(EVAL_DIR, "web", "rag-v4", "run-9"));
    // id is the path under eval/ so A/B arms and repeat folders cannot collide.
    expect(summary.id).toBe("web/rag-v4/run-9");
    expect(summary.short_id).toBe("run-9");
    expect(summary.scenario_id).toBe("scenario-9");
    expect(summary.tool_errors).toBe(1);
    expect(summary.seed).toBe(7);
    expect(summary.source).toBe("web/rag-v4");
    expect(summary.env_ms).toBe(234);
    expect(summary.agent_ms).toBe(1000);
    expect(summary.goal).toBe("在登录页输入账号密码并登录，确认进入工作台");
    // Legacy files predate profile pinning; the field stays null instead of an empty string so
    // "which model ran this?" is answerable rather than ambiguous.
    expect(summary.model_profile).toBeNull();
  });

  it("keeps the pinned model profile on the summary", () => {
    const summary = parseRunSummary({
      run_id: "run-model",
      scenario: { id: "scenario-model" },
      outcome: "achieved",
      model_profile: "fast",
      model_fingerprint: "abc",
    }, path.join(EVAL_DIR, "web", "rag-v4", "run-model"));
    expect(summary.model_profile).toBe("fast");
  });

  it("derives the display state from the verdict, not the legacy outcome", () => {
    const completed = parseRunSummary({
      run_id: "run-10",
      scenario: { id: "scenario-10" },
      outcome: "abandoned",
      product_verdict: "fail",
      harness_status: "completed",
      agent_claim: "failure",
    }, path.join(EVAL_DIR, "runs", "run-10"));
    expect(completed.outcome).toBe("abandoned");
    expect(completed.state).toBe("not_achieved");
    expect(completed.product_verdict).toBe("fail");

    const blocked = parseRunSummary({
      run_id: "run-11",
      outcome: "abandoned",
      product_verdict: "unknown",
      harness_status: "abandoned",
    }, path.join(EVAL_DIR, "runs", "run-11"));
    expect(blocked.state).toBe("blocked");
  });

  it("does not count a judge outage as a failed review", () => {
    const summary = parseRunSummary({
      run_id: "run-12",
      outcome: "error",
      judge: { error: "timeout after 60s" },
    }, path.join(EVAL_DIR, "runs", "run-12"));
    // `achieved` is absent, not false: the goal check never produced a verdict.
    expect(summary.judge).toBeNull();
  });

  it("leaves the duration split null on runs written before it existed", () => {
    const summary = parseRunSummary({ run_id: "old-1", duration_ms: 5000, outcome: "achieved" }, path.join(EVAL_DIR, "runs", "old-1"));
    expect(summary.duration_ms).toBe(5000);
    expect(summary.env_ms).toBeNull();
    expect(summary.agent_ms).toBeNull();
    expect(summary.tokens).toBeNull();
    expect(summary.tokens_total).toBeNull();
    expect(summary.goal).toBe("");
  });

  it("reads token accounting from metrics.tokens and top-level token_usage", () => {
    const agent = { input: 100, output: 20, cache_read: 5, cache_write: 0, total_tokens: 130, cost_usd: 0.02, messages: 3 };
    const total = { input: 110, output: 25, cache_read: 5, cache_write: 0, total_tokens: 145, cost_usd: 0.03, messages: 4 };
    const fromMetrics = parseRunSummary({
      run_id: "run-tok-1",
      metrics: { tokens: { agent, total } },
    }, path.join(EVAL_DIR, "runs", "run-tok-1"));
    expect(fromMetrics.tokens).toEqual(agent);
    expect(fromMetrics.tokens_total).toEqual(total);
    // CLI-shaped files keep the summary at the top level under the `total` key.
    const fromTop = parseRunSummary({
      run_id: "run-tok-2",
      token_usage: { agent, total },
    }, path.join(EVAL_DIR, "runs", "run-tok-2"));
    expect(fromTop.tokens).toEqual(agent);
    expect(fromTop.tokens_total).toEqual(total);
  });

  it("renders both the old pages[] and the new surfaces[] scan format", () => {
    const legacy = normalizeSurfaces({ pages: [{ id: "p1", label: "登录", url: "http://x", text: "hello", controls: [] }] });
    const current = normalizeSurfaces({
      surfaces: [{ id: "s1", label: "订单", path: ["订单"], url: "", fields: [{ label: "手机号", role: "textbox", input_type: "text", required: true }], buttons: ["提交"] }],
    });
    expect(legacy[0]?.label).toBe("登录");
    expect(current[0]?.fields).toEqual(["手机号"]);
    expect(current[0]?.path).toEqual(["订单"]);
  });

  it("computes per-surface coverage from discovery runs", () => {
    const rows: DiscoveryRunRow[] = [
      { run_id: "r1", scenario_id: "s1", surface_id: "order", kind: "happy_path", goal: "", outcome: "achieved", state: "achieved", judge: true, duration_ms: 1 },
      { run_id: "r2", scenario_id: "s2", surface_id: "order", kind: "validation", goal: "", outcome: "not_achieved", state: "not_achieved", judge: false, duration_ms: 1 },
    ];
    const coverage = buildCoverage([{ id: "order", label: "订单", path: ["订单"], url: "", fields: [], buttons: [], text: "" }], rows);
    expect(coverage[0]).toMatchObject({ tasks: 2, achieved: 1, kinds: ["happy_path", "validation"] });
  });

  it("summarizes outcomes, sources and pass rate; separates product failures from harness-blocked runs", () => {
    // run-1 achieved, run-4 is a real product fail (harness completed, oracle negative),
    // run-2/3 the harness never finished → they must NOT be counted as product failures.
    const overview = buildOverview(
      [
        run(),
        run({ id: "run-2", outcome: "abandoned", product_verdict: "unknown", harness_status: "abandoned", duration_ms: 60_000 }),
        run({ id: "run-3", source: "ab/x", outcome: "error", product_verdict: "unknown", harness_status: "error" }),
        run({ id: "run-4", outcome: "false_success", product_verdict: "fail", harness_status: "completed", agent_claim: "success", source: "ab/x" }),
        // Product failed and the agent said so: legacy outcome says "abandoned", the state must not.
        run({ id: "run-5", outcome: "abandoned", product_verdict: "fail", harness_status: "completed", agent_claim: "failure" }),
      ],
      { experiments: 2, discoveries: 1, scenarios: 5, feedback: 0, apps: [], targets: 0 },
    );
    expect(overview.runs).toBe(5);
    expect(overview.achieved).toBe(1);
    expect(overview.states.find((row) => row.state === "blocked")?.count).toBe(1);
    expect(overview.states.find((row) => row.state === "not_achieved")?.count).toBe(1);
    expect(overview.states.find((row) => row.state === "false_success")?.count).toBe(1);
    expect(overview.sources[0]?.count).toBe(3);
    // "Needs attention" is product-fail only — the two harness-blocked runs stay out of it.
    expect(overview.failing).toHaveLength(2);
    expect(overview.failing.map((row) => row.id)).toEqual(["run-4", "run-5"]);
    // And they are still visible, just bucketed as a harness problem, not a defect.
    expect(overview.harness_blocked).toBe(2);
    expect(overview.failing_count).toBe(2);
  });

  it("averages only runs that actually produced a duration", () => {
    const overview = buildOverview([
      run({ id: "fast", run_id: "fast", duration_ms: 1000 }),
      // A crashed run records 0ms; counting it would halve the average for no reason.
      run({ id: "dead", run_id: "dead", duration_ms: 0 }),
    ], { experiments: 0, discoveries: 0, scenarios: 0, feedback: 0, apps: [], targets: 0 });
    expect(overview.avg_duration_ms).toBe(1000);
  });

  it("counts every product failure even though the attention list is capped at six", () => {
    const failures = Array.from({ length: 8 }, (_, index) => run({
      id: `fail-${index}`,
      run_id: `fail-${index}`,
      outcome: "false_success",
      product_verdict: "fail",
      harness_status: "completed",
    }));
    const overview = buildOverview(failures, { experiments: 0, discoveries: 0, scenarios: 0, feedback: 0, apps: [], targets: 0 });
    // The card renders the number; the list is only the first page of rows.
    expect(overview.failing).toHaveLength(6);
    expect(overview.failing_count).toBe(8);
    expect(overview.pass_rate).toBe(0);
  });
});

describe("scenario deletion", () => {
  const dir = path.join(EVAL_DIR, "scenarios", "custom");
  const file = path.join(dir, `delete-test-${process.pid}.yaml`);
  const scenario = (id: string) => ({
    id,
    app: "*",
    feature: "custom.case",
    platform: "web",
    mode: "explore",
    oracle: "goal_judge",
    goal: `在演示界面执行 ${id} 场景并确认给出成功提示`,
    tags: ["custom", "generic"],
    seed: 20261129,
  });

  afterAll(async () => {
    await unlink(file).catch(() => undefined);
  });

  it("refuses to delete built-in curated scenarios", async () => {
    await expect(deleteScenario("full-suite")).rejects.toMatchObject({ status: 403 });
  });

  it("removes only the selected entry from a multi-scenario generated plan", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(file, YAML.stringify({ version: 1, scenarios: [scenario("delete-a"), scenario("delete-b")] }), "utf8");
    const result = await deleteScenario("delete-a");
    expect(result.removedFile).toBe(false);
    const remaining = YAML.parse(await readFile(file, "utf8")) as { scenarios: Array<{ id: string }> };
    expect(remaining.scenarios.map((row) => row.id)).toEqual(["delete-b"]);
  });

  it("deletes the file when the last scenario goes away", async () => {
    await writeFile(file, YAML.stringify({ version: 1, scenarios: [scenario("delete-b")] }), "utf8");
    const result = await deleteScenario("delete-b");
    expect(result.removedFile).toBe(true);
    await expect(readFile(file, "utf8")).rejects.toThrow();
  });
});

describe("scenario assertion editing", () => {
  const dir = path.join(EVAL_DIR, "scenarios", "custom");
  const id = `assert-edit-${process.pid}`;
  const file = path.join(dir, `${id}.yaml`);
  const baseGoal = "确认列表页能按关键字搜索并显示结果";
  const row = () => ({
    id,
    app: "*",
    feature: "custom.case",
    platform: "web",
    mode: "explore",
    oracle: "goal_judge",
    goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
    goal: baseGoal,
    tags: ["custom", "generic"],
    seed: 20261206,
  });

  beforeAll(async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(file, YAML.stringify({ version: 1, scenarios: [row()] }), "utf8");
  });

  afterAll(async () => {
    await unlink(file).catch(() => undefined);
  });

  it("hands the editor the stored goal, oracle and assertions", async () => {
    const detail = await getScenarioDetail(id);
    expect(detail.editable).toBe(true);
    expect(detail.goal).toBe(baseGoal);
    expect(detail.oracle).toBe("goal_judge");
    expect(detail.goal_judge_enabled).toBe(true);
    expect(detail.expects).toEqual([]);
    expect(detail.unparsed_expects).toBe(0);
  });

  it("writes the assertion list without touching the goal", async () => {
    const result = await updateScenario(id, { expect: [{ type: "web_text", matches: "搜索结果" }] });
    expect(result.expect_count).toBe(1);
    const stored = YAML.parse(await readFile(file, "utf8")) as { scenarios: Array<Record<string, unknown>> };
    const saved = stored.scenarios[0] ?? {};
    expect(saved.expect).toEqual([{ type: "web_text", matches: "搜索结果" }]);
    expect(saved.goal).toBe(baseGoal);
  });

  it("rejects a hard oracle that would have nothing to decide by", async () => {
    await expect(updateScenario(id, { oracle: "hard", expect: [] })).rejects.toMatchObject({ status: 400 });
    // The rejected write must not leave a half-written file behind.
    const detail = await getScenarioDetail(id);
    expect(detail.oracle).toBe("goal_judge");
    expect(detail.expects).toHaveLength(1);
  });

  it("refuses to overwrite hand-written assertions it cannot read", async () => {
    const badId = `assert-bad-${process.pid}`;
    const badFile = path.join(dir, `${badId}.yaml`);
    // `matches` missing: the editor would drop this row on load and then save an empty list.
    await writeFile(badFile, YAML.stringify({ version: 1, scenarios: [{ ...row(), id: badId, expect: [{ type: "web_text" }] }] }), "utf8");
    try {
      await expect(updateScenario(badId, { expect: [] })).rejects.toMatchObject({ status: 409 });
    } finally {
      await unlink(badFile).catch(() => undefined);
    }
  });

  it("keeps built-in scenarios read-only", async () => {
    await expect(updateScenario("desktop-order-create-assertions", { goal: "改成别的目标试试看" })).rejects.toMatchObject({ status: 403 });
    const detail = await getScenarioDetail("desktop-order-create-assertions");
    expect(detail.editable).toBe(false);
    expect(detail.expects.length).toBeGreaterThan(0);
  });
});

describe("admin server", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const started = await startAdminServer({ port: 0 });
    server = started.server;
    base = started.url;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("serves the console shell", async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Eval Console");
  });

  it("edits assertions over HTTP and explains the row that is wrong", async () => {
    const dir = path.join(EVAL_DIR, "scenarios", "custom");
    const id = `http-assert-${process.pid}`;
    const file = path.join(dir, `${id}.yaml`);
    await mkdir(dir, { recursive: true });
    await writeFile(file, YAML.stringify({
      version: 1,
      scenarios: [{
        id, app: "*", feature: "custom.case", platform: "web", mode: "explore",
        oracle: "goal_judge", goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
        goal: "在列表页输入关键字并确认结果不为空", tags: ["custom", "generic"], seed: 20261206,
      }],
    }), "utf8");
    const put = (body: unknown) => fetch(`${base}/api/scenarios/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      const missing = await put({ expect: [{ type: "web_text" }] });
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as { error: string }).error).toContain("第 1 条断言");

      const ok = await put({ oracle: "both", expect: [{ type: "http_status", method: "GET", url: "/api/search", status: [200, 204] }] });
      expect(ok.status).toBe(200);

      const detail = (await (await fetch(`${base}/api/scenarios/${id}`)).json()) as {
        oracle: string; expects: Array<{ type: string; status?: number[] }>;
      };
      expect(detail.oracle).toBe("both");
      expect(detail.expects).toEqual([{ type: "http_status", method: "GET", url: "/api/search", status: [200, 204] }]);

      const unknown = await fetch(`${base}/api/scenarios/no-such-scenario`);
      expect(unknown.status).toBe(404);
    } finally {
      await unlink(file).catch(() => undefined);
    }
  });

  it("round-trips fixed steps over HTTP and explains the row that is wrong", async () => {
    const dir = path.join(EVAL_DIR, "scenarios", "custom");
    const id = `http-steps-${process.pid}`;
    const file = path.join(dir, `${id}.yaml`);
    await mkdir(dir, { recursive: true });
    await writeFile(file, YAML.stringify({
      version: 1,
      scenarios: [{
        id, app: "*", feature: "custom.case", platform: "web", mode: "explore",
        oracle: "goal_judge", goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
        goal: "在网站里输入用户名并确认登录成功", tags: ["custom", "generic"], seed: 20261206,
      }],
    }), "utf8");
    const put = (body: unknown) => fetch(`${base}/api/scenarios/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      const broken = await put({ steps: [{ action: "fill", by: { name: "用户名" } }, { action: "goto" }] });
      expect(broken.status).toBe(400);
      expect(((await broken.json()) as { error: string }).error).toContain("第 1 步（输入内容）");
      const second = await put({ steps: [{ action: "goto", url: "http://127.0.0.1:3000" }, { action: "goto" }] });
      expect(second.status).toBe(400);
      expect(((await second.json()) as { error: string }).error).toContain("第 2 步（地址）");

      const steps = [
        { action: "goto", url: "http://127.0.0.1:3000/login" },
        { action: "fill", by: { role: "textbox", name: "用户名" }, value: "qa_1" },
        { action: "assert", expect: { type: "web_text", matches: "登录成功" } },
      ];
      const ok = await put({ steps });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { step_count: number }).step_count).toBe(3);

      const detail = (await (await fetch(`${base}/api/scenarios/${id}`)).json()) as {
        steps: typeof steps; unparsed_steps: number; expects: unknown[];
      };
      expect(detail.steps).toEqual(steps);
      expect(detail.unparsed_steps).toBe(0);
      // A fixed script decides the run; no final-state assertion is required.
      expect(detail.expects).toEqual([]);

      const listed = (await (await fetch(`${base}/api/scenarios?refresh=1`)).json()) as Array<{ id: string; step_count: number }>;
      expect(listed.find((row) => row.id === id)?.step_count).toBe(3);

      // Clearing the list turns the scenario back into an exploratory one.
      expect((await put({ steps: [] })).status).toBe(200);
    } finally {
      await unlink(file).catch(() => undefined);
    }
  });

  it("returns overview, runs, experiments, discoveries, scenarios and trees", async () => {
    const paths = ["/api/overview", "/api/runs?limit=5", "/api/experiments", "/api/discoveries", "/api/scenarios", "/api/trees", "/api/stability"];
    for (const path of paths) {
      const response = await fetch(`${base}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
    }
    const runs = (await (await fetch(`${base}/api/runs?limit=5`)).json()) as { total_all: number; rows: unknown[] };
    expect(runs.total_all).toBeGreaterThan(0);
    expect(runs.rows.length).toBeLessThanOrEqual(5);
  });

  it("exposes the cross-batch stability view", async () => {
    const week = (await (await fetch(`${base}/api/stability?days=7`)).json()) as {
      window_days: number;
      days: Array<{ date: string }>;
    };
    expect(week.window_days).toBe(7);
    expect(week.days).toHaveLength(7);
    // The aggregate assertions read the repo's recorded runs, which have fixed dates:
    // use the largest window the API allows (90 days) so the suite doesn't rot once the
    // newest run leaves the 7-day one.
    const view = (await (await fetch(`${base}/api/stability?days=90`)).json()) as {
      window_days: number;
      days: Array<{ date: string }>;
      totals: { batches: number; judged: number; flake_rate: number };
      scenarios: unknown[];
      notes: string[];
    };
    expect(view.window_days).toBe(90);
    expect(view.days).toHaveLength(90);
    expect(view.totals.batches).toBeGreaterThan(0);
    expect(view.totals.flake_rate).toBeGreaterThanOrEqual(0);
    expect(view.notes.join(" ")).toContain("重复批次");
  });

  it("carries the manual quarantine overrides into the stability view", async () => {
    // The console and flaky.md must agree on the quarantine list; this field is that contract.
    const view = (await (await fetch(`${base}/api/stability?days=7`)).json()) as {
      quarantine_overrides: unknown[];
      scenarios: Array<{ quarantine_override: unknown }>;
    };
    expect(Array.isArray(view.quarantine_overrides)).toBe(true);
    for (const row of view.scenarios) expect(row).toHaveProperty("quarantine_override");
  });

  it("filters runs and rejects unknown run ids", async () => {
    const filtered = (await (await fetch(`${base}/api/runs?outcome=achieved&limit=3`)).json()) as { rows: Array<{ outcome: string }> };
    expect(filtered.rows.every((row) => row.outcome === "achieved")).toBe(true);
    const missing = await fetch(`${base}/api/runs/does-not-exist`);
    expect(missing.status).toBe(404);
  });

  it("offers the model profiles a job can be pinned to", async () => {
    const catalog = (await (await fetch(`${base}/api/models`)).json()) as {
      active: string | null;
      profiles: Array<{ name: string; usable: boolean; active: boolean; model_id: string | null; note: string | null }>;
    };
    expect(catalog.profiles.length).toBeGreaterThan(0);
    // The active profile is what a plain job inherits, so the picker must list it even when
    // this environment cannot resolve its variables (a test box has no .env).
    expect(catalog.profiles.map((entry) => entry.name)).toContain(catalog.active);
    for (const entry of catalog.profiles) expect(entry.usable).toBe(entry.note === null);
  });

  it("serves the settings page data and rejects a bad gateway without writing anything", async () => {
    const view = (await (await fetch(`${base}/api/settings`)).json()) as {
      gateway: { base_url: string | null; api: string; api_key_set: boolean; api_key_hint: string | null; supported_apis: Array<{ id: string }> };
      models: { active: string; rows: Array<{ name: string; source: string; overridden: boolean }> };
      limits: { on_exceed: string };
    };
    expect(view.gateway.supported_apis.length).toBeGreaterThan(0);
    // The active profile must be listed, otherwise the page cannot show what a run would use.
    expect(view.models.rows.map((row) => row.name)).toContain(view.models.active);
    expect(view.models.rows.every((row) => row.source === "file" || row.source === "console")).toBe(true);
    expect(["abort", "record"]).toContain(view.limits.on_exceed);
    // Whether a key is configured is public; the key itself must never be.
    if (view.gateway.api_key_set) {
      expect(view.gateway.api_key_hint ?? "").not.toMatch(/^sk-[A-Za-z0-9]{20,}$/);
    }

    const bad = await fetch(`${base}/api/settings/gateway`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ base_url: "ftp://not-http", api: "openai-completions" }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/http|URL/i);
  });

  it("reports judgement quality and the calibration set", async () => {
    const view = (await (await fetch(`${base}/api/judge?refresh=1`)).json()) as {
      golden: { dir: string; cases: number; labeled: number; pending: number; error: string | null };
      calibration: { report: { verdict: string; min_kappa: number }; file: string } | null;
      runs: { total: number; judged: number; same_family: number; agreement: { single: number; agree: number; disagree: number } };
      hints: string[];
    };
    expect(view.golden.error).toBeNull();
    // The repository ships a starter set; a console that cannot read it would show 0 here.
    expect(view.golden.cases).toBeGreaterThanOrEqual(10);
    expect(view.golden.dir).toContain("judge-golden");
    expect(view.runs.judged).toBeLessThanOrEqual(view.runs.total);
    expect(view.runs.same_family).toBeLessThanOrEqual(view.runs.judged);
    expect(Array.isArray(view.hints)).toBe(true);
    if (view.calibration) expect(view.calibration.report.min_kappa).toBeGreaterThan(0);
  });

  it("filters runs by model profile and counts the option before it is picked", async () => {
    const all = (await (await fetch(`${base}/api/runs?limit=500`)).json()) as {
      total_all: number;
      models: string[];
      facets: { models: Record<string, number> };
    };
    // Facets are computed on the set with this dimension dropped, so the picker still shows
    // what every option would yield once another filter is active. Every run lands in exactly
    // one bucket, so the counts must add up to the scoped total.
    const legacy = all.facets.models.__none__ ?? 0;
    const sum = Object.values(all.facets.models).reduce((total, count) => total + count, 0);
    expect(sum).toBe(all.total_all);
    const onlyLegacy = (await (await fetch(`${base}/api/runs?limit=500&model=__none__`)).json()) as { total: number };
    expect(onlyLegacy.total).toBe(legacy);
    // A profile nobody pinned must not silently widen to the whole archive.
    const unknown = (await (await fetch(`${base}/api/runs?limit=500&model=no-such-profile`)).json()) as { total: number };
    expect(unknown.total).toBe(0);
  });

  it("refuses a job pinned to an unknown model profile instead of spending a slot", async () => {
    const scenarios = (await (await fetch(`${base}/api/scenarios?app=demo-desktop`)).json()) as Array<{
      id: string;
      platform?: string;
      mode: string;
    }>;
    const usable = scenarios.find((entry) => entry.platform !== "web" && entry.mode !== "full");
    expect(usable).toBeTruthy();
    const before = ((await (await fetch(`${base}/api/jobs`)).json()) as unknown[]).length;
    const response = await fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "case", scenario_id: usable!.id, app: "demo-desktop", model_profile: "no-such-profile" }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain("未知模型档案");
    const after = ((await (await fetch(`${base}/api/jobs`)).json()) as unknown[]).length;
    expect(after).toBe(before);
  });

  it("counts only visible test targets in the overview", async () => {
    const overview = (await (await fetch(`${base}/api/overview`)).json()) as { targets: number };
    const catalog = (await (await fetch(`${base}/api/targets`)).json()) as { targets: unknown[] };
    expect(overview.targets).toBe(catalog.targets.length);
  });

  it("exports the filtered run list as CSV", async () => {
    const response = await fetch(`${base}/api/runs/export.csv?outcome=achieved`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/csv");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Excel needs the UTF-8 BOM to detect the encoding; fetch's text() strips it, so check bytes.
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = new TextDecoder("utf-8").decode(bytes);
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toContain("运行ID");
    expect(lines[0]).toContain("模型");
    expect(lines.length).toBeGreaterThan(1);
    expect(csv).toContain("通过");
  });

  it("builds a target report and serves it as a Markdown download", async () => {
    const response = await fetch(`${base}/api/reports/target/demo-desktop`);
    expect(response.status).toBe(200);
    const report = (await response.json()) as { markdown: string; filename: string };
    expect(report.markdown).toContain("# 测试报告 · demo-desktop");
    expect(report.markdown).toContain("## 二、结论摘要");
    expect(report.filename).toMatch(/^test-report-demo-desktop-.*\.md$/);

    const download = await fetch(`${base}/api/reports/target/demo-desktop.md`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toContain("text/markdown");
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(await download.text()).toContain("# 测试报告");
  });

  it("filters runs by a relative time range and keeps the CSV export in step", async () => {
    const all = (await (await fetch(`${base}/api/runs?limit=500`)).json()) as { total: number };
    const week = (await (await fetch(`${base}/api/runs?limit=500&range=7d`)).json()) as { total: number; rows: Array<{ started_at: string }> };
    const cutoff = Date.now() - 7 * 86_400_000;
    expect(week.total).toBeLessThanOrEqual(all.total);
    for (const row of week.rows) expect(Date.parse(row.started_at)).toBeGreaterThanOrEqual(cutoff - 60_000);

    const day = (await (await fetch(`${base}/api/runs?limit=500&range=24h`)).json()) as { total: number };
    expect(day.total).toBeLessThanOrEqual(week.total);

    const csv = await fetch(`${base}/api/runs/export.csv?range=7d`);
    expect(csv.status).toBe(200);
    const lines = (await csv.text()).trim().split("\r\n");
    expect(lines.length - 1).toBe(week.total);
  });

  it("counts a run once even when an evidence copy exists under eval/web", async () => {
    const index = await loadRunIndex(true);
    const ids = index.runs.map((run) => run.run_id || run.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The canonical copy wins, so links and reports point at eval/runs/<id>.
    for (const run of index.runs.filter((item) => ids.filter((id) => id === (item.run_id || item.id)).length > 1)) {
      expect(run.dir.startsWith("eval/runs/")).toBe(true);
    }
  });

  it("gives every run a unique id even when the folder names repeat", async () => {
    const index = await loadRunIndex(true);
    const ids = index.runs.map((run) => run.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Experiment arms and repeat batches reuse `A`, `B`, `r1`; the id carries the path so a
    // row, a deep link and /api/runs/<id> all land on the run the reader clicked.
    const shared = [...new Set(index.runs.map((run) => run.short_id))]
      .filter((short) => index.runs.filter((run) => run.short_id === short).length > 1);
    expect(shared.length).toBeGreaterThan(0);
    for (const run of index.runs.filter((item) => shared.includes(item.short_id))) {
      const detail = await getRunDetail(run.id);
      expect(detail?.summary.dir).toBe(run.dir);
    }
    // Old links only had the folder name; an ambiguous one must not silently pick a sibling.
    for (const short of shared.filter((name) => !index.runs.some((run) => run.run_id === name))) {
      expect(await getRunDetail(short)).toBeNull();
    }
  });

  it("rolls repeat runs up per scenario instead of repeating the same rows", async () => {
    const report = (await (await fetch(`${base}/api/reports/target/demo-desktop`)).json()) as { markdown: string };
    const section = report.markdown.split("## 三、场景覆盖")[1]?.split("## 四、")[0] ?? "";
    expect(section).toBeTruthy();
    const rows = section.split("\n").filter((line) => line.startsWith("| ") && !line.includes("---"));
    const scenarios = rows.slice(1).map((line) => line.split("|")[1]?.trim());
    expect(scenarios.length).toBeGreaterThan(0);
    // One row per scenario: the old "最近运行" list showed the same scenario a dozen times in a row.
    expect(new Set(scenarios).size).toBe(scenarios.length);

    // Failing goals are long prompts; the report clips them instead of pasting the whole text per run.
    const failures = report.markdown.split("## 四、失败与阻塞")[1]?.split("## 五、")[0] ?? "";
    for (const line of failures.split("\n").filter((item) => item.startsWith("| ") && !item.includes("---"))) {
      expect(line.length).toBeLessThan(300);
    }
  });

  it("builds a single-run report with the judge verdict", async () => {
    const list = (await (await fetch(`${base}/api/runs?limit=1`)).json()) as { rows: Array<{ id: string }> };
    const id = list.rows[0]?.id;
    expect(id).toBeTruthy();
    const response = await fetch(`${base}/api/reports/run/${encodeURIComponent(id ?? "")}`);
    expect(response.status).toBe(200);
    const report = (await response.json()) as { markdown: string };
    expect(report.markdown).toContain("# 运行报告");
    // The deep-link id is a path; the heading should show the folder name, not the whole tree.
    expect(report.markdown.split("\n")[0]).not.toContain("/");
    expect(report.markdown).toContain("## 结论");
    expect(report.markdown).toContain("工具状态");

    expect((await fetch(`${base}/api/reports/run/does-not-exist`)).status).toBe(404);
    expect((await fetch(`${base}/api/reports/target/does-not-exist`)).status).toBe(404);
  });

  it("writes the Phase 1 batch report from the same generator as console reports", async () => {
    const dir = path.join(EVAL_DIR, "runs", "zz-batch-report-check");
    const out = path.join(EVAL_DIR, "zz-batch-report-check.md");
    await mkdir(path.join(dir, "batch-run-1"), { recursive: true });
    await writeFile(path.join(dir, "batch-run-1", "run.json"), JSON.stringify({
      run_id: "zz-batch-1",
      scenario: { id: "checkout|flow" },
      outcome: "not_achieved",
      duration_ms: 12_345,
      tools_called: 9,
      input_drops: 2,
      orders_total: 1,
      action_mode: "physical",
      pacing: { name: "human" },
      signal: { attempts_seen: 2 },
      judge: { achieved: false },
      metrics: { stale_ref: 3, trace_incomplete: true },
    }), "utf8");
    await writeFile(path.join(dir, "findings.json"), JSON.stringify({
      findings: [{ finding_id: "F-test", title: "标题含 | 竖线", status: "open", seen_runs: 1, seen_arms: ["human"], verification: { verdict: "confirmed" } }],
    }), "utf8");
    try {
      const markdown = await writeBatchReport({ dirs: [dir], outFile: out });
      expect(markdown).toContain("# Phase 1 dev report");
      expect(markdown).toContain("| 场景 | 动作 | 节奏 |");
      // The shared table renderer escapes pipes instead of letting a scenario / title break the table.
      expect(markdown).toContain("checkout\\|flow");
      expect(markdown).toContain("标题含 \\| 竖线");
      expect(markdown).toContain("非 achieved：zz-batch-1(not_achieved)");
      expect(markdown).toContain("重复提交：1 runs");
      expect(await readFile(out, "utf8")).toBe(markdown);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await unlink(out).catch(() => {});
    }
  });

  it("localizes every harness status in run reports and CSV", async () => {
    const index = await loadRunIndex(true);
    const flagged = index.runs.find((run) => run.harness_status === "error" || run.harness_status === "abandoned");
    expect(flagged, "fixture should include an interrupted or abandoned run").toBeTruthy();
    const report = (await (await fetch(`${base}/api/reports/run/${encodeURIComponent(flagged?.id ?? "")}`)).json()) as { markdown: string };
    const statusRow = report.markdown.split("\n").find((line) => line.startsWith("| 工具状态"));
    expect(statusRow).toMatch(/执行中断|提前结束/);
    expect(statusRow).not.toMatch(/\|\s*(error|abandoned)\s*\|/);

    const csv = await (await fetch(`${base}/api/runs/export.csv`)).text();
    expect(csv).not.toMatch(/(^|\r\n)[^\r\n]*,(error|abandoned),/);
  });

  it("prints the derived state, not the legacy outcome, in reports and CSV", async () => {
    const dir = path.join(EVAL_DIR, "runs", "zz-state-check");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "run.json"), JSON.stringify({
      run_id: "zz-state-check",
      scenario: { id: "zz-state", goal: "确认终态与产品判定一致" },
      app: "demo-desktop",
      platform: "desktop",
      // A product failure the agent admitted: legacy outcome says "abandoned".
      outcome: "abandoned",
      product_verdict: "fail",
      harness_status: "completed",
      agent_claim: "failure",
      duration_ms: 4000,
      started_at: new Date().toISOString(),
    }), "utf8");
    try {
      await loadRunIndex(true);
      const report = (await (await fetch(`${base}/api/reports/run/runs%2Fzz-state-check`)).json()) as { markdown: string };
      const stateRow = report.markdown.split("\n").find((line) => line.startsWith("| 终态"));
      expect(stateRow).toContain("未达成");
      expect(stateRow).not.toContain("放弃");
      const csv = await (await fetch(`${base}/api/runs/export.csv?q=zz-state-check`)).text();
      const row = csv.split("\r\n").find((line) => line.includes("zz-state-check"));
      expect(row).toContain("未达成");
      expect(row).not.toMatch(/,放弃,/);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await loadRunIndex(true);
    }
  });

  it("never serves cached console assets", async () => {
    for (const path of ["/", "/app.js", "/styles.css"]) {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("survives malformed URL escapes", async () => {
    const bad = await fetch(`${base}/api/runs/%ZZ`);
    expect(bad.status).toBe(400);
    const stillAlive = await fetch(`${base}/api/overview`);
    expect(stillAlive.status).toBe(200);
  });

  it("blocks path traversal when serving eval files", async () => {
    const response = await fetch(`${base}/files?path=../package.json`);
    expect([403, 404]).toContain(response.status);
  });

  it("does not expose browser login state or plaintext credentials through /files", async () => {
    for (const rel of ["eval/auth/any.json", "eval/config/apps.yaml", "eval/admin/jobs/control/login-required.json"]) {
      const response = await fetch(`${base}/files?path=${encodeURIComponent(rel)}`);
      expect(response.status).toBe(403);
    }
  });

  it("clamps invalid run limits instead of silently dropping the last row", async () => {
    const rows = async (query: string) => {
      const data = (await (await fetch(`${base}/api/runs?${query}`)).json()) as { rows: unknown[] };
      return data.rows.length;
    };
    expect(await rows("limit=-1")).toBe(await rows("limit=100"));
    expect(await rows("limit=0")).toBe(await rows("limit=100"));
    expect(await rows("limit=99999")).toBeLessThanOrEqual(500);
  });

  it("rejects requests with a foreign Host header", async () => {
    // fetch() normalises Host, so send the raw header that a DNS-rebinding page would use.
    const target = new URL(`${base}/api/overview`);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: target.hostname, port: target.port, path: target.pathname, headers: { Host: "evil.example" } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("serves eval files inline by default and as an attachment when asked to download", async () => {
    const rel = "eval/HANDOFF.md";
    const inline = await fetch(`${base}/files?path=${rel}`);
    expect(inline.status).toBe(200);
    expect(inline.headers.get("content-disposition")).toBeNull();

    const download = await fetch(`${base}/files?path=${rel}&download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(download.headers.get("content-disposition")).toContain("HANDOFF.md");
    expect((await download.text()).length).toBeGreaterThan(0);
  });

  it("renders archived finding titles without bare # placeholders", async () => {
    const findings = (await (await fetch(`${base}/api/findings`)).json()) as Array<{ title: string }>;
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((finding) => /#/.test(finding.title))).toBe(false);
  });

  it("refuses to start a run for an unknown scenario", async () => {
    const before = (await (await fetch(`${base}/api/jobs`)).json()) as Array<{ scenario_id: string }>;
    const response = await fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenario_id: "not-a-real-scenario" }),
    });
    expect(response.status).toBe(404);
    const after = (await (await fetch(`${base}/api/jobs`)).json()) as Array<{ scenario_id: string }>;
    // Real console history may be on disk; a rejected request must not add to it.
    expect(after).toHaveLength(before.length);
    expect(after.filter((job) => job.scenario_id === "not-a-real-scenario")).toHaveLength(0);
  });

  it("rejects unknown job kinds and unknown app / scenario before spawning", async () => {
    const scenarios = (await (await fetch(`${base}/api/scenarios`)).json()) as Array<{ id: string }>;
    const targets = (await (await fetch(`${base}/api/targets`)).json()) as { targets?: Array<{ id: string }> };
    const scenarioId = scenarios[0]?.id;
    const appId = targets.targets?.[0]?.id;
    // An empty workspace has nothing to assert against; the guard itself is covered by the route.
    if (!scenarioId || !appId) return;
    const before = (await (await fetch(`${base}/api/jobs`)).json()) as Array<{ id: string }>;
    const post = async (body: unknown): Promise<{ status: number; error: string }> => {
      const response = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, error: ((await response.json()) as { error?: string }).error ?? "" };
    };

    // Ablation used to spawn first and only fail inside the CLI, leaving an empty eval/ab/<app>-* dir.
    expect(await post({ kind: "ablation", app: appId, scenario_id: "not-a-real-scenario" })).toMatchObject({ status: 404 });
    expect(await post({ kind: "ablation", app: "not-a-real-app", scenario_id: scenarioId })).toMatchObject({ status: 404 });
    expect(await post({ kind: "ablation", app: appId })).toMatchObject({ status: 400 });
    expect(await post({ kind: "case", app: "not-a-real-app", scenario_id: scenarioId })).toMatchObject({ status: 404 });
    expect(await post({ kind: "case", app: "not-a-real-app", scenario_id: scenarioId })).toMatchObject({ error: expect.stringContaining("测试对象不存在") });
    expect(await post({ kind: "bogus", scenario_id: scenarioId })).toMatchObject({ status: 400, error: expect.stringContaining("未知任务类型") });

    const after = (await (await fetch(`${base}/api/jobs`)).json()) as Array<{ id: string }>;
    expect(after).toHaveLength(before.length);
  });

  it("publishes the login-wait channel and rejects unknown jobs", async () => {
    const list = (await (await fetch(`${base}/api/jobs`)).json()) as Array<{
      login_required?: unknown;
      login_hint?: unknown;
    }>;
    for (const job of list) expect("login_required" in job).toBe(true);
    // A headless run reports the gate as a hint instead of pausing: same channel, same shape.
    for (const job of list) expect("login_hint" in job).toBe(true);
    // A finished job never advertises a wait even if an old control file is left on disk.
    for (const job of list) expect(job.login_required).toBeNull();

    const missing = await fetch(`${base}/api/jobs/does-not-exist/login-continue`, { method: "POST" });
    expect(missing.status).toBe(404);
  });

  it("edits a custom scenario in place but protects built-ins", async () => {
    const dir = path.join(EVAL_DIR, "scenarios", "custom");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "test-edit-goal.yaml");
    const original = "version: 1\nscenarios:\n  - id: test-edit-goal\n    app: rag-web\n    platform: web\n    mode: explore\n    goal: 原始的足够长的测试目标文本\n";
    await writeFile(file, original, "utf8");
    try {
      const edit = async (goal: string): Promise<Response> => fetch(`${base}/api/scenarios/test-edit-goal`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal }),
      });
      expect((await edit("改过的足够长的测试目标文本")).status).toBe(200);
      const saved = await readFile(file, "utf8");
      expect(saved).toContain("改过的足够长的测试目标文本");
      expect(saved).toContain("id: test-edit-goal");
      expect((await edit("短")).status).toBe(400);
      const builtIn = await fetch(`${base}/api/scenarios/full-suite`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ goal: "尝试改内置场景的目标文本" }),
      });
      expect(builtIn.status).toBe(403);
    } finally {
      await unlink(file).catch(() => undefined);
    }
  });

  it("accepts a smart-discovery request and rejects invalid pointers", async () => {
    const bad = await fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "discover", url: "not-a-url" }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error?: string }).error).toContain("http");

    // A real target would spawn a crawl; only check that the route is wired and reachable.
    const oversized = await fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "discover", url: "https://example.test", max_surfaces: 100 }),
    });
    expect(oversized.status).toBe(400);
  });

  it("refuses to start a web scenario on a desktop target", async () => {
    const dir = path.join(EVAL_DIR, "scenarios", "custom");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "test-platform-gate.yaml");
    await writeFile(file, "version: 1\nscenarios:\n  - id: test-platform-gate\n    app: '*'\n    platform: web\n    mode: explore\n    goal: 在网站里登录后确认主界面可见\n", "utf8");
    try {
      const response = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenario_id: "test-platform-gate", app: "demo-desktop" }),
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error?: string };
      expect(body.error).toContain("平台");
    } finally {
      await unlink(file).catch(() => undefined);
    }
  });
});
