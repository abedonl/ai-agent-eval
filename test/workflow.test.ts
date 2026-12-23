import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { buildReproArgs, buildVerifyArgs, JobArgError } from "../src/admin/job-args.ts";
import { startAdminServer } from "../src/admin/server.ts";

describe("workflow job arguments", () => {
  it("replays a run from its directory with the original seed source", () => {
    expect(buildReproArgs({ runDir: "eval/runs/demo-desktop/run-1" })).toEqual({
      command: "repro",
      args: ["--run-dir", "eval/runs/demo-desktop/run-1"],
    });
    expect(() => buildReproArgs({})).toThrow(JobArgError);
  });

  it("confirms a finding with a bounded trial count", () => {
    expect(buildVerifyArgs({ findingsFile: "eval/ab/v1/findings.json", findingId: "F-1", n: 5 })).toEqual({
      command: "verify",
      args: ["--findings", "eval/ab/v1/findings.json", "--finding", "F-1", "--n", "5"],
    });
    expect(buildVerifyArgs({ findingsFile: "f.json", findingId: "F-1", n: 99 }).args.at(-1)).toBe("10");
    expect(() => buildVerifyArgs({ findingsFile: "f.json" })).toThrow(/缺少发现文件/);
  });
});

describe("workflow console endpoints", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const started = await startAdminServer({ port: 0 });
    server = started.server;
    base = started.url;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = async (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("lists findings from every findings.json with verification state", async () => {
    const response = await fetch(`${base}/api/findings`);
    expect(response.status).toBe(200);
    const rows = (await response.json()) as Array<{ finding_id: string; file: string; status: string }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.file.endsWith("findings.json"))).toBe(true);
    expect(rows.some((row) => row.finding_id === "F-97629762" && row.status === "open")).toBe(true);
  });

  it("lists baselines without requiring any", async () => {
    const response = await fetch(`${base}/api/baselines`);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { records: unknown[] };
    expect(Array.isArray(payload.records)).toBe(true);
  });

  it("rejects baseline/regress requests for an unknown run", async () => {
    const baseline = await post("/api/baselines", { run_id: "does-not-exist" });
    expect(baseline.status).toBe(404);
    const regress = await post("/api/regress", { run_id: "does-not-exist" });
    expect(regress.status).toBe(404);
  });

  it("rejects invalid finding status and paths outside eval", async () => {
    const status = await post("/api/findings/status", {
      file: "eval/ab/debounce-v1/findings.json", finding_id: "F-97629762", status: "done",
    });
    expect(status.status).toBe(400);
    const traversal = await post("/api/findings/status", {
      file: "findings.json", finding_id: "F-97629762", status: "fixed",
    });
    expect(traversal.status).toBe(403);
  });

  it("does not start repro/verify jobs for missing evidence", async () => {
    const repro = await post("/api/jobs", { kind: "repro", run_id: "does-not-exist" });
    expect(repro.status).toBe(404);
    const verify = await post("/api/jobs", { kind: "verify", findings_file: "findings.json", finding_id: "F-97629762" });
    expect(verify.status).toBe(403);
    const missing = await post("/api/jobs", {
      kind: "verify", findings_file: "eval/ab/debounce-v1/findings.json", finding_id: "F-does-not-exist",
    });
    expect(missing.status).toBe(404);
  });
});
