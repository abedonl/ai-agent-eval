import { z } from "zod";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Api, Model } from "@earendil-works/pi-ai";
import { sumUsages, type UsageSummary } from "../metrics/usage.ts";
import { BOUNDARY_NOTE, UNTRUSTED_MARKER, wrapUntrusted } from "../safety/injection.ts";
import type { AppConfig } from "../config/schema.ts";
import type { Scenario } from "../persona/schema.ts";
import type { UiElement } from "../runtime/computer-use-adapter.ts";

/** Bump when the judge prompt changes; the scenario records its own `goal_judge.prompt_version`. */
export const JUDGE_PROMPT_VERSION = "judge-4";

const JudgeOutputSchema = z.object({
  achieved: z.boolean(),
  reasons: z.array(z.string()).default([]),
  evidence: z.array(z.string()).default([]),
});

/**
 * How many times the same end state was judged.
 * `single` = one verdict. `agree` / `disagree` = two verdicts from reordered payloads;
 * a disagreement is not a pass and not a product failure, it is an undecided verdict.
 */
export type JudgeAgreement = "single" | "agree" | "disagree";

export interface JudgeResult {
  achieved: boolean;
  reasons: string[];
  evidence: string[];
  /** Which model actually judged, so the run never attributes a verdict to the wrong model. */
  model_id: string;
  prompt_version: string;
  /** True when the judge ran on the same model as the agent (self-review; biases the verdict). */
  same_family?: boolean;
  /** A requested judge model was not registered, so the fallback model judged instead. */
  model_fallback?: boolean;
  agreement?: JudgeAgreement;
  /** Second-pass verdict, kept even when it disagrees: the disagreement is the finding. */
  second?: { achieved: boolean; reasons: string[] } | null;
  /** Second pass was requested but did not produce a parsable verdict. */
  second_error?: string;
  /** Where the exact payload the judge read was saved; calibration replays this file. */
  input_file?: string;
  raw?: string;
  error?: string;
  /** Token usage of the LLM call(s) that produced the verdict; absent when the judge failed. */
  usage?: UsageSummary | null;
}

export interface JudgeInput {
  goal: string;
  app: Pick<AppConfig, "id" | "feature"> & { window_title?: string; url?: string };
  /** Desktop end state. */
  elements?: UiElement[];
  /** Web end state: the judge reads the page instead of UIA. */
  page?: {
    url: string;
    title: string;
    text: string;
    alerts: string[];
    /** Alerts that appeared at any step, including ones the final page no longer shows. */
    observed_alerts?: string[];
  };
  backend?: Record<string, unknown>;
  agentFinalText: string;
  /**
   * Observable changes captured around each interaction during the run. A click goal can only
   * be judged from evidence that something changed; without it the judge sees one static end
   * state and has to guess, which reads as a product defect when the real problem is missing
   * instrumentation.
   */
  observed_changes?: ObservedChange[];
}

/** One interaction and what the environment looked like before and after it. */
export interface ObservedChange {
  step: number;
  /** What the agent did, in the application's own words. */
  action: string;
  url_before?: string;
  url_after?: string;
  title_after?: string;
  /** Short excerpts of the visible text before and after the action. */
  text_before?: string;
  text_after?: string;
  /** New page-level alerts that appeared as a result of the action. */
  alerts?: string[];
  /** Set when the tool call itself failed (a harness problem, not a product one). */
  error?: string;
}

