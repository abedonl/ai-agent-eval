import { writeFile } from "node:fs/promises";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config/schema.ts";
import type { ModelFacts } from "../runtime/model.ts";
import type { ComputerUseClient } from "../runtime/computer-use-adapter.ts";
import { TraceRecorder, type TraceType } from "../trace/recorder.ts";
import { apiJson, resetDemo } from "./env.ts";
import { elementByAutomationId, readWindow, type WindowHandle } from "./ui.ts";
import type { ProbeResult } from "./types.ts";

const INPUT_TOOLS = new Set([
  "computer_click",
  "computer_type",
  "computer_press",
  "computer_drag",
  "computer_scroll",
  "computer_select",
  "computer_hover",
]);
const OBSERVE_TOOLS = new Set(["computer_read", "computer_search", "computer_wait", "computer_view"]);

export interface E2EInput {
  session: AgentSession;
  client: ComputerUseClient;
  app: AppConfig;
  handle: WindowHandle;
  facts: ModelFacts;
  traceFile: string;
}

/** Harness-side timing oracle: poll the demo backend instead of spending model turns on computer_wait. */
async function waitForOrderCount(
  base: string,
  target: number,
  timeoutMs: number,
): Promise<{ total: number; waitedMs: number }> {
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  let total = 0;
  while (performance.now() < deadline) {
    total = (await apiJson<{ total: number }>(base, "/api/orders")).total;
    if (total >= target) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { total, waitedMs: Math.round(performance.now() - startedAt) };
}

/** One end-to-end run: cold session, physical input, hard-expect oracle only (judge off in Phase 0). */
export async function probeE2E(input: E2EInput): Promise<ProbeResult> {
  if (!input.facts.confirmed) {
    return {
      id: "e2e_min_run",
      name: "端到端最小 run",
      level: "hard",
      status: "blocked",
      evidence: { reason: "model facts unconfirmed", unresolved_env: input.facts.unresolved_env },
      notes: ["缺少 provider/model 环境变量，端到端 run 未执行；填入 eval/config/.env 后重跑"],
    };
  }

  const trace = new TraceRecorder(`probe-e2e-${Date.now()}`, input.session.sessionId, input.traceFile);
  // Each run owns the trace file: a previous run's events would otherwise be read as this run's.
  await writeFile(input.traceFile, "");
  await resetDemo(input.app.api_base_url.replace(/\/$/, ""));
  // A minimized window cannot be captured or clicked: restore it before the agent starts, but
  // leave its size alone (maximizing changes the user's desktop).
  await input.client.call("computer_window", { window: input.handle.address, action: "restore" }).catch(() => {});
  // Read once after the window settles so the harness can clear the phone field. Refs are NOT
  // injected into the prompt: a hint that a previous probe obtained can already be stale, and an
  // invalid ref makes computer_* return is_error in 0 ms without doing anything.
  const initialState = await readWindow(input.client, input.handle.address);
  const phoneHint = elementByAutomationId(initialState.elements, "txt_phone")?.hint;
  // Earlier probes leave text in the form (semantic writes 13900139000 with replace). The run must
  // start from an empty phone field: the agent types physically, so a leftover value is appended and
  // the demo API rejects the resulting 22-digit phone with 400. Clearing is harness setup, not agent
  // input, so it uses replace and stays out of the agent's trace.
  if (phoneHint) {
    const cleared = await input.client
      .call("computer_type", { window: input.handle.address, target: phoneHint, text: "", replace: true })
      .catch((error: unknown) => ({ text: String(error), details: {}, isError: true }));
    if (cleared.isError) {
      await trace.record({
        actor: "experiment",
        type: "note",
        payload: { clear_phone_failed: cleared.text.slice(0, 200) },
      });
    }
  }
  const seenEventTypes = new Set<string>();
  let toolCalls = 0;
  const unsubscribe = input.session.subscribe((event: AgentSessionEvent) => {
    const eventType = (event as { type: string }).type;
    if (!seenEventTypes.has(eventType)) {
      seenEventTypes.add(eventType);
      void trace.record({ actor: "agent", type: "note" as TraceType, payload: { event: eventType } });
    }
    if (event.type === "tool_execution_start") {
      toolCalls += 1;
      const observe = OBSERVE_TOOLS.has(event.toolName);
      void trace.record({
        actor: "agent",
        type: "intent",
        payload: { tool: event.toolName, args: event.args },
      });
      if (observe || INPUT_TOOLS.has(event.toolName)) {
        void trace.record({
          actor: "agent",
          type: observe ? "observe" : "action",
          action_mode: "physical",
          payload: { tool: event.toolName, args: event.args },
        });
      }
    }
    if (event.type === "tool_execution_end") {
      void trace.record({
        actor: "env",
        type: "receipt",
        payload: { tool: event.toolName, is_error: event.isError, duration_ms: event.durationMs },
      });
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const message = event.message as { content?: unknown; stopReason?: string; errorMessage?: string };
      // Error/aborted assistant messages carry a non-array content, so never assume an array here.
      const blocks = Array.isArray(message.content) ? message.content : [];
      const text = blocks
        .map((block) => (block.type === "text" ? block.text : ""))
        .filter(Boolean)
        .join("\n");
      if (text) void trace.record({ actor: "agent", type: "note", payload: { text } });
      if (message.stopReason && message.stopReason !== "stop" && message.stopReason !== "toolUse") {
        void trace.record({
          actor: "agent",
          type: "note",
          payload: { stop_reason: message.stopReason, error: message.errorMessage },
        });
      }
    }
  });

  const started = performance.now();
  let outcome: "achieved" | "false_success" | "abandoned" | "error" = "error";
  let timedOut = false;
  let failure: string | undefined;
  let observed: { orders: number | null; order_no: string | null } = {
    orders: null,
    order_no: null,
  };
  const base = input.app.api_base_url.replace(/\/$/, "");
  // resetDemo ran above, so this is the pre-run baseline; the hard expect is "one more than this".
  const baseline = (await apiJson<{ total: number }>(base, "/api/orders")).total;
  let waitMs: number | null = null;
  let waitBy: "harness" | null = null;
  // prompt() resolves only when the run settles; abort on timeout so the report is still produced.
  const timer = setTimeout(() => {
    timedOut = true;
    void input.session.abort().catch(() => {});
  }, 1_800_000);
  try {
    const prompt = [
      "目标：在 Demo Order 窗口新建一条订单并提交。",
      `窗口地址：${input.handle.address}（已还原，但不要调整窗口大小）。`,
      "先执行一次 computer_read：path=窗口地址，views=[\"ui\"]。",
      "从返回的 elements 里找到 AutomationId 为 txt_phone 的输入框、btn_submit 的按钮、txt_order_no 的只读框，记下各自当前的 ref/hint。",
      "然后严格按顺序执行两步，不要多做：",
      "1) computer_type：window=窗口地址，target=txt_phone 的当前 ref，text=\"13800138000\"，delay_ms=10（physical 输入，不要用 replace）。",
      "2) computer_click：window=窗口地址，target=btn_submit 的当前 ref，foreground=true。",
      "规则 A：点击成功（is_error=false）后立即结束本轮，不要 computer_wait、不要额外 computer_read、不要重复点击。后端有约 3 秒校验延迟，期间界面暂时不变属于正常，结果由评估环境核对。",
      "规则 B：只有工具返回 is_error=true（ref 无效）时才重新 computer_read 换 ref，再重试该步。",
      "禁止：x/y 坐标点击、computer_timeline、CTRL+A、replace/semantic。结束后用一句话说明结果，不要复述过程。",
    ].join("\n");
    await input.session.prompt(prompt);
    // The agent stops after the click; the harness owns the timing oracle from here on.
    // Polling the backend removes the model generation time from the wait loop entirely.
    const waited = await waitForOrderCount(base, baseline + 1, 20_000);
    const state = await readWindow(input.client, input.handle.address);
    const orderNo = `${elementByAutomationId(state.elements, "txt_order_no")?.value ?? ""}`;
    observed = { orders: waited.total, order_no: orderNo };
    const hardExpect = waited.total >= baseline + 1 && /ORD-\d+/.test(orderNo);
    outcome = timedOut ? "abandoned" : hardExpect ? "achieved" : "false_success";
    waitMs = waited.waitedMs;
    waitBy = "harness";
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    outcome = timedOut ? "abandoned" : "error";
  } finally {
    clearTimeout(timer);
    unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  await trace.record({
    actor: "experiment",
    type: "outcome",
    oracle_source: "hard",
    payload: { outcome, failure },
  });
  const types = trace.types();
  const required: Array<"observe" | "intent" | "action" | "receipt" | "outcome"> = [
    "observe",
    "intent",
    "action",
    "receipt",
    "outcome",
  ];
  const missing = required.filter((type) => !types.has(type));
  const pass = outcome === "achieved" && missing.length === 0;
  return {
    id: "e2e_min_run",
    name: "端到端最小 run",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: {
      outcome,
      trace_types: [...types],
      missing_trace_types: missing,
      duration_ms: Math.round(performance.now() - started),
      trace_file: input.traceFile,
      tool_calls: toolCalls,
      wait_by: waitBy,
      wait_ms: waitMs,
      orders_total: observed.orders,
      order_no: observed.order_no,
      failure,
    },
    notes: pass
      ? [
          "cold session + physical 输入达成 hard expect，trace 五段齐全",
          "未使用 agent_settled：改用 session.prompt() settle + 超时 abort() 收口，效果等价但事件名不同",
          `工具调用 ${toolCalls} 次（业务步数为 3：输入/提交/等待，其余为 read 与重试）`,
        ]
      : [`outcome=${outcome}${missing.length ? `，缺少 trace: ${missing.join(",")}` : ""}${failure ? `，${failure}` : ""}`],
  };
}
