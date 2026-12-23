import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppConfig, SafetyConfig } from "../config/schema.ts";
import type { Scenario } from "../persona/schema.ts";
import { apiCaseLabel, apiVars, gateApiCase, runApiCase, summarizeApiCases, type ApiCaseResult, type ApiSummary } from "../api/contract.ts";
import type { SafetyActionRecord } from "../safety/actions.ts";
import { costSnapshot, type CostLimits } from "../safety/cost.ts";
import { createRedactor, redactArtifact, type Redactor } from "../safety/redact.ts";
import { buildSafetyReport, type SafetyReport } from "../safety/report.ts";
import { computeEnvFingerprint, runFixturePhase, FixtureError, type FixtureResult } from "./fixtures.ts";
import { deriveRunVerdict } from "./verdict.ts";
import { buildRunId, runOutputDir } from "./run-id.ts";
import { resetRunArtifacts } from "./artifacts.ts";
import type { SeedSource } from "./seed.ts";
import { TraceRecorder } from "../trace/recorder.ts";
import { startApiEnvironment, resetDemo, type DemoEnvironment } from "../probe/env.ts";
import { emptyUsage, type UsageSummary } from "../metrics/usage.ts";
import { sha256Hex, canonicalJson } from "../util/hash.ts";
import type { RunResult } from "./explore.ts";

/**
 * API/contract runner (testing-gaps P1-1).
 *
 * Same artifacts and verdict fields as an agent run, but no browser, no session and no model:
 * cases are sent in declaration order, each one decides itself, and the run's verdict is the
 * conjunction of them. That is why this path is cheap enough to sit in CI next to the smoke set.
 */

export interface ApiContractInput {
  scenario: Scenario;
  app: AppConfig;
  personaId: string;
  /** `id@version`, as compiled, so the payload matches an agent run. */
  personaVersion: string;
  personaSeed: number;
  seed: { value: number; source: SeedSource; run_index: number };
  data: Record<string, unknown>;
  repeatIndex: number;
  repeatTotal: number;
  batchId?: string;
  outDir?: string;
  safety: SafetyConfig;
  allowIrreversible: boolean;
}

