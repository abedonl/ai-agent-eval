/**
 * Fail fast on a gateway that cannot answer, with a message that names the setting to fix.
 *
 * Why this exists: the HTTP layer retries 5 times with a 180s per-attempt timeout. On a dead
 * endpoint that is 15 minutes of silence, and on a wrong key it is the same. A first-time user
 * cannot tell which of the three things is broken — address, key, or API format — because all
 * three surface as `fetch failed`.
 *
 * This module sends exactly one tiny request, classifies the failure, and returns a hint that
 * points at one setting. It never retries. `doctor` prints it; `run` calls it before starting
 * unless `--skip-preflight` is passed.
 */

import { loadModelFacts } from "../runtime/model.ts";
import type { ModelFacts } from "../runtime/model.ts";

export type GatewayProblem =
  | "ok"
  | "misconfigured"
  | "unreachable"
  | "auth"
  | "quota"
  | "rate_limit"
  | "not_found"
  | "server"
  | "timeout"
  | "bad_response"
  | "unknown";

export interface GatewayPreflight {
  ok: boolean;
  problem: GatewayProblem;
  /** One line: what happened. */
  detail: string;
  /** One line: which setting to change, and where. */
  hint: string;
  base_url: string;
  api: string;
  model_id: string | null;
  url: string;
  latency_ms: number | null;
  status: number | null;
  /** Body excerpt, trimmed — enough to recognise `insufficient balance`, not enough to leak a key. */
  response_excerpt: string | null;
}

