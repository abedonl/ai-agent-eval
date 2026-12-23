import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { closeWeb, currentPage, ensureAccount, openWeb, snapshot, type WebSnapshot } from "../web/browser.ts";
import { resolveAuthState } from "../web/auth-state.ts";
import { detectBlockedPage } from "../web/block-page.ts";
import { seedSqlite } from "../web/seed.ts";
import { authenticate } from "./auth.ts";
import { isSameSiteUrl, looksLikeMenuToggle, routeOf, routeSlug, selectNavCandidates, surfaceFingerprint, surfaceSignature, type NavCandidate } from "./nav.ts";
import type { DiscoverTarget } from "./target.ts";
import type { DiscoveryReport, ScanOptions, Surface, SurfaceField } from "./types.ts";

/**
 * Generic web discovery. Everything here is structural: navigation candidates come from
 * nav/aside/menu/tab roles (with a whole-page link fallback), login is detected by the presence
 * of a password field, and surfaces are deduped by a content fingerprint. No selector or label
 * belongs to one particular product, so an unknown site can be walked without new code.
 */

const MAX_DEPTH = 3;
const DEFAULTS = { maxSurfaces: 24, budgetMs: 180_000, changeTimeoutMs: 10_000 };

interface NavEntry extends NavCandidate {}

interface RouteStep {
  label: string;
  role: NavCandidate["role"];
  href: string;
}

interface QueueItem {
  route: RouteStep[];
  candidate: NavCandidate;
}

function debug(...parts: unknown[]): void {
  if (process.env.DISCOVER_DEBUG) console.error("[discover]", ...parts.map((part) => typeof part === "string" ? part : JSON.stringify(part)));
}

function textHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const key of ["t", "token", "session", "sessionid", "auth", "code"]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "redacted");
    }
    return url.toString();
  } catch {
    return value;
  }
}

const COLLECT_SCRIPT = `(() => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" && style.display !== "none";
  };
  const entries = [];
  const push = (el, inNav, styled) => {
    if (!visible(el)) return;
    const tag = el.tagName.toLowerCase();
    const roleAttr = (el.getAttribute("role") || "").toLowerCase();
    const role = styled ? "button" : roleAttr === "tab" ? "tab" : roleAttr === "menuitem" ? "menuitem" : tag === "a" ? "link" : tag === "button" ? "button" : "";
    if (!role) return;
    // A styled entry carries its own label; reading the whole subtree would pull in the panel
    // it opens and produce a label nobody can click.
    const ownText = Array.from(el.childNodes)
      .filter((node) => node.nodeType === 3)
      .map((node) => clean(node.textContent))
      .join(' ')
      .trim();
    let label = styled
      ? clean(el.getAttribute("aria-label") || el.getAttribute("title")) || ownText
      : clean(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("data-testid") || el.innerText || el.textContent);
    if (!label) {
      // Icon-only links (a cart glyph, a settings cog) still need an address the crawler can use.
      const href = el.getAttribute("href") || "";
      const segment = href.split("?")[0].split("/").filter(Boolean).pop() || "";
      label = clean(segment.replace(/\.(html?|php|aspx?)$/i, "").replace(/[-_]+/g, " "));
    }
    const href = el.getAttribute("href") || "";
    if (!label) return;
    // Same-site filtering happens in Node (isSameSiteUrl) so it can allow sibling subdomains
    // of the same registrable domain; the browser only reports what is visible.
    entries.push({ label, role, href, in_nav: inNav });
  };
  const roots = Array.from(document.querySelectorAll('nav, aside, [role="navigation"], [role="tablist"], [role="menu"], [role="menubar"], header, .sidebar, #sidebar, [class*="sidebar"], [class*="nav"]'));
  for (const root of roots) {
    root.querySelectorAll('a, button, [role="tab"], [role="menuitem"]').forEach((el) => push(el, true, false));
  }
  // Whole-page links are always merged: product/detail links usually live outside any
  // nav container, and dropping them is what made a catalogue look like a single page.
  document.querySelectorAll('a, [role="tab"], [role="menuitem"]').forEach((el) => push(el, false, false));
  /**
   * Primary entries are often styled divs rather than real buttons (bilibili's "登录" is a
   * div.login-btn with a pointer cursor). Without them the planner never learns that the entry
   * exists, and any goal about it can only be met by typing the URL.
   */
  for (const el of document.querySelectorAll('div, span, i, em, p, li, strong, b')) {
    if (!visible(el)) continue;
    if (getComputedStyle(el).cursor !== "pointer") continue;
    if (el.closest('a, button, input, textarea, select, [role]')) continue;
    const own = Array.from(el.childNodes)
      .filter((node) => node.nodeType === 3)
      .map((node) => clean(node.textContent))
      .join(' ')
      .trim();
    if (!own || own.length > 24) continue;
    push(el, false, true);
  }
  return entries;
})()`;

