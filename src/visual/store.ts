import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";

/**
 * Baseline storage for visual regression.
 *
 * The baseline key is `browser + viewport + devicePixelRatio`, because a page that renders
 * correctly at 1440×1000/1x is not the same image as at 1280×720/2x. Keying on it means a
 * display change creates a new baseline instead of a false "the UI broke" report.
 */

export const VISUAL_BASELINE_DIR = path.join(ROOT, "eval", "baselines", "visual");

export interface VisualEnvironment {
  browser: string;
  width: number;
  height: number;
  dpr: number;
}

export interface BaselineMeta {
  app: string;
  scenario: string;
  shot: string;
  key: string;
  file: string;
  width: number;
  height: number;
  environment: VisualEnvironment;
  /** Config hash at capture time: a threshold change is visible without diffing pixels. */
  config_hash: string;
  created_at: string;
  promoted_from: string | null;
}

export interface BaselineMetaFile {
  version: 1;
  shots: Record<string, BaselineMeta>;
}

export function environmentKey(environment: VisualEnvironment): string {
  const dpr = Number.isInteger(environment.dpr) ? `${environment.dpr}` : environment.dpr.toFixed(2);
  return `${environment.browser}-${environment.width}x${environment.height}@${dpr}x`;
}

export function baselineDir(appId: string, scenarioId: string): string {
  const safe = (value: string) => value.replace(/[^a-z0-9._-]/gi, "-") || "unknown";
  return path.join(VISUAL_BASELINE_DIR, safe(appId), safe(scenarioId));
}

export function baselineFileName(shotId: string, key: string): string {
  return `${shotId.replace(/[^a-z0-9._-]/gi, "-")}__${key}.png`;
}

export function baselinePath(appId: string, scenarioId: string, shotId: string, key: string): string {
  return path.join(baselineDir(appId, scenarioId), baselineFileName(shotId, key));
}

async function readMetaFile(dir: string): Promise<BaselineMetaFile> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as BaselineMetaFile;
    if (parsed.version === 1 && parsed.shots) return parsed;
  } catch {
    // A missing or unreadable meta file is not fatal: the PNGs are the evidence.
  }
  return { version: 1, shots: {} };
}

export interface StoredBaseline {
  png: Buffer;
  /** null when the PNG exists but its meta entry was lost; the caller must treat that as unknown. */
  meta: BaselineMeta | null;
}

export async function readBaseline(file: string): Promise<StoredBaseline | null> {
  let png: Buffer;
  try {
    png = await readFile(file);
  } catch {
    return null;
  }
  const meta = await readMetaFile(path.dirname(file));
  return { png, meta: meta.shots[path.basename(file)] ?? null };
}

export async function writeBaseline(file: string, png: Buffer, meta: BaselineMeta): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, png);
  const dir = path.dirname(file);
  const current = await readMetaFile(dir);
  current.shots[meta.file] = meta;
  await writeFile(path.join(dir, "meta.json"), `${JSON.stringify(current, null, 2)}\n`, "utf8");
}

export interface PromoteResult {
  copied: BaselineMeta[];
  missing: string[];
}

/**
 * Promote a run's screenshots to baselines: the explicit "I changed the UI on purpose" step.
 * Without it, every intentional redesign would leave the gate red until someone hand-copied files.
 */
export async function promoteRunToBaselines(runDir: string, options: { only?: string[] } = {}): Promise<PromoteResult> {
  const runFile = path.join(runDir, "run.json");
  const run = JSON.parse(await readFile(runFile, "utf8")) as {
    run_id?: string;
    app?: string;
    scenario?: { id?: string };
    visual?: { shots?: Array<Record<string, unknown>> } | null;
  };
  const app = run.app ?? "unknown";
  const scenario = run.scenario?.id ?? "unknown";
  const shots = run.visual?.shots ?? [];
  if (shots.length === 0) throw new Error(`${runFile} 没有视觉回归截图`);
  const copied: BaselineMeta[] = [];
  const missing: string[] = [];
  for (const shot of shots) {
    const id = String(shot.id ?? "");
    if (!id) continue;
    if (options.only?.length && !options.only.includes(id)) continue;
    const status = String(shot.status ?? "");
    if (status === "skipped" || status === "error") {
      missing.push(`${id}（状态 ${status}，没有可用图片）`);
      continue;
    }
    const current = String(shot.current ?? "");
    if (!current) {
      missing.push(`${id}（没有 current 文件）`);
      continue;
    }
    const source = path.resolve(ROOT, current);
    if (!(await stat(source).catch(() => null))?.isFile()) {
      missing.push(`${id}（文件不存在：${current}）`);
      continue;
    }
    const environment = shot.environment as VisualEnvironment | undefined;
    if (!environment) {
      missing.push(`${id}（缺少环境信息，无法定位基线键）`);
      continue;
    }
    const key = String(shot.key ?? environmentKey(environment));
    const target = baselinePath(app, scenario, id, key);
    const image = await readFile(source);
    const meta: BaselineMeta = {
      app,
      scenario,
      shot: id,
      key,
      file: baselineFileName(id, key),
      width: Number(shot.width ?? 0),
      height: Number(shot.height ?? 0),
      environment,
      config_hash: String(shot.config_hash ?? ""),
      created_at: new Date().toISOString(),
      promoted_from: run.run_id ?? path.basename(runDir),
    };
    await writeBaseline(target, image, meta);
    copied.push(meta);
  }
  return { copied, missing };
}

