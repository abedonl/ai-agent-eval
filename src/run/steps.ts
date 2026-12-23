import { delay } from "../util/async.ts";
import { evaluateExpect, type ExpectResult } from "../oracle/hard.ts";
import { readWindow } from "../probe/ui.ts";
import type { ComputerUseClient, UiElement } from "../runtime/computer-use-adapter.ts";
import type { Locator } from "../config/schema.ts";
import { stepLabel, type Step } from "../scenarios/steps.ts";
import type { TraceEvent } from "../trace/recorder.ts";
import type { WebElement, WebSnapshot } from "../web/browser.ts";

/**
 * Deterministic executor for scenarios that declare `steps:`.
 *
 * This module never talks to the model. It resolves a locator against the latest observation,
 * calls the same driver functions the web/desktop tools call, and evaluates an `assert` step
 * against the snapshot at that exact point in the script. The first failure stops the script;
 * the remaining steps are recorded as skipped so a run never half-executes a business flow.
 *
 * It is intentionally injectable (web driver, computer client, trace sink) so the ordering and
 * failure semantics can be tested without launching a browser or a desktop app.
 */

export interface StepWebDriver {
  navigate(url: string): Promise<WebSnapshot>;
  click(ref: string): Promise<WebSnapshot>;
  type(ref: string, text: string): Promise<WebSnapshot>;
  wait(ms: number): Promise<WebSnapshot>;
  snapshot(): Promise<WebSnapshot>;
}

export interface FixedStepContext {
  platform: "web" | "desktop";
  steps: Step[];
  base: string;
  initialPage?: WebSnapshot;
  web?: StepWebDriver;
  client?: ComputerUseClient;
  address?: string;
  /** End-of-run backend numbers; `signal` asserts inside a script may not have them yet. */
  signals?: Record<string, number | undefined>;
  /** "Before" numbers for http_delta asserts, captured after fixtures. */
  baselines?: Record<string, number>;
  trace?: (event: Omit<TraceEvent, "run_id" | "session_id" | "ts_mono" | "ts_wall">) => Promise<void>;
  /**
   * Safety gate, checked before a step touches the product. A script is deterministic, so an
   * irreversible step cannot be "negotiated with the agent": the script simply must not run it.
   */
  gate?: (step: Step, index: number) => { block: boolean; reason: string } | null;
  /**
   * Called after a step that actually ran, with the page as it was left. Used for per-step
   * invariants: a script has intermediate states too, and only `assert` steps are checked
   * otherwise. Awaited on purpose — the script must not race ahead of its own evidence.
   */
  afterStep?: (index: number, page: WebSnapshot | undefined) => Promise<void>;
}

export type StepStatus = "pass" | "fail" | "skipped";

export interface StepResult {
  /** 1-based, matching the editor's row numbers. */
  index: number;
  action: Step["action"];
  label: string;
  status: StepStatus;
  detail: string;
  duration_ms: number;
  /** True when the step was refused by the safety policy rather than failing on the product. */
  blocked?: boolean;
}

export interface FixedStepRun {
  results: StepResult[];
  page?: WebSnapshot;
  /** True when every step passed; an empty script is not a pass. */
  ok: boolean;
}

function locatorText(by: Locator): string {
  return [
    by.automationId ? `automationId=${by.automationId}` : "",
    by.role ? `role=${by.role}` : "",
    by.name ? `name=${by.name}` : "",
    by.text ? `text~=${by.text}` : "",
  ].filter(Boolean).join(" ") || "未指定元素";
}

function matchesWeb(element: WebElement, by: Locator): boolean {
  if (by.automationId) throw new Error("automationId 只用于桌面场景；网站步骤请用 role / name / text 定位");
  if (by.role && element.role !== by.role) return false;
  if (by.name && element.name !== by.name) return false;
  if (by.text && !`${element.name} ${element.value ?? ""}`.includes(by.text)) return false;
  return true;
}

function matchesDesktop(element: UiElement, by: Locator): boolean {
  const automationId = element.automation_id ?? element.automationId;
  if (by.automationId && automationId !== by.automationId) return false;
  if (by.role && element.role !== by.role) return false;
  if (by.name && element.name !== by.name) return false;
  if (by.text && !`${element.name ?? ""} ${element.value ?? ""}`.includes(by.text)) return false;
  return true;
}

function webRef(page: WebSnapshot | undefined, by: Locator): string {
  const elements = page?.elements ?? [];
  const hit = elements.find((element) => matchesWeb(element, by));
  if (!hit) {
    throw new Error(`没找到元素 ${locatorText(by)}（当前页面 ${elements.length} 个可交互元素）`);
  }
  return hit.ref;
}

async function desktopTarget(by: Locator, ctx: FixedStepContext): Promise<string> {
  if (!ctx.client || !ctx.address) throw new Error("桌面固定步骤缺少窗口连接");
  const state = await readWindow(ctx.client, ctx.address);
  const hit = state.elements.find((element) => matchesDesktop(element, by));
  if (!hit) throw new Error(`没找到元素 ${locatorText(by)}（当前窗口 ${state.elements.length} 个元素）`);
  return hit.hint;
}

