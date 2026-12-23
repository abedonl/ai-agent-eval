import { applyJsonChecks, type JsonCheckSpec } from "../oracle/json-checks.ts";
import type { SafetyConfig } from "../config/schema.ts";
import { classifyAction, evaluateGate, type ActionSubject } from "../safety/actions.ts";
import { jsonPathGet, joinUrl } from "../oracle/hard.ts";
import type { ApiCase, ApiJsonCheck, ApiMethod, JsonSchemaSubset } from "./schema.ts";

/**
 * API / contract scenarios (testing-gaps P1-1).
 *
 * A `steps` script drives the interface through a browser; an `api` case talks to the backend
 * directly. That covers what the UI cannot show — the 4xx/5xx matrix, the response contract,
 * and idempotency — without a model in the loop, so the same case yields the same verdict.
 *
 * Deliberately small: one request, its accepted statuses, field checks, an optional JSON Schema
 * subset and an optional duplicate-send probe. Anything richer (auth flows, multipart uploads,
 * chained requests) belongs in fixtures or a hand-written script, not in a second DSL.
 */

export interface ApiCheckResult {
  /** status / header:<name> / json:<path> / schema / idempotency:<what>. */
  id: string;
  ok: boolean;
  detail: string;
}

export interface ApiCaseResult {
  id: string;
  method: string;
  url: string;
  status: number | null;
  expected_status: number[];
  ok: boolean;
  checks: ApiCheckResult[];
  /** One line for the run detail; first failure wins. */
  detail: string;
  duration_ms: number;
  /** The safety gate refused to send this request. */
  blocked?: boolean;
  /** Rendered request body (already redacted by the caller). Absent for body-less requests. */
  request_body?: string;
  /** Truncated response body, kept as evidence next to the checks. */
  response_body?: string;
}

export interface ApiSummary {
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  /** Response status histogram, e.g. {"201": 2, "400": 1}; `error` counts transport failures. */
  by_status: Record<string, number>;
}

/** `{run_id}` / `{run_suffix}` / `{seed}` plus every generated persona datum (`{phone}` …). */
export type ApiVars = Record<string, string>;

export function apiVars(input: { runId: string; seed: number; data: Record<string, unknown> }): ApiVars {
  const vars: ApiVars = {
    run_id: input.runId,
    run_suffix: input.runId.replace(/[^a-z0-9]/gi, "").slice(-10).toLowerCase(),
    seed: String(input.seed),
  };
  for (const [key, value] of Object.entries(input.data)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      vars[key.toLowerCase()] = String(value);
    }
  }
  // Edge inputs (`invalid_phone`, `long_text`) are the persona's declared boundary data; a 4xx
  // case should send exactly what the UI variant would have typed, not a second literal.
  const edge = input.data.edge_inputs;
  if (edge && typeof edge === "object") {
    for (const [key, value] of Object.entries(edge as Record<string, unknown>)) {
      if (typeof value === "string") vars[key.toLowerCase()] = value;
    }
  }
  return vars;
}

const PLACEHOLDER = /\{([a-z0-9_]+)\}/gi;

export function renderApiText(text: string, vars: ApiVars): string {
  return text.replace(PLACEHOLDER, (match, name: string) => vars[name.toLowerCase()] ?? match);
}

/** Placeholders the caller forgot to define. A literal `{phone}` in a request is a config bug. */
export function unresolvedPlaceholders(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (match[1]) found.add(match[1].toLowerCase());
  }
  return [...found];
}

function renderValue(value: unknown, vars: ApiVars): unknown {
  if (typeof value === "string") return renderApiText(value, vars);
  if (Array.isArray(value)) return value.map((item) => renderValue(item, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, renderValue(item, vars)]),
    );
  }
  return value;
}

export interface RenderedRequest {
  method: ApiMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export function renderApiRequest(request: ApiCase["request"], vars: ApiVars): RenderedRequest {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) headers[key] = renderApiText(value, vars);
  const rendered = request.body === undefined ? undefined : renderValue(request.body, vars);
  const body = rendered === undefined
    ? undefined
    : typeof rendered === "string" ? renderApiText(rendered, vars) : JSON.stringify(rendered);
  if (body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }
  return { method: request.method, url: renderApiText(request.url, vars), headers, body };
}

