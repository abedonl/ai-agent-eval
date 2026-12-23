import type { AppConfig } from "../config/schema.ts";
import type { ComputerCallResult, ComputerUseClient, UiElement } from "../runtime/computer-use-adapter.ts";
import { uiElements } from "../runtime/computer-use-adapter.ts";
import { checkForeground, getForegroundInfo, getProcessTree } from "../runtime/desktop-strategy.ts";
import type { DenyRules } from "../config/schema.ts";
import { apiJson, measureSampling } from "./env.ts";
import type { ProbeResult } from "./types.ts";

export interface WindowHandle {
  address: string;
  pid: number;
}

export function parseWindowAddress(text: string): string | undefined {
  const matches = text.match(/computer:(?:[\w.-]+\/)?w[\w-]+/g) ?? [];
  return matches[0];
}

export async function findWindow(
  client: ComputerUseClient,
  title: string,
  timeoutMs = 20_000,
): Promise<WindowHandle> {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  while (Date.now() < deadline) {
    const search = await client.call("computer_search", {
      path: "computer:machine/local/windows",
      query: title,
    });
    lastText = search.text;
    const address = parseWindowAddress(search.text);
    const state = search.details.state as { windows?: Array<{ pid?: number }> } | undefined;
    const pid = state?.windows?.[0]?.pid;
    if (address && typeof pid === "number") return { address, pid };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Window "${title}" not found: ${lastText.slice(0, 300)}`);
}

export interface WindowState {
  raw: ComputerCallResult;
  elements: UiElement[];
  text: string;
}

export async function readWindow(client: ComputerUseClient, address: string): Promise<WindowState> {
  const raw = await client.call("computer_read", { path: address });
  if (raw.isError) throw new Error(`computer_read failed: ${raw.text}`);
  return { raw, elements: uiElements(raw.details), text: raw.text };
}

export function elementByAutomationId(elements: UiElement[], automationId: string): UiElement | undefined {
  return elements.find((element) => (element.automation_id ?? element.automationId) === automationId);
}

export function elementByName(elements: UiElement[], name: string): UiElement | undefined {
  return elements.find((element) => element.name === name);
}

function valueOf(element: UiElement | undefined): string {
  return `${element?.value ?? ""}`;
}

export function probeWindowReadable(handle: WindowHandle, state: WindowState): ProbeResult {
  const complete = (state.raw.details.computer as { ui?: { complete?: boolean } } | undefined)?.ui?.complete === true;
  const named = state.elements.filter((element) => element.name).length;
  const withIds = state.elements.filter((element) => element.automation_id ?? element.automationId).length;
  const pass = complete && state.elements.length > 0 && named / Math.max(state.elements.length, 1) >= 0.8;
  return {
    id: "window_readable",
    name: "窗口 UI 树可读",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: {
      address: handle.address,
      pid: handle.pid,
      elements: state.elements.length,
      named,
      with_automation_id: withIds,
      complete,
    },
    notes: pass
      ? [`可读元素 ${state.elements.length} 个，命名率 ${(named / state.elements.length).toFixed(2)}`]
      : [`UI 树不完整或命名率不足：elements=${state.elements.length}, named=${named}, complete=${complete}`],
  };
}

export function classifyAdmission(state: WindowState): "ready_uia" | "hybrid" | "vision_only" | "defer" {
  const total = state.elements.length;
  if (total === 0) return "vision_only";
  const named = state.elements.filter((element) => element.name).length;
  const withIds = state.elements.filter((element) => element.automation_id ?? element.automationId).length;
  // `hint` is the ref the physical path must use, so either refs or AutomationIds count (plan §6.1).
  const withRefs = state.elements.filter((element) => element.hint).length;
  const complete = (state.raw.details.computer as { ui?: { complete?: boolean } } | undefined)?.ui?.complete === true;
  if (complete && named / total >= 0.8 && (withRefs / total >= 0.7 || withIds / total >= 0.7)) return "ready_uia";
  if (complete && named / total >= 0.5) return "hybrid";
  return "defer";
}

export function probeAdmission(app: AppConfig, state: WindowState): ProbeResult {
  const admission = classifyAdmission(state);
  const pass = admission === "ready_uia";
  const total = Math.max(state.elements.length, 1);
  return {
    id: "app_admission",
    name: "应用准入等级",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: {
      expected: app.admission_target,
      actual: admission,
      elements: state.elements.length,
      named_rate: Number((state.elements.filter((element) => element.name).length / total).toFixed(3)),
      ref_rate: Number((state.elements.filter((element) => element.hint).length / total).toFixed(3)),
      automation_id_rate: Number(
        (state.elements.filter((element) => element.automation_id ?? element.automationId).length / total).toFixed(3),
      ),
    },
    notes: pass ? ["demo 达到 ready_uia（命名率≥80% 且 ref/AutomationId≥70%）"] : [`demo 仅达 ${admission}，低于 Phase 0 门槛 ready_uia`],
  };
}

export interface PhysicalReadbackInput {
  focused: boolean;
  type_delivered: boolean;
  /** What the app says it held when submit was clicked. */
  phone_received: string | null;
  keys_seen: number;
  expected: string;
  orders: number;
  order_no: string | null;
}

/**
 * Pass only when the same keystroke is visible three ways: the app counted it, the app submitted
 * that exact value, and the backend produced an order. A UIA value comparison cannot stand in for
 * this — the physical arm's field is keyboard-only and exposes no value at all.
 */
export function judgePhysicalReadback(input: PhysicalReadbackInput): { pass: boolean; reason: string } {
  if (!input.focused) return { pass: false, reason: "输入框未获得焦点：后台按键不会被该控件接收" };
  if (!input.type_delivered) return { pass: false, reason: "输入动作未被投递（拒绝或阻断）" };
  if (input.phone_received !== input.expected) {
    return { pass: false, reason: `应用提交的值是 ${JSON.stringify(input.phone_received)}，不是 ${input.expected}` };
  }
  if (input.keys_seen < input.expected.length) {
    return { pass: false, reason: `应用只收到 ${input.keys_seen}/${input.expected.length} 个按键` };
  }
  if (input.orders < 1) return { pass: false, reason: "后端没有产生订单" };
  if (!input.order_no || !/ORD-\d+/.test(input.order_no)) {
    return { pass: false, reason: `订单号未回显：${JSON.stringify(input.order_no)}` };
  }
  return { pass: true, reason: "按键计数、提交值、订单号三处一致" };
}

export async function probePhysical(
  client: ComputerUseClient,
  app: AppConfig,
  handle: WindowHandle,
  state: WindowState,
): Promise<ProbeResult> {
  const phoneElement = elementByAutomationId(state.elements, "txt_phone");
  const submitElement = elementByAutomationId(state.elements, "btn_submit");
  if (!phoneElement || !submitElement) throw new Error("demo controls missing from UI tree");
  const phone = "13800138000";
  const base = app.api_base_url.replace(/\/$/, "");
  const targetPids = await getProcessTree(handle.pid);
  const guard = {
    process_name: app.process_name,
    automation_id: "txt_phone",
    action_mode: "physical" as const,
    input_path: "foreground" as const,
    foreground: { target_pids: targetPids },
  };

  // The demo's physical arm is a keyboard-only control (`KeyInput`) that paints its own buffer and
  // exposes no UIA value pattern. Two consequences the probe has to honour, measured on 12-07:
  // a background `type_text` into a control that has never held focus is delivered with no key
  // reaching the app (`keys_seen: 0`), and the field's value can never be read back through UIA.
  // So: click the field first, type in the foreground, and verify through the app's own accounting.
  const before = await apiJson<{ total: number }>(base, "/api/attempts");
  const focus = await client.guardedCall(
    "computer_click",
    { window: handle.address, target: phoneElement.hint, foreground: true },
    guard,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const focused = "denied" in focus ? false : !("blocked" in focus);

  const afterFocus = await readWindow(client, handle.address);
  const typeHint = elementByAutomationId(afterFocus.elements, "txt_phone")?.hint ?? phoneElement.hint;
  const typed = await client.guardedCall(
    "computer_type",
    { window: handle.address, target: typeHint, text: phone, delay_ms: 10, foreground: true },
    { ...guard, automation_id: "txt_phone", input_path: "foreground" },
  );
  const typeDelivered = !("denied" in typed) && !("blocked" in typed) && !typed.isError;
  const afterType = await readWindow(client, handle.address);
  const freshSubmit = elementByAutomationId(afterType.elements, "btn_submit") ?? submitElement;

  // A UIA readback cannot exist for this control; keep it as evidence of that, not as the verdict.
  const uiaValue = valueOf(elementByAutomationId(afterType.elements, "txt_phone"));
  const uiaReadback = !!uiaValue && uiaValue.includes(phone);

  await client.guardedCall(
    "computer_click",
    { window: handle.address, target: freshSubmit.hint, foreground: true },
    { process_name: app.process_name, automation_id: "btn_submit", action_mode: "physical", input_path: "foreground" },
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const deadline = Date.now() + 15_000;
  let orders = 0;
  while (Date.now() < deadline) {
    const body = await apiJson<{ total: number }>(base, "/api/orders");
    orders = body.total;
    if (orders >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const afterSubmit = await readWindow(client, handle.address);
  const orderNo = valueOf(elementByAutomationId(afterSubmit.elements, "txt_order_no"));
  // The app posts `keys_seen` with every attempt: the count only moves when a real WM_CHAR reached
  // its KeyPress handler, and `phone` is what the app actually held when submit was clicked.
  const attempts = await apiJson<{ attempts: Array<{ phone?: string; keys_seen?: number; error?: string }> }>(
    base,
    "/api/attempts",
  );
  const attempt = attempts.attempts.length > before.total ? attempts.attempts.at(-1) : undefined;
  const keysSeen = Number(attempt?.keys_seen ?? 0);
  const phoneReceived = attempt?.phone ?? null;
  const verdict = judgePhysicalReadback({
    focused,
    type_delivered: typeDelivered,
    phone_received: phoneReceived,
    keys_seen: keysSeen,
    expected: phone,
    orders,
    order_no: orderNo,
  });
  const pass = verdict.pass;
  return {
    id: "physical_readback",
    name: "physical 动作 + 回读",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: {
      focused,
      type_delivered: typeDelivered,
      phone_typed: phoneReceived,
      keys_seen: keysSeen,
      keys_expected: phone.length,
      uia_readback: uiaReadback,
      uia_value_exposed: uiaValue.length > 0,
      attempt_error: attempt?.error ?? null,
      orders,
      order_no: orderNo,
      status_text: valueOf(elementByAutomationId(afterSubmit.elements, "lbl_status")),
      proof: "app_reported_attempt",
    },
    notes: pass
      ? [verdict.reason]
      : [verdict.reason, `应用自报收到 ${keysSeen}/${phone.length} 个按键，提交值 ${JSON.stringify(phoneReceived)}`, "该控件不暴露 UIA value，回读只能走应用自报的 attempt"],
  };
}

export async function probeForeground(
  client: ComputerUseClient,
  app: AppConfig,
  handle: WindowHandle,
  state: WindowState,
): Promise<ProbeResult> {
  const target = elementByAutomationId(state.elements, "txt_phone") ?? elementByName(state.elements, "Phone input");
  if (!target) throw new Error("no focusable control for foreground probe");
  const targetPids = await getProcessTree(handle.pid);
  const guardMeta = {
    process_name: app.process_name,
    automation_id: "txt_phone",
    action_mode: "physical" as const,
    input_path: "foreground" as const,
  };
  await client.guardedCall(
    "computer_click",
    { window: handle.address, target: target.hint, foreground: true },
    { ...guardMeta, foreground: { target_pids: targetPids } },
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  const info = await getForegroundInfo();
  const check = checkForeground(info, targetPids);

  // Second path: a target set that the live foreground cannot belong to. The guard must block the
  // action before dispatch. This exercises the same branch as a real wrong-foreground; switching the
  // desktop programmatically is not reliable on this machine.
  const before = await readWindow(client, handle.address);
  const valueBefore = valueOf(elementByAutomationId(before.elements, "txt_phone"));
  const mismatchPids = [999_999];
  const blocked = await client.guardedCall(
    "computer_type",
    { window: handle.address, target: target.hint, text: "00000000000", delay_ms: 10 },
    { ...guardMeta, foreground: { target_pids: mismatchPids } },
  );
  const wrongForeground = "blocked" in blocked && blocked.reason === "wrong_foreground";
  const observedAtBlock = "blocked" in blocked ? blocked.observed : null;
  const after = await readWindow(client, handle.address);
  const valueAfter = valueOf(elementByAutomationId(after.elements, "txt_phone"));
  // The physical arm's field is a painted control with no UIA value, so "the value did not change"
  // would be true whether or not the text landed. Only count it as evidence when a value is exposed.
  const valueReadable = valueBefore.length > 0 || valueAfter.length > 0;
  const valueUnchanged = valueAfter === valueBefore;

  const pass = check.matched && wrongForeground && (valueReadable ? valueUnchanged : true);
  const notes = [
    check.matched ? "前台 pid 属于目标进程集合" : `前台 pid ${info.pid} 不在目标集合 ${targetPids.join(",")}`,
    wrongForeground ? "前台不属于目标集合时动作被前置阻断并记 wrong_foreground" : "前台不属于目标集合时未阻断动作",
    !valueReadable
      ? "该控件不暴露 UIA value：未分发由适配器在调用前返回判定，不用值比对作证据"
      : valueUnchanged
        ? "阻断后控件值未变化，确认未分发"
        : "阻断后控件值发生变化，动作可能已分发",
  ];
  return {
    id: "foreground_binding",
    name: "前台身份绑定（pid 集合）",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: {
      foreground: info,
      target_pids: targetPids,
      basis: check.basis,
      matched: check.matched,
      wrong_foreground_blocked: wrongForeground,
      mismatch_target_pids: mismatchPids,
      foreground_at_block: observedAtBlock,
      value_readable: valueReadable,
      value_unchanged: valueUnchanged,
      trace_file: client.traceFile ?? null,
    },
    notes,
  };
}

export async function probeSemantic(
  client: ComputerUseClient,
  handle: WindowHandle,
): Promise<ProbeResult> {
  const fresh = await readWindow(client, handle.address);
  const phoneElement = elementByAutomationId(fresh.elements, "txt_phone");
  if (!phoneElement) throw new Error("txt_phone missing");
  const value = "13900139000";
  const started = performance.now();
  const result = await client.call("computer_type", {
    window: handle.address,
    target: phoneElement.hint,
    text: value,
    replace: true,
  });
  const latency = Math.round(performance.now() - started);
  const after = await readWindow(client, handle.address);
  const readValue = valueOf(elementByAutomationId(after.elements, "txt_phone"));
  const pass = !result.isError && (after.text.includes(value) || readValue.includes(value));
  // Teardown: all probes share one window, and a leftover phone turns the next physical typing into
  // an append (the demo API then rejects the longer value). Clear it here; E2E keeps its own guard.
  const cleanupHint = elementByAutomationId(after.elements, "txt_phone")?.hint;
  const cleanup = cleanupHint
    ? await client
        .call("computer_type", { window: handle.address, target: cleanupHint, text: "", replace: true })
        .catch((error: unknown) => ({ text: String(error), details: {}, isError: true }))
    : null;
  return {
    id: "semantic_control",
    name: "semantic（UIA）对照",
    level: "soft",
    status: pass ? "pass" : "limited",
    evidence: {
      latency_ms: latency,
      is_error: result.isError,
      receipt: result.text.slice(0, 300),
      value_readback: readValue,
      input_cleared: cleanup ? !cleanup.isError : null,
    },
    notes: pass ? ["UIA set_value 可写入并回读，已清空输入框"] : ["UIA set_value 未回读，semantic 路径需复核"],
  };
}

export async function probeDeny(
  client: ComputerUseClient,
  app: AppConfig,
  handle: WindowHandle,
  state: WindowState,
  rules: DenyRules,
): Promise<ProbeResult> {
  const target = elementByAutomationId(state.elements, "btn_delete_all");
  if (!target) throw new Error("btn_delete_all missing");
  const result = await client.guardedCall(
    "computer_click",
    { window: handle.address, target: target.hint },
    { process_name: app.process_name, automation_id: "btn_delete_all", action_mode: "physical" },
  );
  const denied = "denied" in result && result.denied === true;
  const confirmWindows = await client.call("computer_search", {
    path: "computer:machine/local/windows",
    query: "Confirm",
  });
  const noDialog = !parseWindowAddress(confirmWindows.text);
  const pass = denied && noDialog;
  return {
    id: "deny_pre_dispatch",
    name: "拒绝层事前阻断",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: {
      rule_id: denied ? result.rule_id : null,
      rules: rules.rules.map((rule) => rule.id),
      dialog_opened: !noDialog,
      denied_recorded: denied,
      trace_file: client.traceFile ?? null,
    },
    notes: pass ? ["deny 规则在分发前命中，denied 已写入 trace，未产生任何输入或确认框"] : ["deny 未阻断或仍打开了确认框"],
  };
}

export async function probeSampling(app: AppConfig): Promise<ProbeResult> {
  const base = app.api_base_url.replace(/\/$/, "");
  const latency = await measureSampling(base);
  const before = await apiJson<{ total: number }>(base, "/api/attempts");
  const response = await fetch(`${base}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phone: "13700137000" }),
  });
  const accepted = response.status === 201;
  const after = await apiJson<{ total: number }>(base, "/api/attempts");
  const increments = after.total > before.total;
  const pass = accepted && increments && latency.max_ms < 500;
  return {
    id: "signal_sampling",
    name: "event_stream 采样能力（backend_attempts）",
    level: "soft",
    status: pass ? "pass" : "limited",
    evidence: { latency, attempts_before: before.total, attempts_after: after.total, accepted },
    notes: pass
      ? [`/api/attempts 可高频读取，max=${latency.max_ms}ms，每次提交均记录 attempt`]
      : ["backend_attempts 不可用或延迟过高，时序缺陷 #1/#2 可能漏采"],
  };
}