/** Run one step against the live state. Returns the detail line for the run record. */
async function executeStep(
  step: Step,
  ctx: FixedStepContext,
  holder: { page?: WebSnapshot },
): Promise<string> {
  if (step.action === "assert") {
    let result: ExpectResult;
    try {
      result = await evaluateExpect(step.expect, {
        client: ctx.client,
        address: ctx.address,
        base: ctx.base,
        page: holder.page,
        signals: ctx.signals,
        baselines: ctx.baselines,
      });
    } catch (error) {
      throw new Error(`断言无法执行：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!result.ok) throw new Error(result.detail);
    return `通过 · ${result.detail}`;
  }

  if (step.action === "waitFor") {
    if (ctx.platform === "web" && ctx.web) {
      holder.page = await ctx.web.wait(step.ms);
    } else {
      // A desktop wait needs no tool call: the next readWindow picks up the settled state.
      await delay(step.ms);
    }
    return `已等待 ${step.ms} 毫秒`;
  }

  if (step.action === "goto") {
    if (ctx.platform !== "web" || !ctx.web) throw new Error("goto 只支持网站场景；桌面场景请用 click / fill 操作窗口");
    holder.page = await ctx.web.navigate(step.url);
    return `已打开 ${holder.page.url || step.url}`;
  }

  if (ctx.platform === "web") {
    if (!ctx.web) throw new Error("网站固定步骤缺少浏览器连接");
    const ref = webRef(holder.page, step.by);
    if (step.action === "click") {
      holder.page = await ctx.web.click(ref);
      return `已点击 ${locatorText(step.by)}（${ref}）`;
    }
    holder.page = await ctx.web.type(ref, step.value);
    return `已输入「${step.value}」到 ${locatorText(step.by)}（${ref}）`;
  }

  if (!ctx.client || !ctx.address) throw new Error("桌面固定步骤缺少窗口连接");
  const target = await desktopTarget(step.by, ctx);
  if (step.action === "click") {
    const result = await ctx.client.call("computer_click", { window: ctx.address, target, foreground: true });
    if (result.isError) throw new Error(`点击失败：${result.text.slice(0, 300)}`);
    return `已点击 ${locatorText(step.by)}（${target}）`;
  }
  const result = await ctx.client.call("computer_type", {
    window: ctx.address,
    target,
    text: step.value,
    replace: true,
  });
  if (result.isError) throw new Error(`输入失败：${result.text.slice(0, 300)}`);
  return `已输入「${step.value}」到 ${locatorText(step.by)}（${target}）`;
}

/** Execute the script in order. Any failure ends it; later rows are skipped, never retried. */
export async function runFixedSteps(ctx: FixedStepContext): Promise<FixedStepRun> {
  const holder: { page?: WebSnapshot } = { page: ctx.initialPage };
  const results: StepResult[] = [];
  for (let index = 0; index < ctx.steps.length; index += 1) {
    const step = ctx.steps[index]!;
    const started = performance.now();
    let status: StepStatus = "pass";
    let detail = "";
    let blocked = false;
    try {
      // A refuse decision is not a product failure: it is recorded as `blocked` so the run can
      // tell "the script could not finish" from "the application broke".
      const decision = ctx.gate?.(step, index);
      if (decision?.block) {
        blocked = true;
        throw new Error(`安全策略拦截：${decision.reason}`);
      }
      detail = await executeStep(step, ctx, holder);
    } catch (error) {
      status = "fail";
      detail = error instanceof Error ? error.message : String(error);
    }
    const result: StepResult = {
      index: index + 1,
      action: step.action,
      label: stepLabel(step),
      status,
      detail,
      duration_ms: Math.round(performance.now() - started),
      ...(blocked ? { blocked: true } : {}),
    };
    results.push(result);
    // Invariants run only for steps that executed: a skipped step left no new state to check,
    // and checking it would report the previous step's state twice.
    if (status === "pass" && ctx.afterStep) {
      try {
        await ctx.afterStep(index + 1, holder.page);
      } catch (error) {
        // A probe failure is the harness's problem, not the script's: record it as a detail on
        // this step so the run keeps its own verdict and the failure stays visible.
        result.detail = `${result.detail} · 不变量校验异常：${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const tool = `step_${step.action}`;
    await ctx.trace?.({
      actor: "agent",
      type: "action",
      payload: { tool, step: index + 1, args: step, target: detail },
    });
    await ctx.trace?.({
      actor: "env",
      type: "receipt",
      payload: { tool, step: index + 1, is_error: status === "fail", error: status === "fail" ? detail : undefined },
    });
    await ctx.trace?.({
      actor: "env",
      type: "step",
      payload: { step: index + 1, action: step.action, status, detail },
    });
    if (status === "fail") {
      for (let rest = index + 1; rest < ctx.steps.length; rest += 1) {
        results.push({
          index: rest + 1,
          action: ctx.steps[rest]!.action,
          label: stepLabel(ctx.steps[rest]!),
          status: "skipped",
          detail: "前一步失败，未执行",
          duration_ms: 0,
        });
      }
      break;
    }
  }
  return { results, page: holder.page, ok: results.length > 0 && results.every((row) => row.status === "pass") };
}
