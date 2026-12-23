import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { canonicalJson, sha256Hex } from "../util/hash.ts";
import type { VisualConfig, VisualGateStatus, VisualShot } from "./schema.ts";
import type { CapturedShot } from "./capture.ts";
import type { DesktopEvidenceShot } from "./desktop.ts";
import type { DiffBounds } from "./diff.ts";
import { decodePng } from "./png.ts";
import { captureVisualShot } from "./capture.ts";
import { pruneStaleBaselines, type PruneResult } from "./store.ts";
import { describeDiff, diffRasters, encodeDiffImage } from "./diff.ts";
import {
  baselinePath as defaultBaselinePath,
  environmentKey,
  readBaseline as defaultReadBaseline,
  writeBaseline as defaultWriteBaseline,
  type BaselineMeta,
  type StoredBaseline,
  type VisualEnvironment,
} from "./store.ts";

/**
 * Visual regression run (testing-gaps P1-2).
 *
 * The verdict is per shot and never touches the product verdict: a layout change is a finding
 * to review, not proof that the tested goal failed. That separation is why a diff cannot turn
 * an `achieved` run into `not_achieved`.
 *
 * Dependencies are injected so the decision logic can be tested without a browser or a repo.
 */

export type VisualShotStatus =
  | "new"
  | "match"
  | "diff"
  | "size_mismatch"
  | "config_changed"
  | "skipped"
  | "evidence"
  | "error";

export interface VisualShotResult {
  id: string;
  status: VisualShotStatus;
  key: string;
  environment: VisualEnvironment | null;
  width: number;
  height: number;
  /** Paths are relative to the repo root so the console can link them with `/files/`. */
  baseline: string | null;
  current: string | null;
  diff: string | null;
  changed_pixels: number;
  changed_ratio: number;
  threshold: number;
  bounds: DiffBounds | null;
  config_hash: string;
  detail: string;
  duration_ms: number;
  /** Age of the compared baseline in days; null when there was no baseline to compare. */
  age_days: number | null;
  /** True when this shot's status is one the declared gate blocks on. */
  blocking: boolean;
  /** Set on desktop evidence shots: capture settings are frozen and recorded, DPI is not. */
  evidence_capture: { max_long_edge: number; scale: number } | null;
}

/** A shot taken between steps. Evidence of a waypoint, never a promotion candidate. */
export interface VisualStepShot {
  step: number;
  shot_id: string;
  file: string;
  width: number;
  height: number;
  status: "captured" | "error";
  detail: string;
}

export interface VisualSummary {
  total: number;
  matched: number;
  diffs: number;
  new: number;
  /** Baseline was captured under a different shot config (masks/thresholds): needs promotion. */
  config_changed: number;
  skipped: number;
  /** Desktop window images saved as evidence; never compared to a baseline. */
  evidence: number;
  errors: number;
}

/** The gate as it was evaluated, recorded on the run so the console need not read the YAML. */
export interface VisualGateReport {
  enabled: boolean;
  on: VisualGateStatus[];
  /** Shot ids whose status is in `on`. Non-empty + enabled means the run is blocked. */
  blocking: string[];
}

export interface VisualReport {
  enabled: boolean;
  config_hash: string;
  summary: VisualSummary;
  shots: VisualShotResult[];
  /** Explicit marker: desktop images are evidence, so nobody reads a `match` that never happened. */
  evidence_only: boolean;
  /** Shots taken after each executed step (only when `at` contains `step`). */
  step_shots: VisualStepShot[];
  gate: VisualGateReport;
  /** Copied from the config so a reader can judge `age_days` without opening the scenario. */
  max_baseline_age_days: number;
  /** Result of the opt-in stale-baseline cleanup at run start; null when not enabled. */
  prune: PruneResult | null;
  /** Set when the platform cannot be captured; the field exists so "not checked" is visible. */
  unsupported_reason?: string;
}

