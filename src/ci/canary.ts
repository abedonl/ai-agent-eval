import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import YAML from "yaml";
import { ROOT } from "../config/load.ts";
import { runExplore } from "../run/explore.ts";
import { loadModelFacts } from "../runtime/model.ts";
import { sha256Hex } from "../util/hash.ts";
import type { PacingName } from "../motor/profile.ts";

/**
 * Canary suite (testing-gaps P0-3): prove the tests can still catch known defects.
 *
 * Every canary pairs a deliberately broken build with the same scenario on a healthy
 * build. "Detected" means the scenario failed on the bad build; if the healthy build
 * also fails, the canary is invalid and its detection number means nothing.
 *
 * A canary can additionally name the assertions that must fail (`fail_on`). That
 * prevents "the agent gave up / the harness hiccuped" from being counted as the suite
 * catching the defect.
 */

export const CANARY_DIR = path.join(ROOT, "eval", "canary");
export const CANARY_FILE = path.join(CANARY_DIR, "canaries.yaml");
export const CANARY_REPORT_FILE = path.join(CANARY_DIR, "report.json");

const CanarySpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().default(""),
  /** Stable name of the injected defect, e.g. input_debounce_drop. */
  defect: z.string().min(1),
  scenario: z.string().min(1),
  /** Known-bad build. */
  app: z.string().min(1),
  /** Same scenario on the healthy build; proves the scenario is not simply always red. */
  control_app: z.string().optional(),
  pacing: z.enum(["human", "fast", "semantic"]).default("human"),
  repeat: z.number().int().positive().default(1),
  /** How many of the repeats must fail. Defaults to all of them. */
  require_detection: z.number().int().nonnegative().optional(),
  /** At least one of these assertion types must be among the failed ones. */
  fail_on: z.array(z.string()).default([]),
  /** Diagnostic: the defect happened even though the suite passed. */
  signal: z
    .object({
      key: z.string().min(1),
      /** strictly greater than, e.g. dropped_total > 0 */
      gt: z.number().optional(),
      eq: z.number().optional(),
    })
    .optional(),
  timeout_minutes: z.number().positive().optional(),
  enabled: z.boolean().default(true),
  notes: z.string().optional(),
});

const CanaryFileSchema = z.object({
  version: z.literal(1),
  canaries: z.array(CanarySpecSchema).min(1),
});

export type CanarySpec = z.infer<typeof CanarySpecSchema>;

export interface CanaryRunRef {
  run_id: string;
  dir: string;
  product_verdict: "pass" | "fail" | "unknown";
  harness_status: "completed" | "abandoned" | "error";
  /** Per scenario+persona key; informational only, not comparable across canaries. */
  harness_version: string | null;
  /** Global model+prompt identity; the gate refuses canaries from another build. */
  harness_fingerprint: string | null;
  failed_types: string[];
  /** End-of-run numbers the spec's `signal` is checked against. */
  signals: Record<string, number | undefined>;
  duration_ms: number;
  error?: string;
}

export type CanaryVerdict = "detected" | "missed" | "invalid" | "inconclusive" | "skipped";

export interface CanaryResult {
  id: string;
  title: string;
  defect: string;
  scenario: string;
  app: string;
  control_app?: string;
  runs: number;
  detected: number;
  required: number;
  detection_rate: number;
  /** Runs where the defect signal was observed (regardless of verdict). */
  signal_hits: number;
  control: { runs: number; passed: number; ok: boolean } | null;
  verdict: CanaryVerdict;
  reason: string;
  evidence: string[];
}

export interface CanaryReport {
  generated_at: string;
  out_dir: string;
  /** Per scenario+persona keys; several by design, shown for traceability. */
  harness_versions: string[];
  /**
   * Global build identities (model + framework prompt). The gate needs exactly one,
   * matching the run under judgement; mixed values mean the suite is stitched together.
   */
  harness_fingerprints: string[];
  totals: { total: number; detected: number; missed: number; invalid: number; inconclusive: number; skipped: number };
  passed: boolean;
  canaries: CanaryResult[];
}

