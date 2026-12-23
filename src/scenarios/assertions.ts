import { ExpectSchema, type Expect } from "../config/schema.ts";
import { ScenarioInputError } from "./messages.ts";

/**
 * Console-side assertion editing. The form posts plain objects (strings from inputs), so this
 * module is the single place that turns them into the same `Expect[]` a hand-written YAML file
 * carries — one schema, no second definition of what an assertion is.
 */

/** Field names are English in the schema; the console speaks Chinese. */
const FIELD_LABEL: Record<string, string> = {
  type: "类型",
  by: "定位",
  automationId: "automationId",
  role: "role",
  name: "name",
  text: "text",
  matches: "匹配正则",
  state: "状态",
  value_matches: "值匹配",
  method: "请求方法",
  url: "地址",
  status: "状态码",
  json_path: "JSON 路径",
  eq: "等于",
  gte: "不小于",
  lte: "不大于",
  length_eq: "长度等于",
  exists: "存在",
  ignore: "忽略",
  key: "信号名",
};

const fieldName = (path: Array<PropertyKey>): string =>
  path.filter((part): part is string => typeof part === "string").map((part) => FIELD_LABEL[part] ?? part).join(" · ");

/** Zod's messages are accurate but English; translate the handful that users can actually hit. */
function readable(message: string): string {
  const text = message.replace(/^Invalid input:\s*/i, "");
  if (text === "Required" || text.startsWith("String must contain at least 1 character")) return "不能为空";
  if (/received undefined$/.test(text)) return "不能为空";
  if (text === "invalid regular expression") return "不是合法的正则表达式";
  if (text.startsWith("http_json needs at least one of")) {
    return "至少要填「等于 / 不小于 / 不大于 / 长度等于 / 存在」其中一项";
  }
  if (text.startsWith("signal needs at least one of")) return "至少要填「等于 / 不小于 / 不大于」其中一项";
  if (text.startsWith("locator needs at least one of")) {
    return "至少要填 automationId / role / name / text 之一";
  }
  if (text === "Invalid input") return "类型或字段不完整";
  const type = /expected (\w+), received (\w+)/.exec(text);
  if (type) return `应为 ${type[1]}，收到的是 ${type[2]}`;
  if (text.includes("received")) return "字段类型不正确";
  return message;
}

const MAX_ASSERTS = 50;

/**
 * Validate console input into schema-shaped asserts. Item-by-item so the error names the row
 * ("第 3 条断言") the reader has to fix, instead of a path into a 40-item array.
 */
export function parseExpects(input: unknown): Expect[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new ScenarioInputError("断言必须是一个列表");
  if (input.length > MAX_ASSERTS) throw new ScenarioInputError(`一条场景最多 ${MAX_ASSERTS} 条断言`);
  return input.map((raw, index) => {
    const parsed = ExpectSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? fieldName(issue.path) : "";
      const reason = issue ? readable(issue.message) : "格式不正确";
      throw new ScenarioInputError(`第 ${index + 1} 条断言${where ? `（${where}）` : ""}：${reason}`);
    }
    return parsed.data;
  });
}

/** Normalise a stored (possibly hand-written) `expect` block for the editor: never throws. */
export function readExpects(raw: unknown): Expect[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => ExpectSchema.safeParse(item).success) as Expect[];
}

/**
 * A scenario whose oracle is `hard`/`both` cannot end up with zero assertions — the run would
 * have nothing to decide by. Fail here rather than at spawn time.
 */
export function assertOracleHasExpects(oracle: string | undefined, expects: Expect[]): void {
  if ((oracle === "hard" || oracle === "both") && expects.length === 0) {
    throw new ScenarioInputError("判定方式为「硬断言」，至少要留一条断言；也可以把判定方式改成「模型判定」");
  }
}

export const ORACLES = ["goal_judge", "hard", "both"] as const;
