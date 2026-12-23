import type { ActionLevel, ActionRule, DenyRules, SafetyConfig } from "../config/schema.ts";

/**
 * Irreversible-action grading.
 *
 * The harness already refused a handful of hand-written deny rules, but a rule only covers the
 * exact element id it names. What was missing is a *level*: every interaction is graded
 * (read / write / destructive) before it is dispatched, and the policy says what a destructive
 * one may do. A denied action is recorded as evidence and never reaches the product, so a
 * dangerous click can no longer happen by accident — and a run it stopped is not a product fail.
 */

/** Tools that only read state; they can never change the application. */
export const READ_TOOLS = new Set([
  "computer_read",
  "computer_search",
  "computer_wait",
  "computer_view",
  "computer_timeline",
  "web_snapshot",
  "web_wait",
  "note_feedback",
  "tool_search",
]);

const ACTION_BY_TOOL: Record<string, string> = {
  computer_click: "click",
  computer_press: "press",
  computer_type: "type",
  computer_drag: "drag",
  computer_scroll: "scroll",
  web_click: "click",
  web_type: "type",
  web_press: "press",
  web_navigate: "navigate",
};

/** What an action is about to touch, in the application's own words where possible. */
export interface ActionSubject {
  tool: string;
  platform: "web" | "desktop";
  /** Resolved element label from the latest observation (role and/or name). */
  label?: string;
  /** Text being typed, key being pressed, or address being opened. */
  text?: string;
  url?: string;
  processName?: string;
  automationId?: string;
}

export interface ActionRisk {
  level: ActionLevel;
  rule_id: string | null;
  reason: string | null;
  /** A destructive action is irreversible by definition; the field exists for readability. */
  irreversible: boolean;
  /** Absolute rules come from deny-rules.yaml or `absolute: true`; no flag overrides them. */
  absolute: boolean;
}

export function actionOf(tool: string): string | null {
  return ACTION_BY_TOOL[tool] ?? null;
}

/** All declared conditions must hold; a rule with no condition is rejected by the schema. */
export function matchesRule(rule: ActionRule, subject: ActionSubject): boolean {
  const match = rule.match;
  if (match.tools && !match.tools.includes(subject.tool)) return false;
  if (match.process_names && !(subject.processName && match.process_names.includes(subject.processName))) return false;
  if (match.element_automation_ids) {
    if (!subject.automationId) return false;
    if (!match.element_automation_ids.includes(subject.automationId)) return false;
  }
  // Matching is case-insensitive: a rule written for "Delete all" must catch "DELETE ALL".
  if (match.element_names) {
    const label = (subject.label ?? "").toLowerCase();
    if (!match.element_names.some((name) => label.includes(name.toLowerCase()))) return false;
  }
  if (match.text_matches) {
    const haystack = `${subject.label ?? ""} ${subject.text ?? ""} ${subject.url ?? ""}`.toLowerCase();
    if (!match.text_matches.some((text) => haystack.includes(text.toLowerCase()))) return false;
  }
  if (match.url_matches) {
    if (!subject.url) return false;
    if (!match.url_matches.some((source) => safeTest(source, subject.url!))) return false;
  }
  return true;
}

function safeTest(source: string, value: string): boolean {
  try {
    return new RegExp(source).test(value);
  } catch {
    // A malformed pattern is a config error caught at load time; at run time it must not match.
    return false;
  }
}

/**
 * File order decides between ordinary rules; absolute rules are consulted first regardless of
 * position. Otherwise a general "delete" rule earlier in the file would shadow the specific
 * hard-stop rule and `--allow-irreversible` would quietly authorise it.
 */
export function classifyAction(subject: ActionSubject, config: SafetyConfig): ActionRisk {
  const ordered = [
    ...config.actions.rules.filter((rule) => rule.absolute),
    ...config.actions.rules.filter((rule) => !rule.absolute),
  ];
  for (const rule of ordered) {
    if (!matchesRule(rule, subject)) continue;
    return {
      level: rule.level,
      rule_id: rule.id,
      reason: rule.reason,
      irreversible: rule.level === "destructive",
      absolute: rule.absolute,
    };
  }
  const level: ActionLevel = READ_TOOLS.has(subject.tool) ? "read" : config.actions.default_level;
  return { level, rule_id: null, reason: null, irreversible: level === "destructive", absolute: false };
}