export async function loadCanarySpecs(file = CANARY_FILE): Promise<CanarySpec[]> {
  const parsed = CanaryFileSchema.parse(YAML.parse(await readFile(file, "utf8")));
  return parsed.canaries;
}

function signalHit(spec: CanarySpec, run: CanaryRunRef): boolean {
  if (!spec.signal) return false;
  const value = run.signals[spec.signal.key];
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (spec.signal.eq !== undefined) return value === spec.signal.eq;
  if (spec.signal.gt !== undefined) return value > spec.signal.gt;
  return false;
}

/**
 * Pure decision function so the semantics stay testable without spawning a run.
 */
export function evaluateCanary(
  spec: CanarySpec,
  badRuns: CanaryRunRef[],
  controlRuns: CanaryRunRef[] = [],
): CanaryResult {
  const required = spec.require_detection ?? spec.repeat;
  const base = {
    id: spec.id,
    title: spec.title,
    defect: spec.defect,
    scenario: spec.scenario,
    app: spec.app,
    control_app: spec.control_app,
    runs: badRuns.length,
    required,
    evidence: badRuns.map((run) => run.dir),
  };

  if (!spec.enabled) {
    return {
      ...base,
      detected: 0,
      detection_rate: 0,
      signal_hits: 0,
      control: null,
      verdict: "skipped",
      reason: "disabled in canaries.yaml",
    };
  }

  const harnessErrors = badRuns.filter((run) => run.harness_status === "error");
  const detected = badRuns.filter((run) => run.product_verdict === "fail"
    && (spec.fail_on.length === 0 || run.failed_types.some((type) => spec.fail_on.includes(type)))).length;
  const signalHits = badRuns.filter((run) => signalHit(spec, run)).length;
  const control = spec.control_app
    ? {
        runs: controlRuns.length,
        passed: controlRuns.filter((run) => run.product_verdict === "pass" && run.harness_status === "completed").length,
        ok: controlRuns.length > 0
          && controlRuns.every((run) => run.product_verdict === "pass" && run.harness_status === "completed"),
      }
    : null;

  const result = {
    ...base,
    detected,
    detection_rate: badRuns.length ? Number((detected / badRuns.length).toFixed(3)) : 0,
    signal_hits: signalHits,
    control,
  };

  if (harnessErrors.length > 0) {
    return {
      ...result,
      verdict: "invalid",
      reason: `${harnessErrors.length}/${badRuns.length} 次运行 harness 失败（${harnessErrors[0]?.error?.slice(0, 80) ?? "error"}），检出率不可信`,
    };
  }
  if (control && !control.ok) {
    return {
      ...result,
      verdict: "invalid",
      reason: `对照构建未通过（${control.passed}/${control.runs} 通过）：场景本身不稳定或过强，检出数字无意义`,
    };
  }
  if (detected >= required) {
    return {
      ...result,
      verdict: "detected",
      reason: spec.fail_on.length
        ? `坏构建被 ${spec.fail_on.join("/")} 断言抓到（${detected}/${badRuns.length}）`
        : `坏构建被场景抓到（${detected}/${badRuns.length}）`,
    };
  }
  // The required assertion failed, but the agent never converged: the run burned its
  // step/time budget (a read-path defect easily sends the agent into a retry loop).
  // Failures like this are real but not reproducible, so they must not be sold as detection.
  const failedButAbandoned = badRuns.filter((run) => run.harness_status === "abandoned"
    && run.failed_types.some((type) => spec.fail_on.includes(type)));
  if (failedButAbandoned.length > 0) {
    return {
      ...result,
      verdict: "inconclusive",
      reason: `断言已判失败，但 ${failedButAbandoned.length}/${badRuns.length} 次运行在步数/时间预算内中止：场景不收敛，检出不可复现`,
    };
  }
  if (signalHits > 0) {
    return {
      ...result,
      verdict: "missed",
      reason: `缺陷已发生（${spec.signal?.key} 命中 ${signalHits}/${badRuns.length} 次）但断言仍判通过：套件盲区`,
    };
  }
  return {
    ...result,
    verdict: "missed",
    reason: `缺陷既未被触发也未被检出（${detected}/${badRuns.length}）`,
  };
}