/** Placeholder names referenced anywhere in the case, for the pre-flight check. */
export function casePlaceholders(apiCase: ApiCase): string[] {
  const texts = [
    apiCase.request.url,
    ...Object.values(apiCase.request.headers),
    apiCase.request.body === undefined ? "" : JSON.stringify(apiCase.request.body),
  ];
  return [...new Set(texts.flatMap((text) => unresolvedPlaceholders(text)))];
}

function typeOfValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

export interface SchemaIssue {
  path: string;
  message: string;
}

/** Validate against the subset above; every issue carries the path a reader has to fix. */
export function validateJsonSchema(value: unknown, schema: JsonSchemaSubset, path = "$"): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const actual = typeOfValue(value);
  if (schema.type !== undefined) {
    const accepted = Array.isArray(schema.type) ? schema.type : [schema.type];
    // `integer` also satisfies `number`; the reverse is not true.
    const matches = accepted.includes(actual as never)
      || (actual === "integer" && accepted.includes("number" as never));
    if (!matches) {
      issues.push({ path, message: `应为 ${accepted.join(" / ")}，收到 ${actual}` });
      // A wrong type makes the deeper checks noise; stop here.
      return issues;
    }
  }
  if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    issues.push({ path, message: `不在允许值 ${JSON.stringify(schema.enum)} 内` });
  }
  if (actual === "object" && value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record)) issues.push({ path: `${path}.${key}`, message: "缺少必填字段" });
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in record) issues.push(...validateJsonSchema(record[key], child, `${path}.${key}`));
    }
  }
  if (actual === "array" && Array.isArray(value)) {
    if (schema.min_items !== undefined && value.length < schema.min_items) {
      issues.push({ path, message: `数组长度 ${value.length} < ${schema.min_items}` });
    }
    if (schema.max_items !== undefined && value.length > schema.max_items) {
      issues.push({ path, message: `数组长度 ${value.length} > ${schema.max_items}` });
    }
    if (schema.items) {
      value.forEach((item, index) => {
        issues.push(...validateJsonSchema(item, schema.items!, `${path}[${index}]`));
      });
    }
  }
  return issues;
}

