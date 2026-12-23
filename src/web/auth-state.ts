import { stat } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";

/**
 * Persisted login state ("A" of the login plan).
 *
 * A third-party site cannot be provisioned through an API and its login needs a human (captcha,
 * SMS, QR). Capturing Playwright's storageState once and replaying it on every run is the only
 * way to keep those targets unattended. The state file is a credential: it lives under
 * eval/auth/, is never printed, and each run records only its path and age.
 */

export interface AuthConfigLike {
  /** storageState JSON captured by `npm run auth`. Relative paths resolve from the repo root. */
  storage_state: string;
  /** Warn (not fail) when the capture is older than this; most sites expire sessions in days. */
  max_age_hours?: number;
}

export interface ResolvedAuthState {
  /** Absolute path to the storageState file. */
  file: string;
  age_hours: number;
  /** True when max_age_hours is set and exceeded: the session may already be dead. */
  stale: boolean;
}

/** Conventional location so an app can opt in before the file exists. */
export function defaultStorageStateFile(appId: string): string {
  return path.join("eval", "auth", `${appId}.json`);
}

export function storageStatePath(file: string): string {
  return path.isAbsolute(file) ? file : path.resolve(ROOT, file);
}

/**
 * Resolve the configured state file. A declared-but-missing file is a setup error, not a
 * product result: it must stop the run with a message that says how to create it, otherwise
 * every run silently degrades into "login wall" and the operator never learns why.
 */
export async function resolveAuthState(
  app: { id: string; auth?: AuthConfigLike },
): Promise<ResolvedAuthState | null> {
  // A session captured through the console's login window is saved to the conventional file.
  // Reuse it even when the target has no explicit `auth` config: otherwise a human logs in,
  // the file is written, and the very next run still opens anonymously and raises the gate
  // again — the "我已经登录了为什么还要登录" loop. An explicit config still wins and is
  // validated strictly so a typo stays a setup error instead of silently going anonymous.
  const explicit = Boolean(app.auth);
  const file = explicit
    ? storageStatePath(app.auth!.storage_state)
    : storageStatePath(defaultStorageStateFile(app.id));
  let info;
  try {
    info = await stat(file);
  } catch {
    if (explicit) {
      throw new Error(
        `登录态文件不存在：${file}。先执行 npm run auth -- --app ${app.id} 完成一次人工登录，再重跑。`,
      );
    }
    return null;
  }
  const ageHours = Math.max(0, (Date.now() - info.mtimeMs) / 3_600_000);
  return {
    file,
    age_hours: Math.round(ageHours * 10) / 10,
    stale: app.auth?.max_age_hours !== undefined && ageHours > app.auth.max_age_hours,
  };
}
