/**
 * Page identity, independent of the crawler: the part of a URL that says *which page* this is.
 * `discover/nav.ts` re-exports it, and `run/explore.ts` uses it to tell an in-page detour from
 * a real navigation — so the rule lives here, out of both layers.
 */

/**
 * Tracking parameters that a site's own navigation adds to every link (`?spm_id_from=...`).
 * They identify the referrer, not the page, and would make the same page look like several.
 */
const TRACKING_PARAMS = /^(spm_id_from|spm_id|spm|from|spm_referrer|from_source|share_source|share_medium|share_plat|vd_source|msource|refer_from|share_from|share_token|unique_k|bbid|ts|track|seid|buvid|bili_jct)$/i;

/** Origin + path, without fragment and without tracking noise: the part that identifies a page. */
export function routeOf(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) parsed.searchParams.delete(key);
    }
    const query = parsed.searchParams.toString();
    return `${parsed.origin}${parsed.pathname}${query ? `?${query}` : ""}`;
  } catch {
    return url.split("?")[0]?.split("#")[0] ?? url;
  }
}

/**
 * A stable, human-readable functional area for a URL: origin + path, with the query and
 * fragment stripped and tracking params gone. `search.bilibili.com/all?keyword=a` and
 * `?keyword=b` are the same area ("bilibili.com/all"), so a surface's id stays put across
 * re-scans and keyword changes instead of minting a new one off rotating body text. This is
 * what collapses the 81 "different homepage tabs" into one area: same route, same id, the
 * next scan overwrites rather than appends.
 */
export function routeSlug(url: string): string {
  let host = "site";
  let pathname = "/";
  try {
    const parsed = new URL(url);
    host = parsed.hostname || "site";
    pathname = parsed.pathname || "/";
  } catch {
    pathname = (url.split("?")[0] ?? url).split("#")[0] || "/";
  }
  const clean = (value: string): string =>
    value.replace(/\.html?$/i, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const hostSlug = clean(host) || "site";
  const pathSlug = clean(pathname.replace(/\/+/g, "/"));
  const id = pathSlug ? `${hostSlug}-${pathSlug}` : hostSlug;
  return id.slice(0, 64) || "home";
}
