import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import {
  CANARY_DIR,
  CANARY_REPORT_FILE,
  currentHarnessFingerprint,
  harnessFingerprintOf,
  readCanaryReport,
  runCanaries,
  type CanaryReport,
  type RunCanariesOptions,
} from "./canary.ts";
import { buildJunitXml, collectJunitCases, countJunit, type JunitCounts } from "./junit.ts";
import { checkCanaryGate, checkRedGate, type CanaryGateResult, type RedGateResult } from "./gate.ts";
import { runSmoke, SMOKE_DIR, SMOKE_REPORT_FILE, type RunSmokeOptions, type SmokeReport } from "./smoke.ts";
import { latestPassing } from "../baseline/baseline.ts";
import { readRunForRegress } from "../regress/read-run.ts";
import { buildTrees, mergeTrees } from "../tree/tree.ts";

/**
 * One command a CI job can call (testing-gaps P0-3 + P0-5).
 *
 * Stage order matters: canary first, because a suite that can no longer catch known
 * defects must block before anyone reads its green results. JUnit comes second so the
 * CI UI has artifacts even when the gate fails. The gate is last and decides the exit code.
 *
 * `--reuse-canary` replays the canary verdicts from runs already on disk, which is what
 * a post-merge job wants: re-judge the evidence without paying for the agent runs again.
 */

export type StageName = "canary" | "smoke" | "junit" | "gate";
export type StageStatus = "passed" | "failed" | "skipped";

export interface PipelineStage {
  name: StageName;
  status: StageStatus;
  detail: string;
  duration_ms: number;
  artifacts: string[];
}

export interface PipelineReport {
  generated_at: string;
  passed: boolean;
  stages: PipelineStage[];
  canary: {
    verdicts: Record<string, string>;
    totals: CanaryReport["totals"];
    harness_versions: string[];
    harness_fingerprints: string[];
  } | null;
  smoke: {
    total: number;
    passed_count: number;
    failed_count: number;
    cases: Array<{ id: string; passed: boolean; reason: string }>;
  } | null;
  junit: { file: string; counts: JunitCounts } | null;
  gate: { red: RedGateResult | null; canary: CanaryGateResult | null } | null;
}

export interface PipelineOptions {
  /** Restrict the canary stage to these ids. */
  canaryIds?: string[];
  /** Judge canaries from `eval/canary/runs` instead of running them. */
  reuseCanary?: boolean;
  skipCanary?: boolean;
  /** Restrict the smoke stage to these ids. */
  smokeIds?: string[];
  smokeFile?: string;
  smokeOut?: string;
  skipSmoke?: boolean;
  /** Where canary runs live; defaults to eval/canary/runs. */
  canaryDir?: string;
  /** Extra run roots to include in the JUnit report. */
  junitDirs?: string[];
  /** Defaults to eval/reports/junit.xml. */
  junitOut?: string;
  /** Optional red-node gate: a finished run to compare against the saved baseline. */
  runDir?: string;
  key?: string;
  /** Global build identity to bind canary evidence to; derived from runDir, else the current config. */
  fingerprint?: string;
  maxCanaryAgeHours?: number;
  allowStale?: boolean;
  /** Defaults to eval/reports. */
  outDir?: string;
}

export interface PipelineDeps {
  canary: (options: RunCanariesOptions) => Promise<CanaryReport>;
  smoke: (options: RunSmokeOptions) => Promise<SmokeReport>;
  junit: (roots: string[], out: string) => Promise<{ counts: JunitCounts; file: string }>;
  redGate: (runDir: string, key: string) => Promise<{ result: RedGateResult } | { reason: string }>;
  canaryGate: typeof checkCanaryGate;
  readCanaryReport: typeof readCanaryReport;
  /** Build identity of the current workspace, used when no run is under judgement. */
  currentFingerprint: (options?: { profile?: string }) => Promise<string>;
}

async function writeJunit(roots: string[], out: string): Promise<{ counts: JunitCounts; file: string }> {
  const cases = await collectJunitCases(roots);
  const xml = buildJunitXml(cases, { name: "pi-eval" });
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, xml, "utf8");
  return { counts: countJunit(cases), file: out };
}

