import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import YAML from "yaml";
import { ROOT } from "../config/load.ts";
import { runExplore } from "../run/explore.ts";
import type { PacingName } from "../motor/profile.ts";

/**
 * Release smoke suite (testing-gaps P0-5).
 *
 * Canaries prove the harness can still catch a known defect; smoke cases prove the healthy
 * build still completes the core flows. Both are needed before a release can be trusted, and
 * neither is allowed to turn a crash into a green stage: a thrown run is recorded as a failed
 * case with its error, never silently skipped.
 *
 * Suite cases are explicit (scenario + app) rather than tag-derived: a tag can be added to a
 * canary scenario by accident, and a release gate must not change meaning when someone edits
 * a tag. Add a case to `eval/gate-smoke/smoke.yaml` on purpose.
 */

export const SMOKE_DIR = path.join(ROOT, "eval", "gate-smoke");
export const SMOKE_FILE = path.join(SMOKE_DIR, "smoke.yaml");
export const SMOKE_REPORT_FILE = path.join(SMOKE_DIR, "report.json");

const SmokeSpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().default(""),
  scenario: z.string().min(1),
  /** The healthy build; smoke must never be pointed at a canary app. */
  app: z.string().min(1),
  pacing: z.enum(["human", "fast", "semantic"]).default("human"),
  max_minutes: z.number().positive().optional(),
  enabled: z.boolean().default(true),
});

const SmokeFileSchema = z.object({
  version: z.literal(1),
  cases: z.array(SmokeSpecSchema).min(1),
});

export type SmokeSpec = z.infer<typeof SmokeSpecSchema>;

export interface SmokeCaseResult {
  id: string;
  title: string;
  scenario: string;
  app: string;
  outcome: string;
  product_verdict: string;
  harness_status: string;
  /** Build identity of the run, for traceability next to the canary fingerprints. */
  harness_fingerprint: string | null;
  failed_expects: string[];
  duration_ms: number;
  /** Relative run directory, inherited by the JUnit stage. */
  dir: string;
  passed: boolean;
  reason: string;
  error?: string;
}

export interface SmokeReport {
  generated_at: string;
  out_dir: string;
  passed: boolean;
  total: number;
  passed_count: number;
  failed_count: number;
  skipped_count: number;
  cases: SmokeCaseResult[];
}

export interface RunSmokeOptions {
  ids?: string[];
  outDir?: string;
  /** Where report.json / report.md go; separate from the run dirs so tests stay isolated. */
  reportDir?: string;
  file?: string;
  /** Validate the suite and print the plan without spending a model call. */
  dryRun?: boolean;
}

export async function loadSmokeSpecs(file = SMOKE_FILE): Promise<SmokeSpec[]> {
  const parsed = SmokeFileSchema.parse(YAML.parse(await readFile(file, "utf8")));
  return parsed.cases;
}

/** Single place for the pass arithmetic so dry-run, live and report readers agree. */
export function assembleSmokeReport(outDir: string, cases: SmokeCaseResult[]): SmokeReport {
  const passed = cases.filter((item) => item.passed).length;
  const skipped = cases.filter((item) => item.outcome === "skipped").length;
  const failed = cases.filter((item) => !item.passed && item.outcome !== "skipped").length;
  return {
    generated_at: new Date().toISOString(),
    out_dir: outDir,
    // Disabled cases do not block; a suite that ran nothing is never evidence of health.
    passed: cases.length - skipped > 0 && failed === 0,
    total: cases.length,
    passed_count: passed,
    failed_count: failed,
    skipped_count: skipped,
    cases,
  };
}

function dirRef(dir: string): string {
  return path.relative(ROOT, dir).replace(/\\/g, "/");
}

