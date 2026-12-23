import { mkdir } from "node:fs/promises";
import path from "node:path";
import { loadAppConfig, loadDenyRules, loadScenario, ROOT } from "../config/load.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { createColdSession } from "../runtime/session.ts";
import { ComputerUseClient, type UiElement } from "../runtime/computer-use-adapter.ts";
import { findWindow, readWindow, type WindowHandle } from "./ui.ts";
import { apiJson, resetDemo, startDemoEnvironment } from "./env.ts";
import { TraceRecorder } from "../trace/recorder.ts";

export interface UiProbeOptions {
  appId?: string;
  scenarioId?: string;
  /** `|` separated steps: click:txt_phone, type:text, type_slow:text, replace:text, read, wait:500, press:return, assert:txt_phone=/^1\d{10}$/ */
  steps: string;
  outDir?: string;
}

export interface UiProbeStep {
  step: string;
  ms: number;
  ok: boolean;
  detail?: unknown;
}

export interface UiProbeResult {
  ok: boolean;
  app: string;
  duration_ms: number;
  steps: UiProbeStep[];
  backend: { orders: number; rejected: number; dropped: number; attempts: number };
  trace_file: string | null;
}

function resolveTarget(elements: UiElement[], token: string): string {
  const element =
    elements.find((candidate) => (candidate.automation_id ?? candidate.automationId) === token) ??
    elements.find((candidate) => candidate.name === token) ??
    elements.find((candidate) => candidate.hint === token);
  return element?.hint ?? token;
}

function fieldValue(elements: UiElement[], automationId: string): string {
  const element = elements.find((candidate) => (candidate.automation_id ?? candidate.automationId) === automationId);
  return `${element?.value ?? ""}`;
}

/**
 * Model-free probe: drives the pinned computer-use extension directly, so mechanics
 * (input path, UIA capability, timing, backend effects) are answered in seconds instead of
 * paying ~2.7s of model latency per turn. It never calls session.prompt().
 */
export async function runUiProbe(options: UiProbeOptions): Promise<UiProbeResult> {
  const scenario = options.scenarioId ? await loadScenario(options.scenarioId) : undefined;
  const app = await loadAppConfig(options.appId ?? scenario?.app ?? "demo-desktop");
  const rules = await loadDenyRules();
  const { config } = await loadModelFacts();
  const outDir = options.outDir ?? path.join(ROOT, "eval", "probe-ui", `${app.id}-${Date.now()}`);
  await mkdir(outDir, { recursive: true });
  const traceFile = path.join(outDir, "trace.jsonl");

  const base = app.api_base_url.replace(/\/$/, "");
  const started = performance.now();
  const env = await startDemoEnvironment(app);
  const { runtime, model } = await createModelRuntime(config);
  const cold = await createColdSession(runtime, model);
  const trace = new TraceRecorder(`probe-ui-${Date.now()}`, cold.session.sessionId, traceFile);
  const client = new ComputerUseClient(cold.session, rules, trace);
  const steps: UiProbeStep[] = [];
  let ok = true;
  try {
    await resetDemo(base);
    const handle: WindowHandle = await findWindow(client, app.window_title!);
    let focus: string | undefined;
    for (const raw of options.steps.split("|").map((value) => value.trim()).filter(Boolean)) {
      const at = performance.now();
      const separator = raw.indexOf(":");
      const op = separator >= 0 ? raw.slice(0, separator) : raw;
      const arg = separator >= 0 ? raw.slice(separator + 1) : "";
      let stepOk = true;
      let detail: unknown;
      try {
        if (op === "click") {
          const before = await readWindow(client, handle.address);
          focus = resolveTarget(before.elements, arg);
          const result = await client.guardedCall(
            "computer_click",
            { window: handle.address, target: focus, foreground: true },
            { process_name: app.process_name, action_mode: "physical", input_path: "foreground" },
          );
          detail = { target: focus, is_error: "isError" in result ? result.isError : false };
          stepOk = !("isError" in result) || !result.isError;
        } else if (op === "type" || op === "type_slow" || op === "replace") {
          if (!focus) throw new Error("type/replace needs a preceding click");
          const result = await client.call("computer_type", {
            window: handle.address,
            target: focus,
            text: arg,
            foreground: true,
            ...(op === "replace" ? { replace: true } : { delay_ms: op === "type_slow" ? 150 : 0 }),
          });
          detail = { target: focus, is_error: result.isError, receipt: result.text.slice(0, 200) };
          stepOk = !result.isError;
        } else if (op === "read") {
          const state = await readWindow(client, handle.address);
          detail = {
            elements: state.elements.length,
            txt_phone: fieldValue(state.elements, "txt_phone"),
            txt_order_no: fieldValue(state.elements, "txt_order_no"),
            lbl_status: fieldValue(state.elements, "lbl_status"),
          };
        } else if (op === "dump") {
          const state = await readWindow(client, handle.address);
          detail = state.elements.map((element) => ({
            hint: element.hint,
            role: element.role,
            name: element.name,
            id: element.automation_id ?? element.automationId,
          }));
        } else if (op === "wait") {
          await new Promise((resolve) => setTimeout(resolve, Number(arg)));
          detail = { ms: Number(arg) };
        } else if (op === "press") {
          const result = await client.call("computer_press", {
            window: handle.address,
            key: arg,
            ...(focus ? { target: focus } : {}),
          });
          detail = { key: arg, is_error: result.isError };
          stepOk = !result.isError;
        } else if (op === "assert") {
          const [field, expected] = arg.split("=");
          const state = await readWindow(client, handle.address);
          const value = fieldValue(state.elements, field ?? "");
          const match = new RegExp(expected ?? "").test(value);
          detail = { field, expected, value, match };
          stepOk = match;
        } else {
          throw new Error(`Unknown step "${op}"`);
        }
      } catch (error) {
        stepOk = false;
        detail = { error: error instanceof Error ? error.message : String(error) };
      }
      ok = ok && stepOk;
      steps.push({ step: raw, ms: Math.round(performance.now() - at), ok: stepOk, detail });
    }
    const orders = await apiJson<{ total: number; rejected_total?: number; dropped_total?: number }>(base, "/api/orders");
    const attempts = await apiJson<{ total: number }>(base, "/api/attempts");
    return {
      ok,
      app: app.id,
      duration_ms: Math.round(performance.now() - started),
      steps,
      backend: {
        orders: orders.total,
        rejected: orders.rejected_total ?? 0,
        dropped: orders.dropped_total ?? 0,
        attempts: attempts.total,
      },
      trace_file: traceFile,
    };
  } finally {
    cold.dispose();
    await env.stop();
  }
}
