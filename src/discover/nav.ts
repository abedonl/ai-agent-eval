/**
 * Pure navigation policy: which discovered targets are safe to click during a crawl, and how
 * to dedupe them. Kept free of Playwright so the rules are unit-testable and reviewable.
 */

export interface NavCandidate {
  label: string;
  role: "link" | "tab" | "menuitem" | "button";
  href: string;
  in_nav: boolean;
}

const DESTRUCTIVE = /(删除|清空|移除|注销|退出|登出|登出账号|重置|支付|付款|购买|结账|结算|下单|提交订单|取消订单|删除账户|清空数据|delete|remove|logout|log out|sign out|exit|reset|pay\b|purchase|place order|checkout|unsubscribe|deactivate|drop\b)/i;
const AUTH_NAV = /^(登录|登入|注册|注销|退出|login|log in|sign in|sign up|register|logout|sign out)$/i;
const EXTERNAL = /^(mailto:|tel:|javascript:)/i;

export function isDestructive(label: string): boolean {
  return DESTRUCTIVE.test(label.trim());
}

export function isAuthLabel(label: string): boolean {
  return AUTH_NAV.test(label.trim());
}

const SECOND_LEVEL = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "com.hk", "com.tw", "com.sg", "com.au",
  "co.jp", "ne.jp", "or.jp", "co.uk", "co.kr",
]);

/** eTLD+1 without a public-suffix list: enough to tell "same site" from "external". */
export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  return SECOND_LEVEL.has(lastTwo) ? parts.slice(-3).join(".") : lastTwo;
}

/** Passport/login hosts are never product surfaces, even inside the same registrable domain. */
export function isAuthHost(host: string): boolean {
  return /^(passport|accounts?|login|signin|sso|auth)\./i.test(host);
}

/**
 * Mature consumer portals split product lines across subdomains (book.douban.com,
 * movie.douban.com, list.jd.com, search.jd.com). Treating every subdomain as "external" made
 * such sites scan as a single page while the real navigation was dropped. Same registrable
 * domain is navigable; auth subdomains and third-party hosts stay out. In-page anchors
 * (#tab, javascript:void 0) are always allowed — the click test decides if they lead anywhere.
 */
export function isSameSiteUrl(href: string, baseUrl: string): boolean {
  const raw = (href || "").trim();
  if (!raw || raw === "#" || raw.startsWith("#") || /^(javascript:|mailto:|tel:)/i.test(raw)) return true;
  let base: URL;
  let target: URL;
  try {
    base = new URL(baseUrl);
    target = new URL(raw, base);
  } catch {
    return false;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  const targetHost = target.hostname.toLowerCase();
  if (isAuthHost(targetHost)) return false;
  return registrableDomain(targetHost) === registrableDomain(base.hostname);
}

/**
 * Crawl candidates: in-navigation links/tabs/menu items first, then other navigation buttons.
 * Plain action buttons are excluded — clicking "立即购买" during discovery changes state instead
 * of revealing a surface, and the planner can still propose a test for it.
 */
export function selectNavCandidates(entries: NavCandidate[], limit = 24): NavCandidate[] {
  const byKey = new Map<string, NavCandidate>();
  for (const entry of entries) {
    const label = entry.label.replace(/\s+/g, " ").trim();
    if (!label || label.length > 48) continue;
    if (EXTERNAL.test(entry.href)) continue;
    // SPA catalogs routinely use href="#" for real detail links; the click test decides whether
    // it leads anywhere, so href alone must not disqualify a visible labelled link.
    if (isAuthLabel(label) || isDestructive(label)) continue;
    const key = `${entry.role}|${label.toLowerCase()}`;
    const existing = byKey.get(key);
    // The same label often appears both in and out of navigation; keep the nav copy so the
    // crawler prefers the canonical entry and does not click the same target twice.
    if (!existing || (!existing.in_nav && entry.in_nav)) {
      byKey.set(key, { ...entry, label });
    }
  }
  const ranked = [...byKey.values()].filter(
    (entry) => entry.role !== "button" || entry.in_nav || looksLikeFlowButton(entry.label),
  );
  const weight = (entry: NavCandidate): number => {
    if (entry.in_nav) return 0;
    if (entry.role === "tab" || entry.role === "menuitem") return 1;
    if (entry.role === "button") return 3;
    return 2;
  };
  return ranked.sort((a, b) => weight(a) - weight(b)).slice(0, limit);
}

/** Menu toggles worth opening when a page exposes no navigation of its own. */
export function looksLikeMenuToggle(label: string): boolean {
  return /(菜单|导航|更多|menu|navigation|more|hamburger|≡)/i.test(label.trim());
}

/**
 * Action buttons that typically open a new surface (a form, a wizard step, a detail view).
 * Clicking them is how a crawl reaches flows that no navigation link exposes — checkout being
 * the canonical case. Pure state toggles ("Add to cart") are deliberately absent.
 */
export function looksLikeFlowButton(label: string): boolean {
  return /(结算|提交订单|去支付|新建|创建|新增|编辑|填写|下一步|继续|开始|checkout|place order|continue|next|create|new\b|edit|start|open form|details|view)/i.test(label.trim());
}

/**
 * Page identity (`routeOf`) lives in `src/util/route.ts` so the runner can use the same rule
 * without importing from the discovery layer. Re-exported here for the crawler's own callers.
 */
import { routeOf } from "../util/route.ts";
export { routeOf, routeSlug } from "../util/route.ts";

/**
 * Structural identity of a surface: what makes two surfaces the same page even when the body
 * text rotates. A recommendation feed rewrites itself every few seconds, so a text-based
 * fingerprint drifts and one page is recorded as a dozen "different" surfaces. The planner then
 * writes goals against controls that never existed on that page.
 *
 * Headings are deliberately excluded: on a feed page they are the rotating video titles, so
 * including them would make the signature drift exactly like the text fingerprint does. The
 * route, the page title, the form fields, the buttons and the interactive controls are the
 * stable part of a page.
 */
export function surfaceSignature(input: {
  url: string;
  title: string;
  headings: string[];
  controls: string[];
  fields: Array<{ label: string }>;
  buttons: string[];
}): string {
  const controls = input.controls.map((value) => value.trim()).filter(Boolean).sort().slice(0, 40).join(",");
  const fields = input.fields.map((field) => (field.label || "").trim()).filter(Boolean).sort().join(",");
  const buttons = input.buttons.map((value) => value.trim()).filter(Boolean).sort().slice(0, 30).join(",");
  return `${routeOf(input.url)}|${input.title.trim()}|${fields}|${buttons}|${controls}`;
}

/** Normalises a visible text block so two renders of the same surface hash equally. */
export function surfaceFingerprint(input: { url: string; title: string; text: string; headings: string[] }): string {
  const path = routeOf(input.url);
  const body = input.text
    .replace(/\s+/g, " ")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/g, "<ts>")
    .trim()
    .slice(0, 4000);
  return `${path}|${input.title.trim()}|${input.headings.join("/")}|${body}`;
}

export function slugify(value: string, fallback: string): string {
  const ascii = value
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return ascii || fallback;
}
