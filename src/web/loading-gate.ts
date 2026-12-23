/**
 * Stuck-loading gate.
 *
 * A page that stays on a loading indicator ("正在搜索...", "加载中") while its scripts or
 * requests fail is an environment/gate problem: the headless browser never received the
 * assets/API the page needs. Recording that end state as a product failure produces
 * false_success runs (Douban search: "正在搜索..." for 40s+, pageerror "$ is not defined").
 *
 * Requires BOTH halves as evidence: the loading phrase in the final visible text AND at least
 * one script/network failure. A loading phrase on its own may simply be a slow page.
 */

export interface StuckLoadingSnapshot {
  text?: string;
  consoleErrors?: string[];
  networkErrors?: string[];
}

export interface StuckLoadingSignal {
  detected: true;
  evidence: string;
}

const LOADING_PHRASES = [
  "正在搜索",
  "正在加载",
  "加载中",
  "正在处理",
  "正在查询",
  "请稍候",
  "Loading...",
  "Loading…",
];

const SCRIPT_ERROR = /pageerror|is not defined|Failed to load resource|Loading script failed|script error|net::ERR|ERR_FAILED/i;
const BLOCKED_STATUS = /\b(403|412|429|503)\b/;
const NETWORK_ERROR = /requestfailed|net::ERR|http (403|412|429|503)/i;

/** Returns an evidence line when the page is stuck loading behind script/network failures. */
export function detectStuckLoading(snapshot: StuckLoadingSnapshot | undefined): StuckLoadingSignal | null {
  if (!snapshot) return null;
  const text = (snapshot.text ?? "").slice(0, 12000);
  const loadingHits = LOADING_PHRASES.filter((phrase) => text.includes(phrase));
  if (!loadingHits.length) return null;
  const scriptErrors = (snapshot.consoleErrors ?? []).filter(
    (line) => SCRIPT_ERROR.test(line) || BLOCKED_STATUS.test(line),
  );
  const networkErrors = (snapshot.networkErrors ?? []).filter((line) => NETWORK_ERROR.test(line));
  if (!scriptErrors.length && !networkErrors.length) return null;
  const evidence = [...scriptErrors, ...networkErrors].slice(0, 3).join(" | ");
  return {
    detected: true,
    evidence: `页面停在加载态「${loadingHits[0]}」且脚本/请求异常：${evidence}`,
  };
}