export interface PreflightOptions {
  timeoutMs?: number;
  /** Override the path when a gateway puts `/v1` somewhere unusual. */
  path?: string;
  /**
   * Injected model facts. Tests use this to exercise every failure class without depending on
   * whatever `.env` happens to hold on the machine; callers in production never pass it.
   */
  facts?: ModelFacts;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function endpointPath(api: string): string {
  if (api === "anthropic-messages") return "/messages";
  if (api === "openai-responses") return "/responses";
  return "/chat/completions";
}

function bodyFor(api: string, modelId: string): unknown {
  // One token is enough: we are testing reachability and auth, not the model.
  if (api === "openai-responses") return { model: modelId, input: "ping", max_output_tokens: 1 };
  return { model: modelId, max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
}

function headersFor(api: string, key: string): Record<string, string> {
  if (api === "anthropic-messages") {
    return { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" };
  }
  return { "content-type": "application/json", authorization: `Bearer ${key}` };
}

/** The key name is part of the diagnosis: `.env` and the settings page both use OPENAI_API_KEY. */
function apiKey(): { key: string | null; variable: string } {
  for (const variable of ["OPENAI_API_KEY", "PI_EVAL_API_KEY", "ANTHROPIC_API_KEY"]) {
    const value = process.env[variable];
    if (value && value.trim()) return { key: value.trim(), variable };
  }
  return { key: null, variable: "OPENAI_API_KEY" };
}

function excerpt(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
}

/**
 * `fetch failed` alone does not tell an operator whether DNS, TCP, TLS or a proxy failed.
 * Node hides the real reason on `error.cause`; surface its code and message.
 */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  const causeMessage =
    cause instanceof Error ? `${cause.name}: ${cause.message}` : typeof cause === "string" ? cause : "";
  const code = (cause as { code?: string } | undefined)?.code;
  const parts = [error.message];
  if (causeMessage) parts.push(causeMessage);
  if (code && !parts.join(" ").includes(code)) parts.push(`(${code})`);
  return parts.join(" · ");
}

function classifyStatus(status: number, api: string, url: string, body: string): Pick<GatewayPreflight, "problem" | "detail" | "hint"> {
  if (status === 401 || status === 403) {
    return {
      problem: "auth",
      detail: `网关拒绝鉴权（HTTP ${status}）`,
      hint: "密钥无效或已过期。改 .env 的 OPENAI_API_KEY（后台「设置 → 网关」会显示长度与后四位），保存后重跑 doctor。",
    };
  }
  if (status === 402) {
    return {
      problem: "quota",
      detail: `网关返回额度不足（HTTP 402）`,
      hint: "这不是密钥问题：账户余额用完或该模型无额度。换账户 / 换模型 / 充值后再试；doctor 会给出同一个 402，可先用来确认是否已恢复。",
    };
  }
  if (status === 429) {
    return {
      problem: "rate_limit",
      detail: `网关限流（HTTP 429）`,
      hint: "频率或并发超限。降低并发（--workers、一次少跑几条）后重试；持续 429 说明网关配额本身不够跑评测。",
    };
  }
  if (status === 404) {
    return {
      problem: "not_found",
      detail: `路径不存在（HTTP 404）：${url}`,
      hint: `接口格式与地址不匹配。当前 api=${api}，请求的是 ${url}；检查 .env 的 PI_EVAL_BASE_URL（不要带 /v1 之类的多余后缀）与 model.yaml 的 defaults.api，或用 --path 指定实际路径。`,
    };
  }
  if (status >= 500) {
    return {
      problem: "server",
      detail: `网关上游故障（HTTP ${status}）`,
      hint: "这是网关自身的问题，重试通常无效。换网关或等待；不要在这个状态上跑评测，会得到无法归因的 unknown。",
    };
  }
  return {
    problem: "bad_response",
    detail: `网关返回 HTTP ${status}，不是可用的 completion 响应`,
    hint: `响应内容：${excerpt(body) ?? "（空）"}。检查接口格式（model.yaml 的 defaults.api）是否与网关一致。`,
  };
}

export async function probeGateway(options: PreflightOptions = {}): Promise<GatewayPreflight> {
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const base: Omit<GatewayPreflight, "ok" | "problem" | "detail" | "hint"> = {
    base_url: "",
    api: "",
    model_id: null,
    url: "",
    latency_ms: null,
    status: null,
    response_excerpt: null,
  };

  let facts: ModelFacts;
  try {
    facts = options.facts ?? (await loadModelFacts()).facts;
  } catch (error) {
    return {
      ...base,
      ok: false,
      problem: "misconfigured",
      detail: `模型配置读不出来：${error instanceof Error ? error.message : String(error)}`,
      hint: "检查 eval/config/model.yaml 是否存在且能被 schema 解析；后台「设置 → 模型档案」也会在加载失败时给出同一处错误。",
    };
  }

  const api = facts.api;
  const baseUrl = (facts.base_url ?? "").replace(/\/+$/, "");
  const pathname = options.path ?? endpointPath(api);
  const url = `${baseUrl}${pathname}`;
  const modelId = facts.model_id || null;
  const shaped = { ...base, base_url: baseUrl, api, model_id: modelId, url };

  if (facts.unresolved_env.length > 0) {
    return {
      ...shaped,
      ok: false,
      problem: "misconfigured",
      detail: `model.yaml 引用了未定义的环境变量：${facts.unresolved_env.join(", ")}`,
      hint: "在 .env 里补上这些变量（或改成字面值）。变量名拼错也会落在这里，这是最常见的配置错误。",
    };
  }
  if (!baseUrl) {
    return {
      ...shaped,
      ok: false,
      problem: "misconfigured",
      detail: "网关地址为空",
      hint: "在 .env 设 PI_EVAL_BASE_URL（或 model.yaml 的 defaults.base_url 用 $PI_EVAL_BASE_URL 引用），后台「设置 → 网关」也能改。",
    };
  }
  if (!modelId) {
    return {
      ...shaped,
      ok: false,
      problem: "misconfigured",
      detail: "没有解析出模型 id",
      hint: "检查 eval/config/model.yaml 的 active 档案里 model_id 是否为空，或 .env 的模型覆盖变量是否拼错。",
    };
  }
  const { key, variable } = apiKey();
  if (!key) {
    return {
      ...shaped,
      ok: false,
      problem: "misconfigured",
      detail: `没有找到密钥（试过 OPENAI_API_KEY / PI_EVAL_API_KEY / ANTHROPIC_API_KEY）`,
      hint: `在 .env 里设 ${variable}=sk-…；后台「设置 → 网关」保存后会自动写回 .env。`,
    };
  }

  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: headersFor(api, key),
      body: JSON.stringify(bodyFor(api, modelId)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const latency = Date.now() - started;
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    if (timedOut) {
      return {
        ...shaped,
        ok: false,
        problem: "timeout",
        detail: `${Math.round(timeoutMs / 1000)}s 内没有响应（${url}）`,
        hint: "网关过慢或不可达。用 `doctor --timeout <秒>` 放宽再确认；`run` 的预检最多等 60 秒（可用 PI_EVAL_PREFLIGHT_TIMEOUT_MS 覆盖）。如果一次 ping 都要十几秒，整套评测会因为时限预算跑不完，换网关比调参有效。",
        latency_ms: latency,
      };
    }
    return {
      ...shaped,
      ok: false,
      problem: "unreachable",
      detail: `连不上网关：${describeFetchError(error)}`,
      hint: "地址不可达。检查 .env 的 PI_EVAL_BASE_URL 拼写（不要带 /v1）、本机 DNS / 代理 / VPN；内网地址需要先连上内网。",
      latency_ms: latency,
    };
  }

  const latency = Date.now() - started;
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const kind = classifyStatus(response.status, api, url, text);
    return { ...shaped, ...kind, ok: false, latency_ms: latency, status: response.status, response_excerpt: excerpt(text) };
  }

  // 200 with an error body is still a broken gateway: some proxies answer 200 and put the real
  // failure in JSON. Treat a missing completion payload as bad_response rather than success.
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Fall through to bad_response below.
  }
  const usable =
    parsed !== null &&
    typeof parsed === "object" &&
    ("choices" in (parsed as Record<string, unknown>) ||
      "content" in (parsed as Record<string, unknown>) ||
      "output" in (parsed as Record<string, unknown>) ||
      "id" in (parsed as Record<string, unknown>));
  if (!usable) {
    return {
      ...shaped,
      ok: false,
      problem: "bad_response",
      detail: `HTTP 200 但响应不是 completion 结构（${url}）`,
      hint: `响应：${excerpt(text) ?? "（空）"}。常见原因：地址缺了路径段、接口格式选错，或前面挡了一层需要额外头的代理。`,
      latency_ms: latency,
      status: 200,
      response_excerpt: excerpt(text),
    };
  }

  return {
    ...shaped,
    ok: true,
    problem: "ok",
    detail: `网关可用（${latency}ms，${api}）`,
    hint: "可以开跑了。单次 ping 的延迟就是每次模型往返的地板：>15s 时请把 --max-minutes 放宽，否则 GUI 场景会撞时限。",
    latency_ms: latency,
    status: response.status,
  };
}

export function preflightText(result: GatewayPreflight): string {
  const lines = [
    `网关预检：${result.ok ? "通过" : "失败"}（${result.problem}）`,
    `  地址   ${result.base_url || "（空）"}`,
    `  接口   ${result.api || "（空）"}${result.url ? ` → ${result.url}` : ""}`,
    `  模型   ${result.model_id ?? "（空）"}`,
    `  结果   ${result.detail}`,
  ];
  if (result.latency_ms !== null) lines.push(`  耗时   ${result.latency_ms}ms`);
  if (result.status !== null) lines.push(`  HTTP   ${result.status}`);
  lines.push(`  下一步 ${result.hint}`);
  return lines.join("\n");
}
