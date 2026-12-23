import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ActionLevel, ActionRule, SafetyConfig } from "../config/schema.ts";
import { actionOf, classifyAction, evaluateGate, type ActionSubject, type SafetyActionRecord } from "./actions.ts";

/**
 * What the in-process guard extension needs, and nothing more.
 *
 * The agent's tool calls are dispatched inside the session, so the only place that can refuse
 * one *before* it lands is a `tool_call` extension hook. That extension lives in the same
 * process but has no handle on the run, so the run publishes a small JSON file (policy +
 * current ref → label map) and appends its decisions to another. `writeFileSync` is used on
 * purpose: a stale ref map is worse than a blocking write here, because a label that no longer
 * matches is exactly how a destructive click would slip through.
 */

export interface SafetyRefInfo {
  role?: string;
  name?: string;
  automation_id?: string;
}

export interface SafetyContext {
  platform: "web" | "desktop";
  process_name?: string;
  /** ref (web) / element hint (desktop) → what it is, from the latest observation. */
  refs: Record<string, SafetyRefInfo>;
  actions: {
    default_level: ActionLevel;
    destructive: "deny" | "confirm" | "allow";
    allow_rules: string[];
    rules: ActionRule[];
  };
  allow_irreversible: boolean;
}

/** Serialised form is the same shape; kept separate so the file can gain fields later. */
export type SafetyContextFile = SafetyContext;

export function writeSafetyContext(file: string, context: SafetyContext): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(context), "utf8");
}

export function readSafetyContext(file: string): SafetyContext | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as SafetyContext;
    if (!raw || typeof raw !== "object" || !raw.actions) return null;
    return { ...raw, refs: raw.refs ?? {}, allow_irreversible: raw.allow_irreversible === true };
  } catch {
    return null;
  }
}

/** Resolve the element the call targets, using the latest observation's ref map. */
export function subjectOf(input: {
  tool: string;
  platform: "web" | "desktop";
  args: Record<string, unknown>;
  refs: Record<string, SafetyRefInfo>;
  processName?: string;
}): ActionSubject {
  const ref = typeof input.args.target === "string"
    ? input.args.target
    : typeof input.args.ref === "string"
      ? input.args.ref
      : undefined;
  const info = ref ? input.refs[ref] : undefined;
  const label = [info?.role, info?.name].filter(Boolean).join(" ");
  return {
    tool: input.tool,
    platform: input.platform,
    label: label || (ref ? ref : undefined),
    text: typeof input.args.text === "string" ? input.args.text.slice(0, 200) : undefined,
    url: typeof input.args.url === "string" ? input.args.url : undefined,
    processName: input.processName,
    automationId: info?.automation_id,
  };
}

export interface ToolCallGate {
  block: boolean;
  reason?: string;
  record: Omit<SafetyActionRecord, "seq">;
}

/**
 * Pure gate used by the extension hook and by tests. Reads no environment, writes no file:
 * the caller owns the decision log so a blocked call is recorded exactly once.
 */
export function gateToolCall(input: {
  tool: string;
  args: Record<string, unknown>;
  platform: "web" | "desktop";
  context: Pick<SafetyContext, "refs" | "actions" | "process_name" | "allow_irreversible">;
  allowIrreversible?: boolean;
  step?: number | null;
}): ToolCallGate {
  const config = {
    version: 1 as const,
    actions: {
      default_level: input.context.actions.default_level,
      destructive: input.context.actions.destructive,
      allow_rules: input.context.actions.allow_rules,
      rules: input.context.actions.rules,
    },
    // The gate only reads the action policy; injection/pii/cost stay unused here.
    injection: { policy: "record" as const, extra_patterns: [] },
    pii: { mode: "off" as const, extra_literals: [] },
    cost: { on_exceed: "record" as const },
  };
  const subject = subjectOf({
    tool: input.tool,
    platform: input.platform,
    args: input.args,
    refs: input.context.refs,
    processName: input.context.process_name,
  });
  const risk = classifyAction(subject, config);
  const decision = evaluateGate({
    risk,
    config,
    allowIrreversible: input.allowIrreversible ?? input.context.allow_irreversible,
  });
  return {
    block: decision.decision === "block",
    reason: decision.decision === "block" ? decision.reason : undefined,
    record: {
      tool: input.tool,
      action: actionOf(input.tool),
      level: decision.level,
      rule_id: decision.rule_id,
      decision: decision.decision,
      policy: decision.policy,
      reason: decision.reason,
      label: subject.label,
      step: input.step ?? null,
    },
  };
}
