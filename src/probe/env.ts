import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import type { AppConfig } from "../config/schema.ts";

export interface DemoEnvironment {
  appPid: number;
  appProcess: ChildProcess;
  apiProcess: ChildProcess;
  apiBase: string;
  stop(): Promise<void>;
}

async function waitFor(url: string, timeoutMs: number, check: (body: string) => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      const body = await response.text();
      if (response.ok && check(body)) return;
      lastError = `status ${response.status}: ${body.slice(0, 200)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError}`);
}

/** Phase 0 environment: demo API first (health gate), then the WinForms app. */
export async function startDemoEnvironment(app: AppConfig): Promise<DemoEnvironment> {
  const apiUrl = new URL(app.api_base_url);
  const apiProcess = spawn(process.execPath, [path.join(ROOT, "demo", "api", "server.mjs")], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...app.api_env,
      DEMO_API_PORT: apiUrl.port || "8787",
      DEMO_VALIDATION_DELAY_MS: String(app.validation_delay_ms),
    },
    stdio: "ignore",
    windowsHide: true,
  });
  const apiBase = app.api_base_url.replace(/\/$/, "");
  await waitFor(`${apiBase}/api/health`, 20_000, (body) => body.includes("\"ok\":true"));
  await fetch(`${apiBase}/api/reset`, { method: "POST" });

  const appProcess = spawn(path.join(ROOT, app.executable!), [], {
    cwd: ROOT,
    env: { ...process.env, ...app.app_env, DEMO_API_BASE_URL: apiBase },
    stdio: "ignore",
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (appProcess.pid === undefined) throw new Error(`Failed to launch ${app.executable}`);
  return {
    appPid: appProcess.pid,
    appProcess,
    apiProcess,
    apiBase,
    async stop() {
      appProcess.kill();
      apiProcess.kill();
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
  };
}

/**
 * API-only environment for contract scenarios: the demo backend, without the desktop client.
 * Starting the WinForms app for a run that only talks HTTP would put a window on the desktop
 * and make a deterministic run depend on UI automation being idle.
 */
export async function startApiEnvironment(app: AppConfig): Promise<DemoEnvironment> {
  const apiUrl = new URL(app.api_base_url);
  const apiProcess = spawn(process.execPath, [path.join(ROOT, "demo", "api", "server.mjs")], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...app.api_env,
      DEMO_API_PORT: apiUrl.port || "8787",
      DEMO_VALIDATION_DELAY_MS: String(app.validation_delay_ms),
    },
    stdio: "ignore",
    windowsHide: true,
  });
  const apiBase = app.api_base_url.replace(/\/$/, "");
  await waitFor(`${apiBase}/api/health`, 20_000, (body) => body.includes("\"ok\":true"));
  return {
    appPid: 0,
    appProcess: apiProcess,
    apiProcess,
    apiBase,
    async stop() {
      apiProcess.kill();
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
  };
}

export async function apiJson<T>(base: string, route: string, init?: RequestInit): Promise<T> {  const response = await fetch(`${base}${route}`, init);
  if (!response.ok) throw new Error(`${route} -> ${response.status}`);
  return (await response.json()) as T;
}

export async function resetDemo(base: string): Promise<void> {
  await fetch(`${base}/api/reset`, { method: "POST" });
}

export async function measureSampling(base: string, samples = 10): Promise<{ max_ms: number; avg_ms: number }> {
  const latencies: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const started = performance.now();
    await apiJson(base, "/api/attempts");
    latencies.push(performance.now() - started);
  }
  return {
    max_ms: Math.round(Math.max(...latencies) * 100) / 100,
    avg_ms: Math.round((latencies.reduce((sum, value) => sum + value, 0) / latencies.length) * 100) / 100,
  };
}
