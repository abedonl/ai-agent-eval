import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { AppConfigSchema, ExpectSchema, type AppConfig } from "../src/config/schema.ts";
import { evaluateExpect } from "../src/oracle/hard.ts";
import { captureDeltaBaselines, computeEnvFingerprint, runFixturePhase } from "../src/run/fixtures.ts";

let server: Server;
let base: string;
let total = 0;
let seedCalls = 0;
let teardownCalls = 0;
let brokenTeardownCalls = 0;
let failReset = false;

const app = (overrides: Record<string, unknown> = {}): AppConfig =>
  AppConfigSchema.parse({
    id: "fixture-test",
    kind: "web",
    url: "http://127.0.0.1",
    api_base_url: base,
    feature: "test",
    action_mode: "physical",
    admission_target: "hybrid",
    validation_delay_ms: 0,
    managed_env: false,
    ui_labels: {},
    expect: [],
    ...overrides,
  });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    if (url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "v3" }));
      return;
    }
    if (url.pathname === "/api/count") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total }));
      return;
    }
    if (url.pathname === "/api/reset") {
      if (failReset) {
        res.writeHead(500);
        res.end("nope");
        return;
      }
      total = 0;
      res.writeHead(200);
      res.end("{}");
      return;
    }
    if (url.pathname === "/api/seed") {
      seedCalls += 1;
      total = 2;
      res.writeHead(201);
      res.end(JSON.stringify({ phone: url.searchParams.get("phone") }));
      return;
    }
    if (url.pathname === "/api/teardown") {
      teardownCalls += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === "/api/broken-teardown") {
      brokenTeardownCalls += 1;
      res.writeHead(500);
      res.end("cleanup failed");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test server");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("fixture schema", () => {
  it("defaults to no fixtures, so historical apps keep their behaviour", () => {
    const parsed = app();
    expect(parsed.fixtures).toEqual({ reset: [], seed: [], teardown: [] });
  });

  it("accepts a delta assertion with an increment rule and rejects an empty one", () => {
    const ok = ExpectSchema.safeParse({ type: "http_delta", method: "GET", url: "/api/count", json_path: "$.total", eq: 1 });
    expect(ok.success).toBe(true);
    const bad = ExpectSchema.safeParse({ type: "http_delta", method: "GET", url: "/api/count", json_path: "$.total" });
    expect(bad.success).toBe(false);
  });
});

describe("fixture execution", () => {
  it("runs reset then seed with run-id placeholders substituted", async () => {
    total = 99;
    const fixtureApp = app({
      fixtures: {
        reset: [{ method: "POST", url: "/api/reset" }],
        seed: [{ method: "POST", url: "/api/seed?phone={run_suffix}", expect_status: [201] }],
        teardown: [],
      },
    });
    await runFixturePhase(fixtureApp, "reset", base, "run-ABC-123");
    const seeded = await runFixturePhase(fixtureApp, "seed", base, "run-ABC-123");
    expect(total).toBe(2);
    expect(seedCalls).toBeGreaterThan(0);
    expect(seeded[0]?.url).toBe("/api/seed?phone=runabc123");
    expect(seeded[0]?.status).toBe(201);
  });

  it("throws on a failing reset step with the partial evidence attached", async () => {
    failReset = true;
    const fixtureApp = app({ fixtures: { reset: [{ method: "POST", url: "/api/reset" }], seed: [], teardown: [] } });
    await expect(runFixturePhase(fixtureApp, "reset", base, "run-x")).rejects.toMatchObject({
      message: expect.stringContaining("reset 夹具 reset #1 失败"),
    });
    try {
      await runFixturePhase(fixtureApp, "reset", base, "run-x");
    } catch (error) {
      const results = (error as { results: Array<{ status: number | null; ok: boolean }> }).results;
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ ok: false, status: 500 });
    }
    failReset = false;
  });

  it("teardown records failures without throwing", async () => {
    const fixtureApp = app({ fixtures: { reset: [], seed: [], teardown: [{ method: "POST", url: "/api/broken-teardown" }] } });
    const results = await runFixturePhase(fixtureApp, "teardown", base, "run-y", "record");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: false, status: 500, phase: "teardown" });
    expect(brokenTeardownCalls).toBeGreaterThan(0);
  });
});

describe("delta assertion", () => {
  it("compares against the captured baseline, not an absolute count", async () => {
    total = 40;
    const assertion = { type: "http_delta" as const, method: "GET", url: "/api/count", json_path: "$.total", eq: 1 };
    const captured = await captureDeltaBaselines([assertion], base);
    expect(captured.baselines["GET|/api/count|$.total"]).toBe(40);
    total = 41;
    const passed = await evaluateExpect(assertion, { base, baselines: captured.baselines });
    expect(passed.ok).toBe(true);
    expect(passed.detail).toContain("delta 1");
    total = 42;
    const failed = await evaluateExpect(assertion, { base, baselines: captured.baselines });
    expect(failed.ok).toBe(false);
  });

  it("fails closed when the baseline is missing", async () => {
    const assertion = { type: "http_delta" as const, method: "GET", url: "/api/count", json_path: "$.total", gte: 0 };
    const result = await evaluateExpect(assertion, { base, baselines: {} });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("baseline unavailable");
  });
});

describe("environment fingerprint", () => {
  it("is stable across runs but changes with fixture definitions", async () => {
    const first = await computeEnvFingerprint(app(), base);
    const second = await computeEnvFingerprint(app(), base);
    expect(first).toEqual(second);
    expect(first.api_version).toBe("v3");
    const changed = await computeEnvFingerprint(app({ fixtures: { reset: [{ method: "POST", url: "/api/reset" }], seed: [], teardown: [] } }), base);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
  });
});
