import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { Page } from "playwright";
import type { A11yConfig } from "./schema.ts";

/**
 * Browser-side accessibility scan (testing-gaps P1-3).
 *
 * Two things happen here that axe alone cannot do:
 *
 * 1. axe reports `incomplete` — "a human must look at this" — and most integrations drop it.
 *    Dropping it turns "we could not tell" into "fine". It is kept and reported.
 * 2. Keyboard traversal. axe can see a missing label but not that Tab skips a button, or that
 *    the focus ring was removed by `outline: none`. So the page is actually tabbed through and
 *    the focus indicator is compared before/after focus, which is the only way to tell
 *    "no indicator" from "an indicator we did not predict".
 */

const requireFromHere = createRequire(import.meta.url);

/** Resolve axe-core's minified bundle; the package has moved its entry around between majors. */
export function axeSourcePath(): string {
  try {
    return requireFromHere.resolve("axe-core/axe.min.js");
  } catch {
    return path.join(path.dirname(requireFromHere.resolve("axe-core")), "axe.min.js");
  }
}

export async function readAxeSource(): Promise<string> {
  return readFile(axeSourcePath(), "utf8");
}

const INJECTED_FLAG = "__piEvalAxeInjected";

/**
 * tsx/esbuild compiles `const read = () => ...` into `__name(() => ..., "read")` to preserve
 * function names. That helper does not exist in the browser, so any evaluate callback with a
 * named inner function throws `ReferenceError: __name is not defined` — and a caught failure
 * there reads as "no focusable elements", the most misleading answer possible.
 *
 * Defining the helper in the page is cheaper and more durable than banning named functions in
 * every future evaluate callback.
 */
async function ensureEvaluateShim(page: Page): Promise<void> {
  await page.evaluate(() => {
    const holder = window as unknown as Record<string, unknown>;
    holder.__name ??= (fn: unknown) => fn;
  }).catch(() => {
    // If even this fails the scan will surface its own error; nothing to do here.
  });
}

/**
 * Inject axe into the live page. Idempotent: a second call would otherwise re-run a 500 KB
 * script and reset `window.axe` in the middle of a scan.
 */
export async function injectAxe(page: Page, source?: string): Promise<string> {
  const already = await page.evaluate((flag) => Boolean((window as unknown as Record<string, unknown>)[flag]), INJECTED_FLAG).catch(() => false);
  if (already) return page.evaluate(() => (window as unknown as { axe?: { version?: string } }).axe?.version ?? "unknown");
  const code = source ?? (await readAxeSource());
  await page.addScriptTag({ content: code });
  const version = await page.evaluate(() => (window as unknown as { axe?: { version?: string } }).axe?.version ?? "unknown");
  if (version === "unknown") throw new Error("axe-core 注入后页面里没有 window.axe（可能被 CSP 拦下）");
  await page.evaluate((flag) => {
    (window as unknown as Record<string, unknown>)[flag] = true;
  }, INJECTED_FLAG).catch(() => {
    // Only affects the idempotence shortcut; the scan itself is unaffected.
  });
  return version;
}

export interface AxeNodeRaw {
  target: string[];
  html: string;
  failureSummary?: string;
}

export interface AxeRuleRaw {
  id: string;
  impact: string | null;
  help: string;
  helpUrl: string;
  tags: string[];
  nodes: AxeNodeRaw[];
}

export interface AxeRawResult {
  violations: AxeRuleRaw[];
  incomplete: AxeRuleRaw[];
  /** Rule ids + tags actually selected by `runOnly`, used for the WCAG coverage denominator. */
  ruleTags: string[][];
  engine: { name: string; version: string };
}

/**
 * Run axe with the configured tags.
 *
 * `resultTypes` is limited to violations + incomplete on purpose: `passes` contains one entry
 * per node per rule and can be megabytes, and it answers no question the coverage list does not.
 */
