import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import {
  ApiCaseSchema,
  JsonSchemaSubsetSchema,
  apiVars,
  gateApiCase,
  renderApiRequest,
  renderApiText,
  runApiCase,
  summarizeApiCases,
  validateJsonSchema,
  type ApiCase,
} from "../src/api/contract.ts";
import { ScenarioSchema } from "../src/persona/schema.ts";
import { DenyRulesSchema, SafetyConfigSchema, type SafetyConfig } from "../src/config/schema.ts";
import { mergeDenyRules } from "../src/safety/actions.ts";
import { loadScenario } from "../src/config/load.ts";
import { contractCoverage } from "../src/api/coverage.ts";
import { toJunitCase } from "../src/ci/junit.ts";

let server: Server;
let base: string;
let orders: Array<{ order_no: string; phone: string }> = [];
let posts = 0;
let idempotent = true;

const json = (res: import("node:http").ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
};

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
    if (url.pathname === "/api/health") return json(res, 200, { ok: true, version: "test-1" });
    if (req.method === "GET" && url.pathname === "/api/orders") {
      return json(res, 200, { orders, total: orders.length, rejected_total: 0, dropped_total: 0 });
    }
    if (req.method === "POST" && url.pathname === "/api/orders") {
      posts += 1;
      const phone = String(body.phone ?? "");
      if (!/^1\d{10}$/.test(phone)) return json(res, 400, { error: "输入有误" });
      if (idempotent) {
        const existing = orders.find((order) => order.phone === phone);
        if (existing) return json(res, 200, existing);
      }
      const order = { order_no: `ORD-${1000 + orders.length + 1}`, phone };
      orders.push(order);
      return json(res, 201, order);
    }
    if (req.method === "DELETE" && url.pathname === "/api/zap") {
      return json(res, 204, {});
    }
    json(res, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test server");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const vars = (): Record<string, string> => apiVars({
  runId: "api-run-Abc1234567",
  seed: 7,
  data: { phone: "19533617827", edge_inputs: { invalid_phone: "12345", long_text: "x".repeat(20) } },
});

const caseOf = (raw: unknown): ApiCase => ApiCaseSchema.parse(raw);

const reset = (): void => {
  orders = [];
  posts = 0;
  idempotent = true;
};

describe("api case schema", () => {
  it("fills defaults so a minimal case is a plain GET", () => {
    const parsed = caseOf({ id: "ping", request: { url: "/api/health" }, expect: { status: 200 } });
    expect(parsed.request.method).toBe("GET");
    expect(parsed.request.timeout_ms).toBe(15_000);
    expect(parsed.expect.json).toEqual([]);
    expect(parsed.expect.headers).toEqual({});
  });

  it("rejects a field check with no comparison and a schema with no constraint", () => {
    expect(ApiCaseSchema.safeParse({
      id: "x", request: { url: "/api/health" }, expect: { status: 200, json: [{ path: "$.ok" }] },
    }).success).toBe(false);
    expect(JsonSchemaSubsetSchema.safeParse({ type: "object" }).success).toBe(true);
    expect(JsonSchemaSubsetSchema.safeParse({ properties: {} }).success).toBe(false);
  });

  it("keeps api cases exclusive with fixed steps and with the model judge", () => {
    const base = {
      id: "both",
      app: "demo-desktop",
      feature: "order.api",
      platform: "desktop",
      mode: "api",
      persona_refs: ["p-lowtech-lowpatience-search"],
      seed: 1,
      goal: "校验接口",
      action_mode: "physical",
    };
    const apiCase = { id: "health", request: { url: "/api/health" }, expect: { status: 200 } };
    expect(ScenarioSchema.safeParse({ ...base, api: [apiCase] }).success).toBe(true);
    expect(ScenarioSchema.safeParse({ ...base, api: [apiCase], steps: [{ action: "waitFor", ms: 1 }] }).success).toBe(false);
    expect(ScenarioSchema.safeParse({
      ...base,
      api: [apiCase],
      goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
    }).success).toBe(false);
    expect(ScenarioSchema.safeParse({ ...base, api: [apiCase, apiCase] }).success).toBe(false);
  });

  it("summarises contract coverage and names the missing status class", async () => {
    const coverage = await contractCoverage();
    const row = coverage.scenarios.find((item) => item.scenario === "api-demo-contract");
    expect(row?.cases).toHaveLength(7);
    expect(row?.status_classes).toEqual([2, 4]);
    expect(coverage.totals.by_status["400"]).toBeGreaterThan(0);
    // The demo backend has no 5xx path, and the report must say so instead of implying coverage.
    expect(coverage.gaps.join(" ")).toContain("5xx");
  });

  it("loads the shipped contract scenarios with their declared cases", async () => {
    const contract = await loadScenario("api-demo-contract");
    expect(contract.mode).toBe("api");
    expect(contract.api.map((item) => item.id)).toContain("create-invalid-phone");
    const idempotentScenario = await loadScenario("api-demo-idempotent");
    expect(idempotentScenario.api[0]?.idempotency?.count?.delta).toBe(1);
  });
});