export async function runApiContract(input: ApiContractInput): Promise<RunResult> {
  const { scenario, app, safety } = input;
  const base = app.api_base_url.replace(/\/$/, "");
  const repeatIndex = input.repeatIndex;
  const repeatTotal = input.repeatTotal;
  const runId = buildRunId({
    scenarioId: scenario.id,
    personaId: input.personaId,
    scenarioSeed: scenario.seed,
    repeatIndex,
    repeatTotal,
  });
  const outDir = runOutputDir(app.id, runId, input.outDir);
  await mkdir(outDir, { recursive: true });
  // Same reason as the explore path: an API contract run replayed into an existing directory
  // must not append to the previous run's trace.
  await resetRunArtifacts(outDir);
  const traceFile = path.join(outDir, "trace.jsonl");
  const runFile = path.join(outDir, "run.json");

  const redactor: Redactor = createRedactor({ mode: safety.pii.mode, extraLiterals: safety.pii.extra_literals });
  const costLimits: CostLimits = { max_cost_usd: safety.cost.max_cost_usd, max_tokens: safety.cost.max_tokens };
  // No model ran: the fingerprint must not move when the agent model changes, otherwise every
  // API baseline would be invalidated by a switch that cannot affect a single HTTP response.
  const harnessVersion = sha256Hex([
    `scenario_version=${scenario.id}/v1`,
    "oracle=api-contract/v1",
    `api_cases=${sha256Hex(canonicalJson(scenario.api)).slice(0, 12)}`,
    `fixtures=${sha256Hex(canonicalJson(app.fixtures)).slice(0, 12)}`,
  ].join("|"));
  const harnessFingerprint = sha256Hex("api-contract/v1");

  const startedAt = new Date();
  const startedMono = performance.now();
  let envOverheadMs = 0;
  let env: DemoEnvironment | undefined;
  const trace = new TraceRecorder(runId, `api:${runId}`, traceFile, (value) => redactor.deep(value));
  let envFingerprint: { fingerprint: string; api_version: string | null } | null = null;
  const fixtureResults: FixtureResult[] = [];
  const caseResults: ApiCaseResult[] = [];
  const safetyRecords: Array<Omit<SafetyActionRecord, "seq">> = [];

  let outcome: RunResult["outcome"] = "error";
  let productVerdict: RunResult["product_verdict"] = "unknown";
  let harnessStatus: RunResult["harness_status"] = "error";
  let harnessReason: string | undefined;
  let errorMessage: string | undefined;
  let summary: ApiSummary = { total: 0, passed: 0, failed: 0, blocked: 0, by_status: {} };

  const gateCase = (index: number, apiCase: Scenario["api"][number]): { block: boolean; detail: string } => {
    // The request itself can be irreversible: a contract case may only DELETE a resource when
    // the policy says so, exactly like a click on "delete all".
    const { block, decision } = gateApiCase(apiCase.request, safety, input.allowIrreversible);
    safetyRecords.push({
      tool: "api_request",
      action: apiCase.request.method.toLowerCase(),
      level: decision.level,
      rule_id: decision.rule_id,
      decision: decision.decision,
      policy: decision.policy,
      reason: decision.reason,
      label: `${apiCase.request.method} ${apiCase.request.url}`,
      step: index + 1,
    });
    return { block, detail: decision.reason };
  };

  try {
    envFingerprint = await computeEnvFingerprint(app, base);
    // Only an app the harness owns can be started. A web target's backend is the product.
    if (app.kind === "winforms" && app.managed_env !== false) {
      const startMono = performance.now();
      env = await startApiEnvironment(app);
      envOverheadMs += performance.now() - startMono;
    }

    // Fixtures come first, in the same order as an agent run: a contract case that assumes a
    // clean database is only honest if the reset actually happened.
    if (app.fixtures.reset.length > 0) {
      fixtureResults.push(...await runFixturePhase(app, "reset", base, runId));
    } else if (app.kind === "winforms" && app.managed_env !== false) {
      await resetDemo(base);
    }
    if (app.fixtures.seed.length > 0) fixtureResults.push(...await runFixturePhase(app, "seed", base, runId));

    const vars = apiVars({ runId, seed: input.seed.value, data: input.data });
    for (const [index, apiCase] of scenario.api.entries()) {
      const result = await runApiCase(apiCase, {
        base,
        vars,
        gate: gateCase(index, apiCase),
        onRequest: (event) => {
          void trace.record({
            actor: "experiment",
            type: "api",
            step: index + 1,
            oracle_source: "api",
            payload: {
              case: apiCase.id,
              label: apiCaseLabel(apiCase),
              phase: event.phase,
              method: event.method,
              url: event.url,
              status: event.status,
            },
          });
        },
      });
      caseResults.push(result);
      await trace.record({
        actor: "experiment",
        type: "api",
        step: index + 1,
        oracle_source: "api",
        payload: {
          case: result.id,
          phase: "result",
          ok: result.ok,
          blocked: result.blocked ?? false,
          status: result.status,
          expected_status: result.expected_status,
          checks: result.checks,
          duration_ms: result.duration_ms,
        },
      });
    }

    summary = summarizeApiCases(caseResults);
    const blocked = safetyRecords.filter((row) => row.decision === "block");
    // Every case failing without ever getting a response is the environment, not the product:
    // an unreachable backend cannot be called a contract violation.
    const unreachable = caseResults.length > 0 && caseResults.every((item) => item.status === null && !item.blocked);
    const hardOk = caseResults.length > 0 && caseResults.every((item) => item.ok);
    const verdict = deriveRunVerdict({
      oracle: "hard",
      hardOk,
      timedOut: false,
      finalText: "",
      policyBlocked: blocked[0] ? { rule_id: blocked[0].rule_id, reason: blocked[0].reason } : undefined,
    });
    outcome = verdict.outcome;
    productVerdict = verdict.product_verdict;
    harnessStatus = verdict.harness_status;
    harnessReason = verdict.harness_reason;
    if (verdict.error) errorMessage = verdict.error;
    if (unreachable && !blocked.length) {
      outcome = "error";
      productVerdict = "unknown";
      harnessStatus = "error";
      const first = caseResults.find((item) => item.detail.includes("请求失败"))?.detail ?? "无任何响应";
      harnessReason = `API 不可达：全部 ${caseResults.length} 条用例没有拿到响应（${first}）`;
      errorMessage = harnessReason;
    } else if (!caseResults.length) {
      harnessStatus = "error";
      harnessReason = "场景没有声明任何 API 用例";
      outcome = "error";
      productVerdict = "unknown";
      errorMessage = harnessReason;
    }

  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errorMessage = message;
    outcome = "error";
    productVerdict = "unknown";
    harnessStatus = "error";
    harnessReason = message;
    // A fixture error carries only the failing phase's rows (each phase collects its own list),
    // so none of them can already be in `fixtureResults`.
    if (error instanceof FixtureError) fixtureResults.push(...error.results);
  } finally {
    if (app.fixtures.teardown.length > 0) {
      try {
        fixtureResults.push(...await runFixturePhase(app, "teardown", base, runId, "record"));
      } catch (error) {
        console.warn(`[api] teardown 夹具异常：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const stopMono = performance.now();
    await env?.stop();
    envOverheadMs += performance.now() - stopMono;
  }

  // One outcome line for both paths: a crashed contract run still needs its verdict in the trace.
  await trace.record({
    actor: "experiment",
    type: "outcome",
    oracle_source: "api",
    payload: {
      api_mode: true,
      outcome,
      product_verdict: productVerdict,
      harness_status: harnessStatus,
      harness_reason: harnessReason,
      summary,
    },
  });

  const durationMs = Math.round(performance.now() - startedMono);
  const envMs = Math.min(durationMs, Math.round(envOverheadMs));
  const agentMs = durationMs - envMs;
  const zeroUsage = emptyUsage();
  const toolDuration = {
    n: 0,
    total_ms: 0,
    p50_ms: 0,
    p95_ms: 0,
    max_ms: 0,
    agent_ms: agentMs,
    share_of_agent: 0,
    unattributed_ms: agentMs,
    by_tool: [],
  };
  const cost = costSnapshot([], costLimits);
  const safetyReport: SafetyReport = buildSafetyReport({
    policy: {
      destructive: safety.actions.destructive,
      injection: safety.injection.policy,
      pii: safety.pii.mode,
      cost: { max_cost_usd: safety.cost.max_cost_usd, max_tokens: safety.cost.max_tokens, on_exceed: safety.cost.on_exceed },
      allow_irreversible: input.allowIrreversible,
      rules: safety.actions.rules.length,
      absolute_rules: safety.actions.rules.filter((rule) => rule.absolute).length,
    },
    log: [],
    extra: safetyRecords,
    // No model reads the responses, so there is nothing to inject into; the field stays so a
    // reader can see the guardrail was considered rather than forgotten.
    injection: { policy: safety.injection.policy, hits: [], blocked: false },
    pii: { mode: safety.pii.mode, redactions: redactor.total(), by_kind: redactor.counts() },
    cost,
  });

  const result: RunResult = {
    run_id: runId,
    scenario_id: scenario.id,
    persona_id: input.personaId,
    run_seed: input.seed.value,
    seed_source: input.seed.source,
    run_index: input.seed.run_index,
    outcome,
    product_verdict: productVerdict,
    agent_claim: "none",
    harness_status: harnessStatus,
    harness_reason: harnessReason,
    harness_notes: [],
    repeat_index: repeatIndex,
    repeat_total: repeatTotal,
    batch_id: input.batchId,
    flake_class: repeatTotal > 1 ? "pending" : "single",
    oracle: "hard",
    duration_ms: durationMs,
    env_ms: envMs,
    agent_ms: agentMs,
    tool_duration_ms: toolDuration,
    harness_version: harnessVersion,
    harness_fingerprint: harnessFingerprint,
    env_fingerprint: envFingerprint?.fingerprint ?? null,
    fixture_results: fixtureResults,
    delta_baselines: {},
    tools_called: 0,
    // No agent exists to call tools or take steps; the case count is the workload.
    step_mode: false,
    api_mode: true,
    api_cases: caseResults,
    api_summary: summary,
    expect: [],
    step_results: [],
    feedback: [],
    feedback_calls: 0,
    token_usage: { agent: zeroUsage, judge: null, total: zeroUsage },
    agent_final_text: "",
    trace_file: traceFile,
    run_file: runFile,
    error: errorMessage,
    safety: safetyReport,
  };

  const redactedResult = redactArtifact(
    result as unknown as Record<string, unknown>,
    redactor,
  ) as unknown as RunResult;
  const runPayload = redactArtifact(
    {
      run_id: runId,
      run_seed: input.seed.value,
      seed_source: input.seed.source,
      run_index: input.seed.run_index,
      scenario: { id: scenario.id, feature: scenario.feature, mode: scenario.mode, seed: scenario.seed, goal: scenario.goal },
      persona: {
        id: input.personaId,
        version: input.personaVersion,
        persona_hash: null,
        data_seed: input.personaSeed,
      },
      app: app.id,
      platform: "api",
      action_mode: scenario.action_mode,
      data: input.data,
      web: null,
      pacing: null,
      signal: null,
      // The model did not contribute to this run; leaving these null keeps it out of model
      // comparisons instead of inventing a profile that never executed.
      model_fingerprint: null,
      model_profile: null,
      framework_prompt_hash: null,
      harness_version: harnessVersion,
      harness_fingerprint: harnessFingerprint,
      env_fingerprint: envFingerprint?.fingerprint ?? null,
      env_api_version: envFingerprint?.api_version ?? null,
      fixtures: fixtureResults,
      delta_baselines: {},
      started_at: startedAt.toISOString(),
      duration_ms: durationMs,
      env_ms: envMs,
      agent_ms: agentMs,
      tool_duration_ms: toolDuration,
      outcome,
      product_verdict: productVerdict,
      agent_claim: "none",
      harness_status: harnessStatus,
      harness_reason: harnessReason ?? null,
      harness_notes: [],
      login_wall: null,
      login_wait: null,
      repeat_index: repeatIndex,
      repeat_total: repeatTotal,
      batch_id: input.batchId ?? null,
      flake_class: result.flake_class,
      oracle: "hard",
      oracle_source: "api",
      oracle_conflict: false,
      budget_exceeded: null,
      tools_called: 0,
      steps: 0,
      orders_total: null,
      rejected_total: null,
      submitted_phones: [],
      input_drops: 0,
      metrics: {
        stale_ref: 0,
        tool_errors: 0,
        browser_launch_errors: 0,
        navigations: 0,
        route_changes: 0,
        input_failures: 0,
        input_ref_blocked: 0,
        input_successes: 0,
        trace_incomplete: false,
        trace_missing: [],
        tokens: { agent: zeroUsage, judge: null, total: zeroUsage },
      },
      expect: [],
      step_mode: false,
      step_results: [],
      api_mode: true,
      api_cases: caseResults,
      api_summary: summary,
      judge: null,
      feedback: [],
      feedback_calls: 0,
      agent_final_text: "",
      error: errorMessage ?? null,
      trace_file: traceFile,
      safety: safetyReport,
    } as Record<string, unknown>,
    redactor,
  );
  // The redaction count is only final after every artifact above has been written.
  safetyReport.pii = { mode: safety.pii.mode, redactions: redactor.total(), by_kind: redactor.counts() };
  redactedResult.safety = safetyReport;
  await writeFile(runFile, JSON.stringify(runPayload, null, 2));
  return redactedResult;
}
