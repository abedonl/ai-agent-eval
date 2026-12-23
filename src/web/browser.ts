import { mkdir } from "node:fs/promises";
import { delay } from "../util/async.ts";
import { installFaults } from "../faults/route.ts";
import { installPerfObservers } from "../perf/collect.ts";
import path from "node:path";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from "playwright";

/** A single matrix cell. Must match WebMatrixSchema in config/schema.ts. */
export type BrowserName = "chromium" | "firefox" | "webkit";
export interface WebEnvironment {
  browser: BrowserName;
  width: number;
  height: number;
}
/** Backwards-compatible default: what the harness used before the compatibility matrix existed. */
export const DEFAULT_WEB_ENVIRONMENT: WebEnvironment = { browser: "chromium", width: 1440, height: 1000 };

const BROWSER_TYPES = { chromium, firefox, webkit } as const;

/**
 * Web execution layer: a single browser instance the harness starts before the agent runs,
 * and the web_* tools the agent drives. Refs are DOM attributes re-injected on every snapshot,
 * so a ref is only valid until the next observation.
 */

export interface WebElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  value?: string;
  disabled?: boolean;
}

export interface WebSnapshot {
  url: string;
  title: string;
  elements: WebElement[];
  /** Visible page text, clipped. The only thing some apps expose about a result. */
  text: string;
  alerts: string[];
  /** Console errors and uncaught page errors seen since the run opened the page. */
  console_errors?: string[];
  /** Failed requests and HTTP >= 400 responses seen since the run opened the page. */
  network_errors?: string[];
}

/**
 * The harness imports this module directly while the extension gets its own module instance
 * (the extension loader has a separate module registry), so the live page must live on
 * globalThis: a module-level variable would be undefined inside the tools.
 */
interface WebState {
  browser?: Browser;
  context?: BrowserContext;
  page?: Page;
  /** Kept on globalThis for the same reason as the page: the tool extension has its own module instance. */
  consoleErrors?: string[];
  /** Failed requests / HTTP >= 400 responses, same lifecycle as consoleErrors. */
  networkErrors?: string[];
  /** storageState the current context was created with; a different one forces a new context. */
  storageStatePath?: string;
  /** Viewport/browser the context was built for; a login window must match it. */
  environment?: WebEnvironment;
}

const STATE_KEY = "__piEvalWebState";

function state(): WebState {
  const holder = globalThis as unknown as Record<string, WebState | undefined>;
  holder[STATE_KEY] ??= {};
  return holder[STATE_KEY]!;
}

/** The environment the live context was built for; the visual baseline key needs it. */
export function currentWebEnvironment(): WebEnvironment {
  return state().environment ?? DEFAULT_WEB_ENVIRONMENT;
}

export function currentPage(): Page {
  const page = state().page;
  if (!page) throw new Error("浏览器尚未启动：先调用 web_navigate");
  return page;
}

async function launch(environment: WebEnvironment, headed: boolean): Promise<Browser> {
  const browserType = BROWSER_TYPES[environment.browser];
  const headless = !headed;
  const attempts: Array<() => Promise<Browser>> = [() => browserType.launch({ headless })];
  if (environment.browser === "chromium") {
    // The full chromium build supports the new headless mode when the headless shell is absent,
    // and it is also the only build that can open a window when a human has to log in.
    attempts.push(() => chromium.launch({ headless, channel: "chromium" }));
    // Last resort: a system Chrome install.
    attempts.push(() => chromium.launch({ headless, channel: "chrome" }));
  }
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
    }
  }
  const hint = attempts.length === 1
    ? `。请执行 npx playwright install ${environment.browser} 安装浏览器`
    : headed
      ? "。有头运行需要完整浏览器（headless shell 不含窗口），请执行 npx playwright install chromium"
      : "";
  throw new Error(
    `无法启动浏览器 ${environment.browser}${hint}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Collect console/page errors once per page; the oracle reads them from the snapshot. */
function attachDiagnostics(page: Page, store: WebState): void {
  const push = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    store.consoleErrors ??= [];
    if (!store.consoleErrors.includes(clean) && store.consoleErrors.length < 50) {
      store.consoleErrors.push(clean);
    }
  };
  page.on("console", (message) => {
    if (message.type() === "error") push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => push(`pageerror: ${error.message}`));
  // Network failures are attribution evidence: a page stuck on a loading indicator while its
  // API/assets answer 403/412/429 or fail to connect is an environment gate, not a defect.
  const pushNet = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    store.networkErrors ??= [];
    if (!store.networkErrors.includes(clean) && store.networkErrors.length < 50) {
      store.networkErrors.push(clean);
    }
  };
  page.on("requestfailed", (request) => {
    const failure = request.failure();
    pushNet(`requestfailed: ${request.method()} ${request.url()}${failure?.errorText ? ` (${failure.errorText})` : ""}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      pushNet(`http ${response.status()}: ${response.request().method()} ${response.url()}`);
    }
  });
}