describe("request rendering", () => {
  it("substitutes run and persona data in url, headers and body", () => {
    const request = renderApiRequest(
      {
        method: "POST",
        url: "/api/orders?run={run_suffix}",
        headers: { "x-run": "{run_id}" },
        body: { phone: "{phone}" },
        timeout_ms: 1000,
      },
      vars(),
    );
    expect(request.url).toBe("/api/orders?run=abc1234567");
    expect(request.headers["x-run"]).toBe("api-run-Abc1234567");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request.body!)).toEqual({ phone: "19533617827" });
    expect(renderApiText("{seed}", vars())).toBe("7");
    // Boundary inputs come from the persona, so a 4xx case sends what the UI variant would type.
    expect(renderApiText("{invalid_phone}", vars())).toBe("12345");
    // An undefined placeholder stays literal so the caller can report it, instead of sending "".
    expect(renderApiText("{nope}", vars())).toBe("{nope}");
  });

  it("sends a string body verbatim and keeps an explicit content-type", () => {
    const request = renderApiRequest(
      { method: "POST", url: "/x", headers: { "Content-Type": "text/plain" }, body: "phone={phone}", timeout_ms: 1000 },
      vars(),
    );
    expect(request.body).toBe("phone=19533617827");
    expect(Object.keys(request.headers)).toHaveLength(1);
  });
});

describe("json schema subset", () => {
  const schema = JsonSchemaSubsetSchema.parse({
    type: "object",
    required: ["orders", "total"],
    properties: {
      total: { type: "integer" },
      orders: { type: "array", items: { type: "object", required: ["order_no"], properties: { order_no: { type: "string" } } } },
    },
  });

  it("accepts a matching body and treats integer as a number", () => {
    expect(validateJsonSchema({ total: 2, orders: [{ order_no: "ORD-1" }] }, schema)).toEqual([]);
    // `integer` is a number, so an int value satisfies `type: number`; the reverse is not true.
    expect(validateJsonSchema(2, { type: "number" })).toHaveLength(0);
    expect(validateJsonSchema(2, { type: "integer" })).toHaveLength(0);
    expect(validateJsonSchema(2.5, { type: "integer" })).toHaveLength(1);
  });

  it("names the path of every violation instead of one generic message", () => {
    const issues = validateJsonSchema({ total: "2", orders: [{ phone: "1" }] }, schema);
    expect(issues.map((issue) => issue.path)).toEqual(["$.total", "$.orders[0].order_no"]);
    expect(issues[0]?.message).toContain("应为 integer");
  });

  it("checks enum and array bounds", () => {
    const bounded = JsonSchemaSubsetSchema.parse({ type: "array", min_items: 2, max_items: 3, items: { enum: ["a", "b"] } });
    expect(validateJsonSchema(["a", "b"], bounded)).toEqual([]);
    expect(validateJsonSchema(["a"], bounded)[0]?.message).toContain("< 2");
    expect(validateJsonSchema(["a", "b", "c", "a"], bounded)[0]?.message).toContain("> 3");
    expect(validateJsonSchema(["a", "z"], bounded)[0]?.path).toBe("$[1]");
  });
});

