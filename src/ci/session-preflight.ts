import { getForegroundInfo } from "../runtime/desktop-strategy.ts";

/**
 * Phase 3 preflight (plan §7): code-side ONLY checks that an interactive
 * Windows session looks usable. Keeping the session alive / unlocked is the
 * infrastructure owner's job — this never tries to bypass a lock screen.
 */
export interface PreflightResult {
  ok: boolean;
  interactive: boolean;
  sessionName: string;
  foregroundHwnd: string;
  foregroundTitle: string;
  reasons: string[];
}

export async function checkSessionPreflight(): Promise<PreflightResult> {
  const sessionName = process.env.SESSIONNAME ?? "(unset)";
  const interactive = sessionName !== "Services" && sessionName !== "(unset)";
  const reasons: string[] = [];
  if (!interactive) reasons.push(`non-interactive session: SESSIONNAME=${sessionName}`);

  let hwnd = "0";
  let title = "";
  try {
    const fg = await getForegroundInfo();
    hwnd = fg.hwnd;
    title = fg.title;
    if (hwnd === "0") reasons.push("no foreground window (session may be locked)");
  } catch (error) {
    reasons.push(`foreground read failed: ${String(error).slice(0, 120)}`);
  }

  return {
    ok: reasons.length === 0,
    interactive,
    sessionName,
    foregroundHwnd: hwnd,
    foregroundTitle: title,
    reasons,
  };
}