/**
 * Many sites submit forms or open search results in a NEW TAB (window.open / target=_blank)
 * instead of navigating the current one. The agent judges by the current page URL, so failing
 * to follow the popup turns a working interaction into a false "click/press did nothing"
 * product defect (B站 top search is exactly this). Watch for a popup around every interaction
 * and switch to it when it appears.
 */
function popupWatch(store: WebState, timeoutMs = 4000): Promise<Page | null> {
  if (!store.context) return Promise.resolve(null);
  return store.context.waitForEvent("page", { timeout: timeoutMs }).catch(() => null);
}

async function followPopup(store: WebState, pending: Promise<Page | null>, graceMs: number): Promise<boolean> {
  const popup = await Promise.race([pending, delay(graceMs).then(() => null)]);
  if (!popup) return false;
  attachDiagnostics(popup, store);
  store.page = popup;
  await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
  await settle(popup, 900);
  return true;
}

export interface WebOpenOptions {
  /**
   * Show the browser window. Defaults to `PI_EVAL_HEADED=1`, which the CLI sets from
   * `--headed`; the console passes that flag when a human wants to watch or take over.
   */
  headed?: boolean;
  /** Playwright storageState file (a captured login). A different file recreates the context. */
  storageState?: string;
  /**
   * Drop the current context even when the storageState path is unchanged. A login captured
   * mid-run rewrites the same file, and the context has to be rebuilt to pick it up.
   */
  freshContext?: boolean;
}

/** The environment the live context was built for; undefined before the first navigation. */
export function currentEnvironment(): WebEnvironment | undefined {
  return state().environment;
}

/**
 * Re-point the harness at whichever page is on top.
 *
 * A human login can complete in a popup (OAuth / passport) or navigate the current tab; after
 * such a detour the cached page may be stale, and the agent would keep reading the old page.
 */
export function adoptLatestPage(): Page | undefined {
  const store = state();
  const pages = store.context?.pages() ?? [];
  const latest = pages.at(-1);
  if (latest && latest !== store.page) {
    attachDiagnostics(latest, store);
    store.page = latest;
  }
  return store.page;
}

/** True when this process should open a visible window. */
export function headedMode(requested?: boolean): boolean {
  if (requested !== undefined) return requested;
  return process.env.PI_EVAL_HEADED === "1";
}

/**
 * A context is bound to one storageState at creation, so switching login state means a new
 * context. The browser itself is reused: relaunching per run would cost seconds each time.
 */
async function ensureContext(
  store: WebState,
  environment: WebEnvironment,
  storageState: string | undefined,
): Promise<void> {
  if (store.context && store.storageStatePath === storageState) return;
  await store.context?.close().catch(() => {});
  store.context = undefined;
  store.page = undefined;
  store.storageStatePath = storageState;
  store.context = await store.browser!.newContext({
    viewport: { width: environment.width, height: environment.height },
    locale: "zh-CN",
    ...(storageState ? { storageState } : {}),
  });
  // Declared fault rules are applied per context: a run may open a second context for login or
  // a matrix cell, and a matrix cell without the injected 500 would silently be a clean run.
  await installFaults(store.context);
}