export interface VisualDeps {
  capture: (shot: VisualShot, options: { maxHeight: number }) => Promise<CapturedShot>;
  desktopCapture: (shot: VisualShot) => Promise<DesktopEvidenceShot>;
  readBaseline: (file: string) => Promise<StoredBaseline | null>;
  writeBaseline: (file: string, png: Buffer, meta: BaselineMeta) => Promise<void>;
  baselinePath: (appId: string, scenarioId: string, shotId: string, key: string) => string;
  pruneStale: (maxAgeDays: number) => Promise<PruneResult>;
  now: () => Date;
}

const DEFAULT_DEPS: VisualDeps = {
  capture: captureVisualShot,
  desktopCapture: () => Promise.reject(new Error("没有接入桌面截图器")),
  readBaseline: defaultReadBaseline,
  writeBaseline: defaultWriteBaseline,
  baselinePath: defaultBaselinePath,
  pruneStale: (maxAgeDays) => pruneStaleBaselines({ maxAgeDays }),
  now: () => new Date(),
};

export interface RunVisualInput {
  appId: string;
  scenarioId: string;
  runId: string;
  runDir: string;
  platform: "web" | "desktop";
  config: VisualConfig;
  /** Supplied by the runner only when it has a live CUA client and window address. */
  desktopCapture?: (shot: VisualShot) => Promise<DesktopEvidenceShot>;
  deps?: Partial<VisualDeps>;
}

export interface CaptureStepsInput extends Omit<RunVisualInput, "desktopCapture"> {
  /** 1-based step number as recorded in `step_results`. */
  step: number;
  desktopCapture?: (shot: VisualShot) => Promise<DesktopEvidenceShot>;
}

