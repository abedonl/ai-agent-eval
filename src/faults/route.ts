import type { BrowserContext, Route } from "playwright";
import { faultRuleId, type FaultRule } from "./schema.ts";

/**
 * Route-level fault injection (testing-gaps P1-10).
 *
 * Rules live in module state because a run is one process: `setFaultRules` is called by the run
 * before the browser starts, and `installFaults` is called whenever a context is created. Every
 * hit is counted, and a rule that never matched is reported — otherwise "we injected a 500" is
 * an assumption, not a fact.
 */

export interface FaultHit {
  rule: string;
  action: string;
  method: string;
  url: string;
  count: number;
}

export interface FaultReport {
  declared: Array<{ rule: string; action: string; match: string; method: string | null; times: number | null }>;
  hits: FaultHit[];
  /** Declared but never used: either the flow never reached this request, or the glob is wrong. */
  unmatched: string[];
}

let rules: FaultRule[] = [];
const hits = new Map<string, FaultHit>();
const matchers = new WeakMap<FaultRule, RegExp>();

export function setFaultRules(next: FaultRule[]): void {
  rules = next;
  hits.clear();
}

export function getFaultRules(): FaultRule[] {
  return rules;
}

/** Playwright globs match paths; the rules match the full URL, so translate explicitly. */
export function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index);
    if (char === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        // `**/` and `**` both mean "anything, including separators".
        if (glob[index + 1] === "/") index += 1;
        out += ".*";
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += ".";
      continue;
    }
    out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`, "i");
}

function matcherFor(rule: FaultRule): RegExp {
  let matcher = matchers.get(rule);
  if (!matcher) {
    matcher = globToRegExp(rule.match);
    matchers.set(rule, matcher);
  }
  return matcher;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handle(route: Route): Promise<void> {
  const request = route.request();
  if (rules.length === 0) {
    await route.continue();
    return;
  }
  const url = request.url();
  const method = request.method();
  for (const rule of rules) {
    if (!matcherFor(rule).test(url)) continue;
    if (rule.method && rule.method !== method) continue;
    const id = faultRuleId(rule);
    const seen = hits.get(id);
    if (rule.times !== undefined && (seen?.count ?? 0) >= rule.times) continue;
    if (seen) {
      seen.count += 1;
      seen.url = url;
    } else {
      hits.set(id, { rule: id, action: rule.action, method, url, count: 1 });
    }
    try {
      switch (rule.action) {
        case "delay":
          await sleep(rule.delay_ms ?? 0);
          await route.continue();
          return;
        case "status":
          await route.fulfill({
            status: rule.status ?? 500,
            contentType: rule.content_type ?? "application/json",
            body: rule.body ?? JSON.stringify({ error: "injected", rule: id }),
          });
          return;
        case "abort":
          await route.abort("failed");
          return;
        case "offline":
          await route.abort("internetdisconnected");
          return;
        default:
          await route.continue();
          return;
      }
    } catch (error) {
      // A route that dies mid-flight leaves the page waiting forever; surface it instead.
      console.warn(`[faults] ${id} 注入失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  await route.continue();
}

/**
 * Register the interceptor on a context. Called on every context creation, so a run that opens a
 * fresh context (login, compatibility matrix cell) still gets the same rules.
 */
export async function installFaults(context: BrowserContext): Promise<void> {
  if (rules.length === 0) return;
  await context.route("**/*", handle);
}

/** Snapshot for `run.json`: what was declared, what actually fired, what never fired. */
export function faultReport(): FaultReport | null {
  if (rules.length === 0) return null;
  const used = new Set(hits.keys());
  return {
    declared: rules.map((rule) => ({
      rule: faultRuleId(rule),
      action: rule.action,
      match: rule.match,
      method: rule.method ?? null,
      times: rule.times ?? null,
    })),
    hits: [...hits.values()],
    unmatched: rules.map(faultRuleId).filter((id) => !used.has(id)),
  };
}
