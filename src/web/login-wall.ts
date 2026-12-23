/**
 * Login-wall detection.
 *
 * A third-party site answers an unauthenticated action with a login dialog, a captcha or a
 * redirect to a passport page. The agent cannot pass that gate, so the run ends with the
 * business result unmet — which the judge correctly reports as a failure of the *goal* but
 * NOT of the product. Without this module those runs land in `product_verdict: fail` and
 * pollute pass-rate and every experiment built on it.
 *
 * Detection is deliberately blunt and evidence-first: it only ever *downgrades* a `fail`
 * into `unknown` (see deriveRunVerdict), never turns a `pass` into anything else, and the
 * matched phrases are recorded so a human can check the call.
 */

export interface LoginWallSnapshot {
  url: string;
  title: string;
  text: string;
  alerts?: string[];
}

export interface LoginWallObservation {
  step: number;
  evidence: string;
}

export interface LoginWallSignal {
  detected: boolean;
  evidence: string;
  /** Steps where the wall was visible; empty when only the final page showed it. */
  steps: number[];
}

/** Passport/login routes. Kept narrow: `/auth` alone also matches product pages. */
const LOGIN_URL = /\/(login|signin|sign-in|passport|sso)(\/|[?#]|$)|passport\.[a-z0-9.-]+\//i;

/**
 * Phrases that only appear when the site is actually asking for credentials. A bare "登录"
 * is a nav button on almost every Chinese site and must not count.
 */
const WALL_PHRASES = [
  "请先登录",
  "请登录后",
  "扫码登录",
  "二维码登录",
  "密码登录",
  "验证码登录",
  "手机号登录",
  "短信登录",
  "账号登录",
  "安全验证",
  "人机验证",
  "拖动滑块",
  "滑动验证",
  "请完成验证",
  "请在下图依次点击",
  "点选验证",
  "sign in to continue",
  "log in to continue",
  "please log in",
  "please sign in",
  "verify you are human",
  "captcha",
];

/**
 * Persistent marketing copy is deliberately NOT in WALL_PHRASES: Bilibili's header always
 * carries "登录后你可以：免费看高清视频…", and treating it as a gate downgraded every failed
 * run on the site to "需要登录" (2026-12 discovery records). Phrases like 登录后你可以 /
 * 登录后即可 / 登录后才能 only ever accompany a real gate; they never establish one alone.
 */

/** Captcha words are a weaker signal, but a captcha *is* the gate the agent cannot pass. */
const CAPTCHA_PHRASES = ["验证码", "滑块", "captcha", "recaptcha", "hcaptcha", "请在下图", "依次点击", "点选验证"];

function matched(text: string, phrases: string[]): string[] {
  const lower = text.toLowerCase();
  return phrases.filter((phrase) => lower.includes(phrase.toLowerCase()));
}

/**
 * Returns the evidence string when this snapshot looks like a login/captcha gate, else null.
 * Only the visible text of the current page is inspected — no network, no heuristics on
 * element names, so the same rule works on an unknown site.
 */
export function detectLoginWall(snapshot: LoginWallSnapshot | undefined): string | null {
  if (!snapshot) return null;
  const text = `${snapshot.title}\n${snapshot.text}\n${(snapshot.alerts ?? []).join("\n")}`.slice(0, 8000);
  const hits = matched(text, WALL_PHRASES);
  const captcha = matched(text, CAPTCHA_PHRASES);
  const onLoginUrl = LOGIN_URL.test(snapshot.url ?? "");
  const titleIsLogin = /^(登录|登入|登陆|sign in|log in)/i.test((snapshot.title ?? "").trim());

  if (!hits.length && !captcha.length && !titleIsLogin && !onLoginUrl) return null;

  const why: string[] = [];
  if (onLoginUrl) why.push(`URL 跳到 ${snapshot.url}`);
  if (titleIsLogin) why.push(`标题「${snapshot.title.trim()}」`);
  if (hits.length) why.push(`页面出现「${hits.slice(0, 3).join("、")}」`);
  if (captcha.length) why.push(`出现验证码「${[...new Set(captcha)].slice(0, 2).join("、")}」`);
  return why.join("；") || "页面停在登录/验证流程";
}

/**
 * Two ways to be sure enough to override a failure:
 * - the *final* page still shows the gate (the run ended there), or
 * - it showed up on at least two separate observations (an interstitial that was dismissed
 *   would not be; a modal that keeps blocking would).
 */
export function concludeLoginWall(
  observations: LoginWallObservation[],
  finalDetected: boolean,
): LoginWallSignal {
  const evidence = observations.at(-1)?.evidence ?? "最终页面停在登录/验证流程";
  const detected = finalDetected || observations.length >= 2;
  return { detected, evidence, steps: observations.map((item) => item.step) };
}

/** One-line audit trail for run.json / console. */
export function describeLoginWall(signal: LoginWallSignal | undefined): string | null {
  if (!signal?.detected) return null;
  const steps = signal.steps.length ? `（第 ${signal.steps.join("、")} 步）` : "";
  return `需要登录${steps}：${signal.evidence}`;
}
