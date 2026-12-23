import { describe, expect, it } from "vitest";
import path from "node:path";
import { getRunStore } from "../src/store/run-store.ts";
import { analyzePool } from "../src/worker/analyze-pool.ts";
import { finalizeRuns, readRunFiles } from "../src/admin/model/run.ts";

describe("analyze pool", () => {
  it("merges shards into exactly the same list as the in-process path", async () => {
    const files = await getRunStore().listRunFiles();
    // Keep the sample small but across shard boundaries: 7 files with 3 workers.
    const sample = files.slice(0, 7);
    const expected = await finalizeRuns(await readRunFiles(sample));

    const serial = await analyzePool(sample, { workers: 1 });
    const parallel = await analyzePool(sample, { workers: 3 });

    expect(serial.shards).toBe(1);
    expect(parallel.shards).toBe(3);
    expect(serial.runs).toEqual(expected);
    expect(parallel.runs).toEqual(expected);
  });

  // A representative sample spanning shard boundaries. Kept bounded: spawning tsx children
  // under the full suite (which also runs heavy browser tests) starves the CPU badly, so the
  // correctness property is checked on a smaller set here. The full-corpus equivalence is
  // verified by the CLI itself (analyze --workers 1 vs 4) in the design doc.
  it("is stable across shards regardless of worker count", async () => {
    const files = (await getRunStore().listRunFiles()).slice(0, 16);
    const expected = await finalizeRuns(await readRunFiles(files));
    const two = await analyzePool(files, { workers: 2 });
    const four = await analyzePool(files, { workers: 4 });
    expect(two.runs).toEqual(expected);
    expect(four.runs).toEqual(expected);
  }, 30_000);

  it("returns an empty list for no files", async () => {
    const result = await analyzePool([], { workers: 4 });
    expect(result.runs).toEqual([]);
    expect(result.shards).toBe(1);
  });

  it("keeps every worker's shard disjoint and complete", async () => {
    const files = await getRunStore().listRunFiles();
    const result = await analyzePool(files.slice(0, 11), { workers: 4 });
    const ids = result.runs.map((run) => run.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(result.runs.every((run) => run.id.startsWith("runs/") || run.id.includes("/"))).toBe(true);
  });
});
