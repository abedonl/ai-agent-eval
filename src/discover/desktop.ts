import { spawn, type ChildProcess } from "node:child_process";
import { loadDenyRules, ROOT } from "../config/load.ts";
import { createColdSession } from "../runtime/session.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { ComputerUseClient, type UiElement } from "../runtime/computer-use-adapter.ts";
import { findWindow, readWindow, type WindowHandle } from "../probe/ui.ts";
import { isDestructive } from "./nav.ts";
import { slugify } from "./nav.ts";
import type { DiscoverTarget } from "./target.ts";
import type { DiscoveryReport, ScanOptions, Surface, SurfaceField } from "./types.ts";

/**
 * Generic desktop discovery: launch (or attach to) a window, read its UIA tree, and walk
 * navigation-like controls (menu items, tabs, buttons that only change the view). Destructive
 * controls are never clicked during a crawl — they are listed for the planner instead.
 * Works on any Windows app; nothing depends on the demo's automation ids.
 */

const NAV_ROLE = /(menu ?item|tab ?item|tree ?item|hyperlink|button)/i;
/** OS window chrome is not a feature of the app under test. */
const CHROME = /^(最小化|最大化|还原|关闭|系统|minimi[sz]e|maximi[sz]e|restore|close|system|title bar)$/i;
const NAV_NAME = /(菜单|设置|主页|首页|列表|详情|新建|创建|查询|搜索|统计|报表|管理|订单|用户|系统|帮助|about|settings|home|list|detail|new|search|report|manage|profile|dashboard|help)/i;

interface DesktopSession {
  client: ComputerUseClient;
  dispose: () => Promise<void>;
}

function fieldOf(element: UiElement): SurfaceField | null {
  const role = (element.role ?? "").toLowerCase();
  if (!/(edit|text ?box|combobox|spinner|check ?box)/i.test(role)) return null;
  return {
    label: (element.name ?? "").trim(),
    role: role || "edit",
    input_type: /combobox/i.test(role) ? "select" : /check/i.test(role) ? "checkbox" : "text",
    required: false,
  };
}