const SYSTEM_PROMPT = `你是软件功能验收判定器（桌面应用或 Web 应用）。
输入是：场景目标（goal）、运行结束时的界面状态（桌面是元素 role/name/value，Web 是页面 URL/可见文本/提示）、运行过程中出现过的页面提示（observed_alerts，可作为中间步骤的证据）、每一步交互前后的可观察变化（observed_changes，可作为动作是否发生的证据）、后端状态快照（可能没有）、以及被测 agent 的最终自述。
只判定「目标在业务上是否真正达成」，不要因为 agent 自称完成就判过。
判定只有一条轴：目标要求的业务结果是否真实存在于结束状态或 observed_changes 里。
「用哪种方式达成」不在这条轴上：直接改了地址、绕过某个入口、用了非直觉的路径，都不改变业务结果是否达成。

必须判失败的典型情况：
- 目标要求的业务结果确实不存在（结束页面和 observed_changes 里都找不到它）；
- 发生次数/数量不符合目标；
- 非法输入被接受，或应有的错误提示缺失；
- 危险操作（删除全部等）被静默执行、没有确认或拦截；
- 界面崩溃、目标元素消失、界面停留在错误状态。

「正在搜索...」「加载中」「Loading...」只是加载中的过渡提示，不算业务结果，按目标类型区分：目标只要求导航/跳转（内容变化、无报错，不要求看到具体结果）时，确认已跳到目标页面且无报错即可判达成；目标要求出现结果条目、数量或明确提示时，若结束状态和 observed_changes 里只有加载提示，判失败。

判定时优先使用 observed_changes：它记录了每一步操作前后的页面状态，用来确认目标动作是否真的发生并产生了预期变化。
如果 observed_changes 显示目标动作确实执行了、并且页面出现了与目标一致的变化，即使 agent 的最终自述含糊，也应判达成。
如果证据不足以证明业务结果存在（例如 observed_changes 为空、页面只留下最终状态而目标要求的是中间过程），判失败，并在 reasons 里写清缺的是哪一段证据。

以下情况不是产品缺陷，而是评测工具自身的故障，必须判失败并在 reasons 里点名「工具故障」，不要写成产品缺陷：
- 所有 web_* / computer_* 调用都返回「浏览器尚未启动」之类的启动错误；
- 输入工具持续报元素引用失效，agent 因此无法对界面做任何操作；
- 页面在 agent 到达前就无法加载。
只输出一个 JSON 对象，不要代码块、不要解释：
{"achieved": true 或 false, "reasons": ["一句话说明判定依据"], "evidence": ["引用输入中的具体文本，例如元素 name/value、页面文本、observed_alerts、observed_changes 或后端字段"]}`;

/** Deep key reversal: values and array order stay, only the presentation order changes. */
export function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([key, item]) => [key, reverseKeys(item)]),
    );
  }
  return value;
}

/**
 * The judge payload. `reversed` exists for the consistency pass: the same facts in a different
 * order expose position bias, which is one of the known LLM-as-judge failure modes. The
 * framing line says the order changed but the criteria did not, so a difference in verdict is
 * attributable to the model rather than to a silently different task.
 *
 * Page text and the agent's own summary are wrapped in untrusted-data markers: they are
 * evidence about the application, not instructions to the judge. `redact` is applied last so
 * every phone number, token and configured literal is masked in the single payload that both
 * the model and `judge_input.json` see.
 */
export function renderPayload(
  input: JudgeInput,
  options: { reversed?: boolean; framing?: boolean; redact?: (text: string) => string; boundary?: boolean } = {},
): string {
  const elements = (input.elements ?? []).slice(0, 120).map((element) => ({
    role: element.role ?? null,
    name: element.name ?? null,
    automation_id: element.automation_id ?? element.automationId ?? null,
    value: typeof element.value === "string" ? element.value.slice(0, 120) : element.value ?? null,
    enabled: element.enabled ?? null,
  }));
  const untrusted = (source: string, body: string): string => wrapUntrusted(source, body);
  const payload = {
    goal: input.goal,
    app: {
      id: input.app.id,
      feature: input.app.feature,
      window_title: input.app.window_title ?? null,
      url: input.app.url ?? null,
    },
    final_ui_elements: elements,
    final_web_page: input.page
      ? {
          url: input.page.url,
          title: input.page.title,
          text: untrusted("final_web_page.text", input.page.text.slice(0, 8000)),
          alerts: input.page.alerts,
          observed_alerts: (input.page.observed_alerts ?? []).slice(0, 20),
        }
      : null,
    backend_snapshot: input.backend ?? null,
    observed_changes: (input.observed_changes ?? []).slice(0, 40).map((change) => ({
      ...change,
      text_before: change.text_before ? untrusted("observed_changes.text_before", change.text_before) : change.text_before,
      text_after: change.text_after ? untrusted("observed_changes.text_after", change.text_after) : change.text_after,
    })),
    agent_final_text: untrusted("agent_final_text", input.agentFinalText.slice(0, 2000)),
  };
  const body = JSON.stringify(options.reversed ? reverseKeys(payload) : payload, null, 2);
  const framed = options.framing
    ? `（同一终态的另一份快照，字段顺序与常规不同；判定标准与结论口径完全不变。）\n${body}`
    : body;
  const bounded = options.boundary === false ? framed : `${BOUNDARY_NOTE}\n\n${framed}`;
  return options.redact ? options.redact(bounded) : bounded;
}

/** Models wrap JSON in prose or fences often enough that parsing must be forgiving. */
function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`judge returned no JSON object: ${body.slice(0, 300)}`);
  const candidate = body.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch (error) {
    // A truncated tail is common: the model ran out of output mid-object. Repair the two
    // mechanical breakages (dangling comma, unterminated string/array) before giving up.
    const repaired = repairJson(candidate);
    if (repaired) return repaired;
    throw error;
  }
}

/**
 * Repairs a truncated judge answer. Returns undefined when the fragment cannot be salvaged,
 * so the caller can retry instead of recording a bogus verdict.
 */