function toRel(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

/** Whole days between a baseline's creation and now; null when the timestamp is unusable. */
function ageInDays(createdAt: string | null | undefined, now: Date): number | null {
  if (!createdAt) return null;
  const stamp = Date.parse(createdAt);
  if (!Number.isFinite(stamp)) return null;
  return Math.max(0, Math.round(((now.getTime() - stamp) / 86_400_000) * 10) / 10);
}

export function gateReport(config: VisualConfig, shots: VisualShotResult[]): VisualGateReport {
  // Belt and braces: the schema refuses gate + desktop_capture, but an older hand-written config
  // could still reach here. A gate over evidence images must not claim to be enforced.
  const enabled = config.gate?.enabled === true && !config.desktop_capture;
  const on = enabled ? (config.gate?.on ?? []) : [];
  return {
    enabled,
    on,
    blocking: enabled ? shots.filter((shot) => shot.blocking).map((shot) => shot.id) : [],
  };
}

export function summarizeShots(shots: VisualShotResult[]): VisualSummary {
  return {
    total: shots.length,
    matched: shots.filter((shot) => shot.status === "match").length,
    diffs: shots.filter((shot) => shot.status === "diff" || shot.status === "size_mismatch").length,
    new: shots.filter((shot) => shot.status === "new").length,
    config_changed: shots.filter((shot) => shot.status === "config_changed").length,
    skipped: shots.filter((shot) => shot.status === "skipped").length,
    evidence: shots.filter((shot) => shot.status === "evidence").length,
    errors: shots.filter((shot) => shot.status === "error").length,
  };
}

function emptyShotResult(shot: VisualShot, threshold: number): VisualShotResult {
  return {
    id: shot.id,
    status: "error",
    key: "",
    environment: null,
    width: 0,
    height: 0,
    baseline: null,
    current: null,
    diff: null,
    changed_pixels: 0,
    changed_ratio: 0,
    threshold,
    bounds: null,
    config_hash: "",
    detail: "",
    duration_ms: 0,
    age_days: null,
    blocking: false,
    evidence_capture: null,
  };
}

/**
 * Capture the configured shots after an executed step. Step shots are evidence only: no
 * baseline is read or written, no diff is computed, and no gate is evaluated. A waypoint on the
 * way to a goal is not a surface anyone has signed off as the expected end state.
 */
export async function captureStepShots(input: CaptureStepsInput): Promise<VisualStepShot[]> {
  if (!input.config.at.includes("step")) return [];
  const deps: VisualDeps = { ...DEFAULT_DEPS, ...input.deps };
  const capture = async (shot: VisualShot): Promise<CapturedShot | DesktopEvidenceShot> =>
    input.platform === "desktop"
      ? (input.desktopCapture ?? deps.desktopCapture)(shot)
      : deps.capture(shot, { maxHeight: input.config.max_height });
  const stepDir = path.join(input.runDir, "visual", "steps");
  await mkdir(stepDir, { recursive: true });
  const rows: VisualStepShot[] = [];
  for (const shot of input.config.shots) {
    const row: VisualStepShot = {
      step: input.step,
      shot_id: shot.id,
      file: "",
      width: 0,
      height: 0,
      status: "error",
      detail: "",
    };
    try {
      const captured = await capture(shot);
      const file = path.join(stepDir, `${String(input.step).padStart(3, "0")}-${shot.id}.png`);
      await writeFile(file, captured.png);
      row.file = toRel(file);
      row.width = captured.width;
      row.height = captured.height;
      row.status = "captured";
    } catch (error) {
      row.detail = error instanceof Error ? error.message : String(error);
    }
    rows.push(row);
  }
  return rows;
}

export async function runVisual(input: RunVisualInput): Promise<VisualReport> {
  const configHash = sha256Hex(canonicalJson(input.config));
  const deps: VisualDeps = { ...DEFAULT_DEPS, ...input.deps };
  const prune = input.config.prune_stale
    ? await deps.pruneStale(input.config.max_baseline_age_days)
    : null;

  if (input.platform !== "web") {
    if (!input.config.desktop_capture) {
      return {
        enabled: true,
        config_hash: configHash,
        summary: summarizeShots([]),
        shots: [],
        evidence_only: false,
        step_shots: [],
        gate: gateReport(input.config, []),
        max_baseline_age_days: input.config.max_baseline_age_days,
        prune,
        unsupported_reason:
          "桌面窗口截图未启用：CUA 的窗口图像会被缩放、且 DPI 报告为 null，不能作为像素基线；"
          + "在 visual.desktop_capture 里固定截图设置后，可保存为证据图（不参与门禁）",
      };
    }
    // Evidence only: freeze the capture settings, write the PNG, record the image dimensions.
    // No baseline, no diff, no promotion — a scaled window image is not a reproducible raster.
    const shots: VisualShotResult[] = [];
    const shotDir = path.join(input.runDir, "visual");
    await mkdir(shotDir, { recursive: true });
    for (const shot of input.config.shots) {
      const result = emptyShotResult(shot, shot.threshold);
      const started = performance.now();
      try {
        const captured = await (input.desktopCapture ?? deps.desktopCapture)(shot);
        const file = path.join(shotDir, `${shot.id}.png`);
        await writeFile(file, captured.png);
        Object.assign(result, {
          status: "evidence",
          key: captured.key,
          environment: captured.environment,
          width: captured.width,
          height: captured.height,
          baseline: null,
          current: toRel(file),
          evidence_capture: captured.capture,
          detail: `桌面证据图（${captured.capture.max_long_edge}px 长边 / ${captured.capture.scale}× 缩放），DPI 未知，不参与像素比对`,
        });
      } catch (error) {
        result.detail = error instanceof Error ? error.message : String(error);
      }
      result.duration_ms = Math.round(performance.now() - started);
      shots.push(result);
    }
    return {
      enabled: true,
      config_hash: configHash,
      summary: summarizeShots(shots),
      shots,
      evidence_only: true,
      step_shots: [],
      gate: gateReport(input.config, shots),
      max_baseline_age_days: input.config.max_baseline_age_days,
      prune,
    };
  }
  const shots: VisualShotResult[] = [];
  const shotDir = path.join(input.runDir, "visual");

  for (const shot of input.config.shots) {
    const started = performance.now();
    // Per-shot hash: adding a mask to one shot must not mark the other shots' baselines stale.
    const shotHash = sha256Hex(`${canonicalJson(shot)}|max_height=${input.config.max_height}`);
    const base = emptyShotResult(shot, shot.threshold);
    base.config_hash = shotHash;
    try {
      const captured = await deps.capture(shot, { maxHeight: input.config.max_height });
      const key = environmentKey(captured.environment);
      const baselineFile = deps.baselinePath(input.appId, input.scenarioId, shot.id, key);
      await mkdir(shotDir, { recursive: true });
      const currentFile = path.join(shotDir, `${shot.id}.png`);
      await writeFile(currentFile, captured.png);
      Object.assign(base, {
        key,
        environment: captured.environment,
        width: captured.width,
        height: captured.height,
        baseline: toRel(baselineFile),
        current: toRel(currentFile),
      });

      const stored = await deps.readBaseline(baselineFile);
      if (!stored) {
        if (input.config.on_missing_baseline === "skip") {
          base.status = "skipped";
          base.detail = "没有基线，且策略为 skip（不会用这次运行创建基线）";
        } else {
          await deps.writeBaseline(baselineFile, captured.png, {
            app: input.appId,
            scenario: input.scenarioId,
            shot: shot.id,
            key,
            file: path.basename(baselineFile),
            width: captured.width,
            height: captured.height,
            environment: captured.environment,
            config_hash: shotHash,
            created_at: deps.now().toISOString(),
            promoted_from: input.runId,
          });
          base.status = "new";
          base.detail = "首次运行：已记录基线，本次不判差异";
        }
      } else {
        base.age_days = ageInDays(stored.meta?.created_at, deps.now());
        const result = diffRasters(decodePng(stored.png), decodePng(captured.png), {
          pixelTolerance: shot.pixel_tolerance,
          maxChangedRatio: shot.threshold,
        });
        base.changed_pixels = result.changed_pixels;
        base.changed_ratio = result.changed_ratio;
        base.bounds = result.bounds;
        const configChanged = stored.meta !== null && stored.meta.config_hash !== shotHash;
        // The diff image is evidence for any changed pixels above threshold, whichever status
        // wins: a reviewer needs to see *what* moved even when the cause is a config change.
        if (!result.size_mismatch && result.changed_ratio > shot.threshold) {
          const diffPng = encodeDiffImage(result);
          if (diffPng) {
            const diffFile = path.join(shotDir, `${shot.id}.diff.png`);
            await writeFile(diffFile, diffPng);
            base.diff = toRel(diffFile);
          }
        }
        if (configChanged) {
          // Masks and thresholds change the image itself. Calling that a product diff would be a
          // lie in the other direction, and silently re-baselining would hide the change.
          base.status = "config_changed";
          base.detail = `基线是用另一份截图配置（遮罩/阈值/范围）拍的，需确认后推进基线；${describeDiff(result)}`;
        } else if (result.size_mismatch) {
          base.status = "size_mismatch";
          base.detail = describeDiff(result);
        } else if (result.changed_ratio <= shot.threshold) {
          base.status = "match";
          base.detail = describeDiff(result);
        } else {
          base.status = "diff";
          base.detail = describeDiff(result);
        }
      }
    } catch (error) {
      base.status = "error";
      base.detail = error instanceof Error ? error.message : String(error);
    }
    // Decided once, after the status is final: every branch above sets `status`, and a second
    // mapping of status → gate would be a place for the two answers to disagree.
    base.blocking = (input.config.gate?.on ?? []).some((status) => status === base.status);
    base.duration_ms = Math.round(performance.now() - started);
    shots.push(base);
  }

  return {
    enabled: true,
    config_hash: configHash,
    summary: summarizeShots(shots),
    shots,
    evidence_only: false,
    step_shots: [],
    gate: gateReport(input.config, shots),
    max_baseline_age_days: input.config.max_baseline_age_days,
    prune,
  };
}
