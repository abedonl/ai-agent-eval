import type { AppConfig, Expect, FixtureStep } from "../config/schema.ts";
import { canonicalJson, sha256Hex } from "../util/hash.ts";
import { deltaKey, jsonPathGet, joinUrl } from "../oracle/hard.ts";

/**
 * P0-4 fixture protocol. A fixture is a deterministic HTTP call made by the harness, never by
 * the agent. Three phases surround a run:
 *
 *   reset   -> put the target into a known state (or fail the run)
 *   seed    -> add per-run data using {run_id} / {run_suffix} placeholders
 *   teardown-> clean up, recorded but never allowed to rewrite the verdict
 *
 * Existing apps declare no fixtures and keep their old behaviour. An external app
 * (`managed_env: false`) can now declare fixtures too — that is the point of the protocol:
 * assertions can compare against a baseline instead of assuming a globally clean database.
 */

export type FixturePhase = "reset" | "seed" | "teardown";

export interface FixtureResult {
  phase: FixturePhase;
  /** Declared id, or `phase #index` for unlabelled steps. */
  id: string;
  method: FixtureStep["method"];
  url: string;
  status: number | null;
  ok: boolean;
  detail: string;
  duration_ms: number;
}

export class FixtureError extends Error {
  constructor(message: string, readonly results: FixtureResult[]) {
    super(message);
  }
}

function render(value: string, runId: string): string {
  return value
    .replaceAll("{run_id}", runId)
    .replaceAll("{run_suffix}", runId.replace(/[^a-z0-9]/gi, "").slice(-10).toLowerCase());
}

function renderBody(body: unknown, runId: string): string | undefined {
  if (body === undefined) return undefined;
  const rendered = typeof body === "string" ? render(body, runId) : JSON.stringify(body);
  return render(rendered, runId);
}

function statusAccepted(status: number, step: FixtureStep): boolean {
  return step.expect_status.includes(status);
}

function stepLabel(step: FixtureStep, phase: FixturePhase, index: number): string {
  return step.id ?? `${phase} #${index + 1}`;
}

/**
 * Execute one fixture phase in declaration order.
 * `strict` (reset/seed) stops on the first failed step and throws; `record` (teardown) keeps
 * going and returns every result, because cleanup must not hide the run's real verdict.
 */
export async function runFixturePhase(
  app: AppConfig,
  phase: FixturePhase,
  base: string,
  runId: string,
  mode: "strict" | "record" = "strict",
): Promise<FixtureResult[]> {
  const steps = app.fixtures[phase];
  const results: FixtureResult[] = [];
  for (const [index, step] of steps.entries()) {
    const label = stepLabel(step, phase, index);
    const url = render(step.url, runId);
    const target = joinUrl(base, url);
    const body = renderBody(step.body, runId);
    const started = performance.now();
    let result: FixtureResult;
    try {
      const response = await fetch(target, {
        method: step.method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : body,
        signal: AbortSignal.timeout(step.timeout_ms),
      });
      const ok = statusAccepted(response.status, step);
      const text = ok ? "" : (await response.text().catch(() => "")).slice(0, 200);
      result = {
        phase,
        id: label,
        method: step.method,
        url,
        status: response.status,
        ok,
        detail: ok ? `HTTP ${response.status}` : `HTTP ${response.status}, expected [${step.expect_status.join(",")}] ${text}`.trim(),
        duration_ms: Math.round(performance.now() - started),
      };
    } catch (error) {
      result = {
        phase,
        id: label,
        method: step.method,
        url,
        status: null,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        duration_ms: Math.round(performance.now() - started),
      };
    }
    results.push(result);
    if (!result.ok && mode === "strict") {
      throw new FixtureError(`${phase} 夹具 ${label} 失败：${result.detail}`, results);
    }
  }
  return results;
}

/**
 * Capture the "before" number for every delta assertion, immediately before the agent starts.
 * A failed read is recorded as an unavailable baseline rather than aborting the run: the
 * assertion itself will then fail with a readable reason at evaluation time.
 */
export async function captureDeltaBaselines(
  expects: Expect[],
  base: string,
): Promise<{ baselines: Record<string, number>; details: Array<{ key: string; value: number | null; error?: string }> }> {
  const baselines: Record<string, number> = {};
  const details: Array<{ key: string; value: number | null; error?: string }> = [];
  const deltas = expects.filter((expect): expect is Extract<Expect, { type: "http_delta" }> => expect.type === "http_delta");
  for (const expect of deltas) {
    const key = deltaKey(expect);
    try {
      const response = await fetch(joinUrl(base, expect.url), {
        method: expect.method,
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const raw = jsonPathGet(body, expect.json_path);
      const value = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(value)) throw new Error(`${expect.json_path}=${JSON.stringify(raw)} 不是数字`);
      baselines[key] = value;
      details.push({ key, value });
    } catch (error) {
      details.push({ key, value: null, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { baselines, details };
}

export interface EnvFingerprint {
  /** Hashes app identity + fixture definitions + API version; identical across repeat runs. */
  fingerprint: string;
  api_version: string | null;
}

export async function computeEnvFingerprint(app: AppConfig, base: string): Promise<EnvFingerprint> {
  let apiVersion: string | null = null;
  try {
    const response = await fetch(joinUrl(base, "/api/health"), { signal: AbortSignal.timeout(3_000) });
    if (response.ok) {
      const body = (await response.json()) as Record<string, unknown>;
      apiVersion = typeof body.version === "string" ? body.version : null;
    }
  } catch {
    // An app without /api/health is still testable; the fingerprint just has no version.
  }
  const fingerprint = sha256Hex(canonicalJson({
    app: app.id,
    kind: app.kind,
    url: app.url ?? null,
    api_base: base,
    managed_env: app.managed_env,
    app_env: app.app_env,
    api_env: app.api_env,
    fixtures: app.fixtures,
    api_version: apiVersion,
  }));
  return { fingerprint, api_version: apiVersion };
}
