import { z } from "zod";
import { ExpectSchema, LocatorSchema } from "../config/schema.ts";
import { ScenarioInputError } from "./messages.ts";

/**
 * Fixed-step scenarios. A scenario with a non-empty `steps` list is driven by the harness in
 * order instead of by the model: every action, its locator and its expected result are known
 * before the run starts. Scenarios without `steps` keep the exploratory path unchanged.
 *
 * The five actions are deliberately small. Anything needing judgement (hover, drag, uploads,
 * multi-tab flows) stays on the exploratory path rather than growing a second automation DSL.
 */
export const StepSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("goto"), url: z.string().min(1) }),
  z.object({ action: z.literal("click"), by: LocatorSchema }),
  z.object({ action: z.literal("fill"), by: LocatorSchema, value: z.string().min(1) }),
  z.object({ action: z.literal("waitFor"), ms: z.number().int().min(0).max(60000) }),
  z.object({ action: z.literal("assert"), expect: ExpectSchema }),
]);
export type Step = z.infer<typeof StepSchema>;

const FIELD_LABEL: Record<string, string> = {
  action: "动作",
  url: "地址",
  by: "定位",
  automationId: "automationId",
  role: "role",
  name: "name",
  text: "text",
  value: "输入内容",
  ms: "等待毫秒",
  expect: "断言",
  matches: "匹配正则",
  state: "状态",
  method: "请求方法",
  status: "状态码",
  json_path: "JSON 路径",
  key: "信号名",
};

const fieldName = (path: Array<PropertyKey>): string =>
  path.filter((part): part is string => typeof part === "string").map((part) => FIELD_LABEL[part] ?? part).join(" · ");

function readable(message: string): string {
  const text = message.replace(/^Invalid input:\s*/i, "");
  if (text === "Required" || text.startsWith("String must contain at least 1 character")) return "不能为空";
  if (/received undefined$/.test(text)) return "不能为空";
  if (text === "invalid regular expression" || text === "不是合法的正则表达式") return "不是合法的正则表达式";
  if (text.startsWith("locator needs at least one")) return "至少要填 automationId / role / name / text 之一";
  if (text.startsWith("http_json needs at least one")) return "断言至少要填一项比较条件";
  if (text.startsWith("signal needs at least one")) return "断言至少要填一项比较条件";
  if (text === "Invalid input") return "类型或字段不完整";
  const type = /expected (\w+), received (\w+)/.exec(text);
  if (type) return `应为 ${type[1]}，收到的是 ${type[2]}`;
  if (text.includes("received")) return "字段类型不正确";
  return message;
}

const MAX_STEPS = 100;

/** Validate console input into schema-shaped steps, naming the row a reader has to fix. */
export function parseSteps(input: unknown): Step[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new ScenarioInputError("固定步骤必须是一个列表");
  if (input.length > MAX_STEPS) throw new ScenarioInputError(`一条场景最多 ${MAX_STEPS} 步`);
  return input.map((raw, index) => {
    const parsed = StepSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? fieldName(issue.path) : "";
      const reason = issue ? readable(issue.message) : "格式不正确";
      throw new ScenarioInputError(`第 ${index + 1} 步${where ? `（${where}）` : ""}：${reason}`);
    }
    return parsed.data;
  });
}

/** Normalise a stored (possibly hand-written) `steps` block for the editor: never throws. */
export function readSteps(raw: unknown): Step[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => StepSchema.safeParse(item).success) as Step[];
}

function locatorText(by: z.infer<typeof LocatorSchema>): string {
  return [
    by.automationId ? `automationId=${by.automationId}` : "",
    by.role ? `role=${by.role}` : "",
    by.name ? `name=${by.name}` : "",
    by.text ? `text~=${by.text}` : "",
  ].filter(Boolean).join(" ") || "未指定元素";
}

/** One line of intent for the trace and the run detail, in the reader's language. */
export function stepLabel(step: Step): string {
  if (step.action === "goto") return `访问 ${step.url}`;
  if (step.action === "click") return `点击 ${locatorText(step.by)}`;
  if (step.action === "fill") return `在 ${locatorText(step.by)} 输入「${step.value}」`;
  if (step.action === "waitFor") return `等待 ${step.ms} 毫秒`;
  return `断言 ${step.expect.type}`;
}
