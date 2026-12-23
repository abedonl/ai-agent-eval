import type { Page } from "playwright";

/**
 * Page-side collection for the performance budget (testing-gaps P1-4).
 *
 * Two rules shape this file:
 *
 * 1. LCP and CLS only exist if an observer was attached *before* the document started loading.
 *    Reading them afterwards returns nothing in Chromium, and "nothing" would silently become
 *    a passing budget. So the observer is installed as an init script at page creation and the
 *    report says `unmeasured` when it is missing.
 * 2. The init script and the reader are passed as strings. The transpiler rewrites function
 *    declarations inside callbacks with a `__name(...)` helper that does not exist in the page,
 *    which once turned every keyboard probe into a `ReferenceError` (see `a11y/scan.ts`).
 */

/** Runs at the start of every document; also resets on navigation so each page is its own story. */
export const PERF_INIT_SCRIPT = `
(function () {
  if (window.__piPerf) return;
  var rec = { lcp_ms: null, cls: 0, long_task_count: 0, long_task_total_ms: 0, observers: 0 };
  window.__piPerf = rec;
  function observe(type, handler) {
    try {
      new PerformanceObserver(function (list) {
        try { handler(list.getEntries()); } catch (e) {}
      }).observe({ type: type, buffered: true });
      rec.observers += 1;
    } catch (e) {
      // Unsupported entry type (Firefox/Safari): leave the metric null instead of faking 0.
    }
  }
  observe("largest-contentful-paint", function (entries) {
    for (var i = 0; i < entries.length; i += 1) {
      var at = entries[i].startTime + (entries[i].duration || 0);
      // The *last* candidate wins: LCP is defined as the largest paint, and Chromium appends
      // larger candidates as the page fills in.
      rec.lcp_ms = at;
    }
  });
  observe("layout-shift", function (entries) {
    for (var i = 0; i < entries.length; i += 1) {
      if (!entries[i].hadRecentInput) rec.cls += entries[i].value;
    }
  });
  observe("longtask", function (entries) {
    for (var i = 0; i < entries.length; i += 1) {
      rec.long_task_count += 1;
      rec.long_task_total_ms += entries[i].duration;
    }
  });
})();
`;

export interface PerfResource {
  url: string;
  type: string;
  duration_ms: number;
  transfer_kb: number;
  start_ms: number;
}

export interface PerfSample {
  url: string;
  /** Number of full document loads seen so far; > 1 means the run navigated more than once. */
  documents: number;
  navigation: {
    ttfb_ms: number | null;
    dom_content_loaded_ms: number | null;
    load_ms: number | null;
    transfer_kb: number | null;
  } | null;
  lcp_ms: number | null;
  cls: number | null;
  long_task_count: number;
  long_task_total_ms: number;
  /** False when the init script never ran (observer missing): LCP/CLS are then unmeasurable. */
  observer_installed: boolean;
  resources: PerfResource[];
  resource_count: number;
  resources_truncated: boolean;
  /** Resources whose transferSize was 0 — usually cross-origin without Timing-Allow-Origin. */
  unmeasurable_transfer: number;
  transfer_kb: number;
}

let installed = new WeakSet<Page>();

/**
 * Attach the observer before the first navigation. Idempotent per page object: the script
 * itself runs once per document, but registering it twice would double-count long tasks.
 */
export async function installPerfObservers(page: Page): Promise<void> {
  if (installed.has(page)) return;
  installed.add(page);
  await page.addInitScript({ content: PERF_INIT_SCRIPT });
}

/** Playwright reuses pages across runs; a fresh page object must not inherit the flag. */
export function resetPerfInstallState(page: Page): void {
  installed.delete(page);
}

const READER = `
(() => {
  const opts = __OPTS__;
  const keep = (name) => {
    for (const pattern of opts.ignore) if (name.indexOf(pattern) !== -1) return false;
    return true;
  };
  const round = (value) => (value === null || value === undefined || !isFinite(value) ? null : Math.round(value * 100) / 100);
  const out = {
    url: location.href,
    documents: 0,
    navigation: null,
    lcp_ms: null,
    cls: null,
    long_task_count: 0,
    long_task_total_ms: 0,
    observer_installed: false,
    resources: [],
    resource_count: 0,
    resources_truncated: false,
    unmeasurable_transfer: 0,
    transfer_kb: 0,
  };

  const navEntries = performance.getEntriesByType("navigation");
  out.documents = navEntries.length;
  const nav = navEntries[navEntries.length - 1];
  if (nav) {
    out.navigation = {
      ttfb_ms: round(nav.responseStart),
      dom_content_loaded_ms: round(nav.domContentLoadedEventEnd),
      // loadEventEnd is 0 while the document is still loading: report "not finished" as null
      // rather than letting a zero read as an instant load.
      load_ms: nav.loadEventEnd > 0 ? round(nav.loadEventEnd) : null,
      transfer_kb: nav.transferSize > 0 ? round(nav.transferSize / 1024) : null,
    };
    if (nav.loadEventEnd <= 0) out.load_unfinished = true;
  }

  const rec = window.__piPerf;
  if (rec) {
    out.observer_installed = true;
    out.lcp_ms = rec.lcp_ms === null ? null : round(rec.lcp_ms);
    out.cls = round(rec.cls);
    out.long_task_count = rec.long_task_count;
    out.long_task_total_ms = round(rec.long_task_total_ms);
  }

  const resources = performance.getEntriesByType("resource").filter((entry) => keep(entry.name));
  out.resource_count = resources.length;
  let transfer = 0;
  for (const entry of resources) {
    const bytes = entry.transferSize || entry.encodedBodySize || 0;
    if (bytes === 0) out.unmeasurable_transfer += 1;
    transfer += bytes;
  }
  out.transfer_kb = round(transfer / 1024);
  const sorted = resources.slice().sort((a, b) => b.duration - a.duration).slice(0, opts.max);
  out.resources_truncated = resources.length > sorted.length;
  out.resources = sorted.map((entry) => {
    const bytes = entry.transferSize || entry.encodedBodySize || 0;
    return {
      url: entry.name.length > 300 ? entry.name.slice(0, 300) : entry.name,
      type: entry.initiatorType || "other",
      duration_ms: round(entry.duration),
      transfer_kb: round(bytes / 1024),
      start_ms: round(entry.startTime),
    };
  });
  return out;
})()
`;

/**
 * Read the current document's timings. `load_unfinished` is dropped here and surfaced as a
 * report note: a budget that says "load < 2000ms" cannot be checked while the document is
 * still loading, and pretending it succeeded is the one outcome this must never produce.
 */
export async function readPerf(
  page: Page,
  options: { ignoreUrls?: string[]; maxResources?: number } = {},
): Promise<PerfSample & { load_unfinished?: boolean }> {
  const expr = READER.replace(
    "__OPTS__",
    JSON.stringify({ ignore: options.ignoreUrls ?? [], max: options.maxResources ?? 200 }),
  );
  const raw = await page.evaluate(expr) as PerfSample & { load_unfinished?: boolean };
  return raw;
}