function reportMarkdown(report: CanaryReport): string {
  const label: Record<CanaryVerdict, string> = {
    detected: "✅ 检出",
    missed: "❌ 漏检",
    invalid: "⚠️ 无效",
    inconclusive: "⚠️ 未收敛",
    skipped: "— 跳过",
  };
  const rows = report.canaries.map((item) => {
    const control = item.control
      ? `${item.control.passed}/${item.control.runs}${item.control.ok ? "" : " ⚠️"}`
      : "—";
    return `| ${item.id} | ${item.title || item.defect} | ${label[item.verdict]} | ${item.detected}/${item.runs} | ${control} | ${item.reason} |`;
  });
  return [
    "# Canary 报告",
    "",
    `> 生成时间：${report.generated_at}`,
    `> 运行目录：\`${path.relative(ROOT, report.out_dir).replace(/\\/g, "/")}\``,
    `> harness fingerprint：${report.harness_fingerprints.length ? report.harness_fingerprints.map((fp) => fp.slice(0, 12)).join(", ") : "未记录"}（${report.harness_versions.length} 个场景版本）`,
    `> 结论：**${report.passed ? "全部检出" : "存在漏检或无效 canary"}**`,
    "",
    `| Canary | 注入的缺陷 | 结果 | 检出 | 对照 | 说明 |`,
    `|---|---|---|---|---|---|`,
    ...rows,
    "",
    "判定口径：坏构建上场景判 `fail` 才算检出；对照构建（健康构建 + 同一场景）必须通过，否则 canary 无效。",
    "若缺陷信号已出现但断言未判失败，说明测试套件对该缺陷是盲的——这正是 canary 要暴露的问题。",
    "",
  ].join("\n");
}

export interface RunCanariesOptions {
  ids?: string[];
  outDir?: string;
  /** Only print what would run, without spawning anything. */
  dryRun?: boolean;
  file?: string;
  /** Rebuild the report from run dirs already on disk instead of running anything. */
  reportOnly?: boolean;
}

function signalsOf(result: Awaited<ReturnType<typeof runExplore>>): Record<string, number | undefined> {
  return {
    orders_total: result.orders_total,
    rejected_total: result.rejected_total,
    dropped_total: result.input_drops,
    attempts_seen: result.signal?.attempts_seen,
  };
}

/**
 * Global build identity of a run: model + framework prompt, both persisted since the
 * first phase. Falls back to recomputation so runs recorded before the field existed
 * can still be gated.
 */
export function harnessFingerprintOf(raw: Record<string, unknown>): string | null {
  if (typeof raw.harness_fingerprint === "string" && raw.harness_fingerprint) return raw.harness_fingerprint;
  const model = typeof raw.model_fingerprint === "string" ? raw.model_fingerprint : "";
  const prompt = typeof raw.framework_prompt_hash === "string" ? raw.framework_prompt_hash : "";
  if (!model || !prompt) return null;
  return sha256Hex([model, prompt].join("|"));
}

/**
 * Build identity of the *current* workspace: model choice + framework prompt.
 *
 * The gate needs this whenever no run is under judgement — which is exactly the plain
 * release gate. Without it, canary evidence produced by the previous model keeps the gate
 * green after the model is switched, and the "same build only" rule silently stops applying
 * at the one moment it matters most.
 */
export async function currentHarnessFingerprint(options: { profile?: string } = {}): Promise<string> {
  const { facts } = await loadModelFacts(options);
  return sha256Hex([facts.model_fingerprint, facts.framework_prompt_hash].join("|"));
}

