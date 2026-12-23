import { access } from "node:fs/promises";

/**
 * Small async primitives shared by the web driver and the login gates.
 * They used to be copy-pasted per module; one copy now, so timing/existence semantics
 * cannot drift between the run path and the console path.
 */

/** Failsafe timer; never rejects. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when the path exists. Any access error reads as "false": callers only use this as a gate. */
export async function pathExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