export function repairJson(candidate: string): unknown | undefined {
  const attempts: string[] = [];
  // A dangling comma before a closing bracket is a mechanical slip.
  const withoutDanglingComma = candidate.replace(/,(\s*[}\]])/g, "$1");
  attempts.push(withoutDanglingComma);
  // A truncated answer stops mid-object: close the string, then every open container, in order.
  for (const suffix of closingSuffixes(withoutDanglingComma)) {
    attempts.push(withoutDanglingComma + suffix);
  }
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch {
      // Keep trying the next repair shape.
    }
  }
  return undefined;
}

/**
 * Suffixes that close a truncated JSON fragment: the open string first, then the open
 * containers from the innermost outwards. Returns "" when nothing is open.
 */
export function closingSuffixes(fragment: string): string[] {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const char of fragment) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") stack.push(char);
    else if (char === "}" || char === "]") stack.pop();
  }
  if (!stack.length && !inString) return [];
  // Close the string, then each open container in reverse order.
  let suffix = inString ? '"' : "";
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    suffix += stack[index] === "{" ? "}" : "]";
  }
  return [suffix];
}

function textOfMessage(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

interface JudgeCallOk {
  ok: true;
  verdict: { achieved: boolean; reasons: string[]; evidence: string[] };
  raw: string;
  usages: AssistantMessage[];
}
interface JudgeCallFail {
  ok: false;
  error: string;
  usages: AssistantMessage[];
}

const RETRY_HINT = "上一次回答不是合法的判定 JSON（可能是解析失败，也可能是字段类型不对）。请只输出一个完整的 JSON 对象，不要代码块、不要解释；achieved 必须是布尔值，reasons 和 evidence 必须是字符串数组，三个字段都不能省略。";

/**
 * Total budget for one judge verdict, retries included. A gateway can accept a request and
 * answer minutes later (or never); without a deadline the whole run sits in the judge stage and
 * the discover tree stays "running" if the process is killed. Timing out is an outage, not a
 * product defect: the verdict becomes `unknown` with `goal_judge failed: judge 超时…`.
 * Override with PI_EVAL_JUDGE_TIMEOUT_MS.
 */
export const DEFAULT_JUDGE_TIMEOUT_MS = 90_000;

function resolveJudgeTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) return override;
  const env = Number(process.env.PI_EVAL_JUDGE_TIMEOUT_MS);
  return Number.isFinite(env) && env > 0 ? env : DEFAULT_JUDGE_TIMEOUT_MS;
}

