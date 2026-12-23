import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { A11yConfigSchema, DEFAULT_A11Y_CONFIG, resolveA11yConfig } from "../src/a11y/schema.ts";
import { WCAG22_A_AA, criterionFromTag, criteriaFromRuleTags, wcagCoverage } from "../src/a11y/wcag.ts";
import {
  compactA11y,
  deriveStatus,
  impactFails,
  sortIssues,
  summarize,
  toIssue,
  type A11yIssue,
} from "../src/a11y/report.ts";
import { runA11y } from "../src/a11y/run.ts";
import type { AxeRawResult, KeyboardTrace } from "../src/a11y/scan.ts";
import { ScenarioSchema } from "../src/persona/schema.ts";

/** A minimal axe rule as axe v4 emits it. */
function rule(overrides: Partial<Parameters<typeof toIssue>[0]> & { id: string }) {
  return {
    impact: "serious",
    help: "Elements must meet minimum contrast",
    helpUrl: "https://dequeuniversity.com/rules/axe/4.14/color-contrast",
    tags: ["cat.color", "wcag2aa", "wcag143"],
    nodes: [{ target: ["#main > p"], html: "<p>hi</p>", failureSummary: "Fix any of the following: contrast 3:1" }],
    ...overrides,
  };
}

function keyboardTrace(overrides: Partial<KeyboardTrace> = {}): KeyboardTrace {
  return {
    ok: true,
    stops: [{
      index: 1,
      tag: "button",
      role: null,
      name: "提交",
      focus_visible: true,
      indicator: "outline",
      obscured: false,
      off_screen: false,
      rect: { x: 10, y: 10, width: 80, height: 30 },
    }],
    tab_stops: 1,
    tabbable_expected: 1,
    lost_focus: false,
    cycled: true,
    truncated: false,
    no_indicator: 0,
    obscured: 0,
    off_screen: 0,
    ...overrides,
  };
}

function axeResult(overrides: Partial<AxeRawResult> = {}): AxeRawResult {
  return {
    violations: [rule({ id: "color-contrast" })],
    incomplete: [rule({ id: "color-contrast-2", impact: "moderate", tags: ["wcag2aa", "wcag143"] })],
    ruleTags: [["wcag2a", "wcag111"], ["wcag2aa", "wcag143"], ["wcag2aa", "wcag412"]],
    engine: { name: "axe-core", version: "4.14.1" },
    ...overrides,
  };
}