const DIGEST_SCRIPT = `(() => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" && style.display !== "none";
  };
  const headings = Array.from(document.querySelectorAll("h1, h2, h3"))
    .filter(visible).map((el) => clean(el.textContent)).filter((text) => text.length > 0 && text.length < 80).slice(0, 8);
  const labelOf = (input) => {
    // Sites like Bilibili rotate the search box placeholder/title with trending video names.
    // Treating that as a form field label produced goals such as「填写 泰剧FOOL IN LOVE」.
    const className = String(input.className || "");
    const formClass = String(input.closest("form")?.className || "");
    if (/search/i.test(className) || /search/i.test(formClass)) return "搜索框";
    const aria = input.getAttribute("aria-label");
    if (aria) return clean(aria);
    if (input.id) {
      const explicit = document.querySelector('label[for="' + CSS.escape(input.id) + '"]');
      if (explicit) return clean(explicit.textContent);
    }
    const wrapping = input.closest("label");
    if (wrapping) return clean(wrapping.textContent);
    const name = clean(input.getAttribute("name") || "");
    const placeholder = clean(input.getAttribute("placeholder") || "");
    const title = clean(input.getAttribute("title") || "");
    // Short/opaque name attributes ("q", "wd", "s") are query keys, not labels: Douban's search
    // box has name="q" and a human placeholder, and using "q" as the label made fallback goals
    // say「填写 q」. A placeholder that describes searching names the field 搜索框 directly.
    if (placeholder && placeholder !== title) {
      if (/搜索|search/i.test(placeholder)) return "搜索框";
      if (!name || /^[a-z0-9_]{1,4}$/i.test(name)) return placeholder;
    }
    if (name) return name;
    // Same rotating keyword in both attributes is a placeholder, not a stable field label.
    if (placeholder && placeholder === title) return "输入框";
    return placeholder || title;
  };
  const fields = Array.from(document.querySelectorAll("input, textarea, select"))
    .filter((el) => visible(el) && !["hidden", "submit", "button", "checkbox", "radio", "file", "image"].includes((el.getAttribute("type") || "").toLowerCase()))
    .slice(0, 20)
    .map((el) => ({
      label: labelOf(el),
      role: el.tagName.toLowerCase() === "select" ? "combobox" : el.tagName.toLowerCase() === "textarea" ? "textbox" : "textbox",
      input_type: (el.getAttribute("type") || el.tagName.toLowerCase()).toLowerCase(),
      required: el.hasAttribute("required") || el.getAttribute("aria-required") === "true",
    }));
  const buttons = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))
    .filter(visible)
    .map((el) => clean(el.getAttribute("aria-label") || el.textContent || el.getAttribute("value")))
    .filter((label) => label.length > 0 && label.length < 60)
    .slice(0, 24);
  // Styled entries (a div with a pointer cursor) are buttons to the user even without the role.
  for (const el of document.querySelectorAll('div, span, i, em, p, li, strong, b')) {
    if (!visible(el)) continue;
    if (getComputedStyle(el).cursor !== "pointer") continue;
    if (el.closest('a, button, input, textarea, select, [role]')) continue;
    const own = Array.from(el.childNodes)
      .filter((node) => node.nodeType === 3)
      .map((node) => clean(node.textContent))
      .join(' ')
      .trim();
    if (!own || own.length > 24) continue;
    buttons.push(own);
    if (buttons.length >= 32) break;
  }
  const tables = Array.from(document.querySelectorAll("table"))
    .filter(visible)
    .slice(0, 3)
    .map((table) => Array.from(table.querySelectorAll("thead th")).map((th) => clean(th.textContent)).filter(Boolean).slice(0, 10))
    .filter((header) => header.length > 0);
  return { headings, fields, buttons, tables };
})()`;

