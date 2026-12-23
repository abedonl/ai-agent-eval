import type { Expect, Locator } from "../config/schema.ts";
import type { ComputerUseClient } from "../runtime/computer-use-adapter.ts";
import { apiJson } from "../probe/env.ts";
import { applyJsonChecks } from "./json-checks.ts";
import { elementByAutomationId, readWindow } from "../probe/ui.ts";
import type { WebElement, WebSnapshot } from "../web/browser.ts";

export interface ExpectResult {
  type: Expect["type"];
  ok: boolean;
  detail: string;
}

/**
 * Minimal JSON path: `$.a.b`, `$.items[0].id`, `$.items.length`.
 * Anything richer would need a dependency; these three cover the API assertions in this repo.
 */
export function jsonPathGet(value: unknown, path: string): unknown {
  if (!path.startsWith("$")) throw new Error(`unsupported json_path: ${path}`);
  const body = path.slice(1).replace(/^\./, "");
  if (!body) return value;
  let current: unknown = value;
  for (const part of body.split(".").filter(Boolean)) {
    const parsed = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!parsed) return undefined;
    const key = parsed[1] ?? "";
    if (key === "length" && (Array.isArray(current) || typeof current === "string")) {
      current = current.length;
      continue;
    }
    if (key) {
      if (!current || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    for (const index of (parsed[2] ?? "").matchAll(/\[(\d+)\]/g)) {
      if (!Array.isArray(current)) return undefined;
      current = current[Number(index[1])];
    }
  }
  return current;
}

export function joinUrl(base: string, route: string): string {
  if (/^https?:\/\//i.test(route)) return route;
  return `${base.replace(/\/$/, "")}/${route.replace(/^\//, "")}`;
}

/** Stable key shared by fixture baseline capture and the delta assertion. */
export function deltaKey(expect: Extract<Expect, { type: "http_delta" }>): string {
  return `${expect.method}|${expect.url}|${expect.json_path}`;
}

function valueOfElement(element: { name?: string | null; value?: string | null }): string {
  return `${element.value ?? element.name ?? ""}`;
}

interface UiLike {
  automation_id?: string | null;
  automationId?: string | null;
  role?: string | null;
  name?: string | null;
  value?: string | null;
}

function matchesUiElement(element: UiLike, locator: Locator): boolean {
  if (locator.automationId && (element.automation_id ?? element.automationId) !== locator.automationId) return false;
  if (locator.role && element.role !== locator.role) return false;
  if (locator.name && element.name !== locator.name) return false;
  if (locator.text && !`${element.name ?? ""} ${element.value ?? ""}`.includes(locator.text)) return false;
  return true;
}

function matchesWebElement(element: WebElement, locator: Locator): boolean {
  if (locator.automationId) throw new Error("automationId locators are desktop-only");
  if (locator.role && element.role !== locator.role) return false;
  if (locator.name && element.name !== locator.name) return false;
  if (locator.text && !`${element.name} ${element.value ?? ""}`.includes(locator.text)) return false;
  return true;
}

function requirePage(page: WebSnapshot | undefined, type: Expect["type"]): WebSnapshot {
  if (!page) throw new Error(`${type} needs a final web snapshot`);
  return page;
}

function describeLocator(locator: Locator): string {
  return [
    locator.automationId ? `automationId=${locator.automationId}` : "",
    locator.role ? `role=${locator.role}` : "",
    locator.name ? `name=${locator.name}` : "",
    locator.text ? `text~=${locator.text}` : "",
  ].filter(Boolean).join(" ");
}

/** Phase 1 oracle plus element/page/API assertions added for the testing-gaps P0-1. */
export async function evaluateExpect(
  expect: Expect,
  context: {
    client?: ComputerUseClient;
    address?: string;
    base: string;
    page?: WebSnapshot;
    /** End-of-run backend signals; `signal` assertions read from here. */
    signals?: Record<string, number | undefined>;
    /** "Before" numbers captured by the fixture phase; `http_delta` assertions read from here. */
    baselines?: Record<string, number>;
  },
): Promise<ExpectResult> {
  if (expect.type === "element_text") {
    if (!context.client || !context.address) throw new Error("element_text needs a desktop window");
    const state = await readWindow(context.client, context.address);
    const element = elementByAutomationId(state.elements, expect.by.automationId);
    // Labels expose their text through UIA Name, editable controls through Value.
    const value = `${element?.value || element?.name || ""}`;
    const ok = new RegExp(expect.matches).test(value);
    return { type: "element_text", ok, detail: `${expect.by.automationId}="${value}" =~ /${expect.matches}/` };
  }

  if (expect.type === "web_text") {
    const page = requirePage(context.page, "web_text");
    const haystack = [
      page.url,
      page.title,
      ...page.elements.map((element) => `${element.role} ${element.name} ${element.value ?? ""}`),
      page.text,
    ].join("\n");
    const ok = new RegExp(expect.matches).test(haystack);
    return { type: "web_text", ok, detail: `page =~ /${expect.matches}/` };
  }

  if (expect.type === "url_matches") {
    const page = requirePage(context.page, "url_matches");
    const ok = new RegExp(expect.matches).test(page.url);
    return { type: "url_matches", ok, detail: `url="${page.url}" =~ /${expect.matches}/` };
  }

  if (expect.type === "console_no_error") {
    const page = requirePage(context.page, "console_no_error");
    const ignore = (expect.ignore ?? []).map((pattern) => new RegExp(pattern));
    const errors = (page.console_errors ?? []).filter((error) => !ignore.some((pattern) => pattern.test(error)));
    const ok = errors.length === 0;
    const shown = errors.slice(0, 3).join(" | ");
    return {
      type: "console_no_error",
      ok,
      detail: ok
        ? "no console/page errors"
        : `${errors.length} error(s): ${shown}${errors.length > 3 ? ` (+${errors.length - 3})` : ""}`,
    };
  }

  if (expect.type === "element_absent") {
    const locator = describeLocator(expect.by);
    if (context.page) {
      const found = context.page.elements.some((element) => matchesWebElement(element, expect.by));
      return { type: "element_absent", ok: !found, detail: `${locator} ${found ? "present" : "absent"}` };
    }
    if (!context.client || !context.address) throw new Error("element_absent needs a desktop window or a web page");
    const state = await readWindow(context.client, context.address);
    const found = state.elements.some((element) => matchesUiElement(element, expect.by));
    return { type: "element_absent", ok: !found, detail: `${locator} ${found ? "present" : "absent"}` };
  }

  if (expect.type === "element_state") {
    const locator = describeLocator(expect.by);
    if (context.page) {
      const element = context.page.elements.find((candidate) => matchesWebElement(candidate, expect.by));
      const value = element ? valueOfElement(element) : "";
      let ok = false;
      if (expect.state === "hidden") ok = !element;
      else if (!element) ok = false;
      else if (expect.state === "visible") ok = true;
      else if (expect.state === "enabled") ok = element.disabled !== true;
      else if (expect.state === "disabled") ok = element.disabled === true;
      else if (expect.state === "checked") ok = element.value === "checked";
      else if (expect.state === "unchecked") ok = element.value === "unchecked";
      if (ok && expect.value_matches) ok = new RegExp(expect.value_matches).test(value);
      return {
        type: "element_state",
        ok,
        detail: `${locator} state=${expect.state}${element ? ` value="${value}"` : " (not found)"}${expect.value_matches ? ` =~ /${expect.value_matches}/` : ""}`,
      };
    }
    if (!context.client || !context.address) throw new Error("element_state needs a desktop window or a web page");
    if (expect.state === "checked" || expect.state === "unchecked") {
      throw new Error("element_state=checked/unchecked is only supported on web; UIA snapshots do not expose it");
    }
    const state = await readWindow(context.client, context.address);
    const element = state.elements.find((candidate) => matchesUiElement(candidate, expect.by));
    const value = element ? valueOfElement(element) : "";
    let ok = false;
    if (expect.state === "hidden") ok = !element;
    else if (!element) ok = false;
    else if (expect.state === "visible") ok = true;
    else if (expect.state === "enabled") ok = element.enabled === true;
    else if (expect.state === "disabled") ok = element.enabled === false;
    if (ok && expect.value_matches) ok = new RegExp(expect.value_matches).test(value);
    return {
      type: "element_state",
      ok,
      detail: `${locator} state=${expect.state}${element ? ` value="${value}"` : " (not found)"}${expect.value_matches ? ` =~ /${expect.value_matches}/` : ""}`,
    };
  }

  if (expect.type === "http_delta") {
    const key = deltaKey(expect);
    const before = context.baselines?.[key];
    if (before === undefined) {
      return { type: "http_delta", ok: false, detail: `baseline unavailable for ${key}（夹具阶段未能读取基线）` };
    }
    const response = await fetch(joinUrl(context.base, expect.url), {
      method: expect.method,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { type: "http_delta", ok: false, detail: `HTTP ${response.status} for ${expect.url}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { type: "http_delta", ok: false, detail: `${expect.url} did not return JSON` };
    }
    const raw = jsonPathGet(body, expect.json_path);
    const after = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(after)) {
      return { type: "http_delta", ok: false, detail: `${expect.json_path}=${JSON.stringify(raw)} 不是数字，无法计算增量` };
    }
    const delta = after - before;
    const checks: string[] = [];
    let ok = true;
    if (expect.eq !== undefined) {
      if (delta !== expect.eq) ok = false;
      checks.push(`== ${expect.eq}`);
    }
    if (expect.gte !== undefined) {
      if (delta < expect.gte) ok = false;
      checks.push(`>= ${expect.gte}`);
    }
    if (expect.lte !== undefined) {
      if (delta > expect.lte) ok = false;
      checks.push(`<= ${expect.lte}`);
    }
    return {
      type: "http_delta",
      ok,
      detail: `${expect.json_path}: ${before} -> ${after} (delta ${delta}) ${checks.join(", ")}`,
    };
  }

  if (expect.type === "signal") {
    const raw = context.signals?.[expect.key];
    const checks: string[] = [];
    if (expect.eq !== undefined) checks.push(`== ${expect.eq}`);
    if (expect.gte !== undefined) checks.push(`>= ${expect.gte}`);
    if (expect.lte !== undefined) checks.push(`<= ${expect.lte}`);
    const suffix = checks.join(" and ");
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return { type: "signal", ok: false, detail: `signal ${expect.key} unavailable (${suffix})` };
    }
    let ok = true;
    if (expect.eq !== undefined && raw !== expect.eq) ok = false;
    if (expect.gte !== undefined && raw < expect.gte) ok = false;
    if (expect.lte !== undefined && raw > expect.lte) ok = false;
    return { type: "signal", ok, detail: `signal ${expect.key}=${raw} ${suffix}` };
  }

  if (expect.type === "http_status") {
    const response = await fetch(joinUrl(context.base, expect.url), {
      method: expect.method,
      signal: AbortSignal.timeout(15_000),
    });
    const accepted = Array.isArray(expect.status) ? expect.status : [expect.status];
    const ok = accepted.includes(response.status);
    return {
      type: "http_status",
      ok,
      detail: `HTTP ${response.status} ${ok ? "in" : "not in"} [${accepted.join(", ")}]`,
    };
  }

  if (expect.type === "http_json") {
    const response = await fetch(joinUrl(context.base, expect.url), {
      method: expect.method,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { type: "http_json", ok: false, detail: `HTTP ${response.status} for ${expect.url}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { type: "http_json", ok: false, detail: `${expect.url} did not return JSON` };
    }
    const value = jsonPathGet(body, expect.json_path);
    // Shared with API contract cases so the same response cannot be read two ways.
    const { ok, details } = applyJsonChecks(value, expect);
    return {
      type: "http_json",
      ok,
      detail: `${expect.json_path}=${JSON.stringify(value)} ${details.join(", ")}`,
    };
  }

  const body = await apiJson<Record<string, unknown>>(context.base, expect.url, { method: expect.method });
  const value = jsonPathGet(body, expect.json_path);
  const asNumber = typeof value === "number" ? value : Number(value);
  const ok = Number.isFinite(asNumber) && (expect.eq !== undefined ? asNumber === expect.eq : asNumber >= expect.gte);
  return {
    type: "http_check",
    ok,
    detail: `${expect.json_path}=${String(value)} ${expect.eq !== undefined ? `== ${expect.eq}` : `>= ${expect.gte}`}`,
  };
}
