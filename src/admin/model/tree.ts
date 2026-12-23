import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { EVAL_DIR, relFromEval, relFromRoot } from "../paths.ts";

/** Read model for the behaviour-tree file list (`eval/trees/**` plus per-discovery trees). */

export interface TreeFile {
  name: string;
  path: string;
  size: number;
  mtime: string;
  group: string;
}

export async function listTrees(): Promise<TreeFile[]> {
  const files = new Set<string>();
  async function collectTreeDir(current: string, depth: number): Promise<void> {
    if (depth > 3) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await collectTreeDir(full, depth + 1);
      else if (entry.name.endsWith(".html")) files.add(full);
    }
  }
  await collectTreeDir(path.join(EVAL_DIR, "trees"), 0);
  for (const entry of await readdir(path.join(EVAL_DIR, "discover"), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const file = path.join(EVAL_DIR, "discover", entry.name, "tree.html");
    if (await stat(file).then((info) => info.isFile()).catch(() => false)) files.add(file);
  }
  const out: TreeFile[] = [];
  for (const file of files) {
    const info = await stat(file);
    out.push({
      name: path.basename(file),
      path: relFromRoot(file),
      size: info.size,
      mtime: info.mtime.toISOString(),
      group: relFromEval(path.dirname(file)),
    });
  }
  return out.sort((a, b) => b.mtime.localeCompare(a.mtime));
}