async function readDigest(page: Page): Promise<{
  headings: string[];
  fields: SurfaceField[];
  buttons: string[];
  tables: string[][];
}> {
  return (await page.evaluate(DIGEST_SCRIPT)) as {
    headings: string[];
    fields: SurfaceField[];
    buttons: string[];
    tables: string[][];
  };
}

function controlsOf(elements: Array<{ role: string; name: string }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const element of elements) {
    const name = element.name.trim();
    if (!name) continue;
    const key = `${element.role}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${element.role}: ${name}`);
    if (out.length >= 30) break;
  }
  return out;
}

interface ScannedSurface extends Surface {
  /** Always computed for scanned surfaces; used to recognise the same page behind a rotating body text. */
  signature: string;
}

function toSurface(input: {
  snap: WebSnapshot;
  label: string;
  path: string[];
  via: string;
  navigable: boolean;
  digest: Awaited<ReturnType<typeof readDigest>>;
}): ScannedSurface {
  return {
    // Stable across re-scans and keyword churn: anchored on the route, not the rotating
    // body text. Two hits on the same route are already deduped upstream (same signature),
    // so a route collision here is rare; the loop adds a suffix for the ones that remain.
    id: routeSlug(input.snap.url),
    label: input.label,
    kind: input.via === "entry" ? "page" : "page",
    path: input.path,
    url: safeUrl(input.snap.url),
    title: input.snap.title,
    headings: input.digest.headings,
    text: input.snap.text.replace(/\s+/g, " ").slice(0, 2500),
    controls: controlsOf(input.snap.elements),
    fields: input.digest.fields,
    buttons: input.digest.buttons,
    columns: input.digest.tables,
    alerts: input.snap.alerts.slice(0, 5),
    via: input.via,
    navigable: input.navigable,
    /** Structural identity, used to recognise the same page behind a rotating body text. */
    signature: surfaceSignature({
      url: input.snap.url,
      title: input.snap.title,
      headings: input.digest.headings,
      controls: controlsOf(input.snap.elements),
      fields: input.digest.fields,
      buttons: input.digest.buttons,
    }),
  };
}

/**
 * Two genuinely different pages can share one route (a page and the dialog it opens, or two
 * query-less views). The route-anchored id would then collide, so mint a short numeric suffix
 * only when a same-route surface is already recorded. Stable across re-scans: the first-visited
 * page keeps the bare slug, the second keeps `-2`, which is what the planner's scenarios hang off.
 */
function uniqueSurfaceId(existing: Surface[], proposed: string): string {
  if (!existing.some((surface) => surface.id === proposed)) return proposed;
  let suffix = 2;
  while (existing.some((surface) => surface.id === `${proposed}-${suffix}`)) suffix += 1;
  return `${proposed}-${suffix}`;
}

async function collectEntries(page: Page): Promise<NavEntry[]> {
  const baseUrl = page.url();
  const read = async (): Promise<NavEntry[]> =>
    ((await page.evaluate(COLLECT_SCRIPT)) as NavEntry[]).filter(
      (entry) => entry.role !== "link" || isSameSiteUrl(entry.href, baseUrl),
    );
  let entries = await read();
  if (selectNavCandidates(entries).length >= 3) return entries;
  // Sites that hide navigation behind a hamburger expose almost no links until it is opened.
  const toggles = page.getByRole("button", { name: /(open menu|menu|菜单|navigation|导航|更多)/i });
  if ((await toggles.count()) > 0) {
    await toggles.first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(900);
    entries = await read();
  }
  return entries;
}

