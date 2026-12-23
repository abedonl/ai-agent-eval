import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { ROOT } from "../config/load.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { judgeScenario, JUDGE_PROMPT_VERSION, type JudgeInput, type ObservedChange } from "../oracle/judge.ts";
import type { UiElement } from "../runtime/computer-use-adapter.ts";
import { unwrapUntrusted } from "../safety/injection.ts";
import {
  calibrationMarkdown,
  DEFAULT_MIN_KAPPA,
  GoldenFileSchema,
  scoreCalibration,
  type CalibrationCaseResult,
  type GoldenCase,
  type JudgeQualityReport,
} from "./calibration.ts";

export const DEFAULT_GOLDEN_DIR = path.join(ROOT, "eval", "judge-golden");
export const DEFAULT_REPORT_FILE = path.join(ROOT, "eval", "reports", "judge-calibration.json");

const GOLDEN_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);

export interface LoadedGoldenSet {
  dir: string;
  files: string[];
  cases: GoldenCase[];
}

/**
 * Reads every golden file in a directory. Errors name the file and the case index: a broken
 * calibration set must fail loudly, never be silently scored as a smaller set.
 */
export async function loadGoldenCases(dir: string): Promise<LoadedGoldenSet> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    throw new Error(`校准集目录不存在：${path.relative(ROOT, dir) || dir}`);
  }
  const files = entries
    .filter((name) => GOLDEN_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort();
  const cases: GoldenCase[] = [];
  const seen = new Map<string, string>();
  for (const name of files) {
    const file = path.join(dir, name);
    const raw = await readFile(file, "utf8");
    let parsed: unknown;
    try {
      parsed = name.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw);
    } catch (error) {
      throw new Error(`${name} 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const result = GoldenFileSchema.safeParse(parsed);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new Error(`${name} 校验失败：${issue?.path.join(".") || "根"} — ${issue?.message ?? "未知错误"}`);
    }
    result.data.cases.forEach((item: GoldenCase, index: number) => {
      const previous = seen.get(item.id);
      if (previous) throw new Error(`用例 id \`${item.id}\` 重复：${previous} 与 ${name}#${index + 1}`);
      seen.set(item.id, `${name}#${index + 1}`);
      cases.push(item);
    });
  }
  return { dir, files: files.map((name) => path.join(dir, name)), cases };
}

/** Golden input → judge payload. The payload shape is what the judge actually reads. */
export function toJudgeInput(item: GoldenCase): JudgeInput {
  return {
    goal: item.input.goal,
    app: item.input.app,
    elements: item.input.elements as unknown as UiElement[] | undefined,
    page: item.input.page,
    backend: item.input.backend,
    agentFinalText: item.input.agent_final_text,
    observed_changes: item.input.observed_changes as unknown as ObservedChange[] | undefined,
  };
}

/**
 * Converts a persisted `judge_input.json` back into a golden case input. Harvesting is how the
 * calibration set grows from real runs instead of from hand-written examples.
 */
export function goldenInputFromPayload(payload: unknown): GoldenCase["input"] | null {
  const body = (payload ?? {}) as Record<string, unknown>;
  const goal = typeof body.goal === "string" ? body.goal : "";
  const app = body.app as Record<string, unknown> | undefined;
  if (!goal || !app || typeof app.id !== "string" || typeof app.feature !== "string") return null;
  const page = body.final_web_page as Record<string, unknown> | null | undefined;
  const elements = body.final_ui_elements;
  return {
    goal,
    app: {
      id: app.id,
      feature: app.feature,
      window_title: typeof app.window_title === "string" ? app.window_title : undefined,
      url: typeof app.url === "string" ? app.url : undefined,
    },
    elements: Array.isArray(elements) && elements.length ? (elements as Array<Record<string, unknown>>) : undefined,
    page: page && typeof page.url === "string"
      ? {
          url: page.url,
          title: typeof page.title === "string" ? page.title : "",
          text: typeof page.text === "string" ? unwrapUntrusted(page.text) : "",
          alerts: Array.isArray(page.alerts) ? page.alerts.filter((item): item is string => typeof item === "string") : [],
          observed_alerts: Array.isArray(page.observed_alerts)
            ? page.observed_alerts.filter((item): item is string => typeof item === "string")
            : undefined,
        }
      : undefined,
    backend: (body.backend_snapshot as Record<string, unknown> | null) ?? undefined,
    agent_final_text: typeof body.agent_final_text === "string" ? unwrapUntrusted(body.agent_final_text) : "",
    observed_changes: Array.isArray(body.observed_changes)
      ? (body.observed_changes as Array<Record<string, unknown>>)
      : undefined,
  };
}

async function walkForJudgeInputs(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 6) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkForJudgeInputs(full, out, depth + 1);
    else if (entry.name === "judge_input.json") out.push(full);
  }
}

/**
 * Harvests unlabelled candidates from saved judge payloads. Labels stay `pending` on purpose:
 * the judge's own verdict must not become its ground truth.
 */
export async function harvestCandidates(rootDir: string): Promise<GoldenCase[]> {
  const files: string[] = [];
  await walkForJudgeInputs(rootDir, files);
  const cases: GoldenCase[] = [];
  for (const file of files.sort()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    const input = goldenInputFromPayload(parsed);
    if (!input) continue;
    const runDir = path.dirname(file);
    const rel = path.relative(ROOT, runDir).split(path.sep).join("/");
    const id = rel.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(-80) || "case";
    cases.push({ id: `run-${id}`, label: "pending", source_run: rel, input });
  }
  return cases;
}

