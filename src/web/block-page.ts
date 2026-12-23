/**
 * Anti-bot / risk-control interstitials.
 *
 * Mature consumer sites sit behind WAFs (EdgeOne, 云盾, Cloudflare) and answer bursts from an
 * automated browser with a 4xx block page or a "请稍后再试" interstitial. Those pages are an
 * environment fact, not a product surface and not a product defect:
 * - discovery must not record them as surfaces (they pollute the coverage tree),
 * - a run that ends on one is a gate, so the verdict must not count it as a product failure.
 */

export interface BlockedPageSnapshot {
  url?: string;
  title?: string;
  text?: string;
  alerts?: string[];
}

const BLOCK_PHRASES = [
  "请求已被站点的安全策略拦截",
  "安全策略拦截",
  "访问已被限制",
  "访问已被拒绝",
  "请求被拦截",
  "访问过于频繁",
  "请求过于频繁",
  "操作过于频繁",
  "当前页面异常",
  "请稍后再试",
  "系统繁忙",
  "Access Denied",
  "Request blocked",
  "EdgeOne",
];

/** Returns an evidence line when this snapshot is a WAF/risk-control page, else null. */
export function detectBlockedPage(snapshot: BlockedPageSnapshot | undefined): string | null {
  if (!snapshot) return null;
  const text = `${snapshot.title ?? ""}\n${snapshot.text ?? ""}\n${(snapshot.alerts ?? []).join("\n")}`.slice(0, 8000);
  const lower = text.toLowerCase();
  const hits = BLOCK_PHRASES.filter((phrase) => lower.includes(phrase.toLowerCase()));
  if (!hits.length) return null;
  return `页面出现「${hits.slice(0, 2).join("、")}」`;
}