async function clickCandidate(page: Page, candidate: RouteStep, timeoutMs: number): Promise<void> {
  const order: Array<RouteStep["role"]> = [candidate.role, "link", "tab", "menuitem", "button"];
  for (const role of order) {
    const locator = page.getByRole(role as "link", { name: candidate.label, exact: true });
    if ((await locator.count()) > 0) {
      const target = locator.first();
      await target.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
      // Animated menus are often still moving when the click lands; force is the safe fallback.
      await target.click({ timeout: Math.min(timeoutMs, 5000) }).catch(async () => {
        await target.click({ timeout: 3000, force: true });
      });
      return;
    }
  }
  const byText = page.getByText(candidate.label, { exact: true }).first();
  if ((await byText.count()) > 0) {
    await byText.click({ timeout: Math.min(timeoutMs, 5000) }).catch(async () => {
      await byText.click({ timeout: 3000, force: true });
    });
    return;
  }
  const byLabel = page.locator(`[aria-label="${candidate.label.replace(/"/g, '\\"')}"]`).first();
  if ((await byLabel.count()) > 0) {
    await byLabel.click({ timeout: Math.min(timeoutMs, 5000) }).catch(async () => {
      await byLabel.click({ timeout: 3000, force: true });
    });
    return;
  }
  if (candidate.href && candidate.href !== "#" && !candidate.href.startsWith("javascript:")) {
    const byHref = page.locator(`a[href="${candidate.href.replace(/"/g, '\\"')}"]`).first();
    if ((await byHref.count()) > 0) {
      await byHref.click({ timeout: Math.min(timeoutMs, 5000) }).catch(async () => {
        await byHref.click({ timeout: 3000, force: true });
      });
      return;
    }
  }
  throw new Error(`导航目标已消失：${candidate.label}`);
}

/** Content only: an SPA changes the URL before it repaints, so a URL-based signal races the DOM. */
function contentOf(snap: WebSnapshot, digest: Awaited<ReturnType<typeof readDigest>>): string {
  return `${snap.title}|${digest.headings.join("/")}|${snap.text.replace(/\s+/g, " ").slice(0, 3000)}`;
}

/**
 * Entry identity is deliberately structural. A news feed / recommendation carousel rewrites
 * its text every few seconds, so comparing whole-page content when returning home made every
 * child candidate look unreachable (one surface, dozens of "无法回到入口页" skips).
 */
export function entryIdentity(input: { snap: WebSnapshot; digest: Awaited<ReturnType<typeof readDigest>> }): string {
  let route = input.snap.url;
  try {
    const url = new URL(input.snap.url);
    route = `${url.origin}${url.pathname}`;
  } catch {
    // Keep the raw URL for non-standard targets.
  }
  return textHash(`${route}|${input.snap.title.trim()}|${input.digest.headings.slice(0, 5).join("|")}`);
}

function sameEntryRoute(current: string, home: string): boolean {
  try {
    const a = new URL(current);
    const b = new URL(home);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return current === home;
  }
}

/** Click is preferred (SPA-safe); a real same-origin href is the fallback for hidden/overlayed links. */
async function navigateStep(page: Page, step: RouteStep, timeoutMs: number): Promise<void> {
  const before = routeOf(page.url());
  try {
    await clickCandidate(page, step, timeoutMs);
    // A click can "succeed" without navigating: hover-revealed menus, JS dropdowns and
    // covered links all leave the URL untouched. Waiting for the route to change is the only
    // reliable proof that we actually arrived somewhere else.
    await page.waitForTimeout(600);
    if (routeOf(page.url()) !== before) return;
  } catch (clickError) {
    if (!step.href || step.href === "#" || /^javascript:/i.test(step.href)) throw clickError;
    await gotoHref(page, step.href, timeoutMs);
    return;
  }
  // The click did not move us. If the candidate carries a real destination, go there directly.
  if (!step.href || step.href === "#" || /^javascript:/i.test(step.href)) return;
  const target = absoluteHref(step.href, page.url());
  if (!target || routeOf(target) === before) return;
  await gotoHref(page, step.href, timeoutMs);
}

