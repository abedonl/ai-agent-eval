import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";
import { currentPage } from "../web/browser.ts";
import { canonicalJson, sha256Hex } from "../util/hash.ts";
import type { A11yConfig } from "./schema.ts";
import type { AxeRawResult, KeyboardTrace } from "./scan.ts";
import { injectAxe, probeKeyboard, runAxe } from "./scan.ts";
import { buildIssues, coverageFor, deriveStatus, summarize, type A11yReport } from "./report.ts";

/**
 * Accessibility run (testing-gaps P1-3).
 *
 * Like the visual pass, this is evidence on the run and never a product verdict: a page can
 * fully achieve its goal while being unusable with a keyboard. The scan therefore cannot turn
 * `achieved` into `not_achieved` — but it does make "we checked accessibility" mean something
 * specific, including the criteria nobody checked.
 */

export interface A11yDeps {
  inject: () => Promise<string>;
  axe: (config: A11yConfig) => Promise<AxeRawResult>;
  keyboard: (options: { maxTabStops: number }) => Promise<KeyboardTrace>;
  writeDetail: (file: string, payload: unknown) => Promise<void>;
  now: () => Date;
}

export interface RunA11yInput {
  appId: string;
  scenarioId: string;
  runId: string;
  runDir: string;
  platform: "web" | "desktop";
  config: A11yConfig;
  deps?: Partial<A11yDeps>;
}

function toRel(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function defaultDeps(): A11yDeps {
  return {
    inject: () => injectAxe(currentPage()),
    axe: (config) => runAxe(currentPage(), config),
    keyboard: (options) => probeKeyboard(currentPage(), options),
    writeDetail: async (file, payload) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    },
    now: () => new Date(),
  };
}

export async function runA11y(input: RunA11yInput): Promise<A11yReport> {
  const started = performance.now();
  const configHash = sha256Hex(canonicalJson(input.config));
  const base: A11yReport = {
    enabled: input.config.enabled,
    status: "skipped",
    config_hash: configHash,
    tags: input.config.tags,
    engine: { name: "axe-core", version: "unknown" },
    summary: summarize([], [], null, 0, input.config.fail_on),
    violations: [],
    incomplete: [],
    keyboard: null,
    coverage: coverageFor({ violations: [], incomplete: [], ruleTags: [], engine: { name: "axe-core", version: "unknown" } }),
    file: null,
    duration_ms: 0,
  };

  if (input.platform !== "web") {
    // No DOM, no scan. Saying so is better than returning an empty "0 violations" report.
    return {
      ...base,
      status: "skipped",
      unsupported_reason: "桌面程序没有 DOM，axe 无法扫描；可访问性目前只覆盖网站",
    };
  }
  if (!input.config.enabled) {
    return { ...base, duration_ms: Math.round(performance.now() - started) };
  }

  const deps: A11yDeps = { ...defaultDeps(), ...input.deps };
  const detailFile = path.join(input.runDir, "a11y.json");
  // A narrowed scan still reports the full WCAG denominator; the note explains the small
  // number of nodes so nobody reads `include` as "the rest of the page is clean".
  const narrowed = input.config.include.length > 0 || input.config.exclude.length > 0
    ? `扫描范围已限定：include=${input.config.include.join(",") || "全部"} exclude=${input.config.exclude.join(",") || "无"}`
    : undefined;

  try {
    await deps.inject();
    const raw = await deps.axe(input.config);
    const keyboard = input.config.keyboard ? await deps.keyboard({ maxTabStops: input.config.max_tab_stops }) : null;
    const { violations, incomplete } = buildIssues(raw, input.config.max_nodes_per_rule);
    const summary = summarize(violations, incomplete, keyboard, (raw.ruleTags ?? []).length, input.config.fail_on);
    const status = deriveStatus({ config: input.config, summary, keyboard });
    const report: A11yReport = {
      ...base,
      status,
      engine: raw.engine ?? base.engine,
      summary,
      violations,
      incomplete,
      keyboard,
      coverage: coverageFor(raw, narrowed),
      file: toRel(detailFile),
      duration_ms: 0,
    };
    // The detailed file keeps everything: node selectors/HTML, full keyboard trace, manual list
    // with titles. run.json only carries the summary, so it stays greppable.
    await deps.writeDetail(detailFile, {
      app: input.appId,
      scenario: input.scenarioId,
      run_id: input.runId,
      generated_at: deps.now().toISOString(),
      config: input.config,
      config_hash: configHash,
      engine: report.engine,
      status,
      summary,
      violations,
      incomplete,
      keyboard,
      coverage: report.coverage,
      note: "incomplete 是 axe 无法判定、需要人工复核的项；coverage.manual_list 是本次运行完全没有自动检查的准则",
    });
    report.duration_ms = Math.round(performance.now() - started);
    return report;
  } catch (error) {
    // A failed scan is a harness problem, not an accessibility verdict. `error` keeps it out of
    // the pass count so "we could not scan" never looks like "no violations".
    return {
      ...base,
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
      duration_ms: Math.round(performance.now() - started),
    };
  }
}
