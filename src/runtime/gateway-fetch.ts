/**
 * The evaluation gateway is a busy shared proxy: individual requests regularly stall for
 * minutes or answer HTTP 5xx/429, while the same request succeeds on a later try.
 * pi-ai calls the OpenAI SDK with `maxRetries: 0`, so retries have to happen at the HTTP
 * layer. This wraps `globalThis.fetch` for the gateway origin only: it bounds each attempt
 * and retries connect stalls / retryable statuses before any response body is handed back.
 * Everything else (local demo API, computer-use IPC) keeps the original fetch.
 */
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

export interface GatewayAttempt {
  attempt: number;
  outcome: "ok" | "retry";
  url: string;
  status?: number;
  error?: string;
}

export interface GatewayFetchOptions {
  baseUrl: string;
  attempts: number;
  attemptTimeoutMs: number;
  onAttempt?: (info: GatewayAttempt) => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function installGatewayFetch(options: GatewayFetchOptions): () => void {
  const original = globalThis.fetch;
  const origin = new URL(options.baseUrl).origin;
  const patched = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(origin)) return original(input, init);
    let lastError: unknown;
    for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
      const outer = init?.signal ?? undefined;
      if (outer?.aborted) throw outer.reason ?? new Error("Request aborted");
      const controller = new AbortController();
      const onAbort = () => controller.abort(outer?.reason);
      outer?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => controller.abort(new Error(`gateway attempt timeout after ${options.attemptTimeoutMs}ms`)),
        options.attemptTimeoutMs,
      );
      try {
        const response = await original(input, { ...init, signal: controller.signal });
        if (!RETRYABLE_STATUS.has(response.status)) {
          options.onAttempt?.({ attempt, outcome: "ok", status: response.status, url });
          return response;
        }
        await response.body?.cancel().catch(() => {});
        lastError = new Error(`upstream HTTP ${response.status}`);
        options.onAttempt?.({ attempt, outcome: "retry", status: response.status, url });
      } catch (error) {
        if (outer?.aborted) throw error;
        lastError = error;
        options.onAttempt?.({
          attempt,
          outcome: "retry",
          url,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearTimeout(timer);
        outer?.removeEventListener("abort", onAbort);
      }
      if (attempt < options.attempts) await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000));
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };
  globalThis.fetch = patched as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}
