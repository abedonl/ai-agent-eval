import { loadModelFacts, createModelRuntime } from "./runtime/model.ts";
import { createColdSession } from "./runtime/session.ts";
import { runProbe } from "./probe/index.ts";
import { runExplore, runExploreRepeated, type RunResult } from "./run/explore.ts";
import { runAblation } from "./ablation/runner.ts";
import { runExperiment } from "./experiment/runner.ts";
import { parseSeedArg, seedForRepro } from "./run/seed.ts";
import { generateCases } from "./cases/gen-cases.ts";
import { runUiProbe } from "./probe/ui-script.ts";
import { buildTrees, mergeTrees, renderMergedHtml } from "./tree/tree.ts";
import { attachFindings, deriveFindings, loadFindings, saveFindings, upsertFindings, markFindingFixed } from "./findings/findings.ts";
import { draftRegressionScenario, regressionScenarioYaml, writeRegressionScenario } from "./findings/regression.ts";
import { verifyFinding } from "./verify/verifier.ts";
import type { PacingName } from "./motor/profile.ts";
import { writeBatchReport } from "./report/test-report.ts";
import { writePersonaMetrics } from "./metrics/persona.ts";
import { resolveTarget, type TargetInput } from "./discover/target.ts";
import { runDiscovery } from "./discover/pipeline.ts";
import { writeDiscoverReport } from "./discover/report.ts";
import type { DiscoveryReport } from "./discover/types.ts";
import type { EnsureSuiteResult } from "./suites/edit.ts";
import { saveBaseline, listBaselines, latestPassing } from "./baseline/baseline.ts";
import { compareRegress } from "./regress/compare.ts";
import { readRunForRegress } from "./regress/read-run.ts";
import { checkRedGate } from "./ci/gate.ts";
import { buildJunitXml, collectJunitCases, countJunit } from "./ci/junit.ts";
import { runCanaries } from "./ci/canary.ts";
import { runPipeline } from "./ci/pipeline.ts";
import { checkSessionPreflight } from "./ci/session-preflight.ts";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { loadAppConfig, listModelProfiles, loadScenario } from "./config/load.ts";
import { openWeb, closeWeb, saveStorageState, DEFAULT_WEB_ENVIRONMENT } from "./web/browser.ts";
import { defaultStorageStateFile, storageStatePath } from "./web/auth-state.ts";

/** Default repeat count for `run`: enough to classify flakiness, cheap enough to keep on. */
const DEFAULT_REPEAT = 3;

/** Human-readable run result. The raw JSON stays on stdout for scripts; this goes to stderr. */
function formatRunSummary(run: RunResult): string {
  const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
  const total = run.token_usage.total;
  const lines = [
    "",
    `运行完成  ${run.scenario_id}`,
    `  判定  outcome=${run.outcome}  product=${run.product_verdict}  harness=${run.harness_status}`,
    `  步骤  ${run.tools_called} · 耗时 ${secs(run.duration_ms)}（环境 ${secs(run.env_ms)} / agent ${secs(run.agent_ms)}）`,
    `  用量  tokens ${total.total_tokens} · 成本 $${total.cost_usd.toFixed(4)}`,
  ];
  if (run.harness_reason) lines.push(`  harness  ${run.harness_reason}`);
  if (run.product_reason) lines.push(`  product  ${run.product_reason}`);
  if (run.error) lines.push(`  error    ${run.error}`);
  if (run.judge?.error) lines.push(`  judge    ${run.judge.error}`);
  if (run.agent_final_text) {
    const text = run.agent_final_text.replace(/\s+/g, " ").trim();
    lines.push(`  agent    ${text.length > 160 ? `${text.slice(0, 160)}…` : text}`);
  }
  lines.push(`  产物  ${path.relative(process.cwd(), run.run_file) || run.run_file}`);
  return lines.join("\n");
}

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/**
 * `--judge-consistency double` (or `PI_EVAL_JUDGE_CONSISTENCY=double`) judges the same end
 * state twice. Unset means the scenario decides.
 */
function judgeConsistencyArg(): "single" | "double" | undefined {
  const raw = arg("judge-consistency") ?? process.env.PI_EVAL_JUDGE_CONSISTENCY;
  if (!raw) return undefined;
  if (raw !== "single" && raw !== "double") {
    console.error("--judge-consistency 只接受 single / double");
    process.exit(2);
  }
  return raw;
}

/** --seed is optional; when present it must have a value. */function seedOverride(): number | undefined {
  if (!flag("seed")) return undefined;
  const raw = arg("seed");
  if (!raw || raw.startsWith("--")) {
    throw new Error("--seed requires a non-negative integer");
  }
  return parseSeedArg(raw);
}

/**
 * Capture a login state for a third-party site.
 *
 * The window must be visible: a human completes the login (captcha / SMS / QR) once, then the
 * storageState is saved and every later run replays it. This is the only supported way to get
 * past a gate the agent cannot solve, and it is deliberately interactive.
 */
async function authCli(): Promise<void> {
  const appId = arg("app");
  if (!appId) {
    console.error("Usage: auth --app <web-app> [--out <file>]");
    process.exit(2);
  }
  const app = await loadAppConfig(appId);
  if (app.kind !== "web" || !app.url) {
    console.error(`${appId} 不是网站，没有可保存的登录态`);
    process.exit(2);
  }
  const target = arg("out") ?? arg("storage-state") ?? app.auth?.storage_state ?? defaultStorageStateFile(app.id);
  const file = storageStatePath(target);
  console.log(`打开 ${app.url} …`);
  console.log("浏览器窗口会显示出来。请在其中完成登录（含验证码/扫码），登录成功后再回到这里。");
  await openWeb(app.url, DEFAULT_WEB_ENVIRONMENT, { headed: true });
  if (!process.stdin.isTTY) {
    await closeWeb();
    throw new Error("auth 需要交互式终端：请在本地终端运行，而不是在 CI/管道里");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await rl.question("完成登录后按回车保存登录态（Ctrl+C 放弃）：");
  } finally {
    rl.close();
  }
  await saveStorageState(file);
  await closeWeb();
  console.log(`已保存登录态：${file}`);
  if (!app.auth) {
    console.log("在 eval/config/apps.yaml 里给该对象加一行配置才会被 run 使用：");
    console.log(`  auth:\n    storage_state: ${target}\n    max_age_hours: 168`);
  }
}

async function sessionCheck(): Promise<void> {
  const { config, facts } = await loadModelFacts();
  console.log(JSON.stringify({ facts }, null, 2));
  const { runtime, model } = await createModelRuntime(config);
  const cold = await createColdSession(runtime, model);
  try {
    console.log(`session=${cold.session.sessionId}`);
    console.log(`tools=${cold.toolNames.join(",")}`);
    console.log(`all=${cold.session.getAllTools().map((tool) => `${tool.name}:${tool.exposure}`).join(",")}`);
  } finally {
    cold.dispose();
  }
}

/**
 * Lists model profiles and shows which one a run would use right now.
 * A profile whose env vars are missing is reported here instead of failing mid-run.
 */
async function modelCli(): Promise<void> {
  if (flag("list")) {
    const profiles = await listModelProfiles();
    console.log(JSON.stringify({ profiles }, null, 2));
    return;
  }
  const profiles = await listModelProfiles();
  const { facts } = await loadModelFacts();
  console.log(JSON.stringify({
    selected: facts.model_profile,
    model_id: facts.model_id,
    snapshot: facts.snapshot,
    confirmed: facts.confirmed,
    unresolved_env: facts.unresolved_env,
    profiles: profiles.map((entry) => ({
      name: entry.name,
      active: entry.active,
      resolved: entry.unresolved.length === 0 && entry.error === null,
      model_id: entry.model_id,
      note: entry.error ?? (entry.unresolved.length ? `缺少环境变量：${entry.unresolved.join(", ")}` : null),
    })),
  }, null, 2));
}

/**
 * Judge calibration: score the judge against a labelled end-state set with Cohen's κ.
 *
 * Two modes that cost nothing: `--dry-run` validates the files, `--harvest` turns saved
 * `judge_input.json` payloads into unlabelled candidates. A real run calls the judge once per
 * labelled case (twice with `--double`).
 */
async function judgeCalibrateCli(): Promise<void> {
  const {
    runJudgeCalibration, writeCalibrationReport, harvestCandidates, goldenYaml, DEFAULT_GOLDEN_DIR,
  } = await import("./judge/calibrate.ts");
  const { calibrationMarkdown } = await import("./judge/calibration.ts");

  const harvestFrom = arg("harvest");
  if (harvestFrom && !harvestFrom.startsWith("--")) {
    const cases = await harvestCandidates(path.resolve(harvestFrom));
    if (!cases.length) {
      console.error(`没有找到可收割的 judge_input.json（目录：${harvestFrom}）；先跑几次带 goal_judge 的场景`);
      process.exit(1);
    }
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
    const outFile = arg("out") && !arg("out")!.startsWith("--")
      ? path.resolve(arg("out")!)
      : path.join(DEFAULT_GOLDEN_DIR, `harvested-${stamp}.yaml`);
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, goldenYaml(cases), "utf8");
    console.log(JSON.stringify({
      harvested: cases.length,
      file: path.relative(process.cwd(), outFile),
      note: "label 全部为 pending：人工标注后才参与 κ，不要用 judge 自己的结论当标注",
    }, null, 2));
    return;
  }

  const consistencyArg = arg("consistency") ?? (flag("double") ? "double" : "single");
  if (consistencyArg !== "single" && consistencyArg !== "double") {
    console.error("--consistency 只接受 single / double");
    process.exit(2);
  }
  const limitArg = arg("limit");
  const minKappaArg = arg("min-kappa");
  const dryRun = flag("dry-run");
  const explicitOut = arg("out") && !arg("out")!.startsWith("--") ? path.resolve(arg("out")!) : undefined;
  const report = await runJudgeCalibration({
    goldenDir: arg("golden") ? path.resolve(arg("golden")!) : undefined,
    reportFile: explicitOut,
    limit: limitArg ? Number(limitArg) : undefined,
    minKappa: minKappaArg ? Number(minKappaArg) : undefined,
    consistency: consistencyArg,
    dryRun,
  });
  // A dry run validates the golden files; it must not overwrite the last real κ report the
  // console reads. Writing there turned "I checked my YAML" into "the calibration is gone".
  const files = dryRun && !explicitOut
    ? { json: null, markdown: null }
    : await writeCalibrationReport(report, { reportFile: explicitOut });
  if (flag("md")) {
    console.log(calibrationMarkdown(report));
  } else {
    console.log(JSON.stringify({
      verdict: report.verdict,
      prompt_version: report.prompt_version,
      model_id: report.model_id,
      same_family: report.same_family,
      consistency: report.consistency,
      min_kappa: report.min_kappa,
      golden_files: report.golden_files,
      totals: report.totals,
      matrix: report.matrix,
      metrics: report.metrics,
      warnings: report.warnings,
      written: files.json !== null,
      ...(files.json === null
        ? { note: "--dry-run 未写报告：控制台仍显示上一次正式校准；要落盘请加 --out <file>" }
        : {}),
      report: files.json ? path.relative(process.cwd(), files.json) : null,
      markdown: files.markdown ? path.relative(process.cwd(), files.markdown) : null,
    }, null, 2));
  }
  // Dry-run and a too-small sample are not failures; a miscalibrated or unmeasured judge is.
  const strict = flag("strict");
  const failed = report.verdict === "below_threshold"
    || report.verdict === "not_scored"
    || (strict && report.verdict === "insufficient_sample");
  process.exit(failed ? 1 : 0);
}