export async function openWeb(
  url: string,
  environment: WebEnvironment = DEFAULT_WEB_ENVIRONMENT,
  options: WebOpenOptions = {},
): Promise<WebSnapshot> {
  const store = state();
  store.browser ??= await launch(environment, headedMode(options.headed));
  if (options.freshContext) {
    await store.context?.close().catch(() => {});
    store.context = undefined;
    store.page = undefined;
    store.storageStatePath = undefined;
  }
  store.environment = environment;
  await ensureContext(store, environment, options.storageState);
  const freshPage = !store.page;
  store.page ??= await store.context!.newPage();
  if (freshPage) attachDiagnostics(store.page, store);
  // LCP/CLS/long tasks must be observed from the first byte of the first document; attaching
  // after a navigation returns nothing, and "nothing" would read as a passing budget.
  if (freshPage) await installPerfObservers(store.page);
  // Each run starts a new page lifecycle; errors from a previous run must not leak in.
  store.consoleErrors = [];
  store.networkErrors = [];
  await store.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await settle(store.page, 2500);
  return snapshot();
}

/**
 * Persist the current context's cookies/localStorage so later runs can replay the login.
 * The caller (the `auth` command) owns the file path and never logs its contents.
 */
export async function saveStorageState(file: string): Promise<void> {
  const context = state().context;
  if (!context) throw new Error("浏览器尚未启动：先调用 web_navigate");
  await mkdir(path.dirname(file), { recursive: true });
  await context.storageState({ path: file });
}

export async function closeWeb(): Promise<void> {
  const store = state();
  await store.context?.close().catch(() => {});
  await store.browser?.close().catch(() => {});
  store.context = undefined;
  store.browser = undefined;
  store.page = undefined;
  store.storageStatePath = undefined;
  store.consoleErrors = undefined;
  store.networkErrors = undefined;
}

/** Streamlit and similar SPAs rerender over a websocket, so a fixed settle beats networkidle. */
async function settle(target: Page, ms: number): Promise<void> {
  await target.waitForTimeout(ms);
  // Passed as a string: a bundled callback would carry transpiler helpers undefined in the page.
  await target
    .waitForFunction('!document.querySelector(\'[data-testid="stSpinner"]\')', null, { timeout: 1500 })
    .catch(() => {});
}

/**
 * Runs in the page. Kept as a string because Playwright serializes the callback source and a
 * transpiled function would reference bundler helpers (__name) that do not exist in the page.
 */
