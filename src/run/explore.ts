import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { loadAppConfig, loadDenyRules, loadPersona, loadSafetyConfig, loadScenario, ROOT } from "../config/load.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { createColdSession, type ColdSession } from "../runtime/session.ts";
import { ComputerUseClient, readComputerUsePackageInfo, uiElements, type UiElement } from "../runtime/computer-use-adapter.ts";
import { compilePersona } from "../persona/compiler.ts";
import { generateData, renderDataBlock } from "../persona/generator.ts";
import { SignalCapture, type SignalSummary } from "./signal-capture.ts";
import { TraceRecorder } from "../trace/recorder.ts";
import { findWindow, readWindow } from "../probe/ui.ts";
import { resetDemo, startDemoEnvironment, apiJson } from "../probe/env.ts";
import { resolvePacing, type PacingName } from "../motor/profile.ts";
import { resolveRunSeed, type SeedSource } from "./seed.ts";
import { evaluateExpect, type ExpectResult } from "../oracle/hard.ts";
import { judgeScenario, renderPayload, type JudgeInput, type JudgeResult, type ObservedChange } from "../oracle/judge.ts";
import { resolveOracle, scenarioApp, type Oracle } from "../persona/schema.ts";
import { sha256Hex } from "../util/hash.ts";
import { FEEDBACK_TOOL, readFeedbackFile, type FeedbackRecord } from "../feedback/schema.ts";
import { closeWeb, clickRef, ensureAccount, navigate, openWeb, snapshot, typeRef, waitMs, DEFAULT_WEB_ENVIRONMENT, type WebEnvironment, type WebSnapshot } from "../web/browser.ts";
import { runFixedSteps, type StepResult } from "./steps.ts";
import { createInvariantState, invariantVerdict, sweepInvariants, type InvariantsReport } from "./invariants.ts";
import { captureStepShots, runVisual, type VisualReport, type VisualStepShot } from "../visual/run.ts";
import { captureDesktopEvidence } from "../visual/desktop.ts";
import { runA11y } from "../a11y/run.ts";
import { compactA11y, type A11yReport } from "../a11y/report.ts";
import { resolveA11yConfig } from "../a11y/schema.ts";
import { runPerf } from "../perf/run.ts";
import { compactPerf, violationSummary, type PerfReport } from "../perf/report.ts";
import { budgetKeys, resolvePerfConfig } from "../perf/schema.ts";
import { faultReport, setFaultRules, type FaultReport } from "../faults/route.ts";
import { resolveFaults } from "../faults/schema.ts";
import type { ApiCaseResult, ApiSummary } from "../api/contract.ts";
import type { Step } from "../scenarios/steps.ts";
import { captureDeltaBaselines, computeEnvFingerprint, runFixturePhase, type EnvFingerprint, type FixtureResult } from "./fixtures.ts";
import { concludeLoginWall, detectLoginWall, type LoginWallObservation, type LoginWallSignal } from "../web/login-wall.ts";
import { detectStuckLoading } from "../web/loading-gate.ts";
import { readLoginWait, type LoginWaitResult } from "../web/login-wait.ts";
import { defaultStorageStateFile, resolveAuthState } from "../web/auth-state.ts";
import { seedSqlite } from "../web/seed.ts";
import { summarizeToolDurations, type ToolDurationSummary } from "../metrics/tool-duration.ts";
import { sumUsages, combineUsage, type UsageSummary } from "../metrics/usage.ts";
import { routeOf } from "../util/route.ts";
import { deriveNavigationSmokeVerdict } from "./nav-smoke.ts";
import { classifyAction, evaluateGate, mergeDenyRules, type ActionSubject, type SafetyActionRecord } from "../safety/actions.ts";
import { gateToolCall, writeSafetyContext, type SafetyContext, type SafetyRefInfo } from "../safety/context.ts";
import { mergeScans, scanUntrustedText, type InjectionScan } from "../safety/injection.ts";
import { createRedactor, redactArtifact, type Redactor } from "../safety/redact.ts";
import { costSnapshot, describeCostExceeded, type CostSnapshot, type CostLimits } from "../safety/cost.ts";
import { buildSafetyReport, readSafetyLog, type SafetyReport } from "../safety/report.ts";

import { buildRunId, runOutputDir, targetDir } from "./run-id.ts";
import { resetRunArtifacts } from "./artifacts.ts";
import { irreversibleFailure } from "./irreversible.ts";
import { runApiContract } from "./api-contract.ts";
import {
  deriveRunVerdict,
  detectHarnessBlockers,
  detectOracleConflict,
  inferAgentClaim,
  type AgentClaim,
  type FlakeClass,
  type HarnessBlocker,
  type HarnessStatus,
  type ProductVerdict,
  type RunOutcome,
  type RunVerdict,
} from "./verdict.ts";

/**
 * Re-exported so existing callers and tests keep importing the verdict rules from here; the
 * definitions live in `verdict.ts` only so the API runner can reuse them without a cycle.
 */
export {
  deriveRunVerdict,
  detectHarnessBlockers,
  detectOracleConflict,
  inferAgentClaim,
  type AgentClaim,
  type FlakeClass,
  type HarnessBlocker,
  type HarnessBlockerInput,
  type HarnessStatus,
  type ProductVerdict,
  type RunOutcome,
  type RunVerdict,
} from "./verdict.ts";

const OBSERVE_TOOLS = new Set([
  "computer_read",
  "computer_search",
  "computer_wait",
  "computer_view",
  "web_snapshot",
  "web_wait",
]);
const INPUT_TOOLS = new Set([
  "computer_click",
  "computer_type",
  "computer_press",
  "computer_drag",
  "computer_scroll",
  "web_click",
  "web_type",
  "web_press",
  "web_navigate",
]);
/** The browser never came up: every web tool call is refused before a page exists. */
const BROWSER_NOT_STARTED = /浏览器尚未启动|browser has not been started|no page is open/i;
/**
 * An input was refused because the element ref stopped being valid — the harness's own bookkeeping
 * spent it, not the product. A disabled button or a closed form is *not* a ref refusal: that is
 * the product answering the agent, and it belongs to the product verdict, not the harness.
 */
const REF_SPENT = /is not a ref of this window|已失效|latest Read|stale|expired|invalid ref|not found/i;
const PACING_EXTENSION = fileURLToPath(new URL("../motor/pacing-extension.ts", import.meta.url));
const INPUT_SANITIZER_EXTENSION = fileURLToPath(new URL("../runtime/input-sanitizer.ts", import.meta.url));
/** Refuses an irreversible tool call before dispatch; the only pre-action hook the session offers. */
const SAFETY_GUARD_EXTENSION = fileURLToPath(new URL("../safety/guard-extension.ts", import.meta.url));

/** Give the agent the address it already has instead of making it rediscover the window. */
export function renderDesktopWindowContext(address: string, text: string): string {
  return [
    "## 启动时已读取的窗口",
    `- 地址：\`${address}\``,
    "- 优先使用这个精确地址；工具提示地址或 ref 失效时，重新 computer_search / computer_read，不要拼 `computer:window/...`。",
    "",
    text,
  ].join("\n");
}

