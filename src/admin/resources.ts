import type { JobRecord } from "./jobs.ts";

/**
 * Resource keys for same-machine isolation. Two jobs may run together only when their key
 * sets do not intersect. Keys describe physical contention, not business identity:
 *
 * - `desktop` — the Windows foreground window / computer-use session is a single global
 *   resource. Desktop automation cannot be split across jobs on one machine.
 * - `port:<n>` — the managed demo API binds a fixed port and calls /api/reset on start.
 *   Two runs on the same port would wipe each other's state.
 * - `app:<id>` — a web target shares browser storage state and seeded backend data, so
 *   concurrent runs on the same target can observe each other's writes.
 * - `browser` — a Playwright instance is a `globalThis` singleton within one process;
 *   kept here for completeness so in-process runners can opt into the same lock table.
 * - `origin:<host>` — smart discovery crawls share rate limits and login state per host.
 *
 * An empty key set means "no known contention" and the job may run whenever a slot is free.
 */

export interface ResourceInput {
  kind?: JobRecord["kind"];
  app?: string;
  scenarioId?: string;
  /** Discovery target: URL or executable path. */
  url?: string;
  executable?: string;
  /** Managed demo API base URL, only relevant when the harness starts the environment. */
  apiBaseUrl?: string;
  /** Target platform, when known to the caller. */
  platform?: "web" | "desktop";
}

function portOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return null;
  }
}

function hostOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Derive lock keys from job input. Pure so it can be unit-tested without spawning. */
export function resourceKeysFor(input: ResourceInput): string[] {
  const keys = new Set<string>();

  if (input.kind === "discover") {
    if (input.executable) keys.add("desktop");
    const host = hostOf(input.url);
    if (host) keys.add(`origin:${host}`);
    return [...keys].sort();
  }

  if (input.platform === "desktop") keys.add("desktop");
  // A managed desktop environment binds api_base_url; a web target may share seeded state.
  const port = portOf(input.apiBaseUrl);
  if (port) keys.add(`port:${port}`);
  if (input.app) keys.add(`app:${input.app}`);
  else if (input.scenarioId) keys.add(`scenario:${input.scenarioId}`);

  return [...keys].sort();
}

/** Exposed for API/UI: group keys by dimension for display. */
export function describeResources(keys: string[]): string {
  return keys.length ? keys.join(" · ") : "无独占资源";
}
