import type { Page } from "playwright";

/**
 * Generic authentication: find a password field, fill the text input above it, submit the form.
 * No product-specific labels beyond common login verbs, so the same code works on an unknown
 * site. Third-party sites are used as-is; nothing here creates accounts.
 *
 * Mature consumer sites hide the password form behind a header entry and default to QR login
 * inside a popup or an iframe (Douban: accounts.douban.com/passport/login_popup, JD:
 * passport.jd.com/uc/newPopupLogin). Seeing no password input on the landing page therefore
 * does not mean the page is public: the login gate is opened once to tell "QR / popup login,
 * not signed in" apart from "no login at all", so the planner can avoid account-only tasks.
 */

export interface AuthResult {
  attempted: boolean;
  ok: boolean;
  detail: string;
}

const USERNAME_HINT = /(user|email|account|login|phone|mobile|账号|帐号|用户名|邮箱|手机)/i;
const LOGIN_BUTTON = /^(登录|登入|登陆|log ?in|sign ?in|submit|continue|next|确定|提交)$/i;
const LOGIN_ENTRY = /^(登录|登入|登陆|立即登录|登录\/注册|登录或注册|你好，请登录|登录并领取|log ?in|sign ?in)$/i;
/** Login popups live on a dedicated host or route; a page that embeds one is gated. */
const LOGIN_FRAME_URL = /\/(login|signin|sign-in|passport)(\/|[?#]|$)|login_popup|passport\./i;

async function visiblePasswordCount(page: Page): Promise<number> {
  return page.locator('input[type="password"]:visible').count();
}

/**
 * Copy that only appears when a login dialog is actually on screen. "扫码直接下载" (Douban's
 * app download QR) is deliberately absent: a download QR is not a login gate.
 */
export function detectLoginGateText(text: string): "qr" | "password" | null {
  const normalized = text.replace(/\s+/g, " ");
  if (/(扫码登录|二维码登录|扫描二维码登录|请使用.{0,16}扫码登录)/.test(normalized)) return "qr";
  if (/(密码登录|账号登录|账户登录|短信登录|验证码登录|手机号登录)/.test(normalized)) return "password";
  return null;
}

/** Visible text across the page and its iframes (login popups usually render inside one). */
async function pageText(page: Page): Promise<string> {
  const parts: string[] = [];
  for (const frame of page.frames()) {
    try {
      const text = await frame.evaluate(() => (document.body ? (document.body as HTMLElement).innerText : ""));
      if (text) parts.push(text);
    } catch {
      // Frame detached or not readable; other frames still count.
    }
  }
  return parts.join("\n");
}

interface LoginGateProbe {
  gate: "qr" | "password" | "iframe" | null;
  passwordCount: number;
}

async function inspectGate(page: Page): Promise<LoginGateProbe> {
  const passwordCount = await visiblePasswordCount(page);
  const kind = detectLoginGateText(await pageText(page));
  if (kind === "qr") return { gate: "qr", passwordCount };
  if (passwordCount > 0) return { gate: kind ?? "password", passwordCount };
  if (kind === "password") return { gate: "password", passwordCount };
  if (page.frames().some((frame) => LOGIN_FRAME_URL.test(frame.url()))) return { gate: "iframe", passwordCount };
  return { gate: null, passwordCount };
}

/**
 * Open the header login entry once to reveal the gate. Restores the landing URL when the click
 * navigates away, so the scan still starts from the anonymous entry page.
 */
async function openLoginGate(page: Page): Promise<LoginGateProbe> {
  const direct = await inspectGate(page);
  if (direct.gate || direct.passwordCount > 0) return direct;
  const urlBefore = page.url();
  const entries = [
    page.getByRole("link", { name: LOGIN_ENTRY }).first(),
    page.getByRole("button", { name: LOGIN_ENTRY }).first(),
    page.getByText(LOGIN_ENTRY, { exact: true }).first(),
  ];
  for (const entry of entries) {
    try {
      if ((await entry.count()) === 0 || !(await entry.isVisible())) continue;
      await entry.click({ timeout: 3000 });
      await page.waitForTimeout(1000);
      const opened = await inspectGate(page);
      if (page.url() !== urlBefore) {
        await page.goto(urlBefore, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
        await page.waitForTimeout(800);
      }
      if (opened.gate || opened.passwordCount > 0) return opened;
    } catch {
      // Entry hidden, covered or navigating; try the next locator.
    }
  }
  return { gate: null, passwordCount: await visiblePasswordCount(page) };
}

async function closeLoginGate(page: Page): Promise<void> {
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(300);
}

async function pickUsernameInput(page: Page): Promise<ReturnType<Page["locator"]> | null> {
  const candidates = page.locator('input:visible:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"])');
  const count = await candidates.count();
  let fallback: ReturnType<Page["locator"]> | null = null;
  for (let index = 0; index < count; index += 1) {
    const input = candidates.nth(index);
    const type = (await input.getAttribute("type")) ?? "text";
    if (!["", "text", "email", "tel", "search"].includes(type.toLowerCase())) continue;
    const meta = [
      (await input.getAttribute("name")) ?? "",
      (await input.getAttribute("id")) ?? "",
      (await input.getAttribute("placeholder")) ?? "",
      (await input.getAttribute("aria-label")) ?? "",
    ].join(" ");
    if (!fallback) fallback = input;
    if (USERNAME_HINT.test(meta)) return input;
  }
  return fallback;
}

export async function authenticate(
  page: Page,
  credentials?: { username: string; password: string },
): Promise<AuthResult> {
  let before = await visiblePasswordCount(page);
  let opened: LoginGateProbe | null = null;
  if (before === 0) {
    opened = await openLoginGate(page);
    before = opened.passwordCount;
    if (before === 0) {
      if (opened.gate) {
        await closeLoginGate(page);
        const kind = opened.gate === "qr" ? "扫码登录" : opened.gate === "iframe" ? "弹窗登录" : "账号登录";
        return {
          attempted: false,
          ok: true,
          detail: `页面为${kind}（未检测到密码框），未登录状态下按公开访问继续扫描；规划任务时避开需要登录的操作`,
        };
      }
      return { attempted: false, ok: true, detail: "页面没有密码输入框，按公开访问处理" };
    }
  }
  if (!credentials) {
    if (opened) await closeLoginGate(page);
    return { attempted: false, ok: false, detail: "页面要求登录，但没有提供账号（--username/--password）" };
  }

  const usernameInput = await pickUsernameInput(page);
  if (!usernameInput) return { attempted: true, ok: false, detail: "找到密码框但找不到用户名输入框" };

  await usernameInput.fill(credentials.username).catch(() => undefined);
  await page.locator('input[type="password"]:visible').first().fill(credentials.password);
  const urlBefore = page.url();

  const button = page.getByRole("button", { name: LOGIN_BUTTON }).first();
  if ((await button.count()) > 0) {
    await button.click({ timeout: 5000 }).catch(async () => {
      await page.locator('input[type="password"]:visible').first().press("Enter");
    });
  } else {
    const submit = page.locator('input[type="submit"]:visible, button[type="submit"]:visible').first();
    if ((await submit.count()) > 0) await submit.click({ timeout: 5000 });
    else await page.locator('input[type="password"]:visible').first().press("Enter");
  }

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(600);
    const remaining = await visiblePasswordCount(page);
    if (remaining === 0) {
      return { attempted: true, ok: true, detail: `登录成功，当前地址 ${page.url()}` };
    }
    if (page.url() !== urlBefore) {
      // A redirect can keep a password field mounted briefly; give it one more beat.
      await page.waitForTimeout(1200);
      if ((await visiblePasswordCount(page)) === 0) {
        return { attempted: true, ok: true, detail: `登录成功，跳转到 ${page.url()}` };
      }
    }
  }

  const alerts = await page
    .locator('[role="alert"], .error, [data-testid*="error"]')
    .allInnerTexts()
    .catch(() => [] as string[]);
  const hint = alerts.map((text) => text.trim()).filter(Boolean).slice(0, 2).join("；");
  return {
    attempted: true,
    ok: false,
    detail: `登录后仍停留在登录页${hint ? `：${hint.slice(0, 160)}` : ""}`,
  };
}