describe("case execution", () => {
  it("passes a 201 with schema, field and header checks", async () => {
    reset();
    const result = await runApiCase(
      caseOf({
        id: "create",
        request: { method: "POST", url: "/api/orders", body: { phone: "{phone}" } },
        expect: {
          status: 201,
          headers: { "content-type": "application/json" },
          schema: { type: "object", required: ["order_no", "phone"], properties: { order_no: { type: "string" } } },
          json: [{ path: "$.phone", eq: "{phone}" }, { path: "$.order_no", exists: true }],
        },
      }),
      { base, vars: vars() },
    );
    expect(result.ok).toBe(true);
    expect(result.status).toBe(201);
    expect(result.checks.map((check) => check.id)).toContain("schema");
    expect(result.detail).toContain("HTTP 201");
  });

  it("records the 4xx matrix as results, not exceptions", async () => {
    reset();
    const invalid = await runApiCase(
      caseOf({ id: "bad", request: { method: "POST", url: "/api/orders", body: { phone: "12345" } }, expect: { status: 400, json: [{ path: "$.error", eq: "输入有误" }] } }),
      { base, vars: vars() },
    );
    expect(invalid.ok).toBe(true);
    expect(invalid.status).toBe(400);

    const wrongStatus = await runApiCase(
      caseOf({ id: "wrong", request: { method: "GET", url: "/api/orders" }, expect: { status: 404 } }),
      { base, vars: vars() },
    );
    expect(wrongStatus.ok).toBe(false);
    expect(wrongStatus.detail).toContain("status");
    expect(wrongStatus.status).toBe(200);
  });

  it("reports the failing schema path in the check detail", async () => {
    reset();
    const result = await runApiCase(
      caseOf({
        id: "schema-miss",
        request: { method: "GET", url: "/api/orders" },
        expect: { status: 200, schema: { type: "object", required: ["total"], properties: { total: { type: "string" } } } },
      }),
      { base, vars: vars() },
    );
    expect(result.ok).toBe(false);
    const schemaCheck = result.checks.find((check) => check.id === "schema");
    expect(schemaCheck?.detail).toContain("$.total");
  });

  it("turns a transport failure into a failed case with no status", async () => {
    const result = await runApiCase(
      caseOf({ id: "down", request: { method: "GET", url: "/api/health", timeout_ms: 500 }, expect: { status: 200 } }),
      { base: "http://127.0.0.1:9", vars: vars() },
    );
    expect(result.ok).toBe(false);
    expect(result.status).toBeNull();
    expect(result.detail).toContain("请求失败");
  });

  it("does not send a blocked request and says which policy stopped it", async () => {
    reset();
    const result = await runApiCase(
      caseOf({ id: "zap", request: { method: "DELETE", url: "/api/zap" }, expect: { status: 204 } }),
      { base, vars: vars(), gate: { block: true, detail: "不可逆动作，策略禁止：DELETE /api/zap" } },
    );
    expect(result.blocked).toBe(true);
    expect(result.ok).toBe(false);
    expect(posts).toBe(0);
    expect(result.status).toBeNull();
  });

  it("fails a case whose placeholder was never defined, without sending it", async () => {
    reset();
    const result = await runApiCase(
      caseOf({ id: "typo", request: { method: "POST", url: "/api/orders", body: { phone: "{phne}" } }, expect: { status: 201 } }),
      { base, vars: vars() },
    );
    expect(result.ok).toBe(false);
    expect(result.checks[0]?.detail).toContain("{phne}");
    expect(posts).toBe(0);
  });
});