async function tmp(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("a11y config", () => {
  it("defaults to WCAG 2.2 A/AA, failing on critical and serious", () => {
    expect(DEFAULT_A11Y_CONFIG.tags).toEqual(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);
    expect(DEFAULT_A11Y_CONFIG.fail_on).toEqual(["critical", "serious"]);
    expect(DEFAULT_A11Y_CONFIG.keyboard).toBe(true);
    expect(DEFAULT_A11Y_CONFIG.max_tab_stops).toBe(40);
  });

  it("rejects a tag that selects no rules instead of silently scanning nothing", () => {
    // "wcag21aa " with a space or "WCAG2AA" both match zero rules upstream; an empty scan is a
    // clean pass, which is the most dangerous possible failure mode here.
    expect(A11yConfigSchema.safeParse({ tags: ["WCAG2AA"] }).success).toBe(false);
    expect(A11yConfigSchema.safeParse({ tags: ["wcag 21aa"] }).success).toBe(false);
    expect(A11yConfigSchema.safeParse({ tags: ["best-practice"] }).success).toBe(false);
  });

  it("keeps best-practice alongside wcag tags", () => {
    const parsed = A11yConfigSchema.parse({ tags: ["wcag2a", "best-practice"] });
    expect(parsed.tags).toContain("best-practice");
  });

  it("rejects duplicate fail_on levels", () => {
    expect(A11yConfigSchema.safeParse({ fail_on: ["critical", "critical"] }).success).toBe(false);
  });

  it("scans web runs by default and leaves desktop alone", () => {
    expect(resolveA11yConfig({ platform: "web" })).not.toBeNull();
    expect(resolveA11yConfig({ platform: "web" })?.enabled).toBe(true);
    expect(resolveA11yConfig({ platform: "desktop" })).toBeNull();
    expect(resolveA11yConfig({ platform: "web" }, "desktop")).toBeNull();
  });

  it("lets a scenario opt out", () => {
    const config = A11yConfigSchema.parse({ enabled: false });
    expect(resolveA11yConfig({ platform: "web", a11y: config })?.enabled).toBe(false);
  });
});

describe("scenario schema", () => {
  const base = {
    id: "a11y-check",
    app: "demo-desktop",
    feature: "accessibility",
    platform: "web" as const,
    mode: "explore" as const,
    persona_refs: ["p1"],
    seed: 1,
    goal: "check the page",
    action_mode: "semantic" as const,
  };

  it("accepts a11y on a web scenario", () => {
    const parsed = ScenarioSchema.safeParse({ ...base, expect: [{ type: "web_text", matches: "ok" }], a11y: { keyboard: false } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.a11y?.keyboard).toBe(false);
  });

  it("refuses a11y on a desktop scenario rather than pretending to scan it", () => {
    const parsed = ScenarioSchema.safeParse({ ...base, platform: "desktop", a11y: { enabled: true } });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(JSON.stringify(parsed.error.issues)).toContain("没有 DOM");
    }
  });

  it("refuses a11y on an API scenario: there is no page to scan", () => {
    const parsed = ScenarioSchema.safeParse({
      ...base,
      mode: "api",
      goal_judge: { enabled: false, prompt_version: "none", model: "same_as_agent" },
      api: [{ id: "ping", request: { method: "GET", url: "/api/health" }, expect: { status: [200] } }],
      a11y: { enabled: true },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(JSON.stringify(parsed.error.issues)).toContain("没有可扫描的 DOM");
  });
});

describe("wcag mapping", () => {
  it("parses criterion tags whose number is not fixed-width", () => {
    expect(criterionFromTag("wcag111")).toBe("1.1.1");
    expect(criterionFromTag("wcag143")).toBe("1.4.3");
    expect(criterionFromTag("wcag1410")).toBe("1.4.10");
    expect(criterionFromTag("wcag2411")).toBe("2.4.11");
    expect(criterionFromTag("wcag412")).toBe("4.1.2");
  });

  it("does not mistake scope tags for criteria", () => {
    for (const tag of ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice", "cat.color", "EN-301-549"]) {
      expect(criterionFromTag(tag)).toBeNull();
    }
  });

  it("keeps the WCAG 2.2 A/AA list at 55 criteria", () => {
    expect(WCAG22_A_AA).toHaveLength(55);
    expect(WCAG22_A_AA.filter((item) => item.level === "A")).toHaveLength(31);
    expect(WCAG22_A_AA.filter((item) => item.level === "AA")).toHaveLength(24);
    expect(new Set(WCAG22_A_AA.map((item) => item.id)).size).toBe(55);
  });

  it("reports what automation cannot see instead of a single 'accessible' number", () => {
    const coverage = wcagCoverage([["wcag2a", "wcag111"], ["wcag2aa", "wcag143"]]);
    expect(coverage.criteria_total).toBe(55);
    expect(coverage.automated_ids).toEqual(["1.1.1", "1.4.3"]);
    expect(coverage.manual).toBe(53);
    expect(coverage.manual_list.some((item) => item.id === "1.2.2")).toBe(true);
    expect(coverage.manual_list.some((item) => item.id === "1.1.1")).toBe(false);
    expect(coverage.automated_share).toBeCloseTo(0.036, 3);
  });

  it("puts every criterion in the manual list when the rule set is empty", () => {
    const coverage = wcagCoverage([]);
    expect(coverage.automated).toBe(0);
    expect(coverage.manual).toBe(55);
    expect(coverage.automated_share).toBe(0);
  });

  it("sorts criteria numerically, not lexically", () => {
    expect(criteriaFromRuleTags(["wcag1410", "wcag143", "wcag2411"])).toEqual(["1.4.3", "1.4.10", "2.4.11"]);
  });
});

describe("report shaping", () => {
  it("treats fail_on as a floor", () => {
    expect(impactFails("critical", ["serious"])).toBe(true);
    expect(impactFails("serious", ["serious"])).toBe(true);
    expect(impactFails("moderate", ["serious"])).toBe(false);
    // Narrowing to critical keeps serious findings visible but not failing.
    expect(impactFails("serious", ["critical"])).toBe(false);
  });

  it("caps nodes per rule and says it truncated", () => {
    const issue = toIssue(rule({
      id: "label",
      nodes: Array.from({ length: 5 }, (_, i) => ({ target: [`#f${i}`], html: "<input>", failureSummary: "missing label" })),
    }), 3);
    expect(issue.nodes).toHaveLength(3);
    expect(issue.nodes_count).toBe(5);
    expect(issue.truncated).toBe(true);
    expect(issue.wcag).toEqual(["1.4.3"]);
  });

  it("orders by impact, then blast radius", () => {
    const make = (id: string, impact: A11yIssue["impact"], nodes: number): A11yIssue => ({
      id, impact, help: id, help_url: "", wcag: [], nodes_count: nodes, nodes: [], truncated: false,
    });
    const sorted = sortIssues([make("a", "minor", 9), make("b", "critical", 1), make("c", "serious", 4), make("d", "serious", 7)]);
    expect(sorted.map((item) => item.id)).toEqual(["b", "d", "c", "a"]);
  });

  it("counts incomplete separately from violations", () => {
    const violations = [toIssue(rule({ id: "a" }), 5)];
    const incomplete = [toIssue(rule({ id: "b", impact: "moderate" }), 5)];
    const summary = summarize(violations, incomplete, keyboardTrace(), 70, ["serious"]);
    expect(summary.violations).toBe(1);
    expect(summary.failing).toBe(1);
    expect(summary.incomplete).toBe(1);
    expect(summary.rules_checked).toBe(70);
    expect(summary.by_impact.serious).toBe(1);
  });

  it("fails the run on a serious violation at or above the floor", () => {
    const summary = summarize([toIssue(rule({ id: "a" }), 5)], [], keyboardTrace(), 70, ["serious"]);
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard: keyboardTrace() })).toBe("fail");
  });

  it("fails on a missing focus indicator even with zero axe violations", () => {
    // axe has no rule for `outline: none`; if this did not fail, the keyboard probe would be
    // decoration.
    const keyboard = keyboardTrace({ no_indicator: 2 });
    const summary = summarize([], [], keyboard, 70, ["serious"]);
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard })).toBe("fail");
  });

  it("fails when the page has focusable controls that Tab never reaches", () => {
    // 2.1.1: comparing against what the page contains is what makes an empty walk provable.
    const unreachable = keyboardTrace({ tab_stops: 0, stops: [], tabbable_expected: 3, lost_focus: true });
    const summary = summarize([], [], unreachable, 70);
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard: unreachable })).toBe("fail");
  });

  it("does not treat the end of the tab order as a defect", () => {
    // Chromium moves focus to browser chrome after the last control; failing here would fail
    // every correctly built page.
    const ended = keyboardTrace({ lost_focus: true, tab_stops: 2, tabbable_expected: 2 });
    const summary = summarize([], [], ended, 70);
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard: ended })).toBe("pass");
    // A static page with nothing focusable is consistent, not broken.
    const empty = keyboardTrace({ lost_focus: true, tab_stops: 0, stops: [], tabbable_expected: 0 });
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary: summarize([], [], empty, 70), keyboard: empty })).toBe("pass");
  });

  it("never fails on a probe that did not run", () => {
    const broken = keyboardTrace({ ok: false, tab_stops: 0, stops: [], tabbable_expected: 5, detail: "__name is not defined" });
    const summary = summarize([], [], broken, 70);
    // Missing evidence must not become a product finding; the harness note carries it instead.
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard: broken })).toBe("pass");
  });

  it("passes when nothing fails and never reports error as pass", () => {
    const keyboard = keyboardTrace();
    const summary = summarize([], [], keyboard, 70, ["serious"]);
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard })).toBe("pass");
    expect(deriveStatus({ config: { fail_on: ["serious"] }, summary, keyboard, error: "axe 注入失败" })).toBe("error");
  });

  it("compacts run.json without node HTML or the keyboard trace", () => {
    const report = {
      enabled: true,
      status: "fail" as const,
      config_hash: "x",
      tags: ["wcag2aa"],
      engine: { name: "axe-core", version: "4.14.1" },
      summary: summarize([toIssue(rule({ id: "a" }), 5)], [], keyboardTrace(), 70, ["serious"]),
      violations: [toIssue(rule({ id: "a" }), 5)],
      incomplete: [],
      keyboard: keyboardTrace(),
      coverage: wcagCoverage([["wcag2aa", "wcag143"]]),
      file: "eval/runs/x/a11y.json",
      duration_ms: 12,
    };
    const compact = compactA11y(report) as Record<string, unknown>;
    const violations = compact.violations as Array<Record<string, unknown>>;
    expect(violations[0]!.nodes).toBeUndefined();
    expect(compact.keyboard).toBeUndefined();
    expect((compact.coverage as Record<string, unknown>).manual_list).toBeInstanceOf(Array);
    const manual = (compact.coverage as { manual_list: Array<{ id: string; title: string }> }).manual_list;
    expect(manual[0]).toHaveProperty("title");
    expect(compact.status).toBe("fail");
  });
});