function absoluteHref(href: string, base: string): string | null {
  try {
    const target = new URL(href, base);
    if (!/^https?:$/.test(target.protocol)) return null;
    return target.toString();
  } catch {
    return null;
  }
}

async function gotoHref(page: Page, href: string, timeoutMs: number): Promise<void> {
  const target = absoluteHref(href, page.url());
  if (!target) throw new Error(`导航目标不可直达：${href}`);
  await page.goto(target, { waitUntil: "domcontentloaded", timeout: Math.min(timeoutMs, 30_000) });
  await page.waitForTimeout(900);
}

async function waitForChange(page: Page, previous: string, timeoutMs: number): Promise<{ snap: WebSnapshot; fingerprint: string; digest: Awaited<ReturnType<typeof readDigest>>; content: string }> {
  const startedAt = Date.now();
  let snap = await snapshot();
  let digest = await readDigest(page);
  let content = textHash(contentOf(snap, digest));
  while (content === previous && Date.now() - startedAt < timeoutMs) {
    await page.waitForTimeout(500);
    snap = await snapshot();
    digest = await readDigest(page);
    content = textHash(contentOf(snap, digest));
  }
  // Give late hydration one beat so the recorded surface is the settled one, not a skeleton.
  if (content !== previous) {
    await page.waitForTimeout(600);
    snap = await snapshot();
    digest = await readDigest(page);
    content = textHash(contentOf(snap, digest));
  }
  return {
    snap,
    fingerprint: surfaceFingerprint({ url: snap.url, title: snap.title, text: snap.text, headings: digest.headings }),
    digest,
    content,
  };
}

async function restore(page: Page, homeUrl: string, expectedEntry: string, credentials?: { username: string; password: string }): Promise<void> {
  await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(1200);
  let snap = await snapshot();
  let digest = await readDigest(page);
  if (entryIdentity({ snap, digest }) === expectedEntry) return;
  // A dynamic entry page may have a different feed/headline but is still the same route.
  if (sameEntryRoute(page.url(), homeUrl)) return;
  // Session may have expired on a full reload: log in once more before giving up.
  const auth = await authenticate(page, credentials);
  if (auth.attempted) {
    snap = await snapshot();
    digest = await readDigest(page);
    if (entryIdentity({ snap, digest }) === expectedEntry) return;
    if (sameEntryRoute(page.url(), homeUrl)) return;
  }
  throw new Error("无法回到入口页，跳过该分支");
}