async function runOne(spec: SmokeSpec, outDir: string): Promise<SmokeCaseResult> {
  const dir = path.join(outDir, spec.id);
  const base = {
    id: spec.id,
    title: spec.title,
    scenario: spec.scenario,
    app: spec.app,
    dir: dirRef(dir),
  };
  try {
    const result = await runExplore({
      scenarioId: spec.scenario,
      appId: spec.app,
      pacing: spec.pacing as PacingName,
      maxMinutes: spec.max_minutes,
      outDir: dir,
    });
    // API contract cases decide per case and carry no `expect`; name the failed cases instead
    // so a smoke failure says which endpoint broke.
    const failed = [
      ...(result.expect ?? []).filter((item) => !item.ok).map((item) => item.type),
      ...(result.api_cases ?? []).filter((item) => !item.ok).map((item) => `api:${item.id}`),
    ];
    const passed = result.outcome === "achieved";
    return {
      ...base,
      outcome: result.outcome,
      product_verdict: result.product_verdict,
      harness_status: result.harness_status,
      harness_fingerprint: result.harness_fingerprint ?? null,
      failed_expects: failed,
      duration_ms: result.duration_ms,
      passed,
      reason: passed ? "达成目标" : `终态 ${result.outcome}${failed.length ? `；失败断言 ${failed.join(", ")}` : ""}`,
    };
  } catch (error) {
    // A crashed run is a harness failure, never a skipped case or a pass.
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      outcome: "error",
      product_verdict: "unknown",
      harness_status: "error",
      harness_fingerprint: null,
      failed_expects: [],
      duration_ms: 0,
      passed: false,
      reason: `执行失败：${message}`,
      error: message,
    };
  }
}

export function smokeMarkdown(report: SmokeReport): string {
  const rows = report.cases.map(
    (item) => `| ${item.id} | ${item.passed ? "✅ 通过" : "❌ 失败"} | ${item.scenario} | ${item.app} | ${item.outcome} | ${item.reason} |`,
  );
  return [
    "# 发布冒烟",
    "",
    `> 生成时间：${report.generated_at}`,
    `> 结论：**${report.passed ? "通过" : "未通过"}**（${report.passed_count}/${report.total}）`,
    "",
    "| 用例 | 结果 | 场景 | 测试对象 | 终态 | 说明 |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    "判定口径：只有 `achieved` 算通过；执行抛错、断言失败、 harness 中止都算失败。",
    "",
  ].join("\n");
}

async function writeReport(report: SmokeReport, reportDir: string): Promise<void> {
  await mkdir(reportDir, { recursive: true });
  await writeFile(path.join(reportDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(path.join(reportDir, "report.md"), smokeMarkdown(report), "utf8");
}

/** Runs smoke cases sequentially: desktop flows share a window and a local API port. */
export async function runSmoke(options: RunSmokeOptions = {}): Promise<SmokeReport> {
  const specs = (await loadSmokeSpecs(options.file)).filter(
    (spec) => !options.ids?.length || options.ids.includes(spec.id),
  );
  if (specs.length === 0) throw new Error("no smoke case matched the requested ids");
  const outDir = options.outDir ?? path.join(SMOKE_DIR, "runs");
  const reportDir = options.reportDir ?? SMOKE_DIR;

  if (options.dryRun) {
    const cases: SmokeCaseResult[] = specs.map((spec) => ({
      id: spec.id,
      title: spec.title,
      scenario: spec.scenario,
      app: spec.app,
      outcome: "skipped",
      product_verdict: "unknown",
      harness_status: "completed",
      harness_fingerprint: null,
      failed_expects: [],
      duration_ms: 0,
      dir: dirRef(path.join(outDir, spec.id)),
      passed: false,
      reason: spec.enabled ? "dry-run：未执行" : "套件中已禁用",
    }));
    return assembleSmokeReport(outDir, cases);
  }

  const cases: SmokeCaseResult[] = [];
  for (const spec of specs) {
    if (!spec.enabled) {
      cases.push({
        id: spec.id,
        title: spec.title,
        scenario: spec.scenario,
        app: spec.app,
        outcome: "skipped",
        product_verdict: "unknown",
        harness_status: "completed",
        harness_fingerprint: null,
        failed_expects: [],
        duration_ms: 0,
        dir: dirRef(path.join(outDir, spec.id)),
        passed: false,
        reason: "套件中已禁用",
      });
      continue;
    }
    cases.push(await runOne(spec, outDir));
  }

  const report = assembleSmokeReport(outDir, cases);
  await writeReport(report, reportDir);
  return report;
}