describe("runA11y", () => {
  it("skips desktop with an explicit reason instead of reporting zero violations", async () => {
    let injected = false;
    const report = await runA11y({
      appId: "demo-desktop",
      scenarioId: "s",
      runId: "r",
      runDir: await tmp("a11y-desktop-"),
      platform: "desktop",
      config: DEFAULT_A11Y_CONFIG,
      deps: { inject: async () => { injected = true; return "4.14.1"; } },
    });
    expect(report.status).toBe("skipped");
    expect(report.unsupported_reason).toContain("没有 DOM");
    expect(injected).toBe(false);
  });

  it("does nothing when disabled", async () => {
    let injected = false;
    const report = await runA11y({
      appId: "a",
      scenarioId: "s",
      runId: "r",
      runDir: await tmp("a11y-off-"),
      platform: "web",
      config: A11yConfigSchema.parse({ enabled: false }),
      deps: { inject: async () => { injected = true; return "4.14.1"; } },
    });
    expect(report.status).toBe("skipped");
    expect(injected).toBe(false);
  });

  it("writes the detail file with nodes and the keyboard trace, and fails on a serious violation", async () => {
    const dir = await tmp("a11y-run-");
    try {
      const report = await runA11y({
        appId: "demo",
        scenarioId: "s",
        runId: "run-1",
        runDir: dir,
        platform: "web",
        config: DEFAULT_A11Y_CONFIG,
        deps: {
          inject: async () => "4.14.1",
          axe: async () => axeResult(),
          keyboard: async () => keyboardTrace(),
          now: () => new Date("2026-12-07T00:00:00.000Z"),
        },
      });
      expect(report.status).toBe("fail");
      expect(report.summary.violations).toBe(1);
      expect(report.summary.failing).toBe(1);
      expect(report.summary.incomplete).toBe(1);
      expect(report.summary.rules_checked).toBe(3);
      expect(report.engine.version).toBe("4.14.1");
      expect(report.coverage.automated).toBe(3);
      expect(report.file).toContain("a11y.json");

      const detail = JSON.parse(await readFile(path.join(dir, "a11y.json"), "utf8"));
      expect(detail.violations[0].nodes[0].target).toBe("#main > p");
      expect(detail.keyboard.stops[0].indicator).toBe("outline");
      expect(detail.generated_at).toBe("2026-12-07T00:00:00.000Z");
      expect(String(detail.note)).toContain("incomplete");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a failed scan out of the pass count", async () => {
    const report = await runA11y({
      appId: "demo",
      scenarioId: "s",
      runId: "run-2",
      runDir: await tmp("a11y-error-"),
      platform: "web",
      config: DEFAULT_A11Y_CONFIG,
      deps: {
        inject: async () => { throw new Error("Content Security Policy 拦下了脚本"); },
      },
    });
    expect(report.status).toBe("error");
    expect(report.detail).toContain("Content Security Policy");
    expect(report.summary.violations).toBe(0);
  });

  it("omits the keyboard trace when the probe is turned off", async () => {
    const report = await runA11y({
      appId: "demo",
      scenarioId: "s",
      runId: "run-3",
      runDir: await tmp("a11y-nokb-"),
      platform: "web",
      config: A11yConfigSchema.parse({ keyboard: false }),
      deps: {
        inject: async () => "4.14.1",
        axe: async () => axeResult(),
        keyboard: async () => { throw new Error("不该被调用"); },
      },
    });
    expect(report.keyboard).toBeNull();
    expect(report.summary.keyboard).toBeNull();
  });

  it("notes a narrowed scan so a small coverage number is not read as a clean page", async () => {
    const report = await runA11y({
      appId: "demo",
      scenarioId: "s",
      runId: "run-4",
      runDir: await tmp("a11y-narrow-"),
      platform: "web",
      config: A11yConfigSchema.parse({ include: ["#app"] }),
      deps: {
        inject: async () => "4.14.1",
        axe: async () => axeResult(),
        keyboard: async () => keyboardTrace(),
      },
    });
    expect(report.coverage.note).toContain("扫描范围已限定");
    expect(report.config_hash).toHaveLength(64);
  });
});