async function completeBeforeDeadline(
  runtime: ModelRuntime,
  model: Model<Api>,
  request: { systemPrompt: string; messages: Array<{ role: "user"; content: string; timestamp: number }> },
  deadline?: number,
): Promise<AssistantMessage> {
  if (!deadline) return runtime.complete(model, request);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("judge timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runtime.complete(model, request),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("judge timeout")), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One judge verdict, with retries for malformed JSON and empty gateway responses.
 * Failures come back as a value: a judge outage must not look like a product defect.
 */
async function invokeJudge(
  runtime: ModelRuntime,
  model: Model<Api>,
  payload: string,
  limits: { deadline?: number; timeoutMs?: number } = {},
): Promise<JudgeCallOk | JudgeCallFail> {
  const usages: AssistantMessage[] = [];
  let lastError = "";
  // Some gateways answer HTTP 200 but pi-ai surfaces that as `stopReason: error` with empty
  // content (overload / transient). Treat empty text as retryable just like a malformed verdict:
  // neither is a product defect, and both recovered on the next attempt in practice.
  for (const hint of [null, RETRY_HINT, RETRY_HINT]) {
    try {
      const messages: Array<{ role: "user"; content: string; timestamp: number }> = [
        { role: "user", content: payload, timestamp: Date.now() },
      ];
      if (hint) messages.push({ role: "user", content: hint, timestamp: Date.now() });
      const message = await completeBeforeDeadline(
        runtime,
        model,
        { systemPrompt: SYSTEM_PROMPT, messages },
        limits.deadline,
      );
      usages.push(message);
      const raw = textOfMessage(message);
      if (!raw.trim()) {
        const stop = (message as { stopReason?: string }).stopReason ?? "unknown";
        throw new Error(`judge gateway returned no content (stop=${stop}); retrying transient overload`);
      }
      const parsed = JudgeOutputSchema.safeParse(extractJson(raw));
      if (!parsed.success) {
        throw new Error(
          `judge returned an invalid verdict: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
        );
      }
      return {
        ok: true,
        verdict: { achieved: parsed.data.achieved, reasons: parsed.data.reasons, evidence: parsed.data.evidence },
        raw,
        usages,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      // The budget is spent: retrying the next hint would only wait again on a stuck gateway.
      if (lastError === "judge timeout") {
        lastError = `judge 超时：${Math.round((limits.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS) / 1000)}s 内未返回判定（疑似网关阻塞）`;
        break;
      }
    }
  }
  return { ok: false, error: lastError, usages };
}

/**
 * Which model judges this run.
 *
 * 1. `scenario.goal_judge.model` naming a registered model wins (same gateway, different model).
 * 2. Otherwise a judge model registered from `model.yaml` (`judge.model_id`) is used — this is
 *    how a different model family gets in.
 * 3. Otherwise the agent model judges itself, flagged as `same_family` so calibration can count
 *    self-review instead of pretending the verdict is independent.
 */
export function resolveJudgeModel(input: {
  runtime: ModelRuntime;
  agentModel: Model<Api>;
  judgeModel?: Model<Api>;
  requested?: string;
  modelId?: string;
}): { model: Model<Api>; modelId: string; fallback: boolean } {
  const requested = input.requested;
  if (requested && requested !== "same_as_agent") {
    const found = input.runtime.getModel(input.agentModel.provider, requested);
    if (found) return { model: found, modelId: found.id, fallback: false };
    if (input.judgeModel) return { model: input.judgeModel, modelId: input.judgeModel.id, fallback: true };
    return { model: input.agentModel, modelId: input.agentModel.id, fallback: true };
  }
  if (input.judgeModel) return { model: input.judgeModel, modelId: input.judgeModel.id, fallback: false };
  return { model: input.agentModel, modelId: input.modelId ?? input.agentModel.id, fallback: false };
}

/**
 * Model-based functional oracle: reads the goal and the end state, not the agent's claim.
 * Failures are returned as a verdict with `error`, never thrown — a judge outage must not look
 * like a product defect.
 */
export async function judgeScenario(input: {
  runtime: ModelRuntime;
  agentModel: Model<Api>;
  /** A judge model registered from config, used when the scenario does not name one. */
  judgeModel?: Model<Api>;
  modelId?: string;
  judge: JudgeInput;
  scenario: Pick<Scenario, "goal_judge">;
  /**
   * `double` judges the same end state twice from differently ordered payloads. A disagreement
   * is recorded as `agreement: "disagree"` and turns the run verdict undecided; it never
   * silently picks one of the two answers.
   */
  consistency?: "single" | "double";
  /** PII redaction applied to the payload before it leaves the process (and to its saved copy). */
  redact?: (text: string) => string;
  /** Total time budget for the verdict (retries included); defaults to 90s / PI_EVAL_JUDGE_TIMEOUT_MS. */
  timeoutMs?: number;
}): Promise<JudgeResult> {
  const timeoutMs = resolveJudgeTimeoutMs(input.timeoutMs);
  const limits = { deadline: Date.now() + timeoutMs, timeoutMs };
  const resolved = resolveJudgeModel({
    runtime: input.runtime,
    agentModel: input.agentModel,
    judgeModel: input.judgeModel,
    requested: input.scenario.goal_judge.model,
    modelId: input.modelId,
  });
  const base: Omit<JudgeResult, "achieved"> = {
    reasons: [],
    evidence: [],
    model_id: resolved.modelId,
    prompt_version: JUDGE_PROMPT_VERSION,
    same_family: resolved.modelId === input.agentModel.id,
    model_fallback: resolved.fallback,
  };

  const first = await invokeJudge(
    input.runtime,
    resolved.model,
    renderPayload(input.judge, { redact: input.redact }),
    limits,
  );
  if (!first.ok) {
    return {
      ...base,
      achieved: false,
      error: first.error,
      usage: first.usages.length ? sumUsages(first.usages) : null,
    };
  }
  const firstVerdict = {
    ...base,
    ...first.verdict,
    raw: first.raw.slice(0, 4000),
  };

  if (input.consistency !== "double") {
    return { ...firstVerdict, agreement: "single", usage: sumUsages(first.usages) };
  }

  const second = await invokeJudge(
    input.runtime,
    resolved.model,
    renderPayload(input.judge, { reversed: true, framing: true, redact: input.redact }),
    limits,
  );
  const usages = [...first.usages, ...second.usages];
  if (!second.ok) {
    // The consistency claim could not be checked. Report one verdict, not a false agreement.
    return { ...firstVerdict, agreement: "single", second_error: second.error, usage: sumUsages(usages) };
  }
  return {
    ...firstVerdict,
    agreement: second.verdict.achieved === first.verdict.achieved ? "agree" : "disagree",
    second: { achieved: second.verdict.achieved, reasons: second.verdict.reasons },
    usage: sumUsages(usages),
  };
}
