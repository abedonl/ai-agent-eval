import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { FsRunStore, getRunStore, resetRunStore, setRunStore, type RunStore } from "../src/store/run-store.ts";
import { readRunFiles } from "../src/admin/model/run.ts";

describe("RunStore", () => {
  afterEach(() => resetRunStore());

  it("defaults to the filesystem store and discovers real run files", async () => {
    expect(getRunStore()).toBeInstanceOf(FsRunStore);
    const files = await getRunStore().listRunFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file.endsWith("run.json"))).toBe(true);
  });

  it("reads a run record through the injected store, not the filesystem", async () => {
    const seen: string[] = [];
    const fake: RunStore = {
      listRunFiles: async () => ["C:/fake/batch/r1/run.json"],
      readRun: async (file) => {
        seen.push(file);
        return { run_id: "r1", outcome: "achieved", scenario: { id: "s1" } };
      },
    };
    setRunStore(fake);
    const runs = await readRunFiles(await getRunStore().listRunFiles());
    expect(seen).toEqual(["C:/fake/batch/r1/run.json"]);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.run_id).toBe("r1");
    expect(runs[0]!.state).toBe("achieved");
    expect(runs[0]!.id).toBe(path.relative(path.join(process.cwd(), "eval"), "C:/fake/batch/r1").replace(/\\/g, "/"));
  });

  it("skips a half-written run file without failing the batch", async () => {
    setRunStore({
      listRunFiles: async () => ["a/run.json", "b/run.json"],
      readRun: async (file) => {
        if (file === "a/run.json") throw new Error("truncated");
        return { run_id: "b", outcome: "achieved" };
      },
    });
    const runs = await readRunFiles(["a/run.json", "b/run.json"]);
    expect(runs.map((run) => run.run_id)).toEqual(["b"]);
  });
});