export async function runAxe(page: Page, config: Pick<A11yConfig, "tags" | "include" | "exclude">): Promise<AxeRawResult> {
  await ensureEvaluateShim(page);
  return page.evaluate(async ({ tags, include, exclude }) => {
    const axe = (window as unknown as { axe?: Record<string, any> }).axe;
    if (!axe) throw new Error("window.axe 不存在：先注入 axe-core");
    // `getRules(tags)` is the honest denominator: it lists what this tag selection actually
    // covers, so narrowing to wcag2a visibly shrinks coverage instead of hiding it.
    const rules: Array<{ ruleId: string; tags: string[] }> = axe.getRules(tags);
    const context = include.length
      ? { include: include.map((selector: string) => [selector]), exclude: exclude.map((selector: string) => [selector]) }
      : exclude.length
        ? { include: [[document.documentElement]], exclude: exclude.map((selector: string) => [selector]) }
        : document;
    const result = await axe.run(context, {
      runOnly: { type: "tag", values: tags },
      resultTypes: ["violations", "incomplete"],
      reporter: "v2",
    });
    return {
      violations: result.violations,
      incomplete: result.incomplete,
      ruleTags: rules.map((rule) => rule.tags),
      engine: { name: "axe-core", version: String(axe.version ?? "unknown") },
    } as AxeRawResult;
  }, { tags: config.tags, include: config.include, exclude: config.exclude });
}