export interface PruneResult {
  /** Entries older than the limit; includes those whose image file was already gone. */
  expired: Array<{ file: string; age_days: number; created_at: string }>;
  /** Files actually unlinked (empty in dry-run). */
  removed: string[];
  /** Expired entries whose image file did not exist; meta is still corrected. */
  missing_files: string[];
  /** Entries kept: younger than the limit or with an unusable timestamp. */
  kept: number;
  dry_run: boolean;
}

/**
 * Remove baselines older than a limit. Unparseable timestamps are kept on purpose: "we do not
 * know when this was captured" is not the same as "this is stale", and deleting unknown
 * evidence because a field was malformed would hide the only trace of a broken capture.
 *
 * Dry-run by default — a maintenance command that deletes files must say what it would do
 * before doing it.
 */
export async function pruneStaleBaselines(options: {
  maxAgeDays: number;
  now?: Date;
  apply?: boolean;
  /** Overridable in tests so pruning a temp tree can never touch the repo's real baselines. */
  root?: string;
}): Promise<PruneResult> {
  const now = options.now ?? new Date();
  const apply = options.apply === true;
  const root = options.root ?? VISUAL_BASELINE_DIR;
  const result: PruneResult = { expired: [], removed: [], missing_files: [], kept: 0, dry_run: !apply };
  const apps = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const app of apps) {
    if (!app.isDirectory()) continue;
    const scenarios = await readdir(path.join(root, app.name), { withFileTypes: true }).catch(() => []);
    for (const scenario of scenarios) {
      if (!scenario.isDirectory()) continue;
      const dir = path.join(root, app.name, scenario.name);
      const meta = await readMetaFile(dir);
      let changed = false;
      for (const [name, entry] of Object.entries(meta.shots)) {
        const stamp = Date.parse(entry.created_at);
        if (!Number.isFinite(stamp)) {
          result.kept += 1;
          continue;
        }
        const age = Math.max(0, Math.round(((now.getTime() - stamp) / 86_400_000) * 10) / 10);
        if (age <= options.maxAgeDays) {
          result.kept += 1;
          continue;
        }
        const file = path.relative(ROOT, path.join(dir, name)).split(path.sep).join("/");
        result.expired.push({ file, age_days: age, created_at: entry.created_at });
        if (apply) {
          const absolute = path.join(dir, name);
          const exists = await stat(absolute).then((info) => info.isFile()).catch(() => false);
          if (exists) {
            await unlink(absolute);
            result.removed.push(file);
          } else {
            result.missing_files.push(file);
          }
          delete meta.shots[name];
          changed = true;
        }
      }
      if (changed) await writeFile(path.join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    }
  }
  return result;
}

export interface BaselineListing {
  app: string;
  scenario: string;
  shot: string;
  key: string;
  file: string;
  width: number;
  height: number;
  created_at: string;
  promoted_from: string | null;
}

/** Every stored visual baseline, newest first. Reads meta.json so no image is decoded. */
export async function listVisualBaselines(): Promise<BaselineListing[]> {
  const rows: BaselineListing[] = [];
  const apps = await readdir(VISUAL_BASELINE_DIR, { withFileTypes: true }).catch(() => []);
  for (const app of apps) {
    if (!app.isDirectory()) continue;
    const scenarios = await readdir(path.join(VISUAL_BASELINE_DIR, app.name), { withFileTypes: true }).catch(() => []);
    for (const scenario of scenarios) {
      if (!scenario.isDirectory()) continue;
      const dir = path.join(VISUAL_BASELINE_DIR, app.name, scenario.name);
      const meta = await readMetaFile(dir);
      for (const entry of Object.values(meta.shots)) {
        rows.push({
          app: entry.app,
          scenario: entry.scenario,
          shot: entry.shot,
          key: entry.key,
          file: path.relative(ROOT, path.join(dir, entry.file)).split(path.sep).join("/"),
          width: entry.width,
          height: entry.height,
          created_at: entry.created_at,
          promoted_from: entry.promoted_from,
        });
      }
    }
  }
  return rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
}
