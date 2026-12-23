import YAML from "yaml";
import { ScenarioSchema, type Scenario } from "../persona/schema.ts";
import { ScenarioInputError } from "./messages.ts";

/**
 * User-created scenarios in the console. They are generic (`app: *`) on purpose:
 * a scenario describes what to test, the test target is chosen when it is run.
 */

export { ScenarioInputError } from "./messages.ts";

export interface NewScenarioInput {
  goal?: unknown;
  name?: unknown;
  kind?: unknown;
  platform?: unknown;
  /** `"*"` stays generic; any other value binds the scenario to that test target. */
  app?: unknown;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

function appId(value: unknown): string {
  if (value === undefined || value === null || value === "") return "*";
  if (typeof value !== "string") throw new ScenarioInputError("绑定对象格式不正确");
  const trimmed = value.trim();
  if (trimmed === "*") return "*";
  if (!APP_ID_RE.test(trimmed)) throw new ScenarioInputError("绑定对象 id 只能是小写字母、数字、- 和 _");
  return trimmed;
}

function idFromName(name: string, now: Date): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  if (slug.length >= 2) return slug;
  return `case-${now.getTime().toString(36)}`;
}

/** Validate console input and return a scenario that passes the same schema as yaml files. */
export function buildCustomScenario(input: NewScenarioInput, now = new Date()): Scenario {
  const goal = text(input.goal);
  if (goal.length < 8 || goal.length > 4000) {
    throw new ScenarioInputError("测试目标描述至少 8 个字、最多 4000 个字");
  }
  const name = text(input.name);
  if (name.length > 64) throw new ScenarioInputError("场景名称最多 64 个字");
  const kind = input.kind === undefined ? "case" : input.kind;
  if (kind !== "case" && kind !== "full") throw new ScenarioInputError("场景类型只能是 case 或 full");
  const platform = input.platform === undefined ? "web" : input.platform;
  if (platform !== "web" && platform !== "desktop") throw new ScenarioInputError("平台只能是 web 或 desktop");
  const app = appId(input.app);

  const raw = {
    id: idFromName(name, now),
    app,
    feature: `custom.${kind}`,
    platform,
    mode: kind === "full" ? "full" : "explore",
    persona_refs: ["p-lowtech-lowpatience-search"],
    seed: Number(now.toISOString().slice(0, 10).replace(/-/g, "")),
    goal,
    action_mode: "physical",
    oracle: "goal_judge",
    goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
    tags: ["custom", kind, app === "*" ? "generic" : "bound"],
  };
  const parsed = ScenarioSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ScenarioInputError(parsed.error.issues.map((issue) => issue.message).join("; "));
  }
  return parsed.data;
}

export function scenarioYaml(scenario: Scenario): string {
  return `${YAML.stringify({ version: 1, scenarios: [scenario] })}\n`;
}