export interface KeyboardStop {
  index: number;
  tag: string;
  role: string | null;
  name: string;
  /** `:focus-visible` matched — without it the browser considers this focus mouse-induced. */
  focus_visible: boolean;
  /**
   * How the element signals focus. `none` is a finding; `unverified` means `:focus-visible`
   * never matched, so no judgement is made (a false accusation is worse than silence here).
   */
  indicator: "outline" | "shadow" | "style_change" | "none" | "unverified";
  obscured: boolean;
  off_screen: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

export interface KeyboardTrace {
  ok: boolean;
  stops: KeyboardStop[];
  tab_stops: number;
  /**
   * Focusable controls the page actually has. Without this, `tab_stops: 0` cannot be told
   * apart from "we failed to press Tab" — and an unreachable page would look empty, not broken.
   */
  tabbable_expected: number;
  /**
   * Tab left the document. This is the *normal* end of the tab order in Chromium (focus moves
   * to the browser chrome), so it is a stop condition, not a finding.
   */
  lost_focus: boolean;
  /** Focus returned to an element already visited: a cycle, so the page is fully walked. */
  cycled: boolean;
  /** Hit `max_tab_stops` before the cycle closed. */
  truncated: boolean;
  no_indicator: number;
  obscured: number;
  off_screen: number;
  detail?: string;
}

const EMPTY_TRACE: KeyboardTrace = {
  ok: false,
  stops: [],
  tab_stops: 0,
  tabbable_expected: 0,
  lost_focus: false,
  cycled: false,
  truncated: false,
  no_indicator: 0,
  obscured: 0,
  off_screen: 0,
};

/**
 * Tab through the page and measure the focus indicator per stop.
 *
 * The indicator check compares computed style while focused against the same element after
 * `blur()`: an `outline: none` rule, a missing `:focus` style and a custom box-shadow all look
 * identical if you only read the focused style. Focus is restored afterwards so the Tab order
 * keeps going forward instead of restarting at the first element.
 */
export async function probeKeyboard(page: Page, options: { maxTabStops: number }): Promise<KeyboardTrace> {
  const trace: KeyboardTrace = { ...EMPTY_TRACE, ok: true };
  await ensureEvaluateShim(page);
  try {
    trace.tabbable_expected = await page.evaluate(() => {
      const selector = "a[href],button,input:not([type=hidden]),select,textarea,[tabindex]:not([tabindex='-1'])";
      return [...document.querySelectorAll(selector)].filter((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        const disabled = (node as HTMLButtonElement).disabled === true;
        return rect.width > 0 && rect.height > 0 && !disabled
          && style.visibility !== "hidden" && style.display !== "none";
      }).length;
    });
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
      document.body?.setAttribute("tabindex", "-1");
      document.body?.focus();
      document.body?.removeAttribute("tabindex");
    });
  } catch (error) {
    return { ...EMPTY_TRACE, tabbable_expected: trace.tabbable_expected, detail: error instanceof Error ? error.message : String(error) };
  }

  const seen = new Set<string>();
  for (let index = 0; index < options.maxTabStops; index += 1) {
    try {
      await page.keyboard.press("Tab");
    } catch (error) {
      trace.ok = false;
      trace.detail = `第 ${index + 1} 次 Tab 失败：${error instanceof Error ? error.message : String(error)}`;
      break;
    }
    let stop: (KeyboardStop & { key: string }) | null;
    try {
      stop = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const tag = el.tagName.toLowerCase();
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
        const key = [
          tag,
          el.id,
          el.getAttribute("name") ?? "",
          el.getAttribute("aria-label") ?? "",
          text,
        ].join("|");
        const focusVisible = el.matches(":focus-visible");
        const read = (): string => {
          const style = getComputedStyle(el);
          return [
            style.outlineStyle,
            style.outlineWidth,
            style.boxShadow,
            style.backgroundColor,
            style.borderColor,
            style.transform,
            style.textDecorationLine,
            style.filter,
            style.textShadow,
          ].join(";");
        };
        const focused = read();
        let indicator: "outline" | "shadow" | "style_change" | "none" | "unverified" = "unverified";
        if (focusVisible) {
          (el as HTMLElement).blur();
          const unfocused = read();
          (el as HTMLElement).focus();
          const f = focused.split(";");
          const u = unfocused.split(";");
          const outlineChanged = f[0] !== u[0] || f[1] !== u[1];
          const shadowChanged = f[2] !== u[2];
          const restChanged = f.slice(3).some((value, i) => value !== u[i + 3]);
          indicator = outlineChanged ? "outline" : shadowChanged ? "shadow" : restChanged ? "style_change" : "none";
        }
        const rect = el.getBoundingClientRect();
        const hasBox = rect.width > 0 && rect.height > 0;
        const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(window.innerWidth - 1, 0));
        const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(window.innerHeight - 1, 0));
        const top = hasBox ? document.elementFromPoint(cx, cy) : null;
        const obscured = hasBox ? !(top === el || el.contains(top) || top?.contains(el)) : false;
        // A zero-size element (an empty link, a hidden control) is not "off screen": calling it
        // that would invent a layout problem out of a missing accessible name.
        const offScreen = hasBox
          && (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth);
        return {
          key,
          index: 0,
          tag,
          role: el.getAttribute("role"),
          name: el.getAttribute("aria-label")
            || (el.getAttribute("placeholder") ?? "")
            || (el.getAttribute("title") ?? "")
            || text,
          focus_visible: focusVisible,
          indicator,
          obscured,
          off_screen: offScreen,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        };
      });
    } catch (error) {
      trace.ok = false;
      trace.detail = `第 ${index + 1} 次 Tab 后读取焦点失败：${error instanceof Error ? error.message : String(error)}`;
      break;
    }

    if (!stop) {
      // Focus left the document. In Chromium that is what happens after the last tabbable
      // element (focus moves to the browser chrome), so it marks the end of the walk rather
      // than a defect; a page with zero stops is caught by the caller via tabbable_expected.
      trace.lost_focus = true;
      break;
    }
    if (seen.has(stop.key)) {
      trace.cycled = true;
      break;
    }
    seen.add(stop.key);
    if (stop.indicator === "none") trace.no_indicator += 1;
    if (stop.obscured) trace.obscured += 1;
    if (stop.off_screen) trace.off_screen += 1;
    trace.stops.push({ ...stop, index: index + 1 });
  }

  trace.tab_stops = trace.stops.length;
  trace.truncated = !trace.cycled && !trace.lost_focus && trace.tab_stops >= options.maxTabStops;
  // Leave the page as found: a focused control can keep a dropdown open or trigger blur logic.
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  }).catch(() => {});
  return trace;
}
