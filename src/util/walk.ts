import { readdir } from "node:fs/promises";
import path from "node:path";

export interface WalkOptions {
  /** Directory recursion limit; experiment batches nest runs nine levels deep. */
  maxDepth?: number;
  /** Directory names never descended into. */
  skip?: Set<string>;
}

/** Depth-limited search for files with an exact name; a missing directory yields nothing. */
export async function walkFiles(
  root: string,
  name: string,
  options: WalkOptions = {},
  depth = 0,
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? 12;
  if (depth > maxDepth) return [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (options.skip?.has(entry.name)) continue;
      found.push(...(await walkFiles(full, name, options, depth + 1)));
    } else if (entry.name === name) {
      found.push(full);
    }
  }
  return found;
}
