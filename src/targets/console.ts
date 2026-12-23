import type { TargetRecord } from "./registry.ts";

/**
 * The console auto-discovers itself when someone browses it; that is not a test target.
 * Shared by the catalog (which hides it) and the overview counters (which must not count it),
 * otherwise the nav badge disagrees with the list.
 */
export function isConsoleItself(target: Pick<TargetRecord, "url">): boolean {
  if (!target.url) return false;
  try {
    const url = new URL(target.url);
    const port = Number(process.env.ADMIN_PORT ?? 4700);
    return (url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.port === String(port);
  } catch {
    return false;
  }
}