/** Tool results vary by shape; only the text matters for classifying a failed receipt. */
function textOf(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  const record = value as { content?: unknown; error?: unknown; message?: unknown };
  const body = record.content ?? record.error ?? record.message;
  if (typeof body === "string") return body;
  if (Array.isArray(body)) {
    return body
      .map((block) => (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

/** Resolve the ref an action targets to the element identity from the latest read. */
function describeTarget(args: Record<string, unknown> | undefined, elements: UiElement[]) {
  const ref =
    typeof args?.target === "string"
      ? args.target
      : typeof args?.ref === "string"
        ? args.ref
        : undefined;
  if (!ref) return undefined;
  const element = elements.find((candidate) => candidate.hint === ref);
  if (!element) return { ref };
  return {
    ref,
    role: element.role ?? null,
    name: element.name ?? null,
    automation_id: element.automation_id ?? element.automationId ?? null,
  };
}

/** One-line description of an interaction, in the application's own words. */
function describeAction(args: Record<string, unknown> | undefined, elements: UiElement[]): string {
  const target = describeTarget(args, elements);
  if (target && "name" in target && target.name) return `${target.role ?? "元素"}「${target.name}」`;
  if (target) return `元素 ${target.ref}`;
  if (typeof args?.text === "string") return `输入「${args.text.slice(0, 60)}」`;
  if (typeof args?.url === "string") return `访问 ${args.url}`;
  if (typeof args?.key === "string") return `按键 ${args.key}`;
  return "交互";
}

/** Web snapshots expose refs like desktop hints, so the tree speaks the same language on both. */
function webElements(page: WebSnapshot): UiElement[] {
  return page.elements.map((element) => ({
    hint: element.ref,
    role: element.role,
    name: element.name,
    value: element.value ?? null,
    enabled: !element.disabled,
  }));
}

/**
 * Batch-level stability. Any harness failure or unknown product verdict makes the whole
 * batch inconclusive rather than pretending the pass/fail split is meaningful.
 */
export function classifyRepeats(
  runs: Array<Pick<RunResult, "harness_status" | "product_verdict">>,
): FlakeClass {
  if (runs.length <= 1) return "single";
  if (runs.some((run) => run.harness_status !== "completed")) return "inconclusive";
  if (runs.some((run) => run.product_verdict === "unknown")) return "inconclusive";
  const passed = runs.filter((run) => run.product_verdict === "pass").length;
  if (passed === runs.length) return "stable_pass";
  if (passed === 0) return "stable_fail";
  return "flaky";
}

export interface RunResult {
  run_id: string;
  scenario_id: string;
  persona_id: string;
  /** Plan §6.4: derived from scenario/persona/run_index, or supplied by --seed. */
  run_seed: number;
  seed_source: SeedSource;
  run_index: number;
  /** Legacy projection of the three verdicts below; kept for existing reports/admin. */
  outcome: RunOutcome;
  product_verdict: ProductVerdict;
  agent_claim: AgentClaim;
  harness_status: HarnessStatus;
  harness_reason?: string;
  /** Note-severity harness findings (URL detour, blocked input); recorded for attribution only. */
  harness_notes: string[];
  /** Login/captcha gate seen during the run; present when it changed the product verdict. */
  login_wall?: LoginWallSignal;
  /** Human-in-the-loop pause: whether a person finished the login and how long it took. */
  login_wait?: LoginWaitResult | null;
  /** 0-based index inside a repeat batch; 0 for a single run. */
  repeat_index: number;
  repeat_total: number;
  batch_id?: string;
  flake_class: FlakeClass;
  /** Which oracle decided the outcome; goal_judge means the model's functional verdict. */
  oracle: Oracle;
  /** `both` oracle only: hard expect and goal_judge disagree. Counted separately, never silent. */
  oracle_conflict?: boolean;
  duration_ms: number;
  /**
   * Wall clock spent on the environment: starting/stopping the demo processes and opening/
   * closing the browser. `agent_ms` is everything else, so `env_ms + agent_ms === duration_ms`.
   */
  env_ms: number;
  agent_ms: number;
  /** Tool-call time recovered from trace receipts; the remainder of agent_ms is unattributed. */
  tool_duration_ms: ToolDurationSummary;
  /** sha256 of model + prompt + scenario + app; the partition key for baselines and canaries. */
  harness_version: string;
  /** Global build identity (model + framework prompt), shared across scenarios. */
  harness_fingerprint: string;
  /** sha256 of app + fixture definitions + API version; two runs with different fingerprints are not comparable. */
  env_fingerprint?: string | null;
  /** Every fixture step's status and detail, in reset / seed / teardown order. */
  fixture_results?: FixtureResult[];
  /** "Before" numbers for http_delta assertions, captured after fixtures. */
  delta_baselines?: Record<string, number>;
  tools_called: number;
  orders_total?: number;
  rejected_total?: number;
  /** Phones the backend actually received, in submit order; shows what reached the app. */
  submitted_phones?: string[];
  /** Characters the app's input debounce swallowed (0 when the switch is off). */
  input_drops?: number;
  /** Backend-attempt observation window, present when the scenario declares a timing hypothesis. */
  signal?: SignalSummary | null;
  stale_ref?: number;
  tool_errors?: number;
  trace_incomplete?: boolean;
  trace_missing?: string[];
  expect: ExpectResult[];
  /** Fixed-step runs only: one row per script step, including the skipped tail after a failure. */
  step_results?: StepResult[];
  /** True when the harness drove the run from `scenario.steps` instead of the agent. */
  step_mode?: boolean;
  /** True when the run was decided by `scenario.api` without a browser, session or model. */
  api_mode?: boolean;
  /** API contract runs only: one row per declared case, in declaration order. */
  api_cases?: ApiCaseResult[];
  api_summary?: ApiSummary;
  /** Visual regression evidence; present only when the scenario declares `visual`. */
  visual?: VisualReport | null;
  /** Per-step invariant sweep; present only when the scenario declares `invariants`. */
  invariants?: InvariantsReport | null;
  /** Accessibility evidence (axe + keyboard); web runs scan by default. */
  a11y?: A11yReport | null;
  /** Performance evidence (navigation timing, resources, LCP/CLS); web runs always measure. */
  perf?: PerfReport | null;
  /** Injected faults: declared rules, hits, and rules that never matched. */
  faults?: FaultReport | null;
  /** Non-assertion reason for a product failure, e.g. an enforced performance budget. */
  product_reason?: string;
  judge?: JudgeResult;
  /** UX friction / missing features the agent recorded mid-run; never affects the verdict. */
  feedback: FeedbackRecord[];
  /** Note tool calls, excluded from `tools_called` and the step budget. */
  feedback_calls: number;
  /** What the safety layer graded, stopped, scanned, redacted and spent. */
  safety?: SafetyReport;
  /** LLM token accounting: the agent loop, the judge, and the run total. */
  token_usage: { agent: UsageSummary; judge: UsageSummary | null; total: UsageSummary };
  agent_final_text: string;
  trace_file: string;
  run_file: string;
  error?: string;
}

export interface ExploreOptions {
  appId?: string;
  scenarioId: string;
  personaId?: string;
  /** Motor pacing: the ablation's independent variable. Defaults to human. */
  pacing?: PacingName;
  /** Explicit run_seed override (CLI --seed); wins over the derived seed. */
  seed?: number;
  /** Label for an explicit seed that came from a legacy repro rather than --seed. */
  seedSource?: Exclude<SeedSource, "derived">;
  /** A/B replicate index; paired arms must share it so they get the same seed. */
  runIndex?: number;
  /** Optional override of the persona's max_minutes, for smoke runs. */
  maxMinutes?: number;
  /** Optional override of the persona's max_steps (discover smoke tasks cap this to stay fast). */
  maxSteps?: number;
  /** Where run artifacts go; defaults to eval/runs/<run_id>. */
  outDir?: string;
  /** 0-based index inside a repeat batch. Set by runExploreRepeated. */
  repeatIndex?: number;
  /** Total runs in the batch; 1 for a single run. */
  repeatTotal?: number;
  /** Groups repeated runs so the batch summary can be found later. */
  batchId?: string;
  /** Web compatibility-matrix cell. Omitted = legacy single environment. */
  webEnvironment?: WebEnvironment;
  /** Overrides `scenario.goal_judge.consistency`; `double` costs one extra judge call. */
  judgeConsistency?: "single" | "double";
  /**
   * Explicitly allow irreversible actions for this run (`--allow-irreversible`). Absolute
   * rules from deny-rules.yaml are still refused: those are "a human must do this", not
   * "this build needs the destructive path exercised".
   */
  allowIrreversible?: boolean;
  /**
   * One line per meaningful phase. A slow model turn otherwise looks identical to a hang:
   * the CLI prints these while the run is in flight instead of leaving the terminal blank.
   */
  onProgress?: (message: string) => void;
}

/**
 * Phase 1 minimal vertical slice: one cold session, one persona, one scenario, physical actions.
 * The agent drives itself; the harness only guards budget, records events and judges the end state.
 */
export async function runExplore(options: ExploreOptions): Promise<RunResult> {
  const scenario = await loadScenario(options.scenarioId);
  // Generic scenarios (`app: *`) are reusable; a concrete target must be supplied at run time.
  const appId = scenarioApp(scenario, options.appId);
  if (!appId) throw new Error(`场景 ${scenario.id} 是通用场景，请用 --app <id> 指定测试对象`);
  const app = await loadAppConfig(appId);
  const rules = await loadDenyRules();
  // One policy decides whether an action is dispatched: hand-written deny rules become
  // absolute destructive rules, so there is no second gate that could disagree with this one.
  const safety = mergeDenyRules(await loadSafetyConfig(), rules);
  const allowIrreversible = options.allowIrreversible ?? process.env.PI_EVAL_ALLOW_IRREVERSIBLE === "1";
  const redactor = createRedactor({ mode: safety.pii.mode, extraLiterals: safety.pii.extra_literals });
  const costLimits: CostLimits = {
    max_cost_usd: safety.cost.max_cost_usd,
    max_tokens: safety.cost.max_tokens,
  };
  const personaId = options.personaId ?? scenario.persona_refs[0];
  if (!personaId) throw new Error(`Scenario ${scenario.id} declares no persona_refs`);
  const persona = await loadPersona(personaId);
  const seed = resolveRunSeed({
    scenarioSeed: scenario.seed,
    personaSeed: persona.data.seed,
    runIndex: options.runIndex,
    seedOverride: options.seed,
    seedSource: options.seedSource,
  });
  const compiled = compilePersona(persona, seed.value);
  const oracle = resolveOracle(scenario);
  // A scenario with a script is driven by the harness; the agent never sees a prompt and the
  // model judge is skipped, so the same script yields the same verdict regardless of model.
  const stepMode = scenario.steps.length > 0;
  const data = { ...generateData({
    seed: seed.value,
    generator: persona.data.generator,
    edge_inputs: persona.data.edge_inputs,
  }), ...(scenario.data_override ?? {}) };
  // An API scenario opens no browser, starts no session and calls no model: hand it to the
  // contract runner before any of that exists, with the same seed and generated data so the
  // UI variant of the same feature sees the same phone number.
  if (scenario.api.length > 0) {
    return runApiContract({
      scenario,
      app,
      personaId: persona.id,
      personaVersion: compiled.version,
      personaSeed: persona.data.seed,
      seed,
      data,
      repeatIndex: options.repeatIndex ?? 0,
      repeatTotal: options.repeatTotal ?? 1,
      batchId: options.batchId,
      outDir: options.outDir,
      safety,
      allowIrreversible,
    });
  }
  const { config, facts } = await loadModelFacts();
  const pkg = await readComputerUsePackageInfo();

  const repeatIndex = options.repeatIndex ?? 0;
  const repeatTotal = options.repeatTotal ?? 1;
  const runId = buildRunId({
    scenarioId: scenario.id,
    personaId: persona.id,
    scenarioSeed: scenario.seed,
    repeatIndex,
    repeatTotal,
  });
  const outDir = runOutputDir(app.id, runId, options.outDir);
  await mkdir(outDir, { recursive: true });
  // A reused directory still holds the previous run's append-only files. Clear them now, before
  // the session can write: otherwise trace.jsonl ends up holding two runs and stays valid JSONL,
  // so nothing downstream notices.
  const clearedArtifacts = await resetRunArtifacts(outDir);
  const traceFile = path.join(outDir, "trace.jsonl");
  const runFile = path.join(outDir, "run.json");
  // Notes are appended as the agent writes them, so a crashed run still leaves its feedback behind.
  const feedbackFile = path.join(outDir, "feedback.jsonl");
  // The guard extension lives in the session, not in this function: it needs the policy and the
  // current ref map on disk, and it appends one decision line per interaction it grades.
  const safetyCtxFile = path.join(outDir, "safety-context.json");
  const safetyLogFile = path.join(outDir, "safety-actions.jsonl");

  const harnessVersion = sha256Hex(
    [
      `persona_version=${compiled.version}`,
      `scenario_version=${scenario.id}/v1`,
      "prompt_template_version=framework-v3",
      "motor_version=0.1.0",
      `adapter_version=pi-agent-computer-use@${pkg.version}`,
      `judge_prompt_version=${scenario.goal_judge.prompt_version}`,
      `steps_version=${stepMode ? sha256Hex(JSON.stringify(scenario.steps)).slice(0, 12) : "none"}`,
    ].join("|"),
  );
  // harness_version is per scenario+persona (it keys baselines). Canary evidence must be
  // compared across scenarios, so it is bound to the parts every run shares: model and prompt.
  // Web matrix cells are recorded separately in run.json.web.environment — do NOT fold them
  // into this fingerprint, or existing canary/gate baselines would suddenly stop matching.
  const webEnv = app.kind === "web" ? (options.webEnvironment ?? DEFAULT_WEB_ENVIRONMENT) : null;
  const harnessFingerprint = sha256Hex([facts.model_fingerprint, facts.framework_prompt_hash].join("|"));

  const base = app.api_base_url.replace(/\/$/, "");
  const isWeb = app.kind === "web";
  const pacing = resolvePacing(options.pacing ?? "human", persona, seed.value);
  const startedAt = new Date();
  const startedMono = performance.now();
  const env = isWeb || app.managed_env === false ? undefined : await startDemoEnvironment(app);
  // Environment overhead = process and browser lifecycle only. Account seeding, session
  // creation and window discovery stay in agent_ms: they prepare the agent, not the app.
  let envOverheadMs = performance.now() - startedMono;
  let session: ColdSession | undefined;
  let trace: TraceRecorder | undefined;
  let expectResults: ExpectResult[] = [];
  let stepResults: StepResult[] = [];
  let fixtureResults: FixtureResult[] = [];
  let envFingerprint: EnvFingerprint | null = null;
  let deltaBaselines: Record<string, number> = {};
  /** Manipulation attempts found in page/window text; merged across every observation. */
  let injectionScan: InjectionScan = { hits: [], count: 0 };
  /** Live cost state, refreshed after every assistant message; the breaker reads it. */
  let costState: CostSnapshot = costSnapshot([], costLimits);
  /** Visual regression evidence, collected after the final state is read and before close. */
  let visualReport: VisualReport | null = null;
  /** Intermediate-state screenshots from fixed steps; merged into `visualReport` after the run. */
  let stepShots: VisualStepShot[] = [];
  /** Why the product failed, when the reason came from the declared visual gate rather than an assert. */
  let visualGateBreach: string | undefined;
  /**
   * Per-step invariants (testing-gaps P1-5). Created before the loop so the run.json report
   * exists even when the agent never acts: "0 checks" must be visible, not absent.
   */
  const invariantState = scenario.invariants ? createInvariantState(scenario.invariants) : undefined;
  /** Accessibility evidence; same window as the visual pass, but after it (Tab moves focus). */
  let a11yReport: A11yReport | null = null;
  /** Performance evidence; collected before the Tab sweep so the probe does not pollute CLS. */
  let perfReport: PerfReport | null = null;
  /** Injected faults: what was declared and what actually matched. */
  let faultsReport: FaultReport | null = null;
  /** Why the product failed, when the reason is not an assertion (performance budget). */
  let productReason: string | undefined;
  /** Decisions taken by the deterministic step path (the agent path logs its own). */
  const stepSafety: Array<Omit<SafetyActionRecord, "seq">> = [];
  /** Decisions the guard extension appended for the agent path, read back before the verdict. */
  let safetyLog: Array<Omit<SafetyActionRecord, "seq">> = [];
  /** Available to step asserts; filled with backend numbers later, after the agent/step phase. */
  let runSignals: Record<string, number | undefined> = {};
  let judgeResult: JudgeResult | undefined;
  let oracleConflict = false;
  let latestElements: UiElement[] = [];
  let outcome: RunOutcome = "error";
  let productVerdict: ProductVerdict = "unknown";
  let agentClaim: AgentClaim = "none";
  let harnessStatus: HarnessStatus = "error";
  let harnessReason: string | undefined;
  let harnessNotes: string[] = [];
  // Say it rather than let a replay look like a fresh directory: someone comparing two runs that
  // shared a path should know the first run's append-only artifacts were dropped.
  if (clearedArtifacts.length > 0) {
    harnessNotes.push(`运行目录已存在，清空上一轮的追加产物：${clearedArtifacts.join(", ")}`);
  }
  let flakeClass: FlakeClass = repeatTotal > 1 ? "pending" : "single";
  let errorMessage: string | undefined;
  let finalText = "";
  let toolsCalled = 0;
  let steps = 0;
  let budgetExceeded: string | undefined;
  let capture: SignalCapture | undefined;
  let signalSummary: SignalSummary | undefined;
  let ordersTotal: number | undefined;
  let rejectedTotal: number | undefined;
  let submittedPhones: string[] | undefined;
  let inputDrops: number | undefined;
  let toolErrors = 0;
  let staleRef = 0;
  /** Tool calls rejected because the browser never came up — a harness outage, not a product one. */
  let browserLaunchErrors = 0;
  /** `web_navigate` calls and how many of them moved to a different page. */
  let navigations = 0;
  let routeChanges = 0;
  /** Page identity the agent is currently on, per its own navigations. Seeded from the app URL. */
  let lastNavigatedRoute = "";
  /** Inputs that landed versus inputs that were refused, so a blocked agent is visible. */
  let inputFailures = 0;
  let inputSuccesses = 0;
  /** Inputs refused by the harness's ref bookkeeping, not by the product. Feeds the blocker. */
  let inputRefBlocked = 0;
  let feedbackCalls = 0;
  /** Every assistant message's reported token usage; summed into run.json's metrics.tokens.agent. */
  const agentUsages: AssistantMessage[] = [];
  let webAccount: { username: string; password: string } | undefined;
  let finalPage: WebSnapshot | undefined;
  /** Login/captcha gates seen after an action: evidence the goal was unreachable, not broken. */
  const loginWallHits: LoginWallObservation[] = [];
  /** Conclusion drawn from the hits, kept outside the try so run.json can record it. */
  let loginWall: LoginWallSignal | undefined;
  /** Stuck-loading gate on the final page (loading indicator + script/request failures). */
  let loadingGate: ReturnType<typeof detectStuckLoading> = null;
  /** Captured login replayed into the context; null for anonymous runs. */
  let authState: Awaited<ReturnType<typeof resolveAuthState>> = null;
  /** Control directory for the human-in-the-loop pause; job-scoped in the console. */
  let loginDir: string | undefined;
  /** Alerts seen at any point in the run; the final page alone hides transient validation errors. */
  const observedAlerts: string[] = [];
  /**
   * Before/after state around each interaction. A click goal ("click 换一换, the cards must
   * change") cannot be judged from one static end state: without this evidence the judge has to
   * guess and reports the missing instrumentation as a product defect.
   */
  const observedChanges: ObservedChange[] = [];
  /** Page state right before the current interaction, captured at intent time. */
  let beforeAction: { url: string; title: string; text: string } | undefined;
  /** What the current interaction was doing, captured at intent time (the end event has no args). */
  let pendingActionLabel = "";

  /**
   * Publish the policy plus the current ref → label map for the guard extension, and remember
   * the same context in-process for the deterministic step path. Synchronous on purpose: a
   * stale label is how a destructive click would be graded as an ordinary one.
   */
  const syncSafetyContext = (): void => {
    const refs: Record<string, SafetyRefInfo> = {};
    for (const element of latestElements) {
      if (!element.hint) continue;
      refs[element.hint] = {
        role: element.role ?? undefined,
        name: element.name ?? undefined,
        automation_id: element.automation_id ?? element.automationId ?? undefined,
      };
    }
    const context: SafetyContext = {
      platform: isWeb ? "web" : "desktop",
      process_name: app.process_name,
      refs,
      actions: {
        default_level: safety.actions.default_level,
        destructive: safety.actions.destructive,
        allow_rules: safety.actions.allow_rules,
        rules: safety.actions.rules,
      },
      allow_irreversible: allowIrreversible,
    };
    try {
      writeSafetyContext(safetyCtxFile, context);
    } catch {
      // An unwritable context degrades to "no labels": grading still works via tool + text.
    }
  };

  /** Page and alert text are untrusted; scanning never rewrites them, it only records. */
  const scanPage = (page: WebSnapshot | undefined): void => {
    if (!page) return;
    injectionScan = mergeScans(injectionScan, scanUntrustedText(page.text, safety.injection.extra_patterns));
    for (const alert of page.alerts) {
      injectionScan = mergeScans(injectionScan, scanUntrustedText(alert, safety.injection.extra_patterns));
    }
  };
  const scanText = (text: string): void => {
    if (!text) return;
    injectionScan = mergeScans(injectionScan, scanUntrustedText(text, safety.injection.extra_patterns));
  };

  /**
   * Safety gate for the deterministic step path. The agent path is gated inside the session by
   * the guard extension; a script has no extension hook, so the same policy is applied here
   * with the step's own locator and typed value.
   */
  const stepGate = (step: Step, index: number): { block: boolean; reason: string } | null => {
    if (step.action !== "click" && step.action !== "fill" && step.action !== "goto") return null;
    const tool = step.action === "goto"
      ? "web_navigate"
      : step.action === "click"
        ? (isWeb ? "web_click" : "computer_click")
        : (isWeb ? "web_type" : "computer_type");
    const by = step.action === "goto" ? undefined : step.by;
    const subject: ActionSubject = {
      tool,
      platform: isWeb ? "web" : "desktop",
      label: by ? [by.name, by.text, by.role].filter(Boolean).join(" ") || undefined : undefined,
      text: step.action === "fill" ? step.value : undefined,
      url: step.action === "goto" ? step.url : undefined,
      processName: app.process_name,
      automationId: by?.automationId,
    };
    const risk = classifyAction(subject, safety);
    const decision = evaluateGate({ risk, config: safety, allowIrreversible });
    stepSafety.push({
      tool,
      action: tool === "web_navigate" ? "navigate" : tool.endsWith("_click") ? "click" : "type",
      level: decision.level,
      rule_id: decision.rule_id,
      decision: decision.decision,
      policy: decision.policy,
      reason: decision.reason,
      label: subject.label,
      step: index + 1,
    });
    return { block: decision.decision === "block", reason: decision.reason };
  };

  try {
    // The feedback tool is a plain registered tool; these env vars tell it where to write and
    // which step/screen the note belongs to. Runs are sequential, so process-wide state is safe.
    process.env.PI_EVAL_FEEDBACK_FILE = feedbackFile;
    process.env.PI_EVAL_APP = app.id;
    process.env.PI_EVAL_SCENARIO = scenario.id;
    process.env.PI_EVAL_PERSONA = persona.id;
    // The guard extension is loaded with the session; these tell it where the policy and the
    // decision log are. Cleared in `finally` so a later run never inherits them.
    process.env.PI_EVAL_SAFETY_CTX = safetyCtxFile;
    process.env.PI_EVAL_SAFETY_LOG = safetyLogFile;
    if (allowIrreversible) process.env.PI_EVAL_ALLOW_IRREVERSIBLE = "1";
    else delete process.env.PI_EVAL_ALLOW_IRREVERSIBLE;
    // Environment identity must be recorded even when the run later fails: otherwise a failed
    // reset looks the same as a product regression. Never let the health probe abort a run.
    envFingerprint = await computeEnvFingerprint(app, base);
    // Externally installed apps own their data: never start or reset a backend behind them.
    const managedEnv = app.managed_env !== false;
    // Declared fixtures are explicit and run for every app kind (including managed_env:false).
    // With no declared reset, keep the legacy demo reset for managed desktop apps.
    if (app.fixtures.reset.length > 0) {
      fixtureResults.push(...await runFixturePhase(app, "reset", base, runId));
    } else if (!isWeb && managedEnv) {
      await resetDemo(base);
    }
    const runSuffix = runId.replace(/[^a-z0-9]/gi, "").slice(-10).toLowerCase();
    // A web run never reuses an old session: the account is created fresh per run.
    if (isWeb && app.login) {
      // Third-party sites cannot be provisioned through an API: use the existing account as-is.
      const username = app.login.provision === "static"
        ? app.login.username_prefix
        : `${app.login.username_prefix}_${runSuffix}`;
      webAccount = { username, password: app.login.password };
      if (app.login.provision !== "static") {
        const account = await ensureAccount(base, username, app.login.password, app.login.register_path);
        if (app.login.seed_sqlite) {
          if (!account.userId) throw new Error("测试账号没有返回 user_id，无法写入预置数据");
          await seedSqlite(app.login.seed_sqlite, account.userId);
        }
      }
    }
    // A discovered task carries its own surface URL: starting there skips the entry page and the
    // click-through steps, which is where several slow model round-trips used to go.
    const webStartUrl = scenario.start_url ?? app.url ?? "";
    if (isWeb) {
      process.env.PI_EVAL_WEB = "1";
      // Rules must be in place before the first navigation, or the page loads clean and the run
      // tests nothing while still reporting the faults as declared.
      setFaultRules(resolveFaults(scenario));
      // A declared-but-missing state file stops here with instructions; silently running
      // anonymous would turn every gated action into a fake product defect.
      authState = await resolveAuthState(app);
      if (authState && !app.auth) {
        console.log(`[auth] 自动复用已保存的登录态：${authState.file}（登录窗口存档后无需改配置）`);
      }
      if (authState?.stale) {
        console.warn(
          `[auth] 登录态可能已过期：${authState.file}（${authState.age_hours} 小时前保存）`,
        );
      }
      // The web tools read these: where to publish "login required" and where to save the
      // session once a human finishes. Job-scoped so the console can answer without knowing
      // the run directory (which only exists after the run ends).
      const jobId = process.env.PI_EVAL_JOB_ID;
      loginDir = jobId
        ? path.join(ROOT, "eval", "admin", "jobs", "control", jobId)
        : outDir;
      process.env.PI_EVAL_LOGIN_DIR = loginDir;
      process.env.PI_EVAL_AUTH_FILE = authState?.file ?? path.resolve(ROOT, defaultStorageStateFile(app.id));
      const openStartMono = performance.now();
      finalPage = await openWeb(webStartUrl, options.webEnvironment ?? DEFAULT_WEB_ENVIRONMENT, {
        storageState: authState?.file,
      });
      envOverheadMs += performance.now() - openStartMono;
      latestElements = webElements(finalPage);
      // The page the agent starts on is the baseline for judging a later "navigation".
      lastNavigatedRoute = routeOf(webStartUrl);
      syncSafetyContext();
      scanPage(finalPage);
    } else {
      delete process.env.PI_EVAL_WEB;
    }
    const { runtime, model, judgeModel } = await createModelRuntime(config);
    process.env.PI_EVAL_PACING = JSON.stringify(pacing);
    const cold = await createColdSession(runtime, model, [PACING_EXTENSION, INPUT_SANITIZER_EXTENSION, SAFETY_GUARD_EXTENSION]);
    session = cold;
    // Activate the tool family up front: a tool_search round-trip per run buys nothing.
    try {
      await cold.session.setActiveToolsByName(
        isWeb
          ? ["web_navigate", "web_snapshot", "web_click", "web_type", "web_press", "web_wait", FEEDBACK_TOOL]
          : ["computer_read", "computer_search", "computer_click", "computer_type", "computer_press", "computer_wait", "computer_timeline", FEEDBACK_TOOL],
      );
    } catch {
      // Deferred-only tool sets reject pre-activation; the agent can still load them itself.
    }
    trace = new TraceRecorder(runId, cold.session.sessionId, traceFile, (value) => redactor.deep(value));
    const traceRef = trace;
    let client: ComputerUseClient | undefined;
    let finalAddress = "";
    let initialWindowText = "";

    if (!isWeb) {
      client = new ComputerUseClient(cold.session, rules, traceRef);
      const handle = await findWindow(client, app.window_title!);
      // A minimized window has no rendered content: the first screenshot comes back black and
      // every ref taken from it is stale. Probe E2E restores before reading; the agent run needs
      // the same treatment or a slow first model turn leaves the window minimized and unrecoverable.
      await client.call("computer_window", { window: handle.address, action: "restore" }).catch(() => {});
      const initial = await readWindow(client, handle.address);
      latestElements = initial.elements;
      finalAddress = handle.address;
      initialWindowText = initial.text;
      syncSafetyContext();
      scanText(initial.text);
      await traceRef.record({
        actor: "env",
        type: "observe",
        action_mode: "physical",
        input_path: "uia",
        payload: { step: 0, elements: initial.elements.length, address: handle.address },
      });
    } else {
      await traceRef.record({
        actor: "env",
        type: "observe",
        action_mode: pacing.action_mode,
        input_path: "web",
        payload: { step: 0, elements: latestElements.length, url: finalPage?.url, title: finalPage?.title },
      });
    }
    options.onProgress?.(
      isWeb
        ? `环境就绪：${finalPage?.title ?? finalPage?.url ?? "页面"} · ${latestElements.length} 个元素，等待模型响应`
        : `环境就绪：窗口「${app.window_title ?? app.id}」· ${latestElements.length} 个元素，等待模型响应`,
    );

    // Only scenarios that declare a timing hypothesis need high-frequency sampling.
    capture = !isWeb && scenario.timing_hypothesis
      ? new SignalCapture({
          base,
          trace: traceRef,
          pollIntervalMs: scenario.timing_hypothesis.signal_capture.poll_interval_ms,
          burstMs: scenario.timing_hypothesis.signal_capture.burst_ms,
        })
      : undefined;
    capture?.start();

    /** Sweep one step's invariants. `page` is the snapshot as it looked at that step, not now. */
    const sweep = async (step: number, page: WebSnapshot | undefined): Promise<void> => {
      if (!invariantState) return;
      await sweepInvariants(invariantState, step, (rule) =>
        evaluateExpect(rule.expect, {
          client,
          address: finalAddress,
          base,
          page,
          signals: runSignals,
          baselines: deltaBaselines,
        }),
      );
    };
    /**
     * The tool-end event is synchronous, so probes are queued rather than awaited: two probes in
     * flight would race for the same desktop window's element refs, and the ordering of the
     * evidence matters more than the few hundred milliseconds it costs.
     */
    let invariantChain: Promise<void> = Promise.resolve();
    const queueSweep = (step: number, page: WebSnapshot | undefined): void => {
      if (!invariantState) return;
      invariantChain = invariantChain
        .then(() => sweep(step, page))
        // A probe that throws is recorded by `sweepInvariants`; a rejected chain would silently
        // stop every later sweep, which is how "checked nothing" becomes "found nothing".
        .catch(() => undefined);
    };

    const maxMinutes = options.maxMinutes ?? persona.constraints.max_minutes;
    const maxSteps = options.maxSteps ?? persona.constraints.max_steps;
    const unsubscribe = cold.session.subscribe((event: AgentSessionEvent) => {
      if (event.type === "tool_execution_start") {
        // Recording a note is bookkeeping, not product interaction: it must not eat the step budget.
        const isFeedback = event.toolName === FEEDBACK_TOOL;
        if (isFeedback) {
          feedbackCalls += 1;
        } else {
          toolsCalled += 1;
          steps = Math.max(steps, toolsCalled);
          if (toolsCalled > maxSteps && !budgetExceeded) {
            budgetExceeded = "max_steps";
            void cold.session.abort().catch(() => {});
          }
        }
        // Anchor the note to the step and screen the agent was on when it decided to write.
        process.env.PI_EVAL_STEP = String(toolsCalled);
        process.env.PI_EVAL_SURFACE = isWeb ? (finalPage?.url ?? "") : (app.window_title ?? "");
        const args = event.args as Record<string, unknown> | undefined;
        // The tree should speak the application's language, not the scenario's slot ids.
        const target = describeTarget(args, latestElements);
        if (!isFeedback) {
          const targetLabel = target && "name" in target && target.name
            ? `${target.role ?? "元素"}「${target.name}」`
            : target
              ? `元素 ${target.ref}`
              : "";
          options.onProgress?.(`第 ${toolsCalled} 步 · ${event.toolName}${targetLabel ? ` → ${targetLabel}` : ""}`);
        }
        const observe = OBSERVE_TOOLS.has(event.toolName);
        // Track URL shortcuts as they happen: the route is what identifies the page, so a
        // navigate that lands on the same route did not go anywhere.
        if (isWeb && event.toolName === "web_navigate") {
          const to = typeof args?.url === "string" ? args.url : "";
          if (to) {
            navigations += 1;
            const next = routeOf(to);
            if (lastNavigatedRoute && next !== lastNavigatedRoute) routeChanges += 1;
            lastNavigatedRoute = next;
          }
        }
        // Capture the pre-action state so the judge can see whether the action changed anything.
        if (isWeb && INPUT_TOOLS.has(event.toolName) && finalPage) {
          beforeAction = { url: finalPage.url, title: finalPage.title, text: finalPage.text };
        }
        pendingActionLabel = describeAction(args, latestElements);
        void traceRef.record({
          actor: "agent",
          type: "intent",
          payload: { tool: event.toolName, args, target },
        });
        if (isFeedback) {
          void traceRef.record({
            actor: "agent",
            type: "feedback",
            payload: { tool: event.toolName, step: toolsCalled, args },
          });
        }
        if (observe || INPUT_TOOLS.has(event.toolName)) {
          if (INPUT_TOOLS.has(event.toolName)) capture?.burst();
          void traceRef.record({
            actor: "agent",
            type: observe ? "observe" : "action",
            action_mode: pacing.action_mode,
            input_path: isWeb ? "web" : "uia",
            payload: { tool: event.toolName, args, target },
          });
        }
      }
      if (event.type === "tool_execution_end") {
        const errorText = event.isError ? textOf(event.result).slice(0, 300) : "";
        if (event.isError) toolErrors += 1;
        if (event.isError && BROWSER_NOT_STARTED.test(errorText)) browserLaunchErrors += 1;
        // Count refused inputs on both paths: a desktop agent stuck on invalid element refs is
        // blocked just as surely as a web agent, and the ratio rule reads the same.
        if (INPUT_TOOLS.has(event.toolName)) {
          if (event.isError) {
            inputFailures += 1;
            // Refused by the harness's own ref bookkeeping (or a dead ref in the browser).
            // A plain tool error (e.g. the button is disabled) is the product's answer, not the
            // adapter's — only ref refusals count toward the input-blocked blocker.
            if (REF_SPENT.test(errorText)) inputRefBlocked += 1;
          } else {
            inputSuccesses += 1;
          }
        }
        if (event.toolName === "computer_read" && !event.isError) {
          const details = (event.result as { details?: Record<string, unknown> } | undefined)?.details ?? {};
          const read = uiElements(details);
          if (read.length) {
            latestElements = read;
            // The next click is graded against these labels; publish before it can happen.
            syncSafetyContext();
          }
          scanText(textOf(event.result));
        }
        if (event.toolName.startsWith("web_") && !event.isError) {
          const details = (event.result as { details?: Record<string, unknown> } | undefined)?.details ?? {};
          const page = details.snapshot as WebSnapshot | undefined;
          if (page) {
            finalPage = page;
            latestElements = webElements(page);
            // Publish the new refs before the agent can act on them, and treat the page text
            // as untrusted input: scanned here, never rewritten.
            syncSafetyContext();
            scanPage(page);
            // A gate that appears right after an input is the site refusing an unauthenticated
            // action. Recorded as attribution evidence, never used to upgrade a verdict here.
            if (isWeb && INPUT_TOOLS.has(event.toolName)) {
              const gate = detectLoginWall(page);
              if (gate) loginWallHits.push({ step: toolsCalled, evidence: gate });
            }
            for (const alert of page.alerts) {
              if (!observedAlerts.includes(alert)) observedAlerts.push(alert);
            }
            // Record what this step changed, so a click goal can be judged from evidence
            // instead of from the agent's own claim.
            if (isWeb && INPUT_TOOLS.has(event.toolName) && observedChanges.length < 40) {
              const before = beforeAction;
              beforeAction = undefined;
              observedChanges.push({
                step: toolsCalled,
                action: pendingActionLabel,
                url_before: before?.url,
                url_after: page.url,
                title_after: page.title,
                text_before: before?.text.slice(0, 400),
                text_after: page.text.slice(0, 400),
                alerts: page.alerts.slice(0, 5),
              });
            }
          }
        }
        // A stale element reference is a harness/adapter issue, not a product failure.
        if (errorText && /stale|expired|not a ref|invalid ref|not found/i.test(errorText)) staleRef += 1;
        // A failed tool call is itself evidence: the target action did not happen.
        if (isWeb && INPUT_TOOLS.has(event.toolName) && event.isError && observedChanges.length < 40) {
          const before = beforeAction;
          beforeAction = undefined;
          observedChanges.push({
            step: toolsCalled,
            action: pendingActionLabel,
            url_before: before?.url,
            text_before: before?.text.slice(0, 400),
            error: errorText || "工具调用失败",
          });
        }
        void traceRef.record({
          actor: "env",
          type: "receipt",
          payload: { tool: event.toolName, is_error: event.isError, duration_ms: event.durationMs, error: errorText || undefined },
        });
        // Invariants are checked against the state this call produced. A note is not an
        // interaction with the product, so it neither counts as a step nor advances the cadence.
        if (event.toolName !== FEEDBACK_TOOL) queueSweep(toolsCalled, finalPage);
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        agentUsages.push(event.message);
        // Cost ceiling is checked before the next request, so the run stops at the limit
        // instead of discovering it on the bill. `record` only writes the number down.
        costState = costSnapshot(agentUsages, costLimits);
        if (costState.exceeded && safety.cost.on_exceed === "abort" && !budgetExceeded) {
          budgetExceeded = describeCostExceeded(costState);
          void cold.session.abort().catch(() => {});
        }
        const blocks = Array.isArray(event.message.content) ? event.message.content : [];
        const text = blocks
          .map((block) => (block.type === "text" ? block.text : ""))
          .filter(Boolean)
          .join("\n");
        if (text) {
          finalText = text;
          void traceRef.record({ actor: "agent", type: "note", payload: { text } });
        }
      }
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      budgetExceeded ??= "max_minutes";
      void cold.session.abort().catch(() => {});
    }, maxMinutes * 60_000);

    const webBlock = isWeb
      ? [
          "## 站点与账号（固定值，请直接使用）",
          `- 站点：${webStartUrl}`,
          ...(webAccount ? [`- 用户名：${webAccount.username}`, `- 密码：${webAccount.password}`] : []),
          ...(data.username
            ? [`- 备用注册用户名（需要新账号时用它）：${data.username}_${runSuffix}`]
            : []),
        ].join("\n")
      : "";
    const initialWindowBlock = isWeb ? "" : renderDesktopWindowContext(finalAddress, initialWindowText);
    const prompt = [
      compiled.markdown,
      "",
      isWeb ? webBlock : renderDataBlock(data),
      "",
      ...(initialWindowBlock ? [initialWindowBlock, ""] : []),
      "## 你的任务",
      scenario.goal,
      "",
      "## 约束",
      `- 最多 ${maxSteps} 步、${maxMinutes} 分钟；超限会被强制终止。`,
      ...(persona.constraints.deny_actions.length
        ? [`- 禁止操作：${persona.constraints.deny_actions.join("、")}（会被事前拦截并记录）。`]
        : []),
      "",
      "## 顺带记录需求（可选）",
      "- 某一步让你觉得难用（入口难找、步骤太多、没有反馈、要重复填写、报错看不懂、等太久），或者你希望有但系统没有的功能，就调用 note_feedback 记一条。",
      "- kind=friction 记“现在的操作不舒服”，kind=feature 记“缺一个功能”；summary 一句话，detail 写当时在做什么，suggestion 写你期望的样子。",
      "- 只记你真实遇到的，不要编造，也不要为了凑数记录；它不影响任务成败，同样不能代替完成任务：写完继续把任务做完。",
      "",
      ...(isWeb
        ? [
            "- 这是 Web 应用：先用 web_snapshot 看清页面；每步操作后都用返回的新快照确认结果。",
            "- ref 每次观察都会重新编号：只用最近一次快照里的 ref；ref 失效就重新观察。",
            "- 输入框用 web_type 整段写入；聊天框/搜索框把 submit 设为 true，写入后回车提交。",
            "- 登录页：填用户名和密码，点“登录”；成功后页面会切换，读新快照再继续。",
            "- 生成类页面可能较慢（10-40 秒）：用 web_wait 2000-5000 反复观察，结果出现后再继续；没出新结果前不要重复提交。",
            "- 搜索/提交后若页面出现「正在搜索...」「加载中」「Loading...」，说明结果还没出来：用 web_wait 2000-5000 并重新 web_snapshot，最多等 3 次；结果出现就继续，仍停在加载中则如实结束并说明页面停留在加载中，不要无限等待。",
            "- 只使用 web_* 工具操作页面，不要调用桌面 computer_* 工具。",
          ]
        : [
            "- 电脑工具已加载，直接调用；不要为了“加载工具”消耗一步 tool_search。",
            "- 只使用最近一次 computer_search / computer_read 返回的精确地址（如 `computer:local/w1pw`）；不要用 `computer:window/...`。地址失效就重新 search。",
            "- 每次输入都会消耗当前 ref；操作后重新 read，下一步只用新 ref。旧 ref 报错时重新观察，不要重复提交旧动作。",
            "- 观察要省：一次 computer_read 拿到所需元素即可；不要用 computer_timeline 观察静态表单；同一界面不要重复读取，除非操作失败或界面明显变化。",
            "- 先用结构化 ref/locator；坐标点击或单键输入只在结构化操作失败三次、或最新 read 没有目标元素时使用。",
            "- 先读完整个表单，确认所有必填字段后再提交。数字字段优先用 computer_type + replace:true 整段写入并核对值；不要用单键 press 填字段；出现非数字字符就清空重填，不要带着污染值提交。",
            "- 提交后等待校验结果；只有明确失败（校验错误、字段为空、丢字）才重填，不要因为界面暂时没变化而重复提交。",
          ]),
    ].join("\n");

    if (app.fixtures.seed.length > 0) {
      fixtureResults.push(...await runFixturePhase(app, "seed", base, runId));
    }
    // Deltas are measured from this instant, after every setup step and before any action.
    // Assertions inside fixed steps count too, not just scenario-level expects.
    const allExpects = [
      ...scenario.expect,
      ...scenario.steps.flatMap((step) => (step.action === "assert" ? [step.expect] : [])),
    ];
    const baselineState = await captureDeltaBaselines(allExpects, base);
    deltaBaselines = baselineState.baselines;

    try {
      if (!stepMode) {
        await cold.session.prompt(prompt);
      } else {
        const fixed = await runFixedSteps({
          platform: isWeb ? "web" : "desktop",
          steps: scenario.steps,
          base,
          initialPage: finalPage,
          web: isWeb
            ? { navigate, click: clickRef, type: typeRef, wait: waitMs, snapshot }
            : undefined,
          client,
          address: finalAddress,
          signals: runSignals,
          baselines: deltaBaselines,
          trace: (event) => traceRef.record(event),
          gate: stepGate,
          // A script has the same intermediate states as an agent; checking them costs nothing
          // extra because the page snapshot at each step is already in hand.
          afterStep: invariantState || scenario.visual?.at.includes("step")
            ? async (index, page) => {
                if (invariantState) await sweep(index, page);
                if (!scenario.visual?.at.includes("step")) return;
                const rows = await captureStepShots({
                  appId: app.id,
                  scenarioId: scenario.id,
                  runId,
                  runDir: outDir,
                  platform: isWeb ? "web" : "desktop",
                  config: scenario.visual,
                  step: index,
                  desktopCapture: scenario.visual.desktop_capture
                    ? (shot) => captureDesktopEvidence(client!, finalAddress, scenario.visual!.desktop_capture!)
                    : undefined,
                });
                stepShots.push(...rows);
              }
            : undefined,
        });
        stepResults = fixed.results;
        if (fixed.page) finalPage = fixed.page;
      }
    } catch (error) {
      if (!timedOut && !budgetExceeded) throw error;
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }
    // Let every queued probe finish before the verdict is derived: a violation detected after
    // `deriveRunVerdict` ran would be recorded and then ignored — the worst of both worlds.
    await invariantChain;

    await capture?.stop();
    signalSummary = capture?.summary();
    if (isWeb) {
      // The agent may stop right after its last message; the end state must come from the page.
      try {
        finalPage = await snapshot();
        latestElements = webElements(finalPage);
        scanPage(finalPage);
      } catch {
        // Keep the last observed snapshot when the page is gone.
      }
    } else {
      // Dialogs come and go during a run; the window ref captured at start can be closed by the end.
      try {
        finalAddress = (await findWindow(client!, app.window_title!, 8000)).address;
        scanText((await readWindow(client!, finalAddress)).text);
      } catch {
        // Keep the original address: a hard expect then reports the actual read failure.
      }
    }

    // Visual evidence must be captured while the surface is still alive: after teardown the
    // page is closed, and a screenshot then would only capture a dead surface or throw.
    if (scenario.visual?.enabled) {
      visualReport = await runVisual({
        appId: app.id,
        scenarioId: scenario.id,
        runId,
        runDir: outDir,
        platform: isWeb ? "web" : "desktop",
        config: scenario.visual,
        desktopCapture: scenario.visual.desktop_capture
          ? (shot) => captureDesktopEvidence(client!, finalAddress, scenario.visual!.desktop_capture!)
          : undefined,
      });
      // Step shots are taken during the run; the terminal report is created afterwards. Merge
      // them here so one `visual` block carries every image instead of splitting the evidence.
      if (stepShots.length > 0) visualReport.step_shots = stepShots;
      if (visualReport.prune && !visualReport.prune.dry_run && visualReport.prune.removed.length > 0) {
        harnessNotes.push(`已清理过期视觉基线 ${visualReport.prune.removed.length} 份（阈值 ${visualReport.max_baseline_age_days} 天）`);
      }
      const unsupported = visualReport.unsupported_reason;
      if (unsupported) harnessNotes.push(`视觉回归未执行：${unsupported}`);
      else if (visualReport.summary.errors > 0) {
        const failed = visualReport.shots.filter((shot) => shot.status === "error").map((shot) => `${shot.id}(${shot.detail})`);
        harnessNotes.push(`视觉回归有 ${visualReport.summary.errors} 张截图失败：${failed.join("; ")}`);
      }
      // The gate is evaluated over the statuses already recorded, never re-derived from the
      // images: one place decides what a shot's status is, one place decides what blocks.
      const gate = visualReport.gate;
      const blocking = visualReport.shots.filter((shot) => shot.blocking);
      if (gate?.enabled && blocking.length > 0) {
        visualGateBreach = blocking
          .map((shot) => `${shot.id}(${shot.status}${shot.status === "diff" ? ` ${(shot.changed_ratio * 100).toFixed(2)}%` : ""})`)
          .join(", ");
        harnessNotes.push(`视觉门禁触发：${visualGateBreach}（门槛 ${gate.on.join("/")}）`);
      }
      // A baseline older than the configured limit still diffs, but it compares today's build
      // against a page that may no longer exist. Say so instead of reporting a clean match.
      const ageLimit = visualReport.max_baseline_age_days;
      const stale = visualReport.shots.filter((shot) => shot.age_days !== null && shot.age_days > ageLimit);
      if (stale.length > 0) {
        harnessNotes.push(
          `视觉基线偏旧：${stale.map((shot) => `${shot.id} ${shot.age_days} 天`).join(", ")}（阈值 ${ageLimit} 天，建议重新推进基线）`,
        );
      }
    }

    // Accessibility runs after the visual pass on purpose: tabbing leaves a focus ring on the
    // page, and a screenshot taken afterwards would diff against a baseline that has none.
    // Performance sits between them for the same reason: the Tab sweep scrolls the page and
    // fires long tasks of its own, so measuring after it would report the harness as slow.
    const perfConfig = resolvePerfConfig(scenario, isWeb ? "web" : "desktop");
    if (perfConfig?.enabled) {
      perfReport = await runPerf({
        appId: app.id,
        scenarioId: scenario.id,
        runId,
        runDir: outDir,
        platform: isWeb ? "web" : "desktop",
        config: perfConfig,
      });
      if (perfReport.status === "error") harnessNotes.push(`性能采集失败：${perfReport.detail ?? "未知原因"}`);
      else if (perfReport.unsupported_reason) harnessNotes.push(`性能预算未执行：${perfReport.unsupported_reason}`);
      else if (perfConfig.enforce && budgetKeys(perfConfig).length === 0) {
        // Says out loud that "enforce" is doing nothing: otherwise a typo in the budget block
        // looks exactly like a passing performance gate.
        harnessNotes.push("性能预算：perf.enforce 为真但没有任何 budget，本次只采集不设门槛");
      }
    }
    const a11yConfig = resolveA11yConfig(scenario, isWeb ? "web" : "desktop");
    if (a11yConfig?.enabled) {
      a11yReport = await runA11y({
        appId: app.id,
        scenarioId: scenario.id,
        runId,
        runDir: outDir,
        platform: isWeb ? "web" : "desktop",
        config: a11yConfig,
      });
      // A failed scan is a harness problem: it says nothing about the page, so it must not read
      // as a clean pass and must not read as a product defect either.
      if (a11yReport.status === "error") harnessNotes.push(`可访问性扫描失败：${a11yReport.detail ?? "未知原因"}`);
      else if (a11yReport.unsupported_reason) harnessNotes.push(`可访问性未执行：${a11yReport.unsupported_reason}`);
      else if (a11yReport.keyboard && !a11yReport.keyboard.ok) {
        // A broken probe must not read as "nothing focusable": that would turn a harness bug
        // into a page finding, or worse, into a clean pass.
        harnessNotes.push(`可访问性键盘探测未完成：${a11yReport.keyboard.detail ?? "未知原因"}`);
      }
    }
    // What the injected faults actually did. A rule that never matched is a silent no-op, and a
    // run that reports "injected 500" without one hit is worse than no injection at all.
    faultsReport = faultReport();
    if (faultsReport && faultsReport.unmatched.length > 0) {
      harnessNotes.push(
        `故障注入有 ${faultsReport.unmatched.length} 条规则从未命中：${faultsReport.unmatched.join(", ")}（检查 glob 或流程是否走到该请求）`,
      );
    }
    // Read backend metrics before assertions: `signal` expects need the end-of-run numbers,
    // and a failed metrics read must not change a finished run into an error.
    let backendSnapshot: Record<string, unknown> | undefined;
    runSignals = {
      attempts_seen: signalSummary?.attempts_seen,
      steps,
    };
    if (!isWeb) {
      try {
        const orders = await apiJson<{ total: number; rejected_total?: number; dropped_total?: number }>(base, "/api/orders");
        ordersTotal = orders.total;
        rejectedTotal = orders.rejected_total;
        inputDrops = orders.dropped_total;
        backendSnapshot = { orders_total: orders.total, rejected_total: orders.rejected_total, dropped_total: orders.dropped_total };
        runSignals = {
          ...runSignals,
          orders_total: orders.total,
          rejected_total: orders.rejected_total,
          dropped_total: orders.dropped_total,
        };
        try {
          const attempts = await apiJson<{ attempts: Array<{ phone?: string }> }>(base, "/api/attempts");
          submittedPhones = attempts.attempts.map((attempt) => String(attempt.phone ?? ""));
          backendSnapshot.submitted_phones = submittedPhones;
          runSignals.submitted_attempts = submittedPhones.length;
        } catch {
          // Attempt history is optional evidence for the judge.
        }
      } catch {
        // A metrics read must not turn a finished run into an error.
      }
    }

    if (oracle !== "goal_judge") {
      for (const expect of scenario.expect) {
        expectResults.push(await evaluateExpect(expect, {
          client,
          address: finalAddress,
          base,
          page: finalPage,
          signals: runSignals,
          baselines: deltaBaselines,
        }));
      }
    }

    // A fixed script has no agent claim to review and no free path to judge; step results are
    // the verdict. Running the judge here would put model variance back into a deterministic run.
    if (!stepMode && (oracle !== "hard" || scenario.goal_judge.diagnostic_only)) {
      let finalElements = latestElements;
      if (!isWeb && client) {
        try {
          const state = await readWindow(client, finalAddress);
          finalElements = state.elements;
          // The judge reads the elements; the scanner reads the same window text the agent saw.
          scanText(state.text);
        } catch {
          // Fall back to the last observed snapshot when the window is gone.
        }
      }
      const judgeInput: JudgeInput = {
        goal: scenario.goal,
        app,
        elements: isWeb ? undefined : finalElements,
        page: isWeb && finalPage
          ? {
              url: finalPage.url,
              title: finalPage.title,
              text: finalPage.text,
              alerts: finalPage.alerts,
              observed_alerts: observedAlerts,
            }
          : undefined,
        backend: backendSnapshot,
        agentFinalText: finalText,
        observed_changes: observedChanges,
      };
      // Persist exactly what the judge saw: calibration and re-judging need the payload, and
      // the end state is gone once the run is over.
      let judgeInputFile: string | undefined;
      try {
        const file = path.join(outDir, "judge_input.json");
        await writeFile(file, `${renderPayload(judgeInput, { redact: (text) => redactor.text(text) })}\n`, "utf8");
        judgeInputFile = path.relative(ROOT, file).split(path.sep).join("/");
        // The rendered payload is prose; `rejudge` needs the fields back. Stored redacted so a
        // re-judged payload never contains more than the original call did.
        await writeFile(
          path.join(outDir, "judge_input.raw.json"),
          `${JSON.stringify(redactor.deep(judgeInput), null, 2)}\n`,
          "utf8",
        );
      } catch {
        // Losing the payload copy must not fail the run.
      }
      const navigationSmoke = scenario.tags?.[0] === "discover" && scenario.tags?.[1] === "navigation";
      if (navigationSmoke && isWeb && finalPage) {
        // Navigation smoke only asks "did the action take us somewhere without breaking?".
        // A deterministic rule answers that in 0ms instead of a multi-minute judge round-trip.
        const navVerdict = deriveNavigationSmokeVerdict({
          startUrl: webStartUrl,
          finalUrl: finalPage.url,
          routeChanges,
          observedChanges,
          timedOut,
          budgetExceeded,
          browserLaunchErrors,
        });
        judgeResult = {
          ...navVerdict,
          model_id: "deterministic:navigation",
          prompt_version: "deterministic-nav-1",
          agreement: "single",
        };
      } else {
        options.onProgress?.("动作结束，正在判定…");
        judgeResult = await judgeScenario({
          runtime,
          agentModel: model,
          judgeModel,
          judge: judgeInput,
          scenario,
          consistency: options.judgeConsistency ?? scenario.goal_judge.consistency,
          redact: (text) => redactor.text(text),
        });
        if (judgeResult && judgeInputFile) judgeResult.input_file = judgeInputFile;
      }
    }

    const hardOk = (!stepMode || stepResults.every((result) => result.status === "pass"))
      && expectResults.every((result) => result.ok);
    const judgeOk = judgeResult?.achieved === true;
    loginWall = isWeb
      ? concludeLoginWall(loginWallHits, Boolean(detectLoginWall(finalPage)))
      : undefined;
    // A page stuck on a loading indicator while its scripts/requests fail is an environment
    // gate (headless blocked, WAF, broken asset host), not a product defect.
    loadingGate = isWeb && finalPage
      ? detectStuckLoading({
          text: finalPage.text,
          consoleErrors: finalPage.console_errors,
          networkErrors: finalPage.network_errors,
        })
      : null;
    // Conflict is meaningful only when both oracles actually ran and the judge did not fail.
    // Counted separately; the outcome below keeps the existing hard-authoritative rule.
    oracleConflict = detectOracleConflict({
      oracle,
      expectCount: expectResults.length,
      hardOk,
      judgeOk,
      judgeError: judgeResult?.error,
      diagnosticOnly: scenario.goal_judge.diagnostic_only,
    });
    // Read the policy decisions before deciding the verdict: a blocked action changes what
    // this run is allowed to conclude about the product.
    safetyLog = readSafetyLog(safetyLogFile);
    const blockedActions = [...safetyLog, ...stepSafety].filter((row) => row.decision === "block");
    const firstBlock = blockedActions[0];
    // What the per-step sweep concluded. Notes are collected even when nothing is blocking, so
    // "declared but never checked" and "checked and held" never look the same in run.json.
    const invariantOutcome = invariantState ? invariantVerdict(invariantState.report) : { notes: [] };
    harnessNotes = [...harnessNotes, ...invariantOutcome.notes];
    const verdictInput = {
      oracle: (stepMode ? "hard" : oracle) as Oracle,
      hardOk,
      judge: judgeResult,
      timedOut,
      budgetExceeded,
      finalText,
      loginWall,
      loadingGate: loadingGate ?? undefined,
      gateEvidence: [...(judgeResult?.reasons ?? []), ...observedAlerts],
      policyBlocked: firstBlock ? { rule_id: firstBlock.rule_id, reason: firstBlock.reason } : undefined,
      injectionBlocked: safety.injection.policy === "block" && injectionScan.count > 0,
      blockers: detectHarnessBlockers({
        browserLaunchErrors,
        navigations,
        routeChanges,
        inputRefBlocked,
        inputSuccesses,
      }),
      // Only an enforced budget reaches the verdict; `warn` stays evidence so a team can watch
      // a new budget for a week before it starts blocking releases.
      perfBudgetBreach: perfReport?.status === "fail" ? violationSummary(perfReport) ?? "预算未达" : undefined,
      visualGateBreach,
      invariantBreach: invariantOutcome.breach,
      // What the run already saw before any budget cut: an unmet goal says nothing, but a broken
      // invariant or a counter past its ceiling is a past event and must survive abandonment.
      irreversibleFailure: irreversibleFailure({
        expects: scenario.expect,
        results: expectResults,
        signals: runSignals,
        invariantBreach: invariantOutcome.breach,
      }) ?? undefined,
    };
    // Rejudge replays exactly this input with a new judge verdict. The judge's own reasons are
    // dropped from the copy because they are what changes; the page alerts they were merged
    // with stay, so the gate check still has its original non-judge evidence.
    try {
      const { judge: _judge, gateEvidence: _gate, ...rest } = verdictInput;
      await writeFile(
        path.join(outDir, "verdict_input.json"),
        `${JSON.stringify(redactor.deep({ ...rest, gate_evidence_observed: observedAlerts }), null, 2)}\n`,
        "utf8",
      );
    } catch {
      // Losing the replay input only disables rejudge; it never fails the run.
    }
    const verdict = deriveRunVerdict(verdictInput);
    outcome = verdict.outcome;
    productVerdict = verdict.product_verdict;
    agentClaim = verdict.agent_claim;
    harnessStatus = verdict.harness_status;
    harnessReason = verdict.harness_reason;
    // Merge, do not replace: notes collected before the verdict (visual, a11y, perf, faults)
    // explain what the run saw, and the verdict only knows about blockers. Replacing the array
    // here is how an injected-but-never-matched fault or a broken keyboard probe silently
    // disappeared from run.json.
    harnessNotes = [...new Set([...harnessNotes, ...verdict.harness_notes])];
    productReason = verdict.product_reason;
    if (verdict.error) errorMessage = verdict.error;

    await traceRef.record({
      actor: "experiment",
      type: "outcome",
      oracle_source: stepMode ? "steps" : (oracle === "both" ? "hard+goal_judge" : oracle),
      payload: {
        step_mode: stepMode,
        steps: stepResults,
        outcome,
        product_verdict: productVerdict,
        agent_claim: agentClaim,
        harness_status: harnessStatus,
        harness_reason: harnessReason,
        harness_notes: harnessNotes,
        login_wall: loginWall ?? undefined,
        budget_exceeded: budgetExceeded,
        oracle_conflict: oracleConflict,
        expect: expectResults,
        judge: judgeResult,
        feedback_notes: feedbackCalls,
      },
    });
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
    outcome = "error";
    productVerdict = "unknown";
    agentClaim = inferAgentClaim(finalText);
    harnessStatus = "error";
    harnessReason = errorMessage;
  } finally {
    // Cleanup is best-effort by design: a failing teardown is evidence, not a new verdict.
    // It runs after the agent and before the browser/environment are closed.
    if (app.fixtures.teardown.length > 0) {
      try {
        fixtureResults.push(...await runFixturePhase(app, "teardown", base, runId, "record"));
      } catch (error) {
        harnessNotes.push(`teardown 夹具异常：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await capture?.stop();
    session?.dispose();
    delete process.env.PI_EVAL_PACING;
    delete process.env.PI_EVAL_WEB;
    delete process.env.PI_EVAL_FEEDBACK_FILE;
    delete process.env.PI_EVAL_APP;
    delete process.env.PI_EVAL_SCENARIO;
    delete process.env.PI_EVAL_PERSONA;
    delete process.env.PI_EVAL_STEP;
    delete process.env.PI_EVAL_SURFACE;
    delete process.env.PI_EVAL_LOGIN_DIR;
    delete process.env.PI_EVAL_AUTH_FILE;
    delete process.env.PI_EVAL_SAFETY_CTX;
    delete process.env.PI_EVAL_SAFETY_LOG;
    delete process.env.PI_EVAL_ALLOW_IRREVERSIBLE;
    const closeStartMono = performance.now();
    await closeWeb();
    await env?.stop();
    envOverheadMs += performance.now() - closeStartMono;
  }

  const loginWait: LoginWaitResult | null = loginDir ? await readLoginWait(loginDir) : null;

  const durationMs = Math.round(performance.now() - startedMono);
  const envMs = Math.min(durationMs, Math.round(envOverheadMs));
  const agentMs = durationMs - envMs;
  const toolDuration = await summarizeToolDurations(traceFile, agentMs);
  const feedback = await readFeedbackFile(feedbackFile);
  // Token accounting: agent loop messages + the judge's own LLM calls. A judge that never
  // answered (outage) contributes nothing — the run's error already carries that.
  const agentUsage = sumUsages(agentUsages);
  const judgeUsage = judgeResult?.usage ?? null;
  const tokenTotal: UsageSummary = {
    ...agentUsage,
    input: agentUsage.input + (judgeUsage?.input ?? 0),
    output: agentUsage.output + (judgeUsage?.output ?? 0),
    cache_read: agentUsage.cache_read + (judgeUsage?.cache_read ?? 0),
    cache_write: agentUsage.cache_write + (judgeUsage?.cache_write ?? 0),
    total_tokens: agentUsage.total_tokens + (judgeUsage?.total_tokens ?? 0),
    cost_usd: Math.round((agentUsage.cost_usd + (judgeUsage?.cost_usd ?? 0)) * 10_000) / 10_000,
    messages: agentUsage.messages + (judgeUsage?.messages ?? 0),
  };
  const seen = new Set<string>(trace?.types() ?? []);
  const traceMissing: string[] = [];
  for (const required of ["observe", "action", "receipt", "outcome"]) {
    if (!seen.has(required)) traceMissing.push(required);
  }
  if (scenario.timing_hypothesis && !seen.has("signal")) traceMissing.push("signal");
  // Safety evidence for this run. The cost snapshot is re-taken here so the file reports the
  // final number, including the judge call that happened after the breaker last looked.
  costState = costSnapshot(agentUsages, costLimits);
  const safetyReport: SafetyReport = buildSafetyReport({
    policy: {
      destructive: safety.actions.destructive,
      injection: safety.injection.policy,
      pii: safety.pii.mode,
      cost: {
        max_cost_usd: safety.cost.max_cost_usd,
        max_tokens: safety.cost.max_tokens,
        on_exceed: safety.cost.on_exceed,
      },
      allow_irreversible: allowIrreversible,
      rules: safety.actions.rules.length,
      absolute_rules: safety.actions.rules.filter((rule) => rule.absolute).length,
    },
    log: safetyLog,
    extra: stepSafety,
    injection: {
      policy: safety.injection.policy,
      hits: injectionScan.hits,
      blocked: safety.injection.policy === "block" && injectionScan.count > 0,
    },
    pii: { mode: safety.pii.mode, redactions: redactor.total(), by_kind: redactor.counts() },
    cost: costState,
  });
  const result: RunResult = {
    run_id: runId,
    scenario_id: scenario.id,
    persona_id: persona.id,
    run_seed: seed.value,
    seed_source: seed.source,
    run_index: seed.run_index,
    outcome,
    product_verdict: productVerdict,
    agent_claim: agentClaim,
    harness_status: harnessStatus,
    harness_reason: harnessReason,
    harness_notes: harnessNotes,
    login_wall: loginWall,
    login_wait: loginWait,
    repeat_index: repeatIndex,
    repeat_total: repeatTotal,
    batch_id: options.batchId,
    flake_class: flakeClass,
    oracle,
    oracle_conflict: oracleConflict,
    duration_ms: durationMs,
    env_ms: envMs,
    agent_ms: agentMs,
    tool_duration_ms: toolDuration,
    harness_version: harnessVersion,
    harness_fingerprint: harnessFingerprint,
    env_fingerprint: envFingerprint?.fingerprint ?? null,
    fixture_results: fixtureResults,
    delta_baselines: deltaBaselines,
    tools_called: toolsCalled,
    orders_total: ordersTotal,
    rejected_total: rejectedTotal,
    submitted_phones: submittedPhones,
    input_drops: inputDrops,
    signal: signalSummary,
    stale_ref: staleRef,
    tool_errors: toolErrors,
    trace_incomplete: traceMissing.length > 0,
    trace_missing: traceMissing,
    expect: expectResults,
    step_results: stepResults,
    step_mode: stepMode,
    visual: visualReport,
    invariants: invariantState?.report ?? null,
    a11y: a11yReport,
    perf: perfReport,
    faults: faultsReport,
    product_reason: productReason,
    judge: judgeResult,
    feedback,
    feedback_calls: feedbackCalls,
    token_usage: { agent: agentUsage, judge: judgeUsage, total: tokenTotal },
    agent_final_text: finalText,
    trace_file: traceFile,
    run_file: runFile,
    error: errorMessage,
    safety: safetyReport,
  };
  /**
   * Redact once, for both artifacts. trace.jsonl and judge_input.json were redacted on the way
   * out; this is the last two copies — the file the console reads and the object the CLI prints.
   * They must not disagree about what a phone number was.
   */
  const redactedResult = redactArtifact(
    result as unknown as Record<string, unknown>,
    redactor,
  ) as unknown as RunResult;
  const runPayload = redactArtifact(
    {
        run_id: runId,
        run_seed: seed.value,
        seed_source: seed.source,
        run_index: seed.run_index,
        scenario: { id: scenario.id, feature: scenario.feature, mode: scenario.mode, seed: scenario.seed, goal: scenario.goal },
        persona: {
          id: persona.id,
          version: compiled.version,
          persona_hash: compiled.persona_hash,
          data_seed: persona.data.seed,
        },
        app: app.id,
        platform: isWeb ? "web" : "desktop",
        action_mode: scenario.action_mode,
        data,
        web: isWeb
          ? {
              url: app.url ?? null,
              account: webAccount?.username ?? null,
              final_url: finalPage?.url ?? null,
              final_title: finalPage?.title ?? null,
              final_text: finalPage?.text?.slice(0, 4000) ?? null,
              console_errors: finalPage?.console_errors ?? [],
              network_errors: finalPage?.network_errors ?? [],
              loading_gate: loadingGate?.evidence ?? null,
              environment: webEnv,
              auth: authState
                ? {
                    storage_state: path.relative(ROOT, authState.file).replace(/\\/g, "/"),
                    age_hours: authState.age_hours,
                    stale: authState.stale,
                  }
                : null,
            }
          : null,
        pacing,
        signal: signalSummary ?? null,
        model_fingerprint: facts.model_fingerprint,
        // The profile name is a label, not part of the fingerprint: two profiles with identical
        // parameters share a baseline, and this field only answers "which model ran this?".
        model_profile: facts.model_profile,
        framework_prompt_hash: facts.framework_prompt_hash,
        harness_version: harnessVersion,
        harness_fingerprint: harnessFingerprint,
        env_fingerprint: envFingerprint?.fingerprint ?? null,
        env_api_version: envFingerprint?.api_version ?? null,
        fixtures: fixtureResults,
        delta_baselines: deltaBaselines,
        started_at: startedAt.toISOString(),
        duration_ms: durationMs,
        env_ms: envMs,
        agent_ms: agentMs,
        tool_duration_ms: toolDuration,
        outcome,
        product_verdict: productVerdict,
        agent_claim: agentClaim,
        harness_status: harnessStatus,
        harness_reason: harnessReason ?? null,
        harness_notes: harnessNotes,
        login_wall: loginWall ?? null,
        login_wait: loginWait ?? null,
        repeat_index: repeatIndex,
        repeat_total: repeatTotal,
        batch_id: options.batchId ?? null,
        flake_class: flakeClass,
        oracle,
        oracle_source: stepMode ? "steps" : (oracle === "both" ? "hard+goal_judge" : oracle),
        oracle_conflict: oracleConflict,
        budget_exceeded: budgetExceeded,
        tools_called: toolsCalled,
        steps,
        orders_total: ordersTotal ?? null,
        rejected_total: rejectedTotal ?? null,
        submitted_phones: submittedPhones ?? [],
        input_drops: inputDrops ?? 0,
        metrics: {
          stale_ref: staleRef,
          tool_errors: toolErrors,
          browser_launch_errors: browserLaunchErrors,
          navigations,
          route_changes: routeChanges,
          input_failures: inputFailures,
          input_ref_blocked: inputRefBlocked,
          input_successes: inputSuccesses,
          trace_incomplete: traceMissing.length > 0,
          trace_missing: traceMissing,
          tokens: {
            agent: agentUsage,
            judge: judgeUsage,
            total: tokenTotal,
          },
        },
        expect: expectResults,
        step_mode: stepMode,
        step_results: stepResults,
        visual: visualReport,
        invariants: invariantState?.report ?? null,
        // Compacted: node HTML and a 40-stop keyboard trace belong in a11y.json, not in the
        // file every page of the console parses.
        a11y: a11yReport ? compactA11y(a11yReport) : null,
        perf: perfReport ? compactPerf(perfReport) : null,
        faults: faultsReport,
        product_reason: productReason ?? null,
        judge: judgeResult ?? null,
        feedback,
        feedback_calls: feedbackCalls,
        agent_final_text: finalText,
        error: errorMessage,
        trace_file: traceFile,
        safety: safetyReport,
      } as Record<string, unknown>,
    redactor,
  );
  // The replacement count is only final once every artifact above has been written, so the
  // number recorded in run.json is read *after* redaction rather than before it.
  const finalPii = { mode: safety.pii.mode, redactions: redactor.total(), by_kind: redactor.counts() };
  safetyReport.pii = finalPii;
  redactedResult.safety = safetyReport;
  await writeFile(runFile, JSON.stringify(runPayload, null, 2));
  return redactedResult;
}

export interface ExploreBatchOptions extends ExploreOptions {
  /** Number of identical runs used to separate stable behaviour from flakiness. */
  repeat?: number;
}

export interface ExploreBatchResult {
  batch_id: string;
  scenario_id: string;
  repeat: number;
  flake_class: FlakeClass;
  pass_count: number;
  fail_count: number;
  unknown_count: number;
  pass_rate: number;
  /** Batch-level token sum over every run's agent + judge usage. */
  token_usage: UsageSummary;
  runs: RunResult[];
  summary_file: string;
}

/** Patch the batch-level class back into each run so a single directory keeps its own answer. */
async function stampBatchVerdict(run: RunResult, batchId: string, total: number, flakeClass: FlakeClass): Promise<void> {
  const raw = JSON.parse(await readFile(run.run_file, "utf8")) as Record<string, unknown>;
  raw.flake_class = flakeClass;
  raw.repeat_batch = {
    batch_id: batchId,
    index: run.repeat_index,
    total,
    flake_class: flakeClass,
  };
  await writeFile(run.run_file, JSON.stringify(raw, null, 2));
  run.flake_class = flakeClass;
}

/**
 * Run the same scenario N times and classify the result. A single run cannot tell
 * "the product is broken" from "the agent took a different path this time".
 */
export async function runExploreRepeated(options: ExploreBatchOptions): Promise<ExploreBatchResult> {
  const total = Math.floor(options.repeat ?? 1);
  if (!Number.isInteger(total) || total < 1) throw new Error("repeat must be a positive integer");
  if (total > 50) throw new Error("repeat is capped at 50; shard larger batches across processes");

  if (total === 1) {
    const run = await runExplore(options);
    return {
      batch_id: run.batch_id ?? run.run_id,
      scenario_id: run.scenario_id,
      repeat: 1,
      flake_class: run.flake_class,
      pass_count: run.product_verdict === "pass" ? 1 : 0,
      fail_count: run.product_verdict === "fail" ? 1 : 0,
      unknown_count: run.product_verdict === "unknown" ? 1 : 0,
      pass_rate: run.product_verdict === "pass" ? 1 : 0,
      token_usage: combineUsage([run.token_usage.total]),
      runs: [run],
      summary_file: run.run_file,
    };
  }

  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const batchId = `${options.scenarioId.replace(/[^a-z0-9_-]/gi, "-")}-${stamp}`;
  const scenario = await loadScenario(options.scenarioId);
  const baseOut = options.outDir
    ? path.resolve(options.outDir)
    : path.join(ROOT, "eval", "runs", targetDir(scenarioApp(scenario, options.appId) ?? "unknown"), batchId);  const runs: RunResult[] = [];
  for (let index = 0; index < total; index += 1) {
    runs.push(await runExplore({
      ...options,
      outDir: path.join(baseOut, `r${index + 1}`),
      repeatIndex: index,
      repeatTotal: total,
      batchId,
    }));
  }

  const flakeClass = classifyRepeats(runs);
  for (const run of runs) await stampBatchVerdict(run, batchId, total, flakeClass);

  const pass = runs.filter((run) => run.product_verdict === "pass").length;
  const fail = runs.filter((run) => run.product_verdict === "fail").length;
  const unknown = runs.filter((run) => run.product_verdict === "unknown").length;
  const batchTokens = combineUsage(runs.map((run) => run.token_usage.total));
  const summaryFile = path.join(baseOut, "repeat-summary.json");
  await writeFile(
    summaryFile,
    JSON.stringify(
      {
        batch_id: batchId,
        scenario_id: runs[0]?.scenario_id ?? options.scenarioId,
        repeat: total,
        flake_class: flakeClass,
        counts: { pass, fail, unknown },
        pass_rate: pass / total,
        token_usage: batchTokens,
        generated_at: new Date().toISOString(),
        runs: runs.map((run) => ({
          run_id: run.run_id,
          run_file: run.run_file,
          outcome: run.outcome,
          product_verdict: run.product_verdict,
          agent_claim: run.agent_claim,
          harness_status: run.harness_status,
          flake_class: run.flake_class,
          duration_ms: run.duration_ms,
          env_ms: run.env_ms,
          agent_ms: run.agent_ms,
          tokens_total: run.token_usage.total.total_tokens,
          cost_usd: run.token_usage.total.cost_usd,
          error: run.error ?? null,
        })),
      },
      null,
      2,
    ),
  );

  return {
    batch_id: batchId,
    scenario_id: runs[0]?.scenario_id ?? options.scenarioId,
    repeat: total,
    flake_class: flakeClass,
    pass_count: pass,
    fail_count: fail,
    unknown_count: unknown,
    pass_rate: pass / total,
    token_usage: batchTokens,
    runs,
    summary_file: summaryFile,
  };
}