function acceptedStatuses(expect: ApiCase["expect"]): number[] {
  return Array.isArray(expect.status) ? expect.status : [expect.status];
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

async function readJsonSafe(response: Response): Promise<{ json?: unknown; text: string }> {
  const text = await response.text().catch(() => "");
  if (!text.trim()) return { text };
  try {
    return { json: JSON.parse(text) as unknown, text };
  } catch {
    return { text };
  }
}

/** Read an ID path off a response body; `undefined` when the body is not JSON. */
function pathOf(body: unknown, path: string): unknown {
  return body === undefined ? undefined : jsonPathGet(body, path);
}

export interface RunApiCaseOptions {
  base: string;
  vars: ApiVars;
  /** Safety gate result for this case; a blocked case is recorded and never sent. */
  gate?: { block: boolean; detail: string };
  /** Called for every request so the trace sees the same facts the result records. */
  onRequest?: (event: { id: string; method: string; url: string; status: number | null; phase: "case" | "duplicate" | "count" }) => void;
}

/**
 * Execute one case. Never throws for a product-side problem: a transport failure, a wrong
 * status and a schema mismatch are all recorded as failed checks, because they are results.
 */
export async function runApiCase(apiCase: ApiCase, options: RunApiCaseOptions): Promise<ApiCaseResult> {
  const started = performance.now();
  const expected = acceptedStatuses(apiCase.expect);
  const checks: ApiCheckResult[] = [];
  const missing = casePlaceholders(apiCase).filter((name) => !(name in options.vars));
  if (missing.length) {
    return {
      id: apiCase.id,
      method: apiCase.request.method,
      url: apiCase.request.url,
      status: null,
      expected_status: expected,
      ok: false,
      checks: [{ id: "template", ok: false, detail: `未定义的占位符：${missing.map((name) => `{${name}}`).join(", ")}` }],
      detail: `未定义的占位符：${missing.map((name) => `{${name}}`).join(", ")}`,
      duration_ms: Math.round(performance.now() - started),
    };
  }
  const request = renderApiRequest(apiCase.request, options.vars);
  if (options.gate?.block) {
    return {
      id: apiCase.id,
      method: request.method,
      url: request.url,
      status: null,
      expected_status: expected,
      ok: false,
      blocked: true,
      checks: [{ id: "policy", ok: false, detail: options.gate.detail }],
      detail: `安全策略拦截：${options.gate.detail}`,
      duration_ms: Math.round(performance.now() - started),
      request_body: request.body,
    };
  }

  const send = async (phase: "case" | "duplicate" = "case"): Promise<{
    status: number | null;
    headers: Headers | null;
    json?: unknown;
    text: string;
    error?: string;
  }> => {
    try {
      const response = await fetch(joinUrl(options.base, request.url), {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(apiCase.request.timeout_ms),
      });
      const parsed = await readJsonSafe(response);
      options.onRequest?.({ id: apiCase.id, method: request.method, url: request.url, status: response.status, phase });
      return { status: response.status, headers: response.headers, json: parsed.json, text: parsed.text };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.onRequest?.({ id: apiCase.id, method: request.method, url: request.url, status: null, phase });
      return { status: null, headers: null, text: "", error: message };
    }
  };

  // The resource count is read before the first send: a delta cannot be computed afterwards.
  const countBefore = apiCase.idempotency?.count
    ? await readCount(apiCase.idempotency.count, options, apiCase.request.timeout_ms)
    : null;

  const first = await send("case");
  if (first.error) {
    checks.push({ id: "transport", ok: false, detail: `请求失败：${first.error}` });
    return {
      id: apiCase.id,
      method: request.method,
      url: request.url,
      status: null,
      expected_status: expected,
      ok: false,
      checks,
      detail: `请求失败：${first.error}`,
      duration_ms: Math.round(performance.now() - started),
      request_body: request.body,
    };
  }
  const status = first.status ?? 0;
  const statusOk = expected.includes(status);
  checks.push({
    id: "status",
    ok: statusOk,
    detail: `HTTP ${status} ${statusOk ? "∈" : "∉"} [${expected.join(", ")}]`,
  });

  for (const [name, needle] of Object.entries(apiCase.expect.headers)) {
    const actual = first.headers?.get(name) ?? "";
    const ok = actual.toLowerCase().includes(needle.toLowerCase());
    checks.push({ id: `header:${name}`, ok, detail: `${name}: "${actual}" ${ok ? "包含" : "不含"} "${needle}"` });
  }

  for (const check of apiCase.expect.json) {
    const value = pathOf(first.json, check.path);
    // `eq` may point at run data (`{phone}`), so the expected value is rendered like the request.
    const spec: ApiJsonCheck = typeof check.eq === "string" ? { ...check, eq: renderApiText(check.eq, options.vars) } : check;
    const { ok, details } = applyJsonChecks(value, spec as JsonCheckSpec);
    checks.push({
      id: `json:${check.path}`,
      ok,
      detail: `${check.path}=${JSON.stringify(value)} ${details.join(", ")}`,
    });
  }

  if (apiCase.expect.schema) {
    if (first.json === undefined) {
      checks.push({ id: "schema", ok: false, detail: "响应不是 JSON，无法校验结构" });
    } else {
      const issues = validateJsonSchema(first.json, apiCase.expect.schema);
      checks.push({
        id: "schema",
        ok: issues.length === 0,
        detail: issues.length
          ? issues.slice(0, 4).map((issue) => `${issue.path} ${issue.message}`).join("；")
            + (issues.length > 4 ? `（共 ${issues.length} 处）` : "")
          : "结构符合声明",
      });
    }
  }

  if (apiCase.idempotency) {
    const second = await send("duplicate");
    const secondStatus = second.status ?? 0;
    const acceptedSecond = apiCase.idempotency.expect_status ?? expected;
    if (second.error) {
      checks.push({ id: "idempotency:status", ok: false, detail: `重复请求失败：${second.error}` });
    } else {
      const ok = acceptedSecond.includes(secondStatus);
      checks.push({
        id: "idempotency:status",
        ok,
        detail: `重复请求 HTTP ${secondStatus} ${ok ? "∈" : "∉"} [${acceptedSecond.join(", ")}]`,
      });
    }
    for (const path of apiCase.idempotency.same_paths) {
      const a = pathOf(first.json, path);
      const b = pathOf(second.json, path);
      const ok = a !== undefined && JSON.stringify(a) === JSON.stringify(b);
      checks.push({
        id: `idempotency:same:${path}`,
        ok,
        detail: `${path} 两次=${JSON.stringify(a)} / ${JSON.stringify(b)}`,
      });
    }
    if (apiCase.idempotency.count) {
      const spec = apiCase.idempotency.count;
      const after = await readCount(spec, options, apiCase.request.timeout_ms);
      if (countBefore === null || after === null) {
        checks.push({ id: "idempotency:count", ok: false, detail: `${spec.json_path} 读取失败，无法核对数量增量` });
      } else {
        const delta = after - countBefore;
        const ok = delta === spec.delta;
        checks.push({
          id: "idempotency:count",
          ok,
          detail: `${spec.json_path}: ${countBefore} → ${after}（增量 ${delta}，应为 ${spec.delta}）`,
        });
      }
    }
  }

  const failed = checks.filter((check) => !check.ok);
  return {
    id: apiCase.id,
    method: request.method,
    url: request.url,
    status: first.status,
    expected_status: expected,
    ok: failed.length === 0,
    checks,
    detail: failed.length
      ? failed.slice(0, 3).map((check) => `${check.id}：${check.detail}`).join("；")
        + (failed.length > 3 ? `（共 ${failed.length} 项失败）` : "")
      : `${request.method} ${request.url} → HTTP ${first.status}，${checks.length} 项检查通过`,
    duration_ms: Math.round(performance.now() - started),
    request_body: request.body ? truncate(request.body, 600) : undefined,
    response_body: first.text ? truncate(first.text, 800) : undefined,
  };
}

/**
 * The safety gate for an HTTP case. A contract case is a dispatched action like any other:
 * a DELETE deletes. Explicit rules still win (they match on tool / url / text), so an app can
 * forbid `DELETE /api/orders/*` without forbidding every delete in the world.
 */
export function gateApiCase(
  input: { method: string; url: string; body?: unknown },
  safety: SafetyConfig,
  allowIrreversible: boolean,
): { block: boolean; decision: ReturnType<typeof evaluateGate>; subject: ActionSubject } {
  const subject: ActionSubject = {
    tool: "api_request",
    platform: "web",
    url: input.url,
    text: input.body === undefined ? undefined : JSON.stringify(input.body).slice(0, 300),
  };
  let risk = classifyAction(subject, safety);
  if (!risk.rule_id && input.method.toUpperCase() === "DELETE") {
    risk = {
      level: "destructive",
      rule_id: null,
      reason: `DELETE ${input.url} 会删除资源`,
      irreversible: true,
      absolute: false,
    };
  }
  const decision = evaluateGate({ risk, config: safety, allowIrreversible });
  return { block: decision.decision === "block", decision, subject };
}

/** Read a numeric resource count, or null when it is unavailable. */
async function readCount(
  count: { method: ApiMethod; url: string; json_path: string },
  options: RunApiCaseOptions,
  timeoutMs: number,
): Promise<number | null> {
  try {
    const response = await fetch(joinUrl(options.base, renderApiText(count.url, options.vars)), {
      method: count.method,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json();
    const value = pathOf(body, count.json_path);
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    return null;
  }
}

export function summarizeApiCases(cases: ApiCaseResult[]): ApiSummary {
  const byStatus: Record<string, number> = {};
  for (const item of cases) {
    const key = item.status === null ? "error" : String(item.status);
    byStatus[key] = (byStatus[key] ?? 0) + 1;
  }
  return {
    total: cases.length,
    passed: cases.filter((item) => item.ok).length,
    failed: cases.filter((item) => !item.ok && !item.blocked).length,
    blocked: cases.filter((item) => item.blocked).length,
    by_status: byStatus,
  };
}

/** One line of intent for the console row and the trace, in the reader's language. */
export function apiCaseLabel(apiCase: ApiCase): string {
  const targets = acceptedStatuses(apiCase.expect);
  const checks = apiCase.expect.json.length + (apiCase.expect.schema ? 1 : 0)
    + Object.keys(apiCase.expect.headers).length + (apiCase.idempotency ? 1 : 0);
  return `${apiCase.request.method} ${apiCase.request.url}（期望 ${targets.join("/")}，${checks} 项检查${
    apiCase.idempotency ? "，含重复提交" : ""
  }）`;
}

/**
 * Validation lives in `schema.ts` (no runtime imports); re-exported here so callers that need
 * both the schema and the executor keep a single import.
 */
export * from "./schema.ts";