function digestWindow(elements: UiElement[], via: string): Surface {
  const controls: string[] = [];
  const seen = new Set<string>();
  for (const element of elements) {
    const name = (element.name ?? "").trim();
    const role = (element.role ?? "element").trim();
    if (!name) continue;
    const key = `${role}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    controls.push(`${role}: ${name}`);
    if (controls.length >= 40) break;
  }
  const fields = elements.map(fieldOf).filter((field): field is SurfaceField => field !== null && field.label.length > 0);
  const buttons = elements
    .filter((element) => /button/i.test(element.role ?? "") && (element.name ?? "").trim())
    .map((element) => (element.name ?? "").trim())
    .slice(0, 24);
  // The raw tool text is an observation header ("Computer observed ..."), not app content:
  // compose readable text from the control names and values the UIA tree actually exposes.
  const parts: string[] = [];
  for (const element of elements) {
    const name = (element.name ?? "").trim();
    if (!name || CHROME.test(name)) continue;
    const value = (element.value ?? "").trim();
    parts.push(value && value !== name ? `${name}=${value}` : name);
  }
  const body = [...new Set(parts)].join(" · ").slice(0, 2500);
  return {
    // Stable across re-scans: anchored on the pane name, not the (rotating) element count.
    // Collisions (two panes, same name) are suffixed at the call site, keeping ids readable
    // so the discover plan overwrites the previous one instead of appending.
    id: slugify(via, "window"),
    label: via,
    kind: "window",
    path: [],
    url: "",
    title: via,
    headings: elements
      .filter((element) => /(text|title|header)/i.test(element.role ?? "") && (element.name ?? "").trim().length > 1)
      .map((element) => (element.name ?? "").trim())
      .slice(0, 6),
    text: body.slice(0, 2500),
    controls,
    fields,
    buttons,
    columns: [],
    alerts: [],
    via,
    navigable: true,
  };
}

function navCandidates(elements: UiElement[], currentTitle: string): UiElement[] {
  const out: UiElement[] = [];
  const seen = new Set<string>();
  for (const element of elements) {
    const name = (element.name ?? "").trim();
    if (!name || name.length > 40) continue;
    if (!element.hint) continue;
    const role = element.role ?? "";
    if (!NAV_ROLE.test(role)) continue;
    if (!NAV_NAME.test(name) && !/tab ?item|menu ?item/i.test(role)) continue;
    if (isDestructive(name)) continue;
    if (CHROME.test(name)) continue;
    if (name === currentTitle) continue;
    if (seen.has(name)) continue;
    // A disabled control cannot reveal anything; clicking it only wastes a turn.
    if (element.enabled === false) continue;
    seen.add(name);
    out.push(element);
  }
  return out.slice(0, 8);
}

async function openSession(): Promise<DesktopSession> {
  const { config } = await loadModelFacts();
  const { runtime, model } = await createModelRuntime(config);
  const cold = await createColdSession(runtime, model);
  const rules = await loadDenyRules();
  const client = new ComputerUseClient(cold.session, rules);
  return { client, dispose: async () => cold.dispose() };
}

export function launchApp(executable: string, env: Record<string, string>): ChildProcess {
  return spawn(executable, [], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: "ignore",
    windowsHide: false,
  });
}

export async function scanDesktop(
  target: DiscoverTarget,
  options: ScanOptions & { launch?: boolean } = {},
): Promise<DiscoveryReport> {
  const app = target.app;
  if (app.kind !== "winforms" || !app.window_title) {
    throw new Error(`scanDesktop 需要桌面应用，${app.id} 是 ${app.kind}`);
  }
  const startedAt = Date.now();
  const maxSurfaces = options.maxSurfaces ?? 8;
  let launched: ChildProcess | undefined;
  let session: DesktopSession | undefined;
  let handle: WindowHandle | undefined;
  const surfaces: Surface[] = [];
  const skipped: DiscoveryReport["skipped"] = [];

  try {
    if (options.launch !== false) {
      launched = launchApp(app.executable!, app.app_env ?? {});
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    session = await openSession();
    handle = await findWindow(session.client, app.window_title);
    const home = await readWindow(session.client, handle.address);
    const homeSurface = digestWindow(home.elements, app.window_title);
    surfaces.push(homeSurface);

    const queue = navCandidates(home.elements, app.window_title);
    for (const candidate of queue) {
      if (surfaces.length >= maxSurfaces) break;
      try {
        const before = await readWindow(session.client, handle.address);
        await session.client.call("computer_click", {
          window: handle.address,
          target: candidate.hint,
        });
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const after = await readWindow(session.client, handle.address);
        const changed = after.text.replace(/\s+/g, " ").trim() !== before.text.replace(/\s+/g, " ").trim();
        if (!changed) {
          skipped.push({ label: candidate.name ?? "?", reason: "点击后窗口内容没有变化" });
        } else {
          const surface = digestWindow(after.elements, (candidate.name ?? "").trim());
          let id = surface.id;
          let suffix = 2;
          while (surfaces.some((existing) => existing.id === id)) id = `${surface.id}-${suffix++}`;
          surface.id = id;
          surfaces.push(surface);
        }
        // Backtracking is app-specific; ESC closes menus/dialogs, and an unchanged window is fine.
        await session.client.call("computer_press", { window: handle.address, key: "ESC" }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 500));
      } catch (error) {
        skipped.push({
          label: candidate.name ?? "?",
          reason: error instanceof Error ? error.message.slice(0, 200) : String(error),
        });
      }
    }

    return {
      app: app.id,
      platform: "desktop",
      started_at: new Date(startedAt).toISOString(),
      entry_url: `desktop:${app.window_title}`,
      account: null,
      auth: { attempted: false, ok: true, detail: "桌面应用，无需登录" },
      surfaces,
      skipped,
      budget: {
        max_surfaces: maxSurfaces,
        elapsed_ms: Date.now() - startedAt,
        exhausted: surfaces.length >= maxSurfaces,
      },
    };
  } finally {
    await session?.dispose();
    // Runs need the window to stay open; discovery-only cleans up what it started.
    if (launched && options.launch !== false) launched.kill();
  }
}
