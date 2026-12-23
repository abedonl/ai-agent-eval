import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resetRunArtifacts, RUN_APPEND_FILES } from "../src/run/artifacts.ts";
import { TraceRecorder } from "../src/trace/recorder.ts";

/**
 * A run directory can be reused (canary replay, `--out` onto an existing run). `run.json` is
 * overwritten, but trace/feedback/safety logs are append-only, so a second run used to land
 * *behind* the first one in the same file. The file stays valid JSONL, which is why the bug went
 * unnoticed until a canary trace held 81 lines of an 11-27 run followed by 70 lines of a 12-07
 * run and every reader merged them.
 */

async function tmp(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "eval-artifacts-"));
}

describe("resetRunArtifacts", () => {
  it("empties the append-only files and reports what was dropped", async () => {
    const dir = await tmp();
    for (const name of RUN_APPEND_FILES) {
      await writeFile(path.join(dir, name), "old\n", "utf8");
    }
    const cleared = await resetRunArtifacts(dir);
    expect(cleared).toHaveLength(RUN_APPEND_FILES.length);
    expect(cleared[0]).toContain("trace.jsonl");
    for (const name of RUN_APPEND_FILES) {
      expect(await readFile(path.join(dir, name), "utf8")).toBe("");
    }
  });

  it("leaves the run summary and foreign files alone", async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, "trace.jsonl"), "old\n", "utf8");
    await writeFile(path.join(dir, "run.json"), "{\"run_id\":\"previous\"}\n", "utf8");
    await writeFile(path.join(dir, "screenshot.png"), "png", "utf8");
    await resetRunArtifacts(dir);
    expect(await readFile(path.join(dir, "run.json"), "utf8")).toContain("previous");
    expect(await readFile(path.join(dir, "screenshot.png"), "utf8")).toBe("png");
  });

  it("says nothing when the directory is fresh, so a replay is distinguishable", async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, "trace.jsonl"), "", "utf8");
    expect(await resetRunArtifacts(dir)).toEqual([]);
  });

  it("tolerates a missing directory entry instead of throwing", async () => {
    const dir = path.join(await tmp(), "nested");
    await mkdir(dir, { recursive: true });
    await expect(resetRunArtifacts(dir)).resolves.toEqual([]);
  });
});

describe("TraceRecorder", () => {
  it("truncates an existing trace on the first write instead of appending to another run", async () => {
    const dir = await tmp();
    const file = path.join(dir, "trace.jsonl");
    await writeFile(file, `${JSON.stringify({ run_id: "previous" })}\n`, "utf8");

    const recorder = new TraceRecorder("current", "session", file);
    await recorder.record({ actor: "env", type: "note", payload: { text: "first" } });

    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).run_id).toBe("current");
  });

  it("appends the rest of the run in order", async () => {
    const dir = await tmp();
    const file = path.join(dir, "trace.jsonl");
    const recorder = new TraceRecorder("run", "session", file);
    await recorder.record({ actor: "env", type: "note", payload: { index: 1 } });
    await recorder.record({ actor: "env", type: "note", payload: { index: 2 } });
    const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.payload.index)).toEqual([1, 2]);
    expect(new Set(lines.map((line) => line.run_id))).toEqual(new Set(["run"]));
  });

  it("keeps every queued write when records are not awaited one by one", async () => {
    const dir = await tmp();
    const file = path.join(dir, "trace.jsonl");
    await writeFile(file, "stale\n", "utf8");
    const recorder = new TraceRecorder("run", "session", file);
    await Promise.all([
      recorder.record({ actor: "env", type: "note", payload: { index: 1 } }),
      recorder.record({ actor: "env", type: "note", payload: { index: 2 } }),
      recorder.record({ actor: "env", type: "note", payload: { index: 3 } }),
    ]);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.some((line) => line.includes("stale"))).toBe(false);
  });
});