/** Same mapping as the live runner, but from a persisted run.json. */
export function runRefFromRunJson(raw: Record<string, unknown>, dir: string): CanaryRunRef {
  const expects = ((raw.expect ?? []) as Array<Record<string, unknown>>);
  return {
    run_id: String(raw.run_id ?? path.basename(dir)),
    dir: path.relative(ROOT, dir).replace(/\\/g, "/"),
    product_verdict: raw.product_verdict === "pass" || raw.product_verdict === "fail"
      ? raw.product_verdict
      : "unknown",
    harness_status: raw.harness_status === "completed" || raw.harness_status === "abandoned"
      ? raw.harness_status
      : "error",
    harness_version: typeof raw.harness_version === "string" ? raw.harness_version : null,
    harness_fingerprint: harnessFingerprintOf(raw),
    failed_types: expects.filter((item) => item.ok !== true).map((item) => String(item.type ?? "")),
    signals: {
      orders_total: typeof raw.orders_total === "number" ? raw.orders_total : undefined,
      rejected_total: typeof raw.rejected_total === "number" ? raw.rejected_total : undefined,
      dropped_total: typeof raw.input_drops === "number" ? raw.input_drops : undefined,
      attempts_seen: typeof (raw.signal as Record<string, unknown> | null)?.attempts_seen === "number"
        ? ((raw.signal as Record<string, unknown>).attempts_seen as number)
        : undefined,
    },
    duration_ms: Number(raw.duration_ms ?? 0) || 0,
    error: typeof raw.error === "string" ? raw.error : undefined,
  };
}

async function readRunDir(dir: string): Promise<CanaryRunRef | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, "run.json"), "utf8")) as Record<string, unknown>;
    return runRefFromRunJson(raw, dir);
  } catch {
    return null;
  }
}

/** Single place for the pass/fail arithmetic so live runs and rebuilds cannot drift. */
function assembleReport(outDir: string, results: CanaryResult[], runs: CanaryRunRef[]): CanaryReport {
  const totals = {
    total: results.length,
    detected: results.filter((item) => item.verdict === "detected").length,
    missed: results.filter((item) => item.verdict === "missed").length,
    invalid: results.filter((item) => item.verdict === "invalid").length,
    inconclusive: results.filter((item) => item.verdict === "inconclusive").length,
    skipped: results.filter((item) => item.verdict === "skipped").length,
  };
  return {
    generated_at: new Date().toISOString(),
    out_dir: outDir,
    harness_versions: [...new Set(runs.map((run) => run.harness_version).filter((v): v is string => Boolean(v)))].sort(),
    harness_fingerprints: [...new Set(runs.map((run) => run.harness_fingerprint).filter((v): v is string => Boolean(v)))].sort(),
    totals,
    // Skipped canaries never block CI; missed, invalid and inconclusive ones do.
    passed: totals.missed === 0 && totals.invalid === 0 && totals.inconclusive === 0,
    canaries: results,
  };
}

/** Rebuilds a report from `outDir/<canary>/bad-*` and the deduped control dir. */
export async function reportFromRuns(specs: CanarySpec[], outDir: string): Promise<CanaryReport> {
  const results: CanaryResult[] = [];
  const allRuns: CanaryRunRef[] = [];
  for (const spec of specs) {
    const root = path.join(outDir, spec.id);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      throw new Error(`no runs for canary ${spec.id} under ${path.relative(ROOT, root)}`);
    }
    const badRuns: CanaryRunRef[] = [];
    for (const entry of entries.filter((item) => item.isDirectory() && item.name.startsWith("bad-")).sort()) {
      const ref = await readRunDir(path.join(root, entry.name));
      if (ref) badRuns.push(ref);
    }
    let controlRuns: CanaryRunRef[] = [];
    if (spec.control_app) {
      const controlDir = path.join(root, `control-${spec.scenario}-${spec.control_app}`);
      const ref = await readRunDir(controlDir);
      if (ref) controlRuns = [ref];
    }
    results.push(evaluateCanary(spec, badRuns, controlRuns));
    allRuns.push(...badRuns, ...controlRuns);
  }
  return assembleReport(outDir, results, allRuns);
}

