import { afterEach, describe, expect, it, vi } from "vitest";
import { probeGateway } from "../src/ci/gateway-preflight.ts";
import type { ModelFacts } from "../src/runtime/model.ts";

/**
 * The preflight exists because every one of these failures used to surface as the same
 * `fetch failed` after five 180s retries. Each test asserts two things: the class is right,
 * and the hint names the setting an operator has to change.
 */

const facts = (over: Partial<ModelFacts> = {}): ModelFacts => ({
  provider: "openai",
  api: "openai-completions",
  base_url: "https://gw.example.com",
  reasoning: false,
  model_id: "test-model",
  model_profile: "main",
  snapshot: "none",
  temperature: 0,
  top_p: 1,
  max_tokens: 64,
  seed: null,
  judge_enabled: false,
  judge_prompt_version: "judge-4",
  judge_model_id: null,
  confirmed: true,
  unresolved_env: [],
  framework_prompt_hash: "fh",
  model_fingerprint: "mf",
  ...over,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function withEnv() {
  vi.stubEnv("OPENAI_API_KEY", "sk-test-0000");
  vi.stubEnv("PI_EVAL_API_KEY", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("configuration problems are caught before any request", () => {
  it("names the unresolved variables instead of blaming the network", async () => {
    withEnv();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const result = await probeGateway({ facts: facts({ unresolved_env: ["PI_EVAL_TYPO_KEY"] }) });
    expect(result.problem).toBe("misconfigured");
    expect(result.detail).toContain("PI_EVAL_TYPO_KEY");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses an empty base url", async () => {
    withEnv();
    const result = await probeGateway({ facts: facts({ base_url: "" }) });
    expect(result.problem).toBe("misconfigured");
    expect(result.hint).toContain("PI_EVAL_BASE_URL");
  });

  it("refuses a missing model id", async () => {
    withEnv();
    const result = await probeGateway({ facts: facts({ model_id: "" }) });
    expect(result.problem).toBe("misconfigured");
    expect(result.hint).toContain("model.yaml");
  });

  it("refuses when no key variable is set, and names the one to add", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("PI_EVAL_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const result = await probeGateway({ facts: facts() });
    expect(result.problem).toBe("misconfigured");
    expect(result.hint).toContain("OPENAI_API_KEY");
  });
});

describe("transport failures are classified", () => {
  it("surfaces the underlying cause code, not just 'fetch failed'", async () => {
    withEnv();
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND gw.example.com"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause });
    }));
    const result = await probeGateway({ facts: facts() });
    expect(result.problem).toBe("unreachable");
    expect(result.detail).toContain("ENOTFOUND");
    expect(result.hint).toContain("PI_EVAL_BASE_URL");
  });

  it("treats an abort as a timeout, and says a slow ping means the budget cannot hold", async () => {
    withEnv();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }));
    const result = await probeGateway({ facts: facts(), timeoutMs: 20 });
    expect(result.problem).toBe("timeout");
    expect(result.hint).toContain("换网关");
  });
});

describe("HTTP status classes each point at a different fix", () => {
  const cases: Array<[number, string, string]> = [
    [401, "auth", "OPENAI_API_KEY"],
    [403, "auth", "OPENAI_API_KEY"],
    [402, "quota", "余额"],
    [429, "rate_limit", "并发"],
    [404, "not_found", "PI_EVAL_BASE_URL"],
    [500, "server", "换网关"],
    [503, "server", "换网关"],
  ];
  for (const [status, problem, hintFragment] of cases) {
    it(`HTTP ${status} → ${problem}`, async () => {
      withEnv();
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(status, { error: "nope" })));
      const result = await probeGateway({ facts: facts() });
      expect(result.problem).toBe(problem);
      expect(result.hint).toContain(hintFragment);
      expect(result.status).toBe(status);
    });
  }

  it("keeps the response body so 'insufficient balance' is visible without guessing", async () => {
    withEnv();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(402, { error: { message: "insufficient balance" } })));
    const result = await probeGateway({ facts: facts() });
    expect(result.response_excerpt).toContain("insufficient balance");
  });
});

describe("success requires a completion shape", () => {
  it("accepts a real completion", async () => {
    withEnv();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(200, { choices: [{ message: { content: "" } }] })));
    const result = await probeGateway({ facts: facts() });
    expect(result.ok).toBe(true);
    expect(result.problem).toBe("ok");
    expect(result.url).toBe("https://gw.example.com/chat/completions");
  });

  it("rejects HTTP 200 with a proxy error page instead of reporting success", async () => {
    withEnv();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>blocked</html>", { status: 200 })));
    const result = await probeGateway({ facts: facts() });
    expect(result.ok).toBe(false);
    expect(result.problem).toBe("bad_response");
  });

  it("uses the anthropic path and header shape when that api is configured", async () => {
    withEnv();
    const calls: Array<{ url: string; headers: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return jsonResponse(200, { content: [{ type: "text", text: "ok" }] });
    }));
    const result = await probeGateway({ facts: facts({ api: "anthropic-messages" }) });
    expect(result.ok).toBe(true);
    expect(result.url).toBe("https://gw.example.com/messages");
    expect((calls[0]!.headers as Record<string, string>)["x-api-key"]).toBe("sk-test-0000");
  });

  it("honours a --path override", async () => {
    withEnv();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(200, { choices: [] })));
    const result = await probeGateway({ facts: facts(), path: "/v1/chat/completions" });
    expect(result.url).toBe("https://gw.example.com/v1/chat/completions");
  });
});