async function redGate(runDir: string, key: string): Promise<{ result: RedGateResult } | { reason: string }> {
  const baseline = await latestPassing(ROOT, key);
  if (!baseline) return { reason: `没有 key=${key} 的通过基线，先跑 baseline save` };
  const current = await readRunForRegress(runDir);
  const merged = mergeTrees(await buildTrees(path.dirname(runDir), current.run.scenario?.id));
  return {
    result: checkRedGate({
      baseline_red_ids: baseline.red_node_ids,
      current_red_ids: merged.nodes.filter((node) => node.status === "fail").map((node) => node.id).sort(),
      baseline_stable_ids: Object.keys(baseline.finding_states),
      current_stable_ids: Object.keys(current.finding_states),
      // A gate that reports "3 new red nodes" and nothing else makes the reader open three
      // files to find out which ones. The merged tree already knows their labels.
      labels: Object.fromEntries(merged.nodes.map((node) => [node.id, node.label])),
    }),
  };
}

const defaultDeps: PipelineDeps = {
  canary: runCanaries,
  smoke: runSmoke,
  junit: writeJunit,
  redGate,
  canaryGate: checkCanaryGate,
  readCanaryReport,
  currentFingerprint: currentHarnessFingerprint,
};

export async function runPipeline(
  options: PipelineOptions = {},
  deps: Partial<PipelineDeps> = {},
): Promise<PipelineReport> {
  const resolved: PipelineDeps = { ...defaultDeps, ...deps };
  const outDir = options.outDir ?? path.join(ROOT, "eval", "reports");
  const canaryDir = options.canaryDir ?? path.join(CANARY_DIR, "runs");
  const junitOut = options.junitOut ?? path.join(outDir, "junit.xml");
  const stages: PipelineStage[] = [];
  // Held in an object so the closure assignment stays visible to the report builder.
  const canaryState: { report: CanaryReport | null } = { report: null };
  const smokeState: { report: SmokeReport | null } = { report: null };
  let junitReport: PipelineReport["junit"] = null;
  let redResult: RedGateResult | null = null;
  let canaryGate: CanaryGateResult | null = null;

  const stage = async (name: StageName, run: () => Promise<Omit<PipelineStage, "name" | "duration_ms">>) => {
    const started = performance.now();
    const outcome = await run();
    stages.push({ name, ...outcome, duration_ms: Math.round(performance.now() - started) });
  };

  // 1. canary — can the suite still catch known defects?
  if (options.skipCanary) {
    stages.push({ name: "canary", status: "skipped", detail: "--skip-canary", duration_ms: 0, artifacts: [] });
  } else {
    await stage("canary", async () => {
      try {
        canaryState.report = await resolved.canary({
          ids: options.canaryIds,
          outDir: canaryDir,
          reportOnly: options.reuseCanary === true,
        });
      } catch (error) {
        return {
          status: "failed",
          detail: `canary 未跑完：${error instanceof Error ? error.message : String(error)}`,
          artifacts: [],
        };
      }
      const report = canaryState.report;
      const failed = report.canaries.filter((item) => item.verdict !== "detected" && item.verdict !== "skipped");
      return {
        status: report.passed ? "passed" : "failed",
        detail: report.passed
          ? `${report.totals.detected}/${report.totals.total} 检出${options.reuseCanary ? "（复用已有运行）" : ""}`
          : `${failed.length} 个 canary 未检出：${failed.map((item) => `${item.id}(${item.verdict})`).join(", ")}`,
        artifacts: [CANARY_REPORT_FILE, path.join(CANARY_DIR, "report.md")],
      };
    });
  }

  // 2. smoke — the healthy build must still complete the core flows. Like canary, a failed
  // stage does not stop evidence collection; the gate below decides the exit code.
  if (options.skipSmoke) {
    stages.push({ name: "smoke", status: "skipped", detail: "--skip-smoke", duration_ms: 0, artifacts: [] });
  } else {
    await stage("smoke", async () => {
      try {
        smokeState.report = await resolved.smoke({
          ids: options.smokeIds,
          file: options.smokeFile,
          outDir: options.smokeOut,
        });
      } catch (error) {
        return {
          status: "failed",
          detail: `冒烟未跑完：${error instanceof Error ? error.message : String(error)}`,
          artifacts: [],
        };
      }
      const report = smokeState.report;
      return {
        status: report.passed ? "passed" : "failed",
        detail: report.passed
          ? `${report.passed_count}/${report.total} 冒烟通过`
          : `${report.failed_count} 条冒烟未通过：${report.cases.filter((item) => !item.passed && item.outcome !== "skipped").map((item) => `${item.id}(${item.outcome})`).join(", ")}`,
        artifacts: [SMOKE_REPORT_FILE, path.join(SMOKE_DIR, "report.md")],
      };
    });
  }

  // 3. junit — artifacts for the CI UI, independent of the verdict.
  const junitRoots = [
    ...(!options.skipCanary ? [canaryDir] : []),
    ...(smokeState.report ? [smokeState.report.out_dir] : []),
    ...(options.junitDirs ?? []),
    ...(options.runDir ? [options.runDir] : []),
  ];
  if (junitRoots.length === 0) {
    stages.push({ name: "junit", status: "skipped", detail: "没有可收集的运行目录", duration_ms: 0, artifacts: [] });
  } else {
    await stage("junit", async () => {
      try {
        const { counts, file } = await resolved.junit(junitRoots, junitOut);
        junitReport = { file, counts };
        return {
          status: counts.tests > 0 ? "passed" : "failed",
          detail: `${counts.tests} tests / ${counts.failures} failures / ${counts.errors} errors / ${counts.skipped} skipped`,
          artifacts: [file],
        };
      } catch (error) {
        return {
          status: "failed",
          detail: `JUnit 生成失败：${error instanceof Error ? error.message : String(error)}`,
          artifacts: [],
        };
      }
    });
  }

  // Canary evidence must come from the same build as the one being released. With a run under
  // judgement that build is the run's; without one — the plain release gate — it is the current
  // config. Skipping the binding there let a model switch silently keep old canary evidence green.
  let expectedFingerprint = options.fingerprint;
  if (!expectedFingerprint && options.runDir) {
    try {
      const raw = JSON.parse(await readFile(path.join(options.runDir, "run.json"), "utf8")) as Record<string, unknown>;
      expectedFingerprint = harnessFingerprintOf(raw) ?? undefined;
    } catch {
      // No run.json: fall through to the current build below.
    }
  }
  let fingerprintError: string | null = null;
  if (!expectedFingerprint && !options.skipCanary) {
    try {
      expectedFingerprint = await resolved.currentFingerprint();
    } catch (error) {
      fingerprintError = `无法确定当前构建指纹（网关/模型配置不可读）：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  // 4. gate — the only stage that can turn green results red.
  await stage("gate", async () => {
    const reasons: string[] = [];
    if (fingerprintError) reasons.push(fingerprintError);
    if (!options.skipCanary) {
      const report = canaryState.report ?? (await resolved.readCanaryReport(CANARY_REPORT_FILE));
      canaryGate = resolved.canaryGate({
        report,
        expected_harness_fingerprint: expectedFingerprint,
        max_age_hours: options.allowStale ? 0 : (options.maxCanaryAgeHours ?? 24),
      });
      reasons.push(...canaryGate.reasons);
    }
    if (!options.skipSmoke) {
      const report = smokeState.report;
      if (!report) {
        reasons.push("冒烟阶段没有产出报告：不能当作通过");
      } else if (!report.passed) {
        const failed = report.cases.filter((item) => !item.passed && item.outcome !== "skipped");
        reasons.push(`${failed.length} 条冒烟未通过：${failed.map((item) => `${item.id}(${item.outcome})`).join(", ")}`);
      }
    }
    if (options.runDir && options.key) {
      const outcome = await resolved.redGate(options.runDir, options.key);
      if ("reason" in outcome) {
        reasons.push(outcome.reason);
      } else {
        redResult = outcome.result;
        if (!outcome.result.passed) {
          const named = (outcome.result.added_labels ?? []).slice(0, 3);
          reasons.push(
            `${outcome.result.added.length} 个新的红节点（回归）${named.length ? `：${named.join(" / ")}` : ""}`,
          );
        }
      }
    }
    if (options.skipCanary && options.skipSmoke && !(options.runDir && options.key)) {
      // Nothing ran: a green exit code here would be a lie.
      return {
        status: "failed",
        detail: "canary、冒烟与红节点门禁都被跳过：没有任何检查被执行（只想要 JUnit 就用 `npm run junit`）",
        artifacts: [],
      };
    }
    return {
      status: reasons.length === 0 ? "passed" : "failed",
      detail: reasons.length === 0 ? "canary、冒烟与红节点均在门槛内" : reasons.join("；"),
      artifacts: [],
    };
  });

  const report: PipelineReport = {
    generated_at: new Date().toISOString(),
    passed: stages.every((item) => item.status !== "failed"),
    stages,
    canary: canaryState.report
      ? {
          verdicts: Object.fromEntries(canaryState.report.canaries.map((item) => [item.id, item.verdict])),
          totals: canaryState.report.totals,
          harness_versions: canaryState.report.harness_versions,
          harness_fingerprints: canaryState.report.harness_fingerprints,
        }
      : null,
    smoke: smokeState.report
      ? {
          total: smokeState.report.total,
          passed_count: smokeState.report.passed_count,
          failed_count: smokeState.report.failed_count,
          cases: smokeState.report.cases.map((item) => ({ id: item.id, passed: item.passed, reason: item.reason })),
        }
      : null,
    junit: junitReport,
    gate: canaryGate || redResult ? { red: redResult, canary: canaryGate } : null,
  };

  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "pipeline.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(path.join(outDir, "pipeline.md"), pipelineMarkdown(report), "utf8");
  return report;
}

const STATUS_LABEL: Record<StageStatus, string> = {
  passed: "✅ 通过",
  failed: "❌ 失败",
  skipped: "— 跳过",
};

export function pipelineMarkdown(report: PipelineReport): string {
  const rows = report.stages.map(
    (item) => `| ${item.name} | ${STATUS_LABEL[item.status]} | ${(item.duration_ms / 1000).toFixed(1)}s | ${item.detail} |`,
  );
  const canaryRows = report.canary
    ? Object.entries(report.canary.verdicts).map(([id, verdict]) => `- ${id}: \`${verdict}\``)
    : [];
  const smokeRows = report.smoke?.cases.map(
    (item) => `- ${item.id}: ${item.passed ? "通过" : "失败"}（${item.reason}）`,
  ) ?? [];
  return [
    "# Pipeline 报告",
    "",
    `> 生成时间：${report.generated_at}`,
    `> 结论：**${report.passed ? "通过" : "未通过"}**`,
    ...(report.canary?.harness_fingerprints.length
      ? [`> harness fingerprint：${report.canary.harness_fingerprints.map((fp) => fp.slice(0, 12)).join(", ")}`]
      : []),
    "",
    "| 阶段 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|",
    ...rows,
    "",
    ...(canaryRows.length ? ["## Canary", "", ...canaryRows, ""] : []),
    ...(smokeRows.length ? ["## 冒烟", "", ...smokeRows, ""] : []),
    ...(report.junit
      ? [`## JUnit`, "", `\`${path.relative(ROOT, report.junit.file).replace(/\\/g, "/")}\`：${report.junit.counts.tests} tests / ${report.junit.counts.failures} failures`, ""]
      : []),
    ...(report.gate?.canary?.reasons.length
      ? ["## 门禁说明", "", ...report.gate.canary.reasons.map((reason) => `- ${reason}`), ""]
      : []),
    ...(report.gate?.canary?.blocking.length
      ? ["### 未检出的 canary", "", ...report.gate.canary.blocking.map((item) => `- ${item.id}（${item.verdict}）：${item.reason}`), ""]
      : []),
  ].join("\n");
}
