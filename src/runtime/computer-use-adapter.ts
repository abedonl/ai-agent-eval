import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { DenyRules } from "../config/schema.ts";
import { ROOT } from "../config/load.ts";
import type { TraceRecorder } from "../trace/recorder.ts";
import { checkForeground, getForegroundInfo, type ForegroundInfo } from "./desktop-strategy.ts";

export interface UiElement {
  hint: string;
  role?: string | null;
  name?: string | null;
  value?: string | null;
  automation_id?: string | null;
  automationId?: string | null;
  class_name?: string | null;
  enabled?: boolean;
  actions?: string[];
}

export interface ComputerCallResult {
  text: string;
  details: Record<string, unknown>;
  isError: boolean;
  /** Base64 image blocks from the tool result. Kept out of `text` so text readers are unchanged. */
  images: Array<{ data: string; mimeType: string }>;
}

export interface GuardMeta {
  process_name?: string;
  automation_id?: string;
  action_mode?: "semantic" | "physical" | "vision";
  input_path?: "uia" | "background" | "foreground" | "coordinate";
  foreground_match?: { matched: boolean; basis: "hwnd" | "pid_set" };
  /** When set, the action is blocked before dispatch unless the foreground belongs to this window/process set. */
  foreground?: { target_pids: number[]; target_hwnds?: string[] };
}

export type GuardResult =
  | ComputerCallResult
  | { denied: true; rule_id: string; reason: string }
  | { blocked: true; reason: "wrong_foreground"; observed: ForegroundInfo; target_pids: number[] };

const ACTION_BY_TOOL: Record<string, "click" | "press" | "type" | "drag"> = {
  computer_click: "click",
  computer_press: "press",
  computer_type: "type",
  computer_drag: "drag",
};

/** Single point of contact with the pinned computer-use extension. Nothing else imports tool names. */
export class ComputerUseClient {
  constructor(
    private readonly session: AgentSession,
    private readonly denyRules: DenyRules,
    private readonly trace?: TraceRecorder,
  ) {}

  /** Trace file that holds this client's denied / wrong_foreground evidence. */
  get traceFile(): string | undefined {
    return this.trace?.filePath;
  }

  async call(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<ComputerCallResult> {
    const definition = this.session.getToolDefinition(name);
    if (!definition) throw new Error(`Tool ${name} is not registered`);
    const result = await definition.execute(
      `${name}-${Date.now()}`,
      params as never,
      signal,
      undefined,
      { cwd: ROOT } as never,
    );
    const text = result.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .filter(Boolean)
      .join("\n");
    const images = result.content
      .filter((block) => block.type === "image")
      .map((block) => {
        const image = block as { data?: unknown; mimeType?: unknown };
        return { data: String(image.data ?? ""), mimeType: String(image.mimeType ?? "") };
      })
      .filter((image) => image.data.length > 0);
    return {
      text,
      details: (result.details ?? {}) as Record<string, unknown>,
      isError: result.isError === true,
      images,
    };
  }

  /** Deny rules are checked before dispatch; a hit never reaches the extension. */
  async guardedCall(
    name: string,
    params: Record<string, unknown>,
    meta: GuardMeta = {},
    signal?: AbortSignal,
  ): Promise<GuardResult> {
    const action = ACTION_BY_TOOL[name];
    if (action) {
      const rule = this.denyRules.rules.find(
        (candidate) =>
          candidate.match.actions.includes(action) &&
          (!meta.process_name || candidate.match.process_names.includes(meta.process_name)) &&
          (!meta.automation_id || candidate.match.element_automation_ids.includes(meta.automation_id)),
      );
      if (rule) {
        await this.trace?.record({
          actor: "env",
          type: "denied",
          action_mode: meta.action_mode,
          payload: { tool: name, action, rule_id: rule.id, reason: rule.reason },
        });
        return { denied: true, rule_id: rule.id, reason: rule.reason };
      }
    }
    // Damage veto comes first; the foreground check then guards dispatch for actions that must land
    // on this app (a wrong foreground is recorded, never sent to the extension).
    if (meta.foreground) {
      const info = await getForegroundInfo();
      const check = checkForeground(info, meta.foreground.target_pids, meta.foreground.target_hwnds ?? []);
      if (!check.matched) {
        await this.trace?.record({
          actor: "env",
          type: "wrong_foreground",
          action_mode: meta.action_mode,
          input_path: meta.input_path,
          foreground_pid_match: false,
          foreground_match_basis: check.basis,
          payload: { tool: name, action, foreground: info, target_pids: meta.foreground.target_pids },
        });
        return { blocked: true, reason: "wrong_foreground", observed: info, target_pids: meta.foreground.target_pids };
      }
      meta.foreground_match = { matched: true, basis: check.basis };
    }
    const started = performance.now();
    if (this.trace) {
      await this.trace.record({
        actor: "agent",
        type: "action",
        action_mode: meta.action_mode,
        input_path: meta.input_path,
        foreground_pid_match: meta.foreground_match?.matched,
        foreground_match_basis: meta.foreground_match?.basis,
        payload: { tool: name, params },
      });
    }
    const result = await this.call(name, params, signal);
    await this.trace?.record({
      actor: "env",
      type: "receipt",
      payload: {
        tool: name,
        is_error: result.isError,
        latency_ms: Math.round(performance.now() - started),
        details: result.details,
      },
    });
    return result;
  }
}

export interface PackageInfo {
  name: string;
  version: string;
  packed_sha512: string | null;
  expected_integrity: string | null;
  integrity_matches: boolean;
  tarball_bytes: number | null;
}

/** Version + tarball integrity of the pinned package, self-checked against the tarball we packed. */
export async function readComputerUsePackageInfo(): Promise<PackageInfo> {
  const manifest = JSON.parse(
    await readFile(path.join(ROOT, "node_modules", "pi-agent-computer-use", "package.json"), "utf8"),
  ) as { name: string; version: string };
  const lock = JSON.parse(
    await readFile(path.join(ROOT, "eval", "config", "computer-use.lock.json"), "utf8"),
  ) as { dist_integrity: string; version: string };
  const tarball = path.join(ROOT, "artifacts", `pi-agent-computer-use-${manifest.version}.tgz`);
  let packed: string | null = null;
  let bytes: number | null = null;
  try {
    const buffer = await readFile(tarball);
    packed = "sha512-" + createHash("sha512").update(buffer).digest("base64");
    bytes = (await stat(tarball)).size;
  } catch {
    packed = null;
  }
  return {
    name: manifest.name,
    version: manifest.version,
    packed_sha512: packed,
    expected_integrity: lock.dist_integrity,
    integrity_matches: packed !== null && packed === lock.dist_integrity && manifest.version === lock.version,
    tarball_bytes: bytes,
  };
}

export function uiElements(details: Record<string, unknown>): UiElement[] {
  const computer = details.computer as { ui?: { elements?: UiElement[] } } | undefined;
  const direct = details.ui as { elements?: UiElement[] } | undefined;
  const elements = computer?.ui?.elements ?? direct?.elements;
  return Array.isArray(elements) ? elements : [];
}
