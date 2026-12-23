import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { currentPage, currentWebEnvironment } from "../web/browser.ts";
import type { PerfSample } from "./collect.ts";
import { readPerf } from "./collect.ts";
import { buildMetrics, compactPerf, deriveStatus, evaluateBudget, type PerfReport } from "./report.ts";
import type { PerfConfig } from "./schema.ts";

/**
 * Performance evidence for one run (testing-gaps P1-4).
 *
 * Measured at the final state, because that is the state a user is left looking at. The budget,
 * when declared, can fail the run: "slow" is a defect a user feels, not a note in a report. A
 * collection failure is `error` and never a pass — the one outcome that must not exist is
 * "we could not measure, so we assume it is fine".
 */

export interface PerfDeps {
  read: (options: { ignoreUrls: string[]; maxResources: number }) => Promise<PerfSample & { load_unfinished?: boolean }>;
  environment: () => { browser: string; width: number; height: number };
  writeDetail: (file: string, payload: unknown) => Promise<void>;
  now: () => Date;
}

export interface RunPerfInput {
  appId: string;
  scenarioId: string;
  runId: string;
  runDir: string;
  platform: "web" | "desktop";
  config: PerfConfig;
  deps?: Partial<PerfDeps>;
}

function toRel(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function defaultDeps(): PerfDeps {
  return {
    read: (options) => readPerf(currentPage(), options),
    environment: () => {
      const env = currentWebEnvironment();
      return { browser: env.browser, width: env.width, height: env.height };
    },
    writeDetail: async (file, payload) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    },
    now: () => new Date(),
  };
}

export async function runPerf(input: RunPerfInput): Promise<PerfReport> {
  const started = performance.now();
  const base: PerfReport = {
    enabled: input.config.enabled,
    status: "skipped",
    enforced: input.config.enforce,
    budget: input.config.budget,
    metrics: null,
    violations: [],
    unmeasured: [],
    slow_resources: [],
    environment: null,
    notes: [],
    file: null,
    duration_ms: 0,
  };

  if (input.platform !== "web") {
    return { ...base, unsupported_reason: "桌面程序没有 Performance API，性能预算目前只覆盖网站" };
  }
  if (!input.config.enabled) {
    return { ...base, duration_ms: Math.round(performance.now() - started) };
  }

  const deps: PerfDeps = { ...defaultDeps(), ...input.deps };
  const detailFile = path.join(input.runDir, "perf.json");

  try {
    const sample = await deps.read({
      ignoreUrls: input.config.ignore_urls,
      maxResources: Math.max(input.config.max_resources, input.config.slow_resource_limit),
    });
    const metrics = buildMetrics(sample);
    const { violations, unmeasured } = evaluateBudget(input.config, metrics, {
      observerInstalled: sample.observer_installed,
      loadUnfinished: sample.load_unfinished === true,
    });
    const notes: string[] = [];
    if (!sample.observer_installed) {
      // Naming the cause matters: without it, a null LCP reads as "the page has no LCP".
      notes.push("LCP/CLS/长任务缺失：观察器未在首次导航前安装（页面对象复用了旧会话），这三项无法事后补采");
    }
    if (sample.load_unfinished) notes.push("采集时文档仍在加载，load 事件耗时不可用");
    if (sample.documents > 1) notes.push(`本次运行发生 ${sample.documents} 次整页加载，指标取最后一次`);
    if (sample.unmeasurable_transfer > 0) {
      notes.push(`${sample.unmeasurable_transfer} 个资源字节数读不到（跨域未带 Timing-Allow-Origin），传输体积偏低`);
    }
    if (sample.resources_truncated) {
      notes.push(`仅保留最慢的 ${input.config.max_resources} 个请求，p50/p95 基于保留集计算`);
    }
    notes.push("CLS/LCP 覆盖整个运行过程（含 agent 操作引发的布局变化），不是首屏单次数值");

    const status = deriveStatus({
      enabled: true,
      enforced: input.config.enforce,
      violations,
      unmeasured,
    });
    const report: PerfReport = {
      ...base,
      status,
      metrics,
      violations,
      unmeasured,
      slow_resources: sample.resources.slice(0, input.config.slow_resource_limit),
      environment: {
        url: sample.url,
        documents: sample.documents,
        observer_installed: sample.observer_installed,
      },
      notes,
      file: toRel(detailFile),
      duration_ms: 0,
    };

    const env = deps.environment();
    await deps.writeDetail(detailFile, {
      app: input.appId,
      scenario: input.scenarioId,
      run_id: input.runId,
      generated_at: deps.now().toISOString(),
      config: input.config,
      status,
      metrics,
      violations,
      unmeasured,
      // The detail file keeps every resource that survived `max_resources`, not just the slowest
      // few: when a budget is breached the question is always "which request".
      resources: sample.resources,
      resource_count: sample.resource_count,
      environment: { ...report.environment, ...env },
      notes,
    });
    report.duration_ms = Math.round(performance.now() - started);
    return report;
  } catch (error) {
    return {
      ...base,
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
      duration_ms: Math.round(performance.now() - started),
    };
  }
}

export { compactPerf };