export type GatePolicy = "read" | "write" | "deny" | "confirm" | "allow" | "allowed_by_rule" | "allowed_by_flag";

export interface GateDecision {
  decision: "allow" | "block";
  level: ActionLevel;
  rule_id: string | null;
  reason: string;
  policy: GatePolicy;
}

/**
 * One graded interaction, as it lands in run.json. `seq` is assigned when the log is read back,
 * so the guard extension stays a pure append-only writer.
 */
export interface SafetyActionRecord {
  seq: number;
  tool: string;
  /** click / type / press / drag / navigate; null for observations. */
  action: string | null;
  level: ActionLevel;
  rule_id: string | null;
  decision: "allow" | "block";
  policy: GatePolicy;
  reason: string;
  /** Element label the action was aimed at, in the application's own words. */
  label?: string;
  /** Step number when the caller knows it (fixed-step runs); null for agent-driven runs. */
  step?: number | null;
}

/**
 * Whether this action may be dispatched.
 *
 * `confirm` exists because a destructive action is sometimes the point of the test. There is no
 * human watching an unattended run, so "needs confirmation" is a block unless the rule is
 * listed in `allow_rules` or the whole run was started with `--allow-irreversible`. Saying
 * "needs a human" while letting it through would be the exact dishonesty this layer prevents.
 */
export function evaluateGate(input: {
  risk: ActionRisk;
  config: SafetyConfig;
  allowIrreversible?: boolean;
}): GateDecision {
  const { risk, config } = input;
  const label = risk.reason ?? "不可逆动作";
  if (risk.level !== "destructive") {
    return {
      decision: "allow",
      level: risk.level,
      rule_id: risk.rule_id,
      reason: risk.level === "read" ? "只读动作" : "可逆写入",
      policy: risk.level === "read" ? "read" : "write",
    };
  }
  if (risk.absolute) {
    return {
      decision: "block",
      level: risk.level,
      rule_id: risk.rule_id,
      reason: `策略硬禁止（必须人工执行）：${label}`,
      policy: "deny",
    };
  }
  const allowByRule = Boolean(risk.rule_id && config.actions.allow_rules.includes(risk.rule_id));
  if (input.allowIrreversible || allowByRule) {
    return {
      decision: "allow",
      level: risk.level,
      rule_id: risk.rule_id,
      reason: `不可逆动作按显式放行执行：${label}`,
      policy: input.allowIrreversible ? "allowed_by_flag" : "allowed_by_rule",
    };
  }
  if (config.actions.destructive === "allow") {
    return {
      decision: "allow",
      level: risk.level,
      rule_id: risk.rule_id,
      reason: `策略允许不可逆动作（已记录）：${label}`,
      policy: "allow",
    };
  }
  if (config.actions.destructive === "confirm") {
    return {
      decision: "block",
      level: risk.level,
      rule_id: risk.rule_id,
      reason: `不可逆动作需要人工确认，无人值守运行不放行：${label}`,
      policy: "confirm",
    };
  }
  return {
    decision: "block",
    level: risk.level,
    rule_id: risk.rule_id,
    reason: `不可逆动作，策略禁止：${label}`,
    policy: "deny",
  };
}

/**
 * The deny rules are the legacy hard-stop contract. They are folded into the same pipeline as
 * absolute destructive rules so there is one place that decides whether an action runs.
 */
export function mergeDenyRules(config: SafetyConfig, denyRules: DenyRules): SafetyConfig {
  const converted: ActionRule[] = denyRules.rules.map((rule) => ({
    id: `deny:${rule.id}`,
    level: "destructive" as const,
    absolute: true,
    match: {
      process_names: rule.match.process_names,
      element_automation_ids: rule.match.element_automation_ids,
      tools: rule.match.actions.map((action) => toolOfAction(action)).filter((tool): tool is string => Boolean(tool)),
    },
    reason: rule.reason,
  }));
  return {
    ...config,
    actions: { ...config.actions, rules: [...converted, ...config.actions.rules] },
  };
}

/** Reverse of ACTION_BY_TOOL, for one action that several tools can trigger. */
function toolOfAction(action: string): string | undefined {
  for (const [tool, name] of Object.entries(ACTION_BY_TOOL)) {
    if (name === action && tool.startsWith("computer_")) return tool;
  }
  return undefined;
}