const SNAPSHOT_SCRIPT = String.raw`(() => {
  const clean = (value) => (value == null ? "" : String(value)).replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" &&
      style.display !== "none" && Number(style.opacity || "1") > 0.05;
  };
  const labelledBy = (el) => {
    const ids = el.getAttribute("aria-labelledby");
    if (!ids) return "";
    return clean(ids.split(/\s+/).map((id) => {
      const node = document.getElementById(id);
      return node ? node.textContent : "";
    }).join(" "));
  };
  const labelText = (el) => {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const by = labelledBy(el);
    if (by) return by;
    const id = el.getAttribute("id");
    if (id) {
      const forLabel = document.querySelector('label[for="' + CSS.escape(id) + '"]');
      if (forLabel) return clean(forLabel.textContent);
    }
    const closest = el.closest("label");
    if (closest) return clean(closest.textContent);
    const wrapper = el.closest('[data-testid^="st"]');
    const wrapperLabel = wrapper ? wrapper.querySelector('label, [data-testid="stWidgetLabel"]') : null;
    if (wrapperLabel) return clean(wrapperLabel.textContent);
    return "";
  };
  const roleOf = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "a") return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = el.type;
      if (type === "radio") return "radio";
      if (type === "checkbox") return "checkbox";
      return "textbox";
    }
    return tag;
  };

  document.querySelectorAll("[data-eval-ref]").forEach((el) => el.removeAttribute("data-eval-ref"));
  const selector = [
    "a", "button", "input", "textarea", "select", "summary", "label",
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="radio"]',
    '[role="checkbox"]', '[role="textbox"]', '[role="combobox"]', '[contenteditable="true"]',
  ].join(",");
  /**
   * Many sites render their primary entries as styled <div>/<span> instead of a real button
   * (bilibili's "登录" is a div.login-btn). Without a ref for them the agent cannot click the
   * entry at all and resorts to typing the URL, which the judge then reports as "the target
   * action never happened". Only elements that look like an entry point qualify: a pointer
   * cursor, a short own text, and no interactive ancestor.
   */
  const pointerEntries = Array.from(document.querySelectorAll("div, span, i, em, p, li, strong, b"))
    .filter((el) => {
      if (!visible(el)) return false;
      const style = window.getComputedStyle(el);
      if (style.cursor !== "pointer") return false;
      if (el.closest("a, button, input, textarea, select, summary, [role]")) return false;
      const own = Array.from(el.childNodes)
        .filter((node) => node.nodeType === 3)
        .map((node) => clean(node.textContent))
        .join(" ")
        .trim();
      return own.length > 0 && own.length <= 24;
    })
    .slice(0, 40);

  const seen = new Set();
  const elements = [];
  let index = 0;
  const all = Array.from(document.querySelectorAll(selector)).concat(pointerEntries);
  for (const el of all) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const inner = tag === "label" ? el.querySelector("input,select,textarea") : null;
    if (tag === "label") {
      const type = inner ? inner.type : "";
      // Labels are only actionable when they wrap a radio/checkbox (Streamlit renders radios that way).
      if (!inner || (type !== "radio" && type !== "checkbox")) continue;
      seen.add(inner);
    }
    if (tag === "input" && el.closest("label")) continue;
    if (tag === "input") {
      const type = el.type;
      if (["hidden", "submit", "button", "image", "file"].includes(type)) continue;
    }
    let name = labelText(el);
    if (!name) name = clean(el.placeholder) || clean(el.getAttribute("title")) || clean(el.textContent);
    if (!name && tag !== "input" && tag !== "textarea") continue;
    // A styled div is a button to the user even though the DOM says otherwise.
    const isPointerEntry = pointerEntries.includes(el);
    const role = isPointerEntry
      ? "button"
      : tag === "label"
        ? (inner.type === "radio" ? "radio" : "checkbox")
        : roleOf(el);
    index += 1;
    const ref = "e" + index;
    el.setAttribute("data-eval-ref", ref);
    const entry = { ref: ref, role: role, name: name.slice(0, 120), tag: tag };
    if (tag === "input" || tag === "textarea") {
      if (el.type !== "password") entry.value = clean(el.value).slice(0, 120);
      entry.disabled = el.disabled;
    } else if (tag === "select") {
      entry.value = clean(el.value);
      entry.disabled = el.disabled;
    } else if (role === "radio" || role === "checkbox") {
      const node = inner || el.querySelector("input");
      entry.value = node && node.checked ? "checked" : "unchecked";
      entry.disabled = Boolean(node && node.disabled);
    }
    elements.push(entry);
    if (elements.length >= 150) break;
  }

  const alertNodes = Array.from(
    document.querySelectorAll('[data-testid="stAlert"],[data-testid="stException"],[role="alert"],.stToast'),
  );
  const alerts = Array.from(
    new Set(alertNodes.map((el) => clean(el.textContent)).filter((text) => text.length > 0)),
  ).slice(0, 8);

  const text = (document.body ? document.body.innerText : "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 12000);

  return {
    url: location.href,
    title: document.title,
    elements: elements,
    text: text,
    alerts: alerts.map((alert) => alert.slice(0, 400)),
  };
})()`;

export async function snapshot(): Promise<WebSnapshot> {
  const page = (await currentPage().evaluate(SNAPSHOT_SCRIPT)) as WebSnapshot;
  return {
    ...page,
    console_errors: [...(state().consoleErrors ?? [])],
    network_errors: [...(state().networkErrors ?? [])],
  };
}

export async function navigate(url: string): Promise<WebSnapshot> {
  const target = currentPage();
  await target.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await settle(target, 2200);
  return snapshot();
}

export async function clickRef(ref: string): Promise<WebSnapshot> {
  const store = state();
  const target = currentPage();
  const locator = target.locator(`[data-eval-ref="${ref}"]`);
  if ((await locator.count()) === 0) throw new Error(`ref ${ref} 已失效，请先 web_snapshot 重新观察`);
  await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
  // Popup watch must cover BOTH <a target=_blank> anchors and JS window.open buttons
  // (e.g. bilibili's search icon): either one leaves the agent on the old page otherwise.
  const pending = popupWatch(store);
  try {
    await locator.click({ timeout: 5000 });
  } catch {
    // A modal/toast/overlay often covers the target: dismiss it once and retry before forcing.
    await target.keyboard.press("Escape").catch(() => {});
    await target.waitForTimeout(300);
    try {
      await locator.click({ timeout: 4000 });
    } catch {
      await locator.click({ timeout: 3000, force: true });
    }
  }
  if (await followPopup(store, pending, 500)) return snapshot();
  await settle(target, 900);
  return snapshot();
}