export function goldenYaml(cases: GoldenCase[]): string {
  return YAML.stringify({
    version: 1,
    // Harvested only: every label stays `pending` until a human rules on it.
    cases: cases.map((item) => ({
      id: item.id,
      label: item.label,
      source_run: item.source_run,
      input: item.input,
    })),
  });
}

export interface RunCalibrationOptions {
  goldenDir?: string;
  reportFile?: string;
  markdownFile?: string;
  /** Judge at most N labelled cases; useful while the set is growing. */
  limit?: number;
  minKappa?: number;
  modelProfile?: string;
  consistency?: "single" | "double";
  dryRun?: boolean;
  /** Injected for tests; both default to the real model runtime and judge. */
  deps?: {
    judge?: typeof judgeScenario;
    runtime?: Awaited<ReturnType<typeof createModelRuntime>>;
    promptVersion?: string;
  };
}

function resultRow(item: GoldenCase, judged: {
  achieved: boolean;
  reasons: string[];
  model_id: string;
  same_family?: boolean;
  agreement?: "single" | "agree" | "disagree";
  second?: { achieved: boolean } | null;
  error?: string;
} | null, error?: string): CalibrationCaseResult {
  const judgeAchieved = judged && !error ? judged.achieved : null;
  const binary = item.label === "achieved" || item.label === "not_achieved";
  return {
    id: item.id,
    label: item.label,
    note: item.note,
    source_run: item.source_run,
    judge_achieved: judgeAchieved,
    judge_model_id: judged?.model_id,
    agreement: judged?.agreement,
    second_achieved: judged?.second ? judged.second.achieved : null,
    reasons: judged?.reasons ?? [],
    matches: binary && judgeAchieved !== null ? judgeAchieved === (item.label === "achieved") : null,
    error,
  };
}

/**
 * Scores the judge against the labelled set. In dry-run mode no model is called, so a broken
 * file or an unlabelled set is caught before it costs anything.
 */
export async function runJudgeCalibration(options: RunCalibrationOptions = {}): Promise<JudgeQualityReport> {
  const goldenDir = options.goldenDir ?? DEFAULT_GOLDEN_DIR;
  const loaded = await loadGoldenCases(goldenDir);
  const minKappa = options.minKappa ?? DEFAULT_MIN_KAPPA;
  const consistency = options.consistency ?? "single";
  const promptVersion = options.deps?.promptVersion ?? JUDGE_PROMPT_VERSION;

  if (options.dryRun) {
    const report = scoreCalibration({
      prompt_version: promptVersion,
      model_id: null,
      same_family: null,
      consistency,
      min_kappa: minKappa,
      dry_run: true,
      golden_dir: path.relative(ROOT, goldenDir).split(path.sep).join("/"),
      golden_files: loaded.files.map((file) => path.relative(ROOT, file).split(path.sep).join("/")),
      cases: loaded.cases.map((item) => resultRow(item, null)),
    });
    return report;
  }

  const judgeable = loaded.cases.filter((item) => item.label !== "pending");
  const selected = options.limit && options.limit > 0 ? judgeable.slice(0, options.limit) : judgeable;

  let runtimeModel = options.deps?.runtime;
  if (!runtimeModel) {
    const { config, facts } = await loadModelFacts(options.modelProfile ? { profile: options.modelProfile } : {});
    if (!facts.confirmed) {
      throw new Error(`模型档案 ${facts.model_profile} 缺少环境变量：${facts.unresolved_env.join(", ")}`);
    }
    runtimeModel = await createModelRuntime(config);
  }
  const { runtime, model, judgeModel } = runtimeModel;
  const judgeFn = options.deps?.judge ?? judgeScenario;

  const rows: CalibrationCaseResult[] = [];
  let judgeModelId: string | null = null;
  let sameFamily: boolean | null = null;
  for (const item of loaded.cases) {
    if (!selected.includes(item)) {
      rows.push(resultRow(item, null));
      continue;
    }
    const result = await judgeFn({
      runtime,
      agentModel: model,
      judgeModel,
      judge: toJudgeInput(item),
      // Calibration judges the same payload the run judge saw; the scenario is only a carrier
      // for `goal_judge.model`, so the configured judge model is what gets used.
      scenario: { goal_judge: { enabled: true, prompt_version: "none", model: "same_as_agent", diagnostic_only: false, consistency } },
      consistency,
    });
    if (judgeModelId === null && result.model_id) judgeModelId = result.model_id;
    if (sameFamily === null && result.same_family !== undefined) sameFamily = result.same_family;
    rows.push(resultRow(item, result, result.error));
  }

  return scoreCalibration({
    prompt_version: promptVersion,
    model_id: judgeModelId,
    same_family: sameFamily,
    consistency,
    min_kappa: minKappa,
    golden_dir: path.relative(ROOT, goldenDir).split(path.sep).join("/"),
    golden_files: loaded.files.map((file) => path.relative(ROOT, file).split(path.sep).join("/")),
    cases: rows,
  });
}

/** Writes `judge-calibration.json` plus a readable markdown report next to it. */
export async function writeCalibrationReport(
  report: JudgeQualityReport,
  options: { reportFile?: string; markdownFile?: string } = {},
): Promise<{ json: string; markdown: string }> {
  const jsonFile = options.reportFile ?? DEFAULT_REPORT_FILE;
  const mdFile = options.markdownFile ?? jsonFile.replace(/\.json$/, ".md");
  await mkdir(path.dirname(jsonFile), { recursive: true });
  await writeFile(jsonFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(mdFile, calibrationMarkdown(report), "utf8");
  return { json: jsonFile, markdown: mdFile };
}