describe("idempotency probe", () => {
  it("passes when the duplicate returns the same resource and the count only moves once", async () => {
    reset();
    const result = await runApiCase(
      caseOf({
        id: "twice",
        request: { method: "POST", url: "/api/orders", body: { phone: "{phone}" } },
        expect: { status: 201 },
        // A dedupe may answer 200 instead of 201, so the accepted statuses are declared, not inferred.
        idempotency: { expect_status: [200, 201], same_paths: ["$.order_no"], count: { url: "/api/orders", json_path: "$.total", delta: 1 } },
      }),
      { base, vars: vars() },
    );
    expect(result.ok).toBe(true);
    const ids = result.checks.map((check) => check.id);
    expect(ids).toContain("idempotency:status");
    expect(ids).toContain("idempotency:count");
  });

  it("fails when the backend creates a second resource instead", async () => {
    reset();
    idempotent = false;
    const result = await runApiCase(
      caseOf({
        id: "twice",
        request: { method: "POST", url: "/api/orders", body: { phone: "{phone}" } },
        expect: { status: 201 },
        idempotency: { same_paths: ["$.order_no"], count: { url: "/api/orders", json_path: "$.total", delta: 1 } },
      }),
      { base, vars: vars() },
    );
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("idempotency:same:$.order_no");
    expect(result.detail).toContain("增量 2");
  });
});

describe("api safety gate", () => {
  const safety = (): SafetyConfig => mergeDenyRules(
    SafetyConfigSchema.parse({ version: 1 }),
    DenyRulesSchema.parse({ version: 1, rules: [{ id: "wipe", match: { process_names: ["DemoOrder"], element_automation_ids: ["e"], actions: ["click"] }, reason: "必须人工" }] }),
  );

  it("blocks a DELETE by default and allows it only when told to", () => {
    const blocked = gateApiCase({ method: "DELETE", url: "/api/orders/1" }, safety(), false);
    expect(blocked.block).toBe(true);
    expect(blocked.decision.level).toBe("destructive");
    const allowed = gateApiCase({ method: "DELETE", url: "/api/orders/1" }, safety(), true);
    expect(allowed.block).toBe(false);
    expect(allowed.decision.policy).toBe("allowed_by_flag");
  });

  it("leaves a read alone and still honours an explicit url rule", () => {
    expect(gateApiCase({ method: "GET", url: "/api/orders" }, safety(), false).block).toBe(false);
    const config = SafetyConfigSchema.parse({
      version: 1,
      actions: {
        rules: [{ id: "no-wipe", level: "destructive", absolute: true, match: { url_matches: ["/api/admin/wipe"] }, reason: "生产库禁止清空" }],
      },
    });
    const result = gateApiCase({ method: "POST", url: "/api/admin/wipe" }, config, true);
    expect(result.block).toBe(true);
    expect(result.decision.rule_id).toBe("no-wipe");
    expect(result.decision.policy).toBe("deny");
  });
});

describe("api summary", () => {
  it("counts outcomes and the status histogram", () => {
    const summary = summarizeApiCases([
      { id: "a", method: "GET", url: "/a", status: 200, expected_status: [200], ok: true, checks: [], detail: "", duration_ms: 1 },
      { id: "b", method: "GET", url: "/b", status: 200, expected_status: [200], ok: true, checks: [], detail: "", duration_ms: 1 },
      { id: "c", method: "GET", url: "/c", status: 400, expected_status: [200], ok: false, checks: [], detail: "", duration_ms: 1 },
      { id: "d", method: "DELETE", url: "/d", status: null, expected_status: [204], ok: false, blocked: true, checks: [], detail: "", duration_ms: 1 },
      { id: "e", method: "GET", url: "/e", status: null, expected_status: [200], ok: false, checks: [], detail: "", duration_ms: 1 },
    ]);
    expect(summary).toEqual({ total: 5, passed: 2, failed: 2, blocked: 1, by_status: { "200": 2, "400": 1, error: 2 } });
  });
});

describe("junit reporting", () => {
  it("lists failed api cases as the failure body instead of an empty assertion list", () => {
    const junit = toJunitCase({
      run_id: "api-1",
      outcome: "abandoned",
      product_verdict: "fail",
      harness_status: "completed",
      scenario: { id: "api-demo-contract" },
      api_mode: true,
      expect: [],
      api_cases: [
        { id: "health", ok: true, detail: "ok", checks: [] },
        { id: "create-order", ok: false, detail: "status：HTTP 500 ∉ [201]", checks: [] },
      ],
    }, "eval/runs/demo/api-1");
    expect(junit.product_verdict).toBe("fail");
    expect(junit.failed).toEqual(["create-order: status：HTTP 500 ∉ [201]"]);
  });
});