export async function typeRef(ref: string, text: string, submit = false): Promise<WebSnapshot> {
  const store = state();
  const target = currentPage();
  const locator = target.locator(`[data-eval-ref="${ref}"]`);
  if ((await locator.count()) === 0) throw new Error(`ref ${ref} 已失效，请先 web_snapshot 重新观察`);
  try {
    await locator.click({ timeout: 4000 });
    await locator.fill(text, { timeout: 4000 });
  } catch {
    // Masked by a modal (login QR overlay and friends): dismiss once and retry.
    await target.keyboard.press("Escape").catch(() => {});
    await target.waitForTimeout(300);
    await locator.click({ timeout: 4000 });
    await locator.fill(text, { timeout: 4000 });
  }
  // A rerendering overlay can silently swallow the value; the agent must not believe it typed.
  const verifiable = await locator
    .evaluate((element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
    .catch(() => false);
  if (verifiable) {
    const typed = await locator.inputValue().catch(() => "");
    if (text.trim() && !typed.trim()) {
      throw new Error(`输入未生效：期望「${text}」但输入框为空，可能有弹层遮挡，请先处理遮挡再重试`);
    }
  }
  if (submit) {
    // Enter often opens the results in a new tab (window.open) — follow it like a click.
    const pending = popupWatch(store);
    await target.keyboard.press("Enter");
    if (await followPopup(store, pending, 800)) return snapshot();
  }
  await settle(target, submit ? 1500 : 400);
  return snapshot();
}

export async function pressKey(key: string): Promise<WebSnapshot> {
  const store = state();
  const target = currentPage();
  const pending = popupWatch(store);
  await target.keyboard.press(key);
  if (await followPopup(store, pending, 800)) return snapshot();
  await settle(target, 700);
  return snapshot();
}

export async function waitMs(ms: number): Promise<WebSnapshot> {
  const target = currentPage();
  await target.waitForTimeout(Math.max(0, Math.min(60_000, Math.round(ms))));
  return snapshot();
}

/** Compact, model-facing rendering. Refs are the only address the agent may use. */
export function renderSnapshot(snapshotValue: WebSnapshot): string {
  const lines = [`页面：${snapshotValue.title || "(无标题)"} · ${snapshotValue.url}`];
  if (snapshotValue.alerts.length) lines.push(`提示/错误：\n${snapshotValue.alerts.map((alert) => `- ${alert}`).join("\n")}`);
  lines.push("可交互元素：");
  if (!snapshotValue.elements.length) lines.push("- （没有可交互元素）");
  for (const element of snapshotValue.elements) {
    const value = element.value ? ` 值="${element.value}"` : "";
    const disabled = element.disabled ? " [禁用]" : "";
    lines.push(`- [${element.ref}] ${element.role} "${element.name}"${value}${disabled}`);
  }
  lines.push("页面文本：");
  lines.push(snapshotValue.text.slice(0, 6000));
  return lines.join("\n");
}

/**
 * RAG-style apps register through the API; the agent then logs in through the UI.
 * Returns the account's user id, which is also the app's client id for stored state.
 */
export async function ensureAccount(
  apiBase: string,
  username: string,
  password: string,
  registerPath = "/v1/auth/register",
): Promise<{ created: boolean; userId?: string }> {
  const base = apiBase.replace(/\/$/, "");
  const body = JSON.stringify({ username, password });
  const headers = { "content-type": "application/json" };
  const register = await fetch(`${base}${registerPath}`, { method: "POST", headers, body });
  if (register.ok) {
    const data = (await register.json()) as { user_id?: string };
    return { created: true, userId: data.user_id };
  }
  if (register.status !== 400 && register.status !== 409) {
    throw new Error(`注册测试账号失败 ${register.status}: ${(await register.text()).slice(0, 200)}`);
  }
  // The account already exists: log in to recover the same id.
  const login = await fetch(`${base}${registerPath.replace(/register$/, "login")}`, {
    method: "POST",
    headers,
    body,
  });
  if (!login.ok) throw new Error(`测试账号已存在但登录失败 ${login.status}: ${(await login.text()).slice(0, 200)}`);
  const data = (await login.json()) as { user_id?: string };
  return { created: false, userId: data.user_id };
}