export async function scanWeb(target: DiscoverTarget, options: ScanOptions = {}): Promise<DiscoveryReport> {
  const app = target.app;
  if (app.kind !== "web" || !app.url) throw new Error(`scanWeb 需要 web 应用，${app.id} 是 ${app.kind}`);
  const maxSurfaces = options.maxSurfaces ?? DEFAULTS.maxSurfaces;
  const budgetMs = options.budgetMs ?? DEFAULTS.budgetMs;
  const changeTimeoutMs = options.changeTimeoutMs ?? DEFAULTS.changeTimeoutMs;
  const startedAt = Date.now();

    const surfaces: Surface[] = [];
    const skipped: DiscoveryReport["skipped"] = [];
    const seen = new Map<string, string>();
    /** Structural identities already recorded; a rotating feed must not create a new surface. */
    const seenSignatures = new Map<string, string>();

  try {
    // API-provisioned apps need an account before the UI can be entered; third-party sites
    // (provision: static) are never touched outside the browser.
    if (app.login && app.login.provision !== "static" && target.credentials && app.api_base_url) {
      const account = await ensureAccount(app.api_base_url, target.credentials.username, target.credentials.password, app.login.register_path);
      if (app.login.seed_sqlite) {
        if (!account.userId) throw new Error("测试账号没有返回 user_id，无法写入预置数据");
        await seedSqlite(app.login.seed_sqlite, account.userId);
      }
    }
    // A captured login is replayed before the surface scan: a third-party site hides half its
    // navigation behind the gate, and the anonymous scan would only ever see the login button.
    const storedAuth = await resolveAuthState(app);
    await openWeb(app.url, undefined, { storageState: storedAuth?.file });
    const page = currentPage();
    const auth = await authenticate(page, options.credentials ?? target.credentials);
    const homeSnap = await snapshot();
    const homeBlocked = detectBlockedPage(homeSnap);
    if (homeBlocked) throw new Error(`入口页被站点风控拦截：${homeBlocked}；请稍后重试或使用登录态`);
    const homeDigest = await readDigest(page);
    const homeFingerprint = surfaceFingerprint({
      url: homeSnap.url,
      title: homeSnap.title,
      text: homeSnap.text,
      headings: homeDigest.headings,
    });
    const homeEntry = entryIdentity({ snap: homeSnap, digest: homeDigest });
    const homeUrl = page.url();
    seen.set(homeFingerprint, "入口");
    const homeSurface = toSurface({
      snap: homeSnap,
      label: homeSnap.title || "入口页",
      path: [],
      via: "entry",
      navigable: true,
      digest: homeDigest,
    });
    seenSignatures.set(homeSurface.signature, homeSurface.label);
    // A functional partition is origin + pathname, query/instance stripped: the same view with
    // a different ?id= or ?keyword= is one capability, not several. The first hit is the
    // representative; later instance variants collapse into it so the plan stays coarse enough
    // to read ("product detail", not "product #0 … #4").
    const seenPartitions = new Map<string, string>();
    seenPartitions.set(routeSlug(homeSurface.url), homeSurface.label);
    surfaces.push(homeSurface);

    const initialCandidates = selectNavCandidates(await collectEntries(page));
    debug("candidates", initialCandidates.map((candidate) => `${candidate.role}:${candidate.label}`));
    const queue: QueueItem[] = initialCandidates.map((candidate) => ({ route: [], candidate }));

    let exhausted = false;
    const failedRoutes = new Set<string>();
    const routeKey = (route: RouteStep[]): string => route.map((step) => step.label).join(">");
    while (queue.length > 0 && surfaces.length < maxSurfaces) {
      if (Date.now() - startedAt > budgetMs) {
        exhausted = true;
        break;
      }
      const item = queue.shift()!;
      debug("visit", item.candidate.label, "route", item.route.map((step) => step.label).join(" > "));
      if (failedRoutes.has(routeKey(item.route))) {
        skipped.push({ label: item.candidate.label, reason: "上级路径不可达，跳过其后代入口" });
        continue;
      }
      const routeLabels = item.route.map((step) => step.label);
      try {
        await restore(page, homeUrl, homeEntry, options.credentials ?? target.credentials);
        for (const step of item.route) {
          await navigateStep(page, step, changeTimeoutMs);
          await page.waitForTimeout(700);
        }
      } catch (error) {
        failedRoutes.add(routeKey(item.route));
        skipped.push({ label: item.candidate.label, reason: `无法进入上级页面：${error instanceof Error ? error.message : String(error)}` });
        continue;
      }

      const before = await readDigest(page);
      const beforeSnap = await snapshot();
      const previous = textHash(contentOf(beforeSnap, before));

      try {
        await navigateStep(page, item.candidate, changeTimeoutMs);
        const { snap, digest, content } = await waitForChange(page, previous, changeTimeoutMs);
        // Mature portals link to their own subdomains and to app stores / partner sites.
        // Same registrable domain is a surface; anything else left the site and is not a feature.
        if (!isSameSiteUrl(snap.url, homeUrl)) {
          let host = snap.url;
          try { host = new URL(snap.url).host; } catch { /* keep raw url as evidence */ }
          skipped.push({ label: item.candidate.label, reason: `跳转到站外（${host}），不计为功能界面` });
          continue;
        }
        // WAF / risk-control interstitials are an environment fact, not a product surface.
        const blocked = detectBlockedPage(snap);
        if (blocked) {
          skipped.push({ label: item.candidate.label, reason: `${blocked}，不计为功能界面` });
          continue;
        }
        if (content === previous) {
          skipped.push({ label: item.candidate.label, reason: "点击后页面内容没有变化" });
          continue;
        }
        const fingerprint = surfaceFingerprint({ url: snap.url, title: snap.title, text: snap.text, headings: digest.headings });
        if (seen.has(fingerprint)) {
          skipped.push({ label: item.candidate.label, reason: `与「${seen.get(fingerprint)}」内容相同` });
          continue;
        }
        // The same page reached by a different label (a rotating feed, a re-rendered list) must
        // not become a second surface: the planner would then plan goals for controls that the
        // user never sees on that "page".
        const signature = surfaceSignature({
          url: snap.url,
          title: snap.title,
          headings: digest.headings,
          controls: controlsOf(snap.elements),
          fields: digest.fields,
          buttons: digest.buttons,
        });
        if (seenSignatures.has(signature)) {
          skipped.push({ label: item.candidate.label, reason: `与「${seenSignatures.get(signature)}」是同一页面` });
          continue;
        }
        const partition = routeSlug(snap.url);
        if (seenPartitions.has(partition)) {
          skipped.push({ label: item.candidate.label, reason: `与「${seenPartitions.get(partition)}」是同一功能区（实例变体，已归并）` });
          continue;
        }
        if (snap.text.trim().length < 10) {
          skipped.push({ label: item.candidate.label, reason: "目标没有可见内容" });
          continue;
        }
        if (looksLikeMenuToggle(item.candidate.label)) {
          // An expanded menu is navigation, not a feature: keep its items, skip the overlay itself.
          skipped.push({ label: item.candidate.label, reason: "展开式菜单，仅用于发现其中导航项" });
          const menuChildren = selectNavCandidates(await collectEntries(page));
          for (const child of menuChildren) {
            if (child.label === item.candidate.label) continue;
            queue.push({
              route: [...item.route, { label: item.candidate.label, role: item.candidate.role, href: item.candidate.href }],
              candidate: child,
            });
          }
          continue;
        }
        const surface = toSurface({
          snap,
          label: item.candidate.label,
          path: [...routeLabels, item.candidate.label],
          via: item.candidate.label,
          navigable: true,
          digest,
        });
        surface.id = uniqueSurfaceId(surfaces, surface.id);
        seen.set(fingerprint, item.candidate.label);
        seenSignatures.set(surface.signature, item.candidate.label);
        seenPartitions.set(routeSlug(snap.url), item.candidate.label);
        surfaces.push(surface);
        if (item.route.length + 1 < MAX_DEPTH) {
          const children = selectNavCandidates(await collectEntries(page));
          for (const child of children) {
            if (child.label === item.candidate.label) continue;
            queue.push({
              route: [...item.route, { label: item.candidate.label, role: item.candidate.role, href: item.candidate.href }],
              candidate: child,
            });
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (/not visible|已消失|Timeout|timeout/i.test(reason)) failedRoutes.add(routeKey(item.route));
        skipped.push({ label: item.candidate.label, reason: reason.slice(0, 200) });
      }
    }

    const elapsed = Date.now() - startedAt;
    return {
      app: app.id,
      platform: "web",
      started_at: new Date(startedAt).toISOString(),
      entry_url: safeUrl(homeUrl),
      account: options.credentials?.username ?? target.credentials?.username ?? null,
      auth,
      surfaces,
      skipped,
      budget: { max_surfaces: maxSurfaces, elapsed_ms: elapsed, exhausted: exhausted || queue.length > 0 },
    };
  } finally {
    await closeWeb();
  }
}