/**
 * Re-judge one saved run instead of replaying the whole scenario.
 *
 * The gateway outage that produced `judge.error` is exactly the case this exists for: the end
 * state is already recorded, so paying for another agent run to get a verdict is waste.
 */
async function rejudgeCli(): Promise<void> {
  const target = arg("run") ?? process.argv[3];
  if (!target || target.startsWith("--")) {
    console.error("Usage: rejudge --run <run.json|运行目录> [--write] [--consistency single|double]");
    process.exit(2);
  }
  const consistency = arg("consistency");
  if (consistency && consistency !== "single" && consistency !== "double") {
    console.error("--consistency 只接受 single / double");
    process.exit(2);
  }
  const { rejudgeRun } = await import("./run/rejudge.ts");
  const result = await rejudgeRun({
    runPath: target,
    write: flag("write"),
    consistency: consistency as "single" | "double" | undefined,
  });
  console.log(JSON.stringify(result, null, 2));
  // A judge outage is still a failed rejudge, not a product finding.
  if (result.judge.error) process.exitCode = 1;
}

/** `--experiment <name>` → eval/experiments/<name>/experiment.yaml; `--config` keeps a path. */
async function resolveExperimentPath(value: string): Promise<string | null> {
  const candidate = value.endsWith(".yaml") || value.includes("/") || value.includes("\\")
    ? value
    : path.join("eval", "experiments", value, "experiment.yaml");
  try {
    await readFile(candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** Names shown when a user typo'd an experiment, so the next attempt is obvious. */
async function experimentNames(): Promise<string[]> {
  try {
    const entries = await readdir(path.join("eval", "experiments"), { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        await readFile(path.join("eval", "experiments", entry.name, "experiment.yaml"));
        names.push(entry.name);
      } catch {
        // not an experiment directory
      }
    }
    return names.sort();
  } catch {
    return [];
  }
}

async function experimentCli(): Promise<void> {
  const action = arg("action", "run");
  if (action !== "run") {
    console.error(`Unknown experiment action: ${action}`);
    process.exit(2);
  }
  const config = arg("config");
  const name = arg("experiment");
  if (!config && !name) {
    console.error("Usage: experiment run --experiment <name> [--replicates <n>] [--bootstrap-iters <n>] [--seed <n>] [--out <dir>]");
    console.error("      （也可以 --config <experiment.yaml> 直接给文件路径）");
    process.exit(2);
  }
  // Experiments live at eval/experiments/<name>/experiment.yaml; `--experiment <name>` is the
  // documented form, so resolve it instead of handing the bare name to readFile and printing
  // an ENOENT stack trace.
  const configPath = config ?? await resolveExperimentPath(name!);
  if (!configPath) {
    const names = await experimentNames();
    console.error(JSON.stringify({
      error: `找不到实验：${name ?? config}`,
      hint: "实验目录形如 eval/experiments/<name>/experiment.yaml",
      available: names,
    }, null, 2));
    process.exit(2);
  }
  const summary = await runExperiment({
    config: configPath,
    replicates: arg("replicates") ? Number(arg("replicates")) : undefined,
    bootstrapIters: arg("bootstrap-iters") ? Number(arg("bootstrap-iters")) : undefined,
    seed: seedOverride(),
    maxMinutes: arg("max-minutes") ? Number(arg("max-minutes")) : undefined,
    out: arg("out"),
  });
  console.log(JSON.stringify({
    experiment_id: summary.experiment_id,
    effective_replicates_per_cell: summary.effective_replicates_per_cell,
    run_seed_override: summary.run_seed_override,
    decision: summary.decision,
    point_estimate: summary.bootstrap.point_estimate,
    ci: summary.bootstrap.ci,
    arms: summary.arms,
    guardrails: {
      pass: summary.guardrails.pass,
      harm_pass: summary.guardrails.harm_pass,
      sufficiency_pass: summary.guardrails.sufficiency_pass,
      designed_runs: summary.guardrails.designed_runs,
      designed_pairs: summary.guardrails.designed_pairs,
      pair_counts: summary.guardrails.pair_counts,
      failed: summary.guardrails.checks.filter((entry) => !entry.pass).map((entry) => entry.key),
    },
    summary_file: summary.summary_file,
    report_file: summary.report_file,
  }, null, 2));
  process.exit(0);
}

/**
 * Prints the policy a run would actually enforce, after deny-rules.yaml is folded in.
 *
 * The point is to look before a run, not after: "which actions can this build not perform" is
 * the question a reviewer has, and answering it from four files is how a guardrail ends up
 * quietly disabling a test.
 */
/**
 * `npm run visual`: inspect or promote visual baselines.
 *
 * Promotion is deliberately an explicit command: a baseline that silently updates itself makes
 * the diff meaningless, because every regression becomes the new truth.
 */
async function visualCli(): Promise<void> {
  const { listVisualBaselines, promoteRunToBaselines, pruneStaleBaselines, VISUAL_BASELINE_DIR } = await import("./visual/store.ts");
  if (flag("prune")) {
    const maxAgeDays = Number(arg("max-age-days", "90"));
    if (!Number.isInteger(maxAgeDays) || maxAgeDays <= 0) {
      console.error("--max-age-days 必须是正整数");
      process.exit(2);
    }
    const result = await pruneStaleBaselines({ maxAgeDays, apply: flag("apply") });
    console.log(JSON.stringify({
      max_age_days: maxAgeDays,
      mode: result.dry_run ? "dry-run（加 --apply 才真正删除）" : "applied",
      expired: result.expired,
      removed: result.removed,
      missing_files: result.missing_files,
      kept: result.kept,
    }, null, 2));
    process.exit(0);
  }
  const from = arg("promote-from");
  if (from) {
    const only = (arg("only") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    let result: Awaited<ReturnType<typeof promoteRunToBaselines>>;
    try {
      result = await promoteRunToBaselines(path.resolve(from), { only: only.length ? only : undefined });
    } catch (error) {
      // A mistyped run dir is the common case; a stack trace would bury the actual reason.
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({
      promoted: result.copied.length,
      baselines: result.copied.map((item) => ({ app: item.app, scenario: item.scenario, shot: item.shot, key: item.key, file: item.file })),
      missing: result.missing,
    }, null, 2));
    // Nothing promoted means the command did not do what it was asked to do.
    process.exit(result.copied.length > 0 ? 0 : 1);
  }
  const rows = await listVisualBaselines();
  console.log(JSON.stringify({
    root: path.relative(process.cwd(), VISUAL_BASELINE_DIR).split(path.sep).join("/"),
    total: rows.length,
    baselines: rows,
  }, null, 2));
  process.exit(0);
}

/** `npm run api`: contract coverage without running anything. */
async function apiCli(): Promise<void> {
  const { contractCoverage } = await import("./api/coverage.ts");
  const coverage = await contractCoverage();
  console.log(JSON.stringify(coverage, null, 2));
  process.exit(0);
}

/** `npm run reqs`: requirement → scenario → run matrix, without running anything. */
async function reqsCli(): Promise<void> {
  const { requirementCoverage } = await import("./reqs/coverage.ts");
  const coverage = await requirementCoverage();
  console.log(JSON.stringify(coverage, null, 2));
  process.exit(0);
}

/**
 * `npm run differential`: product failure vs agent-dependent failure (P1-5).
 *
 * Separate from `metrics`: a pass rate says how often, this says whether the failure belongs to the
 * product. Filing an agent's bad path as a product bug is the failure mode both must avoid.
 */
async function differentialCli(): Promise<void> {
  const [{ compareArms }, { loadDifferentialRuns }] = await Promise.all([
    import("./differential/compare.ts"),
    import("./differential/load.ts"),
  ]);
  const report = compareArms(await loadDifferentialRuns());
  if (flag("md")) {
    console.log("场景                                        标签             独立条件  结论");
    for (const row of report.scenarios) {
      console.log([
        row.scenario.padEnd(43),
        row.label.padEnd(16),
        String(row.independent_conditions).padStart(8),
        row.reason.slice(0, 60),
      ].join(" "));
    }
    for (const note of report.notes) console.log(`! ${note}`);
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
  process.exit(0);
}

/**
 * `npm run suites`: which promised suite is overdue (P1-9).
 *
 * Exit 1 when a required suite is overdue or never ran, so a nightly job can fail on silence rather
 * than only on red runs — "nobody ran it" is the failure mode a pass-rate cannot express.
 */
async function suitesCli(): Promise<void> {
  const [{ planSuites }, { loadSuitesConfig, loadScenario }, { loadRunSamples }, { listScenarios }, { readCanaryReport }] = await Promise.all([
    import("./suites/plan.ts"),
    import("./config/load.ts"),
    import("./metrics/suite.ts"),
    import("./admin/data.ts"),
    import("./ci/canary.ts"),
  ]);
  const [config, scenarios, samples, canary] = await Promise.all([
    loadSuitesConfig(),
    listScenarios(),
    loadRunSamples(),
    readCanaryReport(),
  ]);
  void loadScenario;
  // Smoke runs live under `eval/gate-smoke/runs`, which the run store skips, so its freshness can
  // only come from the report the smoke stage writes.
  let smoke: { generated_at: string | null; passed: boolean; scenarios: string[] } | null = null;
  try {
    const { SMOKE_REPORT_FILE } = await import("./ci/smoke.ts");
    const raw = JSON.parse(await (await import("node:fs/promises")).readFile(SMOKE_REPORT_FILE, "utf8")) as {
      generated_at?: unknown;
      passed?: unknown;
      cases?: Array<{ scenario?: unknown }>;
    };
    smoke = {
      generated_at: typeof raw.generated_at === "string" ? raw.generated_at : null,
      passed: raw.passed === true,
      // What the smoke stage actually exercised. A suite that lists a scenario the report never
      // touched must say so instead of borrowing the report's timestamp for it.
      scenarios: (raw.cases ?? []).map((item) => String(item.scenario ?? "")).filter(Boolean),
    };
  } catch {
    smoke = null;
  }
  const plan = planSuites({
    suites: config.suites,
    knownScenarios: scenarios.map((scenario) => scenario.id),
    runs: samples.map((sample) => ({
      scenario: sample.scenario,
      started_at: sample.started_at,
      product_verdict: sample.product_verdict,
      harness_status: sample.harness_status,
      run_id: sample.run_id,
    })),
    canary_report: canary
      ? {
          generated_at: canary.generated_at ?? null,
          passed: canary.passed,
          scenarios: canary.canaries.map((item) => item.scenario),
        }
      : null,
    smoke_report: smoke,
  });
  if (flag("md")) {
    console.log("套件                 状态      周期h  最久未跑             结论");
    for (const row of plan.rows) {
      console.log([
        row.id.padEnd(20),
        row.status.padEnd(9),
        String(row.cadence_hours).padStart(5),
        (row.oldest_run_at ?? "从未运行").slice(0, 19).padEnd(20),
        row.required ? "必需" : "可选",
      ].join(" "));
    }
    for (const gap of plan.gaps) console.log(`! ${gap}`);
  } else {
    console.log(JSON.stringify(plan, null, 2));
  }
  process.exit(plan.totals.required_broken > 0 ? 1 : 0);
}

/**
 * `npm run prune`: retention for run artifacts (P1-12).
 *
 * Dry run unless `--apply`. Redaction removes secrets from a file; this decides when the file
 * stops existing, which is the other half of the same promise.
 */
async function pruneCli(): Promise<void> {
  const [{ planRetention, scanEvalFiles, applyRetention }, { loadRetentionConfig }] = await Promise.all([
    import("./runtime/retention.ts"),
    import("./config/load.ts"),
  ]);
  const policy = await loadRetentionConfig();
  const override = (name: string, current: number) => {
    const value = arg(name);
    return value && !value.startsWith("--") && Number.isFinite(Number(value)) ? Number(value) : current;
  };
  const effective = {
    ...policy,
    runs_days: override("runs", policy.runs_days),
    traces_days: override("traces", policy.traces_days),
    media_days: override("media", policy.media_days),
  };
  const plan = planRetention(await scanEvalFiles(effective), effective);
  if (!flag("apply")) {
    const deletes = plan.items.filter((item) => item.action === "delete");
    console.log(JSON.stringify({
      ...plan,
      // A plan listing every untouched file is unreadable (thousands of "keep" rows); default
      // to what would change, and leave the full inventory behind --all.
      items: flag("all") ? plan.items : deletes,
      total_items: plan.items.length,
      delete_count: deletes.length,
      dry_run: true,
      hint: "这只是计划，磁盘上没有任何文件被删除；确认后加 --apply（--all 显示全部文件）",
      sample: deletes.slice(0, 10).map((item) => item.path),
    }, null, 2));
    process.exit(0);
  }
  const result = await applyRetention(plan);
  console.log(JSON.stringify({
    ...plan,
    applied: true,
    result,
  }, null, 2));
  process.exit(result.failed.length > 0 ? 1 : 0);
}

/**
 * `npm run triage`: the defect backlog with owner / priority / root cause (P1-8).
 *
 * Default is read-only listing. `--set <key>` writes; `--export csv|md` prints a portable copy so
 * the backlog can live in a ticket system without this tool becoming one.
 */
async function triageCli(): Promise<void> {
  const [{ currentBacklog, TRIAGE_FILE }, { applyTriage, loadTriage, saveTriage, backlogCsv, backlogMarkdown }] = await Promise.all([
    import("./findings/backlog.ts"),
    import("./findings/triage.ts"),
  ]);
  const setKey = arg("set");
  if (setKey && !setKey.startsWith("--")) {
    const [{ loadAllFindings }, { findingKey }] = await Promise.all([
      import("./findings/backlog.ts"),
      import("./findings/triage.ts"),
    ]);
    // A typo in the key would otherwise create a record that no finding ever reads: the backlog
    // stays untriaged while the file looks triaged. Refuse unless --force says it is deliberate.
    const known = new Set((await loadAllFindings()).map((finding) => findingKey(finding)));
    if (!known.has(setKey) && !flag("force")) {
      console.error(JSON.stringify({
        error: `没有这个缺陷 key：${setKey}`,
        hint: "先跑 `npm run triage` 看 key；确实要给未来的缺陷预置记录时加 --force",
        known: [...known].slice(0, 10),
      }, null, 2));
      process.exit(1);
    }
    const priority = arg("priority");
    const rootCause = arg("root-cause");
    const owner = arg("owner");
    const notes = arg("note");
    // Accept `accepted-risk` as well as `accepted_risk`: the docs use underscores, fingers type hyphens.
    const rawResolution = arg("resolution");
    const resolution = rawResolution === undefined
      ? undefined
      : rawResolution === "-" ? null : rawResolution.replace(/-/g, "_");
    const duplicateOf = arg("duplicate-of");
    const reviewBy = arg("review-by");
    let records: Awaited<ReturnType<typeof loadTriage>>;
    try {
      records = applyTriage(await loadTriage(TRIAGE_FILE), setKey, {
        ...(owner !== undefined ? { owner: owner === "-" ? null : owner } : {}),
        ...(priority !== undefined ? { priority: priority === "-" ? null : priority as "P0" | "P1" | "P2" | "P3" } : {}),
        ...(rootCause !== undefined ? { root_cause: rootCause === "-" ? null : rootCause as "product" | "harness" | "test" | "env" | "unknown" } : {}),
        ...(notes !== undefined ? { notes: notes === "-" ? null : notes } : {}),
        ...(resolution !== undefined
          ? { resolution: resolution as "wontfix" | "duplicate" | "accepted_risk" | "not_reproducible" | null }
          : {}),
        ...(duplicateOf !== undefined ? { duplicate_of: duplicateOf === "-" ? null : duplicateOf } : {}),
        ...(reviewBy !== undefined ? { review_by: reviewBy === "-" ? null : reviewBy } : {}),
      });
    } catch (error) {
      // The terminal state is a claim about the defect; an invalid one is refused with the reason
      // rather than written and left for the next reader to trip over.
      const issues = (error as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues;
      console.error(JSON.stringify({
        error: "分诊记录不合法，未写入",
        ...(issues ? { issues: issues.map((issue) => ({ field: issue.path.join("."), message: issue.message })) } : { message: String(error) }),
        hint: "终态选项：wontfix / duplicate（需 --duplicate-of）/ accepted_risk（需 --review-by YYYY-MM-DD）/ not_reproducible；都要配 --note 说理由，`--resolution -` 表示撤销",
      }, null, 2));
      process.exit(1);
    }
    await saveTriage(TRIAGE_FILE, records);
    console.log(JSON.stringify({ updated: setKey, resolution: resolution ?? "(unchanged)", file: TRIAGE_FILE.replace(/\\/g, "/") }, null, 2));
    process.exit(0);
  }
  const backlog = await currentBacklog();
  const exportFormat = arg("export");
  if (exportFormat === "csv") process.stdout.write(backlogCsv(backlog));
  else if (exportFormat === "md" || exportFormat === "markdown") process.stdout.write(backlogMarkdown(backlog));
  else console.log(JSON.stringify(backlog, null, 2));
  process.exit(0);
}

/**
 * `npm run metrics --dir <批目录>`: persona distance/coverage metrics for an A/B batch.
 *
 * This used to sit behind an unreachable duplicate `metrics` branch, so the documented
 * `metrics --dir ... --out ...` invocation silently ran the suite-wide report instead and
 * ignored both flags. `--dir` is what tells the two apart.
 */
async function personaMetricsCli(): Promise<void> {
  const dir = arg("dir", "eval/ab/functional-v2")!;
  const result = await writePersonaMetrics({
    dir,
    out: arg("out"),
    scenario: arg("scenario"),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.verdict.distance_pass && result.verdict.coverage_pass ? 0 : 1);
}

/**
 * `npm run metrics`: pass rate, pass@k, flakiness and cost over the run store.
 *
 * `--trend N` switches to a per-day series (P1-9), `--md` for a human-readable table.
 */
async function metricsCli(): Promise<void> {
  const [{ suiteMetrics, computeSuiteMetrics, loadRunSamples }, { computeTrend }] = await Promise.all([
    import("./metrics/suite.ts"),
    import("./metrics/trend.ts"),
  ]);
  const samples = await loadRunSamples();
  const trendDays = arg("trend");
  const payload = trendDays && !trendDays.startsWith("--")
    ? computeTrend(samples, { windowDays: Number(trendDays) || 14 })
    : computeSuiteMetrics(samples);
  if (!flag("md")) {
    console.log(JSON.stringify(payload, null, 2));
    process.exit(0);
  }
  const pct = (value: number | null) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`);
  if ("points" in payload) {
    console.log(`趋势 ${payload.from} → ${payload.to}（${payload.days} 天）`);
    console.log("日期        运行  通过  失败  不可判  通过率   抖动  成本$    p95ms");
    for (const point of payload.points) {
      console.log([
        point.date.padEnd(10),
        String(point.runs).padStart(4),
        String(point.pass).padStart(5),
        String(point.fail).padStart(5),
        String(point.unknown).padStart(6),
        pct(point.pass_rate).padStart(7),
        String(point.flaky).padStart(5),
        point.cost_usd.toFixed(3).padStart(6),
        point.p95_ms === null ? "—" : String(Math.round(point.p95_ms)),
      ].join(" "));
    }
    for (const note of payload.notes) console.log(`! ${note}`);
    process.exit(0);
  }
  const metrics = payload;
  console.log(`窗口 ${metrics.window.from ?? "—"} → ${metrics.window.to ?? "—"}：${metrics.totals.runs} 次运行 / ${metrics.totals.scenarios} 个场景（与后台「总览」同一运行集合，已去重）`);
  console.log(`达成率 ${pct(metrics.achieved_rate.value)}（${metrics.achieved_rate.numerator}/${metrics.achieved_rate.denominator}，未判 ${metrics.achieved_rate.ignored_unknown} 计入分母）`);
  console.log(`判定通过率 ${pct(metrics.pass_rate.value)}（分母 ${metrics.pass_rate.denominator}，排除不可判 ${metrics.pass_rate.excluded_unknown}）`);
  console.log(`pass@k ${metrics.pass_at_k.passed}/${metrics.pass_at_k.groups} 批次（k=${metrics.pass_at_k.k_values.join("/") || "无"}）`);
  console.log(`抖动 ${pct(metrics.flake.rate)}（${metrics.flake.flaky}/${metrics.flake.groups} 批次）${metrics.flake.scenarios.length ? `：${metrics.flake.scenarios.join(", ")}` : ""}`);
  console.log(`成本 $${metrics.cost.total_usd}（${metrics.cost.runs_with_cost}/${metrics.totals.runs} 次有记录），每次通过 $${metrics.cost.per_pass_usd ?? "—"}`);
  console.log(`耗时 p50 ${metrics.duration.p50_ms ?? "—"}ms / p95 ${metrics.duration.p95_ms ?? "—"}ms`);
  const noisy = metrics.per_scenario.filter((row) => row.flaky || row.fail > 0);
  if (noisy.length > 0) {
    console.log("需要关注：");
    for (const row of noisy) {
      console.log(`  ${row.scenario}  pass ${row.pass} / fail ${row.fail} / unknown ${row.unknown}${row.flaky ? "  [抖动]" : ""}`);
    }
  }
  for (const note of metrics.notes) console.log(`! ${note}`);
  process.exit(0);
}

/**
 * `npm run a11y`: what the accessibility scans found, and what they never looked at.
 *
 * The second half is not optional reporting: `automated_share` next to 55 criteria is the only
 * thing standing between "0 violations" and a false compliance claim.
 */
async function a11yCli(): Promise<void> {
  const { a11yCoverage, readA11yDetail } = await import("./a11y/coverage.ts");
  const run = arg("run");
  if (run && !run.startsWith("--")) {
    try {
      const detail = await readA11yDetail(run);
      console.log(JSON.stringify(detail, null, 2));
      process.exit(0);
    } catch (error) {
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2));
      process.exit(1);
    }
  }
  console.log(JSON.stringify(await a11yCoverage(), null, 2));
  process.exit(0);
}

/** `npm run state-coverage -- --app <id>`: inspect the state graph written by a discovery pass. */
async function stateCoverageCli(): Promise<void> {
  const app = arg("app");
  if (!app || app.includes("/") || app.includes("\\") || app.includes("..")) {
    console.error("Usage: state-coverage --app <discover-id> [--md]");
    process.exit(2);
  }
  const [{ ROOT }, { loadStateCoverage, buildStateCoverage, coerceDiscoveryReport, renderStateCoverageMarkdown }] = await Promise.all([
    import("./config/load.ts"),
    import("./statecoverage/graph.ts"),
  ]);
  const dir = path.join(ROOT, "eval", "discover", app);
  let graph = await loadStateCoverage(dir);
  if (!graph) {
    try {
      const raw = JSON.parse(await readFile(path.join(dir, "pages.json"), "utf8")) as Record<string, unknown>;
      graph = buildStateCoverage({ report: coerceDiscoveryReport(raw) });
    } catch (error) {
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2));
      process.exit(1);
    }
  }
  console.log(flag("md") ? renderStateCoverageMarkdown(graph) : JSON.stringify(graph, null, 2));
  process.exit(0);
}

async function safetyCli(): Promise<void> {
  const [{ loadSafetyConfig, loadDenyRules }, { mergeDenyRules }, { loadModelFacts }] = await Promise.all([
    import("./config/load.ts"),
    import("./safety/actions.ts"),
    import("./runtime/model.ts"),
  ]);
  const merged = mergeDenyRules(await loadSafetyConfig(), await loadDenyRules());
  const rules = merged.actions.rules.map((rule) => ({
    id: rule.id,
    level: rule.level,
    absolute: rule.absolute,
    allow: merged.actions.allow_rules.includes(rule.id),
    match: rule.match,
    reason: rule.reason,
  }));
  // A money ceiling priced at zero is not a ceiling. Say it here instead of letting an operator
  // believe `max_cost_usd` protects them: with `cost_usd_per_mtok` both zero, every run costs 0
  // and that check can never fire.
  let costNote = "模型价格未配置，无法估算成本";
  try {
    const { config } = await loadModelFacts();
    const price = config.cost_usd_per_mtok;
    costNote = price.input === 0 && price.output === 0
      ? "模型价格配的是 0：max_cost_usd 永远不会触发，实际刹车是 max_tokens / max_steps / max_minutes"
      : `按配置价格：$${price.input}/Mtok input、$${price.output}/Mtok output，max_cost_usd 由它折算`;
  } catch (error) {
    costNote = `模型档案读取失败（${error instanceof Error ? error.message : String(error)}），无法判断 max_cost_usd 是否生效`;
  }
  console.log(JSON.stringify({
    actions: {
      default_level: merged.actions.default_level,
      destructive: merged.actions.destructive,
      allow_rules: merged.actions.allow_rules,
      rules,
    },
    injection: merged.injection,
    pii: merged.pii,
    cost: merged.cost,
    cost_note: costNote,
    note: "destructive=confirm 在无人值守运行里等同拦截；--allow-irreversible 只放行非 absolute 规则",
  }, null, 2));
  process.exit(0);
}

async function main(): Promise<void> {  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env: model facts stay unconfirmed and the hard gate fails visibly.
  }
  // No argument, `help` or `--help` must show the command list. Before this, an empty
  // invocation silently defaulted to `probe` and then hung on the gateway for minutes, which
  // is the worst possible first impression: no output, no error, no clue what to do next.
  const rawCommand = process.argv[2];
  if (!rawCommand || rawCommand === "help" || rawCommand === "--help" || rawCommand === "-h") {
    const { printUsage } = await import("./cli/usage.ts");
    printUsage(rawCommand ? "out" : "err");
    // No command is a usage error (2); explicitly asking for help is not (0).
    process.exit(rawCommand ? 0 : 2);
  }
  if (flag("help") || flag("h")) {
    const { printUsage } = await import("./cli/usage.ts");
    printUsage("out");
    process.exit(0);
  }
  const command = rawCommand;
  // The model profile is a process-wide choice: every loadModelFacts() call, including the one
  // inside a spawned run, reads this env var. Wire it before any command touches the config.
  const profileArg = arg("model-profile");
  if (profileArg && !profileArg.startsWith("--")) process.env.PI_EVAL_MODEL_PROFILE = profileArg;
  // A visible window is a process-wide mode: the agent, the extension and the auth capture all
  // read it. `--headed` is the only switch; nothing opens a window by accident.
  if (flag("headed")) process.env.PI_EVAL_HEADED = "1";
  if (command === "doctor") {
    const { probeGateway, preflightText } = await import("./ci/gateway-preflight.ts");
    const seconds = arg("timeout") ? Number(arg("timeout")) : undefined;
    const result = await probeGateway({
      ...(seconds && seconds > 0 ? { timeoutMs: seconds * 1000 } : {}),
      ...(arg("path") ? { path: arg("path")! } : {}),
    });
    console.log(flag("json") ? JSON.stringify(result, null, 2) : preflightText(result));
    // 3 separates "environment is not ready" from 2 "you typed it wrong" in CI wrappers.
    // Do not call process.exit() here: on Windows + Node 24 it aborts inside libuv
    // (`!(handle->flags & UV_HANDLE_CLOSING)`) while fetch's keep-alive socket is closing,
    // turning a successful doctor into exit code 0xC0000409. Setting exitCode lets the loop drain.
    process.exitCode = result.ok ? 0 : 3;
    return;
  }
  if (command === "auth") return authCli();
  if (command === "session-check") return sessionCheck();
  if (command === "model" && process.argv[3] === "compare") {
    const [{ loadRunIndex }, { compareModels, modelComparisonMarkdown }] = await Promise.all([
      import("./admin/model/run.ts"),
      import("./admin/aggregate/models.ts"),
    ]);
    const { runs } = await loadRunIndex(true);
    const result = compareModels(runs, {
      minRuns: arg("min-runs") ? Number(arg("min-runs")) : undefined,
      baseline: arg("baseline"),
    });
    console.log(flag("md") ? modelComparisonMarkdown(result) : JSON.stringify(result, null, 2));
    process.exit(0);
  }
  if (command === "model") return modelCli();
  if (command === "safety") return safetyCli();
  if (command === "api") return apiCli();
  if (command === "visual") return visualCli();
  if (command === "a11y") return a11yCli();
  if (command === "state-coverage") return stateCoverageCli();
  if (command === "reqs") return reqsCli();
  // `metrics` answers two questions: suite-wide rates by default, persona metrics when a batch
  // directory is named. The documented `metrics --dir ... --out ...` must not fall through to
  // the suite report and silently drop its flags.
  if (command === "metrics" && arg("dir")) return personaMetricsCli();
  if (command === "metrics") return metricsCli();
  if (command === "triage") return triageCli();
  if (command === "prune") return pruneCli();
  if (command === "suites") return suitesCli();
  if (command === "differential") return differentialCli();
  if (command === "judge-calibrate") return judgeCalibrateCli();
  if (command === "rejudge") return rejudgeCli();
  if (command === "experiment") return experimentCli();
  if (command === "matrix") {
    const { runMatrix } = await import("./matrix/runner.ts");
    const appId = arg("app");
    const scenarioId = arg("scenario");
    if (!appId || !scenarioId) {
      console.error("Usage: matrix --app <web-app> --scenario <id> [--persona <id>] [--repeat <n>] [--seed <n>] [--out <dir>]");
      process.exit(2);
    }
    const summary = await runMatrix({
      appId,
      scenarioId,
      personaId: arg("persona"),
      repeat: arg("repeat") ? Number(arg("repeat")) : 1,
      seed: seedOverride(),
      maxMinutes: arg("max-minutes") ? Number(arg("max-minutes")) : undefined,
      outDir: arg("out"),
    });
    console.log(JSON.stringify({
      matrix_id: summary.matrix_id,
      cells: summary.cells.map((cell) => ({
        cell: `${cell.browser}@${cell.viewport}`,
        n: cell.runs,
        valid: cell.valid_runs,
        achieved: cell.achieved,
        achieved_rate: cell.achieved_rate,
        environment_errors: cell.environment_errors,
      })),
      achieved_rate_spread: summary.achieved_rate_spread,
      divergent_cells: summary.divergent_cells,
      summary_file: summary.summary_file,
      report_file: summary.report_file,
    }, null, 2));
    process.exit(0);
  }
  if (command === "fulltest") {
    // Full-suite is a scenario in the library, but its execution is the autonomous
    // scan -> plan -> execute -> coverage-tree pipeline rather than a single run.
    const { loadScenario } = await import("./config/load.ts");
    const scenarioId = arg("scenario", "full-suite")!;
    const scenario = await loadScenario(scenarioId);
    const target = await resolveTarget({
      appId: arg("app"),
      url: arg("url"),
      executable: arg("exe"),
      windowTitle: arg("window"),
      processName: arg("process"),
      username: arg("username"),
      password: arg("password"),
    });
    const result = await runDiscovery({
      target,
      plan: true,
      run: true,
      seed: seedOverride() ?? scenario.seed,
      persona: arg("persona") ?? scenario.persona_refs[0],
      maxSurfaces: arg("max-surfaces") ? Number(arg("max-surfaces")) : undefined,
      budgetMs: arg("budget-ms") ? Number(arg("budget-ms")) : undefined,
      taskWidth: arg("task-width") ? Number(arg("task-width")) : undefined,
      maxTasks: arg("max-tasks") ? Number(arg("max-tasks")) : undefined,
      maxBacktracks: arg("max-backtracks") ? Number(arg("max-backtracks")) : undefined,
      goal: scenario.goal,
      retestNodeId: arg("retest-node"),
      stateCoverage: !flag("no-state-coverage"),
    });
    console.log(JSON.stringify({ scenario: scenario.id, ...result }, null, 2));
    process.exit(0);
  }
  if (command === "run") {
    // Previously this fell back to `desktop-order-create` when --scenario was absent. On a slow
    // or dead gateway that meant a first-time user waited minutes for a scenario they never
    // asked for. Requiring the id costs one extra flag and removes the whole failure mode.
    const scenarioArg = arg("scenario");
    if (!scenarioArg) {
      const { readdir } = await import("node:fs/promises");
      let available: string[] = [];
      try {
        available = (await readdir(path.join(process.cwd(), "eval", "scenarios")))
          .filter((name) => name.endsWith(".yaml"))
          .map((name) => name.replace(/\.yaml$/, ""))
          .sort();
      } catch {
        // A missing scenario dir is a different problem; the flag error still stands.
      }
      console.error("run 需要 --scenario <id>（不会替你挑默认场景，避免跑到你没要求的用例）");
      if (available.length > 0) {
        console.error(`\n可用的顶层场景（${available.length} 条）：`);
        for (const id of available.slice(0, 14)) console.error(`  ${id}`);
        if (available.length > 14) console.error(`  …其余见 npm run eval -- admin → 场景库`);
      }
      console.error("\n示例：npm run eval -- run --scenario desktop-order-create --repeat 1");
      process.exit(2);
    }
    // Interactive runs should read like a progress log, not 600 lines of JSON. Piped runs keep
    // stdout pure JSON so `... | jq` still works; `--json` forces JSON even on a terminal.
    // Progress goes to stdout only in the interactive path: PowerShell 5 paints native stderr
    // as red NativeCommandError records, which looks like a failure on every single line.
    const jsonOnly = flag("json");
    const human = process.stdout.isTTY === true && !jsonOnly;
    const say = (message: string): void => {
      if (human) console.log(message);
      else console.error(message);
    };
    // One tiny request instead of five 180s retries: a dead gateway must be a 3-second answer,
    // not a ten-minute silence that ends in a batch of harness errors nobody can attribute.
    if (!flag("skip-preflight") && process.env.PI_EVAL_SKIP_PREFLIGHT !== "1") {
      const { probeGateway, preflightText } = await import("./ci/gateway-preflight.ts");
      // A slow-but-working gateway (20s+ per completion) would otherwise be rejected by the
      // 15s doctor default even though .env already allows the full request to take 180s.
      const configured = Number(process.env.PI_EVAL_PREFLIGHT_TIMEOUT_MS ?? process.env.PI_EVAL_GATEWAY_TIMEOUT_MS);
      // The request timeout covers a full completion; a one-token ping should never inherit all of
      // it, or an unhealthy gateway blocks startup for three minutes before the run even begins.
      const timeoutMs = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 60_000) : undefined;
      say("· 网关预检…");
      let preflight = await probeGateway({ ...(timeoutMs ? { timeoutMs } : {}) });
      // undici rejects a TCP connect after its own 10s default; AbortSignal.timeout cannot extend
      // that. A gateway whose DNS occasionally lands on a dead edge IP fails one probe and works
      // on the next, so retry once before stopping.
      if (!preflight.ok && timeoutMs && (preflight.problem === "unreachable" || preflight.problem === "timeout")) {
        say("  · 预检失败，2 秒后重试…");
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        preflight = await probeGateway({ timeoutMs });
      }
      if (!preflight.ok) {
        console.error(preflightText(preflight));
        console.error("\n已在开跑前停止：网关不通时继续跑，只会产出一批无法归因的 harness 错误。");
        console.error("确认要跳过就加 --skip-preflight（或设 PI_EVAL_SKIP_PREFLIGHT=1）。");
        process.exit(3);
      }
      say("✓ 网关预检通过");
    } else {
      say("· 已跳过网关预检（--skip-preflight）");
    }
    const pacing = (arg("pacing", "human") ?? "human") as PacingName;
    // A single run cannot separate "the product is broken" from "the agent wandered".
    // Three runs is the cheapest batch that can still produce a flaky verdict; pass
    // --repeat 1 for an exploratory / debugging run where the batch cost is not worth it.
    const repeat = arg("repeat") ? Number(arg("repeat")) : DEFAULT_REPEAT;
    if (!Number.isInteger(repeat) || repeat < 1) {
      console.error("--repeat requires a positive integer (1 disables repeat batches)");
      process.exit(2);
    }
    say(`▶ 场景 ${scenarioArg} · repeat ${repeat}`);
    const runOptions = {
      appId: arg("app"),
      scenarioId: scenarioArg,
      personaId: arg("persona"),
      pacing,
      seed: seedOverride(),
      maxMinutes: arg("max-minutes") ? Number(arg("max-minutes")) : undefined,
      maxSteps: arg("max-steps") ? Number(arg("max-steps")) : undefined,
      outDir: arg("out"),
      judgeConsistency: judgeConsistencyArg(),
      allowIrreversible: flag("allow-irreversible"),
      onProgress: (message: string) => say(`  · ${message}`),
    };
    if (repeat > 1) {
      const batch = await runExploreRepeated({ ...runOptions, repeat });
      const batchJson = JSON.stringify({
        batch_id: batch.batch_id,
        scenario: batch.scenario_id,
        repeat: batch.repeat,
        flake_class: batch.flake_class,
        counts: {
          pass: batch.pass_count,
          fail: batch.fail_count,
          unknown: batch.unknown_count,
        },
        pass_rate: batch.pass_rate,
        token_usage: batch.token_usage,
        runs: batch.runs.map((run) => ({
          run_id: run.run_id,
          outcome: run.outcome,
          product_verdict: run.product_verdict,
          agent_claim: run.agent_claim,
          harness_status: run.harness_status,
          flake_class: run.flake_class,
          duration_ms: run.duration_ms,
          env_ms: run.env_ms,
          agent_ms: run.agent_ms,
          tokens: run.token_usage.total.total_tokens,
          cost_usd: run.token_usage.total.cost_usd,
          run_file: run.run_file,
        })),
        summary_file: batch.summary_file,
      }, null, 2);
      const batchLines = [
        "",
        `批跑完成  ${batch.scenario_id} · repeat ${batch.repeat} · flake=${batch.flake_class}`,
        `  pass ${batch.pass_count} / fail ${batch.fail_count} / unknown ${batch.unknown_count} · 通过率 ${(batch.pass_rate * 100).toFixed(1)}%`,
        ...batch.runs.map((run) =>
          `  ${run.run_id}  ${run.outcome}/${run.product_verdict}/${run.harness_status}  ${(run.duration_ms / 1000).toFixed(1)}s  ${run.run_file}`),
      ];
      if (human) {
        console.log(batchLines.join("\n"));
      } else {
        console.log(batchJson);
        if (!jsonOnly) console.error(batchLines.join("\n"));
      }
      process.exit(batch.flake_class === "stable_pass" ? 0 : 1);
    }
    const result = await runExplore(runOptions);
    if (human) {
      console.log(formatRunSummary(result));
    } else {
      console.log(JSON.stringify({ ...result, agent_final_text: undefined }, null, 2));
      if (!jsonOnly) console.error(formatRunSummary(result));
    }
    process.exit(result.outcome === "achieved" ? 0 : 1);
  }
  if (command === "admin") {
    const { startAdminServer } = await import("./admin/server.ts");
    const { url } = await startAdminServer({ port: arg("port") ? Number(arg("port")) : undefined });
    console.log(`Eval Console: ${url}`);
    // Keep the process alive until the user stops it; the server itself has no exit condition.
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
    process.exit(0);
  }
  if (command === "ablation" || command === "ab") {
    if (arg("experiment")) {
      console.error("ablation 不接受 --experiment：A/B 实验用 npm run experiment -- --experiment <name>；工具层消融用 --scenario <id> [--arms a,b]。");
      process.exit(2);
    }
    const arms = arg("arms")
      ? (arg("arms")!.split(",").map((value) => value.trim()).filter(Boolean) as PacingName[])
      : undefined;
    const summary = await runAblation({
      appId: arg("app", "demo-desktop")!,
      scenarioId: arg("scenario", "desktop-order-create")!,
      personaId: arg("persona"),
      arms,
      n: arg("n") ? Number(arg("n")) : 5,
      seed: seedOverride(),
      outDir: arg("out"),
    });
    console.log(JSON.stringify({ decision: summary.decision, arms: summary.arms }, null, 2));
    process.exit(0);
  }
  if (command === "gen-cases") {
    const goal = arg("goal");
    if (!goal) {
      console.error('Usage: gen-cases --app <id> --goal "<功能目标>" [--n 4] [--out dir]');
      process.exit(2);
    }
    const result = await generateCases({
      appId: arg("app", "demo-desktop")!,
      goal,
      count: arg("n") ? Number(arg("n")) : undefined,
      outDir: arg("out"),
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  if (command === "discover" && process.argv[3] === "report") {
    const appId = arg("app", "rag-web")!;
    const runsDir = path.resolve(process.cwd(), arg("runs", `eval/discover/${appId}/runs`)!);
    const outFile = path.resolve(process.cwd(), arg("out", `eval/discover/${appId}/report.md`)!);
    const treeArg = arg("tree");
    // Coverage needs the surface list; a missing pages.json degrades to task-only reporting.
    const pagesFile = path.resolve(process.cwd(), arg("pages", path.join(path.dirname(outFile), "pages.json"))!);
    const scan = await readFile(pagesFile, "utf8")
      .then((raw) => JSON.parse(raw) as DiscoveryReport)
      .catch(() => undefined);
    const result = await writeDiscoverReport({
      runsDir,
      outFile,
      treeFile: treeArg ? path.resolve(process.cwd(), treeArg) : undefined,
      appId,
      scan,
    });
    console.log(JSON.stringify({
      total: result.total,
      achieved: result.achieved,
      functional: result.functional,
      navigation: result.navigation,
      report: result.report_file,
      tree: result.tree_file,
      red_nodes: result.red_nodes,
    }, null, 2));
    process.exit(0);
  }
  if (command === "discover") {
    const input: TargetInput = {
      appId: arg("app"),
      url: arg("url"),
      id: arg("id"),
      executable: arg("exe"),
      windowTitle: arg("window"),
      processName: arg("process"),
      username: arg("username"),
      password: arg("password"),
    };
    const target = await resolveTarget(input);
    const result = await runDiscovery({
      target,
      outDir: arg("out") ? path.resolve(process.cwd(), arg("out")!) : undefined,
      plan: !flag("scan-only"),
      run: flag("run"),
      seed: seedOverride(),
      persona: arg("persona"),
      maxSurfaces: arg("max-surfaces") ? Number(arg("max-surfaces")) : undefined,
      budgetMs: arg("budget-ms") ? Number(arg("budget-ms")) : undefined,
      changeTimeoutMs: arg("wait-ms") ? Number(arg("wait-ms")) : undefined,
      taskWidth: arg("task-width") ? Number(arg("task-width")) : undefined,
      maxTasks: arg("max-tasks") ? Number(arg("max-tasks")) : undefined,
      maxBacktracks: arg("max-backtracks") ? Number(arg("max-backtracks")) : undefined,
      fromFile: arg("from"),
      limit: arg("limit") ? Number(arg("limit")) : undefined,
      stateCoverage: !flag("no-state-coverage"),
    });
    console.log(JSON.stringify({
      app: result.app,
      platform: result.platform,
      surfaces: result.surfaces,
      skipped: result.skipped,
      coverage: result.coverage,
      state_coverage: result.state_coverage,
      state_graph: result.state_graph,
      tasks: result.tasks.map((task) => ({ surface: task.surface_label, kind: task.kind, goal: task.goal })),
      scenarios: result.scenarios,
      runs: result.runs,
      achieved: result.achieved,
      functional: result.functional,
      navigation: result.navigation,
      report: result.report,
      tree: result.tree,
    }, null, 2));
    // Last line stays visible in the admin job dock even when the JSON above is truncated.
    console.log(`[discover] ${result.app} · ${result.surfaces} 个界面 · 功能 ${result.functional.achieved}/${result.functional.total} · 导航冒烟 ${result.navigation.achieved}/${result.navigation.total} · ${result.report}`);
    process.exit(0);
  }
  if (command === "report") {
    const dirs = (arg("dirs", "eval/ab/debounce-v1,eval/ab/debounce-semantic-v1") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const out = arg("out", "eval/ab/debounce-v1/dev-report.md")!;
    const scenarios = arg("scenarios")?.split(",").map((value) => value.trim()).filter(Boolean);
    const markdown = await writeBatchReport({ dirs, outFile: out, scenarios, requirePacing: flag("require-pacing") });
    console.log(markdown);
    process.exit(0);
  }
  if (command === "verify") {
    const findingsFile = arg("findings", "eval/ab/debounce-v1/findings.json")!;
    const findingId = arg("finding");
    if (!findingId) throw new Error("--finding <F-xxxxxxx> is required");
    const result = await verifyFinding({
      findingsFile,
      findingId,
      n: arg("n") ? Number(arg("n")) : 3,
      pacing: arg("pacing") as PacingName | undefined,
      seed: seedOverride(),
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.verdict === "confirmed" ? 0 : 1);
  }
  if (command === "finding") {
    const action = arg("action", "fix")!;
    const file = arg("findings")!;
    if (!file) {
      console.error("Usage: finding fix --findings <file> [--stable-id <id> | --finding <finding_id>]");
      process.exit(2);
    }
    if (action !== "fix") {
      console.error(`Unknown finding action: ${action}`);
      process.exit(2);
    }
    const selector = { stable_id: arg("stable-id"), finding_id: arg("finding") };
    if (!selector.stable_id && !selector.finding_id) {
      console.error("Pass --stable-id or --finding");
      process.exit(2);
    }
    const findings = await loadFindings(file);
    const updated = markFindingFixed(findings, selector);
    const scenarioId = arg("scenario") ?? findings[0]?.scenario_id ?? "unknown";
    await saveFindings(file, scenarioId, updated);
    const target = updated.find((f) => (selector.stable_id && f.stable_id === selector.stable_id)
      || (selector.finding_id && f.finding_id === selector.finding_id));
    console.log(JSON.stringify({ action: "fix", file, finding_id: target?.finding_id, stable_id: target?.stable_id, status: target?.status }, null, 2));
    process.exit(0);
  }
  if (command === "scenario-from-finding") {
    // The last hop of the defect loop: a fixed bug must leave a test behind, otherwise the
    // next refactor reintroduces it with nothing to fail.
    const file = arg("findings");
    if (!file) {
      console.error("Usage: scenario-from-finding --findings <findings.json> (--stable-id <id> | --finding <F-xxx>) [--id <scenario>] [--out <dir>] [--force] [--dry-run]");
      process.exit(2);
    }
    const wantStable = arg("stable-id");
    const wantFinding = arg("finding");
    if (!wantStable && !wantFinding) {
      console.error("Pass --stable-id or --finding");
      process.exit(2);
    }
    const findings = await loadFindings(file);
    const finding = findings.find(
      (item) => (wantStable && item.stable_id === wantStable) || (wantFinding && item.finding_id === wantFinding),
    );
    if (!finding) {
      console.error(`Finding not found in ${file}: ${wantStable ?? wantFinding}`);
      process.exit(3);
    }
    // The source scenario is the only place the original assertions live: a run.json keeps the
    // results, not the definitions, and a detail string cannot be replayed as an expect block.
    const source = await loadScenario(finding.scenario_id);
    const draft = draftRegressionScenario({ finding, source, id: arg("id") });
    const yaml = regressionScenarioYaml(draft);
    if (flag("dry-run")) {
      process.stdout.write(yaml);
      process.exit(0);
    }
    const outDir = arg("out") ?? path.join(process.cwd(), "eval", "scenarios", "regress");
    const outFile = path.join(outDir, `${draft.scenario.id}.yaml`);
    let written: Awaited<ReturnType<typeof writeRegressionScenario>>;
    try {
      written = await writeRegressionScenario(outFile, yaml, { force: flag("force") });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(4);
    }
    // A scenario nobody scheduled is a file, not a test: put it in the regression suite so
    // `npm run suites` can go red when it stops running. `--no-suite` is for throwaway drafts.
    let suite: EnsureSuiteResult | null = null;
    if (!flag("no-suite")) {
      const [{ ensureSuiteScenario }, { SUITES_FILE }] = await Promise.all([
        import("./suites/edit.ts"),
        import("./config/load.ts"),
      ]);
      try {
        suite = await ensureSuiteScenario(SUITES_FILE, draft.scenario.id, {
          ...(arg("suite") ? { suiteId: arg("suite")! } : {}),
        });
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(5);
      }
    }
    console.log(JSON.stringify({
      scenario_id: draft.scenario.id,
      file: path.relative(process.cwd(), written.file).replace(/\\/g, "/"),
      overwritten: written.overwritten,
      source_finding: finding.stable_id,
      source_scenario: source.id,
      oracle: draft.scenario.oracle,
      expects: draft.scenario.expect.length,
      steps: draft.scenario.steps.length,
      api: draft.scenario.api.length,
      notes: draft.notes,
      suite: suite
        ? {
            id: suite.suite_id,
            file: path.relative(process.cwd(), suite.file).replace(/\\/g, "/"),
            created: suite.created_suite,
            added: suite.added,
            scenarios: suite.scenarios,
          }
        : "skipped (--no-suite)",
      next: `npm run eval -- run --scenario ${draft.scenario.id} --repeat 3`,
    }, null, 2));
    process.exit(0);
  }
  if (command === "tree") {
    const appArg = arg("app");
    if (appArg || flag("all")) {
      const { buildServiceTree, listServices } = await import("./tree/service.ts");
      if (flag("all")) {
        const services = await listServices();
        const results = [];
        // --out is ignored here: one file per service is the point of a service tree.
        for (const service of services) results.push(await buildServiceTree(service.app));
        console.log(JSON.stringify({ services: results.length, results }, null, 2));
      } else {
        console.log(JSON.stringify(await buildServiceTree(appArg!), null, 2));
      }
      process.exit(0);
    }
    const dir = arg("dir", "eval/ab/debounce-v1")!;
    const out = arg("out", "eval/trees/test-tree.html")!;
    const trees = await buildTrees(dir, arg("scenario"));
    const merged = mergeTrees(trees);
    const findingsFile = arg("findings", `${dir.replace(/[\\/]$/, "")}/findings.json`)!;
    const findings = upsertFindings(await loadFindings(findingsFile), deriveFindings(merged));
    await saveFindings(findingsFile, merged.scenario_id, findings);
    attachFindings(merged, findings);
    const orientation = arg("orientation") === "vertical" ? ("vertical" as const) : undefined;
    const rendered = await renderMergedHtml(merged, out, findings, { orientation });
    console.log(
      JSON.stringify(
        {
          runs: trees.length,
          nodes: merged.nodes.length,
          red_nodes: rendered.redNodes,
          findings: findings.map((finding) => `${finding.finding_id}:${finding.status}`),
          out,
          findings_file: findingsFile,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  if (command === "services") {
    const { listServices } = await import("./tree/service.ts");
    const services = await listServices();
    console.log(JSON.stringify({ services }, null, 2));
    process.exit(0);
  }
  if (command === "feedback") {
    const { writeFeedbackPool } = await import("./feedback/pool.ts");
    const result = await writeFeedbackPool({
      outDir: arg("out") ? path.resolve(process.cwd(), arg("out")!) : undefined,
    });
    console.log(JSON.stringify({
      records: result.stats.records,
      groups: result.stats.groups,
      stats: result.stats,
      pool: path.relative(process.cwd(), result.out).replace(/\\/g, "/"),
      markdown: path.relative(process.cwd(), result.markdown).replace(/\\/g, "/"),
    }, null, 2));
    process.exit(0);
  }
  if (command === "baseline") {
    const action = arg("action", process.argv[3] ?? "list")!;
    const root = process.cwd();
    if (action === "save") {
      const runDir = arg("run-dir")!;
      if (!runDir) {
        console.error("Usage: baseline save --run-dir <dir> [--key <harness_version>]");
        process.exit(2);
      }
      const run = JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8")) as {
        run_id: string;
        outcome: string;
        scenario?: { id?: string };
        persona?: { id?: string };
        harness_version?: string;
        model_fingerprint?: string;
      };
      const key = arg("key", run.harness_version);
      if (!key) {
        console.error("Cannot determine baseline key: run.json has no harness_version; pass --key");
        process.exit(2);
      }
      const trees = await buildTrees(path.dirname(runDir), run.scenario?.id);
      const merged = mergeTrees(trees);
      let findingStates: Record<string, string> = {};
      try {
        const file = JSON.parse(await readFile(path.join(runDir, "findings.json"), "utf8")) as {
          findings?: Array<{ finding_id: string; status: string }>;
        };
        findingStates = Object.fromEntries((file.findings ?? []).map((f) => [f.finding_id, f.status]));
      } catch {
        findingStates = {};
      }
      const record = await saveBaseline(root, {
        key,
        scenario_id: run.scenario?.id ?? merged.scenario_id,
        persona_id: run.persona?.id ?? merged.persona_id,
        run_id: run.run_id,
        outcome: run.outcome,
        model_fingerprint: run.model_fingerprint,
        merged,
        finding_states: findingStates,
      });
      console.log(JSON.stringify({ action: "save", record }, null, 2));
      process.exit(0);
    }
    const key = arg("key");
    const records = action === "latest"
      ? [await latestPassing(root, key!)].filter(Boolean)
      : await listBaselines(root, key);
    console.log(JSON.stringify({ action, key: key ?? null, count: records.length, records }, null, 2));
    process.exit(action === "latest" && records.length === 0 ? 1 : 0);
  }
  if (command === "regress") {
    const runDir = arg("run-dir")!;
    if (!runDir) {
      console.error("Usage: regress --run-dir <dir> [--key <harness_version>] [--baseline-dir <dir>] [--action-seq-from <dir>]");
      process.exit(2);
    }
    const current = await readRunForRegress(runDir);
    const key = arg("key", current.run.harness_version)!;
    const baseline = await latestPassing(process.cwd(), key, {
      scenario_id: current.run.scenario?.id,
      persona_id: current.run.persona?.id,
    });
    if (!baseline) {
      console.error(`No passing baseline for key=${key}${current.run.scenario?.id ? ` / ${current.run.scenario.id}` : ""}. Save one first: npm run eval -- baseline save --run-dir <dir>`);
      process.exit(3);
    }
    let baseActions: string[] | undefined;
    if (arg("action-seq-from")) {
      baseActions = (await readRunForRegress(arg("action-seq-from")!)).action_sequence;
    }
    const comparison = compareRegress({
      baseline,
      current: {
        outcome: current.run.outcome,
        finding_states: current.finding_states,
        action_sequence: current.action_sequence,
      },
      baseline_action_sequence: baseActions,
    });
    console.log(JSON.stringify({
      key,
      baseline_run: baseline.run_id,
      current_run: current.run.run_id,
      ...comparison,
    }, null, 2));
    process.exit(comparison.consistent ? 0 : 1);
  }
  if (command === "junit") {
    // `--run-dir` is the flag every other CI command uses; accepting it here avoids the
    // "I scoped it to one run" that silently produced a report over the whole store.
    const roots = (arg("run-dir") ?? arg("dirs") ?? arg("dir") ?? "eval/runs")!
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const out = arg("out", "eval/reports/junit.xml")!;
    const cases = await collectJunitCases(roots);
    if (cases.length === 0) {
      console.error(`No run.json found under: ${roots.join(", ")}`);
      process.exit(2);
    }
    const xml = buildJunitXml(cases, { name: arg("name", "pi-eval") });
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, xml, "utf8");
    console.log(JSON.stringify({ out, dirs: roots, ...countJunit(cases) }, null, 2));
    // A report is data, not a gate: the exit code stays 0 unless --require-pass is set.
    process.exit(flag("require-pass") && countJunit(cases).failures > 0 ? 1 : 0);
  }
  if (command === "canary") {
    if (flag("list")) {
      const { loadCanarySpecs } = await import("./ci/canary.ts");
      const specs = await loadCanarySpecs(arg("file") ? path.resolve(arg("file")!) : undefined);
      console.log(JSON.stringify(specs.map((spec) => ({
        id: spec.id,
        defect: spec.defect,
        scenario: spec.scenario,
        app: spec.app,
        control_app: spec.control_app ?? null,
        repeat: spec.repeat,
        enabled: spec.enabled,
      })), null, 2));
      process.exit(0);
    }
    const ids = (arg("id") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    const report = await runCanaries({
      ids: ids.length ? ids : undefined,
      outDir: arg("out"),
      dryRun: flag("dry-run"),
      reportOnly: flag("report-only"),
      file: arg("file") ? path.resolve(arg("file")!) : undefined,
    });
    console.log(JSON.stringify({
      passed: report.passed,
      totals: report.totals,
      canaries: report.canaries.map((item) => ({
        id: item.id,
        verdict: item.verdict,
        detected: `${item.detected}/${item.runs}`,
        control: item.control ? `${item.control.passed}/${item.control.runs}` : null,
        reason: item.reason,
      })),
      report: "eval/canary/report.md",
    }, null, 2));
    process.exit(report.passed ? 0 : 1);
  }
  if (command === "flaky") {
    const days = Number(arg("days", "14")) || 14;
    const outDir = arg("out", "eval")!;
    const [{ loadRunIndex, toFlakeInput }, { buildFlakeReport, readOwners, writeFlakeReport }, quarantine] = await Promise.all([
      import("./admin/data.ts"),
      import("./flake/pool.ts"),
      import("./flake/quarantine.ts"),
    ]);
    const { runs } = await loadRunIndex(true);
    if (!runs.length) {
      console.error("No run.json found under eval/");
      process.exit(2);
    }
    // Manual quarantines: the automatic rule cannot know that someone just fixed it.
    const quarantineFile = arg("quarantine-file") ?? quarantine.QUARANTINE_FILE;
    let overrides = await quarantine.loadQuarantineOverrides(quarantineFile);
    const releaseTarget = arg("release");
    const holdTarget = arg("hold");
    const unreleaseTarget = arg("unrelease");
    const target = releaseTarget ?? holdTarget ?? unreleaseTarget;
    if (target) {
      if (unreleaseTarget) {
        overrides = quarantine.removeOverride(overrides, unreleaseTarget);
      } else {
        const reason = arg("reason");
        if (!reason) {
          console.error(JSON.stringify({
            error: "覆盖隔离必须写明理由（--reason）",
            hint: "例如 npm run flaky -- --release desktop-order-debounce --reason \"已修 debounce，观察 7 天\"",
          }, null, 2));
          process.exit(1);
        }
        // A typo would create an override that matches nothing and quietly protects no one.
        const seen = new Set(runs.map((run) => run.scenario_id));
        if (!seen.has(target) && !flag("force")) {
          console.error(JSON.stringify({
            error: `窗口内没有这个场景的运行记录：${target}`,
            hint: "先跑 npm run flaky 看场景名；确实要为未跑过的场景预置时加 --force",
            known: [...seen].sort().slice(0, 10),
          }, null, 2));
          process.exit(1);
        }
        const releaseDays = Number(arg("release-days", "7"));
        const until = releaseDays > 0
          ? new Date(Date.now() + releaseDays * 86_400_000).toISOString().slice(0, 10)
          : undefined;
        overrides = quarantine.upsertOverride(overrides, quarantine.QuarantineOverrideSchema.parse({
          scenario: target,
          action: releaseTarget ? "release" : "hold",
          reason,
          claimed_at: new Date().toISOString(),
          ...(until ? { until } : {}),
        }));
      }
      await quarantine.saveQuarantineOverrides(quarantineFile, overrides);
    }
    const owners = await readOwners(path.join(outDir, "flaky.json"));
    // `--owner a=me,b=you` records the assignment the quarantine list has to carry.
    for (const part of (arg("owner") ?? "").split(",")) {
      const [id, ...rest] = part.split("=");
      if (id && rest.length) owners[id.trim()] = rest.join("=").trim();
    }
    const report = buildFlakeReport(runs.map(toFlakeInput), { windowDays: days, owners, quarantineOverrides: overrides });
    const files = await writeFlakeReport(report, { dir: outDir, owners });
    console.log(JSON.stringify({
      window_days: report.window_days,
      totals: report.totals,
      unstable: report.unstable.slice(0, 5).map((row) => ({
        scenario: row.scenario_id,
        flaky_batches: row.flaky_batches,
        flake_rate: Number(row.flake_rate.toFixed(3)),
        quarantined: row.quarantined,
        owner: row.owner || null,
      })),
      quarantined: report.quarantined.map((row) => row.scenario_id),
      quarantine_overrides: report.quarantine_overrides.map((verdict) => ({
        scenario: verdict.scenario,
        action: verdict.action,
        state: verdict.state,
        flaky_after_claim: verdict.flaky_after_claim,
        quarantined: verdict.quarantined,
        until: verdict.until,
      })),
      slowest: report.slowest.slice(0, 5).map((row) => ({
        scenario: row.scenario_id,
        runs: row.duration_stats.n,
        min_ms: row.duration_stats.min_ms,
        p50_ms: row.duration_stats.p50_ms,
        p95_ms: row.duration_stats.p95_ms,
        max_ms: row.duration_stats.max_ms,
        spread: row.duration_stats.spread,
      })),
      files: {
        json: path.relative(process.cwd(), files.json).replace(/\\/g, "/"),
        markdown: path.relative(process.cwd(), files.markdown).replace(/\\/g, "/"),
      },
    }, null, 2));
    // A report is data by default; --strict turns a quarantine list into a red build.
    process.exit(flag("strict") && report.quarantined.length > 0 ? 1 : 0);
  }
  if (command === "smoke") {
    const { loadSmokeSpecs, runSmoke } = await import("./ci/smoke.ts");
    const file = arg("file") ? path.resolve(arg("file")!) : undefined;
    if (flag("list")) {
      const specs = await loadSmokeSpecs(file);
      console.log(JSON.stringify(specs.map((spec) => ({
        id: spec.id,
        scenario: spec.scenario,
        app: spec.app,
        pacing: spec.pacing,
        enabled: spec.enabled,
      })), null, 2));
      process.exit(0);
    }
    const ids = (arg("id") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    const report = await runSmoke({
      ids: ids.length ? ids : undefined,
      outDir: arg("out"),
      file,
      dryRun: flag("dry-run"),
    });
    console.log(JSON.stringify({
      passed: report.passed,
      totals: {
        total: report.total,
        passed: report.passed_count,
        failed: report.failed_count,
        skipped: report.skipped_count,
      },
      cases: report.cases.map((item) => ({
        id: item.id,
        outcome: item.outcome,
        passed: item.passed,
        reason: item.reason,
      })),
      report: "eval/gate-smoke/report.md",
    }, null, 2));
    // A dry-run is a suite config check, not evidence; it never fails the command.
    process.exit(flag("dry-run") || report.passed ? 0 : 1);
  }
  if (command === "pipeline") {
    const ids = (arg("id") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    const smokeIds = (arg("smoke-id") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    const junitDirs = (arg("junit-dirs") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    const report = await runPipeline({
      canaryIds: ids.length ? ids : undefined,
      reuseCanary: flag("reuse-canary"),
      skipCanary: flag("skip-canary"),
      smokeIds: smokeIds.length ? smokeIds : undefined,
      smokeFile: arg("smoke-file"),
      smokeOut: arg("smoke-out"),
      skipSmoke: flag("skip-smoke"),
      canaryDir: arg("canary-dir"),
      junitDirs: junitDirs.length ? junitDirs : undefined,
      junitOut: arg("junit-out"),
      runDir: arg("run-dir"),
      key: arg("key"),
      fingerprint: arg("fingerprint"),
      maxCanaryAgeHours: arg("max-canary-age-hours") ? Number(arg("max-canary-age-hours")) : undefined,
      allowStale: flag("allow-stale"),
      outDir: arg("out"),
    });
    const label = { passed: "PASS", failed: "FAIL", skipped: "SKIP" } as const;
    for (const item of report.stages) {
      console.log(`${label[item.status]}  ${item.name.padEnd(7)} ${(item.duration_ms / 1000).toFixed(1).padStart(6)}s  ${item.detail}`);
    }
    const outFile = path.join(arg("out") ?? path.join(process.cwd(), "eval", "reports"), "pipeline.json");
    console.log(`\n${report.passed ? "PASS" : "FAIL"}  ${path.relative(process.cwd(), outFile).replace(/\\/g, "/")}`);
    process.exit(report.passed ? 0 : 1);
  }
  if (command === "preflight") {
    const result = await checkSessionPreflight();
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (command === "gate") {
    const runDir = arg("run-dir");
    const key = arg("key");
    if ((runDir && !key) || (!runDir && key)) {
      console.error("--run-dir and --key must be passed together");
      process.exit(2);
    }
    const skipCanary = flag("no-canary");
    if (!runDir && skipCanary) {
      console.error("Nothing to gate: pass --run-dir/--key or drop --no-canary");
      process.exit(2);
    }
    const maxAgeHours = flag("allow-stale") ? 0 : Number(arg("max-canary-age-hours", "24"));

    const { checkCanaryGate } = await import("./ci/gate.ts");
    const { readCanaryReport, harnessFingerprintOf, currentHarnessFingerprint } = await import("./ci/canary.ts");
    const reportFile = arg("canary-report") ? path.resolve(arg("canary-report")!) : undefined;
    // Per-scenario harness_version cannot be compared across canaries, so bind on the
    // shared build identity: explicit --fingerprint, else the judged run, else the current
    // config. The last fallback is what keeps a plain release gate honest after a model switch.
    let fingerprint = arg("fingerprint");
    if (!fingerprint && runDir) {
      try {
        const raw = JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8")) as Record<string, unknown>;
        fingerprint = harnessFingerprintOf(raw) ?? undefined;
      } catch {
        // Missing run.json: fall through to the current build.
      }
    }
    if (!fingerprint && !skipCanary) {
      try {
        fingerprint = await currentHarnessFingerprint();
      } catch (error) {
        console.error(`无法确定当前构建指纹（网关/模型配置不可读）：${error instanceof Error ? error.message : String(error)}`);
        process.exit(2);
      }
    }
    const canary = skipCanary
      ? null
      : checkCanaryGate({
          report: await readCanaryReport(reportFile),
          expected_harness_fingerprint: fingerprint,
          max_age_hours: maxAgeHours,
        });

    let red: Record<string, unknown> | null = null;
    let redPassed = true;
    if (runDir && key) {
      const current = await readRunForRegress(runDir);
      const baseline = await latestPassing(process.cwd(), key, {
        scenario_id: current.run.scenario?.id,
        persona_id: current.run.persona?.id,
      });
      if (!baseline) {
        console.error(`No passing baseline for key=${key}`);
        process.exit(3);
      }
      const trees = await buildTrees(path.dirname(runDir), current.run.scenario?.id);
      const merged = mergeTrees(trees);
      const currentRedIds = merged.nodes.filter((n) => n.status === "fail").map((n) => n.id).sort();
      const currentStableIds = Object.keys(current.finding_states);
      const result = checkRedGate({
        baseline_red_ids: baseline.red_node_ids,
        current_red_ids: currentRedIds,
        baseline_stable_ids: Object.keys(baseline.finding_states),
        current_stable_ids: currentStableIds,
      });
      redPassed = result.passed;
      red = {
        baseline_run: baseline.run_id,
        current_run: current.run.run_id,
        baseline_red: baseline.red_node_ids.length,
        current_red: currentRedIds.length,
        ...result,
      };
    }

    const passed = redPassed && (canary?.passed ?? true);
    console.log(JSON.stringify({
      key: key ?? null,
      passed,
      red,
      canary: canary
        ? {
            passed: canary.passed,
            present: canary.present,
            totals: canary.totals,
            age_hours: canary.age_hours,
            harness_fingerprints: canary.harness_fingerprints,
            blocking: canary.blocking,
            reasons: canary.reasons,
          }
        : { skipped: true, reason: "--no-canary" },
    }, null, 2));
    process.exit(passed ? 0 : 1);
  }
  if (command === "repro") {
    const runDir = arg("run-dir")!;
    if (!runDir) {
      console.error("Usage: repro --run-dir <dir> [--out <dir>] [--max-minutes <n>] [--pacing <name>] [--seed <n>]");
      process.exit(2);
    }
    const { run } = await readRunForRegress(runDir);
    const appId = arg("app") ?? (JSON.parse(await readFile(path.join(runDir, "run.json"), "utf8")) as { app?: string }).app;
    const scenarioId = run.scenario?.id;
    if (!scenarioId) {
      console.error("run.json has no scenario.id; cannot repro");
      process.exit(2);
    }
    const reproSeed = seedForRepro({
      originalRunSeed: run.run_seed,
      legacyDataSeed: run.data?.seed,
      legacyPacingSeed: run.pacing?.seed,
      seedOverride: seedOverride(),
    });
    const result = await runExplore({
      appId,
      scenarioId,
      personaId: run.persona?.id,
      pacing: (arg("pacing") ?? "human") as PacingName,
      seed: reproSeed.value,
      // A legacy seed is explicit, but it was inferred from the old run rather than passed as --seed.
      seedSource: reproSeed.source === "legacy_data" || reproSeed.source === "legacy_pacing"
        ? "legacy"
        : undefined,
      // Old run.json files have no run_index; their effective index was 0.
      runIndex: run.run_index ?? 0,
      maxMinutes: arg("max-minutes") ? Number(arg("max-minutes")) : undefined,
      outDir: arg("out"),
    });
    console.log(JSON.stringify({
      repro_of: run.run_id,
      original_outcome: run.outcome,
      repro_outcome: result.outcome,
      match: run.outcome === result.outcome,
      run_id: result.run_id,
      run_seed: result.run_seed,
      seed_source: result.seed_source,
      repro_seed_source: reproSeed.source,
      run_index: result.run_index,
    }, null, 2));
    process.exit(run.outcome === result.outcome ? 0 : 1);
  }
  if (command === "analyze") {
    const { analyzePool } = await import("./worker/analyze-pool.ts");
    const { buildOverview } = await import("./admin/aggregate/overview.ts");
    const { getRunStore } = await import("./store/run-store.ts");
    const store = getRunStore();
    const only = arg("runs")?.split(",").map((value) => value.trim()).filter(Boolean);
    const files = only ?? await store.listRunFiles();
    const workers = Number(arg("workers", "2")) || 2;
    const { runs, shards } = await analyzePool(files, { workers });
    // Zero extras: this command analyzes run records only, not the scenario/target ecosystem.
    // The same buildOverview the console uses keeps every derived number in lockstep.
    const overview = buildOverview(runs, {
      experiments: 0, discoveries: 0, scenarios: 0, feedback: 0, apps: [], targets: 0,
    });
    const result = {
      workers,
      shards,
      files: files.length,
      runs: overview.runs,
      achieved: overview.achieved,
      pass_rate: overview.pass_rate,
      failing_count: overview.failing_count,
      harness_blocked: overview.harness_blocked,
      avg_duration_ms: overview.avg_duration_ms,
      states: overview.states,
    };
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  if (command === "dist-analyze") {
    // Local distributed-mechanism drill: competing worker processes + lease takeover.
    // --transport http = in-process broker; --transport redis = real Redis backend.
    // Not multi-machine deployment; see artifacts/distributed-plan/DESIGN.md.
    const { LeaseBroker } = await import("./queue/broker-server.ts");
    const { createQueueClient, parseTransport } = await import("./queue/factory.ts");
    const { getRunStore } = await import("./store/run-store.ts");
    const root = process.cwd();
    const tsx = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
    const entry = path.join(root, "src", "worker", "lease-worker.ts");

    const workers = Math.max(1, Math.min(Number(arg("workers", "3")) || 3, 8));
    const taskCount = Math.max(1, Math.min(Number(arg("tasks", "6")) || 6, 64));
    const leaseMs = Number(arg("lease-ms", "900")) || 900;
    const heartbeatMs = Number(arg("heartbeat-ms", "150")) || 150;
    const workMs = Number(arg("work-ms", "300")) || 0;
    const timeoutMs = Number(arg("timeout", "60000")) || 60000;
    const transport = parseTransport(arg("transport"));
    const redisUrl = arg("redis-url", "redis://127.0.0.1:6379")!;
    // Unique namespace per drill so concurrent runs and the user's own keys never collide.
    const prefix = arg("prefix", `eval:dist:${Date.now().toString(36)}`)!;

    const events: Array<Record<string, unknown>> = [];
    let broker: InstanceType<typeof LeaseBroker> | null = null;
    let queueUrl = redisUrl;
    if (transport === "http") {
      broker = new LeaseBroker<{ files: string[] }, { parsed: number; files: number; achieved: number }>({
        leaseMs, onEvent: (event, detail) => {
          events.push({ event, source: "broker", ...(detail as Record<string, unknown>) });
        },
      });
      queueUrl = `http://127.0.0.1:${await broker.listen(0)}`;
    }
    const client = createQueueClient<{ files: string[] }, { parsed: number; files: number; achieved: number }>(
      transport, queueUrl, { prefix, leaseMs },
    );
    if (transport === "redis") {
      // RedisQueueClient owns its connection; flush only when we generated the namespace.
      const redisClient = client as import("./queue/redis-queue.ts").RedisQueueClient<
        { files: string[] }, { parsed: number; files: number; achieved: number }
      >;
      await redisClient.flush();
    }

    const files = await getRunStore().listRunFiles();
    const shards: string[][] = Array.from({ length: taskCount }, () => []);
    files.forEach((file, index) => shards[index % taskCount]!.push(file));
    const tasks = shards.map((part, index) => ({ id: `task-${index + 1}`, payload: { files: part } }));
    const crashOn = arg("crash-on", "task-1") ?? "task-1";
    await client.enqueue(tasks);

    const children: Array<{ pid?: number; kill: () => void }> = [];
    const startWorker = (workerId: string, crash: boolean) => {
      const childArgs = [tsx, entry,
        "--transport", transport,
        transport === "redis" ? "--redis-url" : "--broker", queueUrl,
        "--prefix", prefix,
        "--worker-id", workerId,
        "--lease-ms", String(leaseMs),
        "--heartbeat-ms", String(heartbeatMs),
        "--work-ms", String(workMs),
        "--max-ticks", "30",
        "--empty-limit", "8",
        "--empty-wait-ms", String(Math.max(120, Math.min(leaseMs, 400))),
      ];
      if (crash) childArgs.push("--crash-on", crashOn);
      const child = spawn(process.execPath, childArgs, {
        cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      children.push({ pid: child.pid, kill: () => child.kill() });
      child.stdout?.on("data", (chunk: Buffer) => {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          try { events.push({ ...JSON.parse(line), source: workerId }); } catch { /* partial line */ }
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        events.push({ event: "stderr", source: workerId, text: String(chunk).trim().slice(0, 300) });
      });
    };
    // Stage the crasher first so it is guaranteed to take the crash task; a peer starting
    // at the same time could complete it cleanly and hide the takeover.
    const crasher = crashOn !== "none";
    if (crasher) startWorker("worker-1", true);
    if (crasher) {
      const waitUntil = Date.now() + Math.min(timeoutMs, 20_000);
      while (Date.now() < waitUntil && !events.some((event) => event.event === "crash")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    for (let i = crasher ? 1 : 0; i < workers; i += 1) startWorker(`worker-${i + 1}`, false);

    const deadline = Date.now() + timeoutMs;
    let stats = await client.stats();
    while (Date.now() < deadline && (stats.pending > 0 || stats.running > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      stats = await client.stats();
    }
    const views = await client.view();
    const results = await client.results();

    // A stale worker that wakes up after takeover must not overwrite the winner's result.
    const crash = events.find((event) => event.event === "crash");
    let staleWrite: { accepted: boolean; reason: string } | null = null;
    if (crash?.lease && results.some((result) => result.taskId === crash.taskId)) {
      staleWrite = await client.complete(crash.lease as never, "revived-worker", { parsed: -1, files: 0, achieved: -1 });
    }

    // Refresh so the rejected stale write and all heartbeats are reflected in the final stats.
    stats = await client.stats();
    for (const child of children) child.kill();
    if (broker) await broker.close();
    await client.close();

    const crashView = views.find((view) => view.id === crash?.taskId);
    const verification = {
      allDone: stats.done === stats.total && stats.pending === 0 && stats.running === 0,
      crashReclaimed: Boolean(crash) && (crashView?.attempts ?? 0) >= 2,
      staleWriteRejected: staleWrite === null ? null : !staleWrite.accepted,
      noDuplicateResults: results.length === new Set(results.map((result) => result.taskId)).size,
    };
    console.log(JSON.stringify({
      transport, prefix, workers, tasks: tasks.length, files: files.length, crashOn,
      leaseMs, heartbeatMs, workMs,
      stats, verification, views, results,
      events: events.filter((event) => event.event !== "stderr"),
      stderrs: events.filter((event) => event.event === "stderr"),
    }, null, 2));
    process.exit(verification.allDone && verification.crashReclaimed && verification.noDuplicateResults ? 0 : 1);
  }
  if (command === "probe-ui") {
    const steps = arg("steps");
    if (!steps) {
      console.error('Usage: probe-ui --steps "click:txt_phone|type:15720494939|read" [--scenario id] [--app id]');
      process.exit(2);
    }
    const result = await runUiProbe({
      appId: arg("app"),
      scenarioId: arg("scenario"),
      steps,
      outDir: arg("out"),
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
  if (command === "probe") {
    const appId = arg("app", "demo-desktop")!;
    const desktop = (arg("desktop", "human") ?? "human") as "human" | "sandbox" | "remote-vm";
    const report = await runProbe({
      appId,
      desktop,
      skipE2e: flag("skip-e2e"),
      out: arg("out", "probe-report.json")!,
    });
    console.log(JSON.stringify(report.summary, null, 2));
    // The computer-use driver keeps a child process alive; the report is already on disk.
    process.exit(report.passed ? 0 : 1);
  }
  // A mistyped command gets the full list, not one line with no way forward.
  const { printUnknownCommand } = await import("./cli/usage.ts");
  printUnknownCommand(command);
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
