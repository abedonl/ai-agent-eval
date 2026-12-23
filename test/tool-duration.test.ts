import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  emptyToolDuration,
  summarizeReceipts,
  summarizeToolDurations,
} from "../src/metrics/tool-duration.ts";

const receipt = (tool: string, duration_ms: number) => ({ type: "receipt", payload: { tool, duration_ms } });

describe("tool duration attribution", () => {
  it("returns an empty summary for a trace with no receipts", () => {
    const s = summarizeReceipts([{ type: "observe", payload: { tool: "computer_read" } }], 30_000);
    expect(s).toEqual(emptyToolDuration(30_000));
    expect(s.unattributed_ms).toBe(30_000);
    expect(s.share_of_agent).toBe(0);
  });

  it("groups receipts by tool and computes p50 / p95 / share / unattributed", () => {
    const s = summarizeReceipts([
      receipt("computer_click", 100),
      receipt("computer_click", 200),
      receipt("computer_click", 900),
      receipt("computer_type", 50),
      receipt("computer_read", 10),
    ], 2_000);
    expect(s.n).toBe(5);
    expect(s.total_ms).toBe(1260);
    expect(s.p50_ms).toBe(100);
    expect(s.p95_ms).toBe(900);
    expect(s.max_ms).toBe(900);
    expect(s.share_of_agent).toBe(0.63);
    expect(s.unattributed_ms).toBe(740);
    expect(s.by_tool[0]).toEqual({
      tool: "computer_click", calls: 3, total_ms: 1200, p50_ms: 200, p95_ms: 900, max_ms: 900,
    });
  });

  it("ignores zero, negative, NaN and untyped receipts", () => {
    const s = summarizeReceipts([
      receipt("computer_click", 0),
      receipt("computer_click", -5),
      receipt("computer_click", Number.NaN),
      { type: "receipt", payload: { duration_ms: 500 } },
      { type: "intent", payload: { tool: "computer_click", duration_ms: 500 } },
      receipt("computer_type", 40),
    ], 1000);
    expect(s.n).toBe(1);
    expect(s.total_ms).toBe(40);
    expect(s.by_tool.map((row) => row.tool)).toEqual(["computer_type"]);
  });

  it("never reports a negative remainder when tool time exceeds agent_ms", () => {
    const s = summarizeReceipts([receipt("computer_click", 5_000)], 1_000);
    expect(s.unattributed_ms).toBe(0);
    expect(s.share_of_agent).toBe(5);
  });

  it("tolerates a truncated tail line and a missing trace file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "tool-duration-"));
    const file = path.join(dir, "trace.jsonl");
    await writeFile(file, [
      JSON.stringify(receipt("computer_click", 120)),
      JSON.stringify(receipt("computer_type", 80)),
      '{"type":"receipt","payload":{"tool":"computer_click"',
    ].join("\n"));
    const s = await summarizeToolDurations(file, 1_000);
    expect(s.n).toBe(2);
    expect(s.total_ms).toBe(200);
    expect((await summarizeToolDurations(path.join(dir, "missing.jsonl"), 500)).n).toBe(0);
  });
});