function writeReport(report: CanaryReport): Promise<void> {
  return (async () => {
    await mkdir(CANARY_DIR, { recursive: true });
    await writeFile(CANARY_REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(path.join(CANARY_DIR, "report.md"), reportMarkdown(report), "utf8");
  })();
}

/** The gate reads the report written by the last `canary` run; a missing file is "no evidence". */
export async function readCanaryReport(file = CANARY_REPORT_FILE): Promise<CanaryReport | null> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as CanaryReport;
    return {
      ...raw,
      // Reports written before harness binding existed have no versions.
      harness_versions: Array.isArray(raw.harness_versions) ? raw.harness_versions : [],
      harness_fingerprints: Array.isArray(raw.harness_fingerprints) ? raw.harness_fingerprints : [],
    };
  } catch {
    return null;
  }
}

/** Runs canaries sequentially: two desktop runs at once would fight over the window and port. */
export async function runCanaries(options: RunCanariesOptions = {}): Promise<CanaryReport> {
  const specs = (await loadCanarySpecs(options.file)).filter(
    (spec) => !options.ids?.length || options.ids.includes(spec.id),
  );
  if (specs.length === 0) throw new Error("no canary matched the requested ids");
  const outDir = options.outDir ?? path.join(CANARY_DIR, "runs");

  if (options.reportOnly) {
    const report = await reportFromRuns(specs, outDir);
    await writeReport(report);
    return report;
  }

  if (options.dryRun) {
    return {
      generated_at: new Date().toISOString(),
      out_dir: outDir,
      harness_versions: [],
      harness_fingerprints: [],
      totals: { total: specs.length, detected: 0, missed: 0, invalid: 0, inconclusive: 0, skipped: specs.length },
      passed: false,
      canaries: specs.map((spec) => evaluateCanary(spec, [], [])),
    };
  }

  const controlCache = new Map<string, CanaryRunRef[]>();
  const results: CanaryResult[] = [];
  const allRuns: CanaryRunRef[] = [];

  for (const spec of specs) {
    if (!spec.enabled) {
      results.push(evaluateCanary(spec, [], []));
      continue;
    }
    const badRuns: CanaryRunRef[] = [];
    for (let index = 1; index <= spec.repeat; index += 1) {
      badRuns.push(await runOne(spec, spec.app, outDir, `bad-${index}`));
    }

    let controlRuns: CanaryRunRef[] = [];
    if (spec.control_app) {
      const key = `${spec.scenario}|${spec.control_app}|${spec.pacing}`;
      controlRuns = controlCache.get(key) ?? [];
      if (controlRuns.length === 0) {
        controlRuns = [await runOne(spec, spec.control_app, outDir, `control-${spec.scenario}-${spec.control_app}`)];
        controlCache.set(key, controlRuns);
      }
    }
    results.push(evaluateCanary(spec, badRuns, controlRuns));
    allRuns.push(...badRuns, ...controlRuns);
  }

  const report = assembleReport(outDir, results, allRuns);
  await writeReport(report);
  return report;
}

async function runOne(
  spec: CanarySpec,
  appId: string,
  outDir: string,
  dirName: string,
): Promise<CanaryRunRef> {
  const dir = path.join(outDir, spec.id, dirName);
  try {
    const result = await runExplore({
      scenarioId: spec.scenario,
      appId,
      pacing: spec.pacing as PacingName,
      maxMinutes: spec.timeout_minutes,
      outDir: dir,
    });
    return {
      run_id: result.run_id,
      dir: path.relative(ROOT, dir).replace(/\\/g, "/"),
      product_verdict: result.product_verdict,
      harness_status: result.harness_status,
      harness_version: result.harness_version,
      harness_fingerprint: result.harness_fingerprint,
      failed_types: (result.expect ?? []).filter((item) => !item.ok).map((item) => item.type),
      signals: signalsOf(result),
      duration_ms: result.duration_ms,
      error: result.error,
    };
  } catch (error) {
    // A thrown run is a harness failure: never let it read as a detection.
    return {
      run_id: `${spec.id}-${dirName}-failed`,
      dir: path.relative(ROOT, dir).replace(/\\/g, "/"),
      product_verdict: "unknown",
      harness_status: "error",
      harness_version: null,
      harness_fingerprint: null,
      failed_types: [],
      signals: {},
      duration_ms: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
