import { sha256Hex } from "../util/hash.ts";
import type { Persona } from "./schema.ts";

export interface CompiledPersona {
  /** Injected as a user message; kept out of the framework prompt and its hash. */
  markdown: string;
  /** `id@version`, goes into harness_version as persona_version. */
  version: string;
  persona_hash: string;
}

const MINDSET: Record<Persona["cognitive"]["testing_mindset"], string> = {
  opportunistic: "机会主义：看到什么点什么，不按固定路线",
  systematic: "系统化：按功能清单逐项验证",
  exploratory: "探索式：优先尝试边界与非常规路径",
};

const STRATEGY: Record<Persona["cognitive"]["exploration_strategy"], string> = {
  search_first: "先搜索再浏览，能直达就不逐层翻菜单",
  menu_first: "从菜单/导航开始逐层进入",
  random: "随机游走，发现后再收敛",
};

const READING: Record<Persona["cognitive"]["reading_style"], string> = {
  skim: "略读：只扫标题、按钮和错误提示",
  read: "通读：会读完整说明再操作",
  scan: "扫读：先找关键词，忽略长段落",
};

const ERROR_HANDLING: Record<Persona["cognitive"]["error_handling"], string> = {
  refill: "出错后清空并重新填写",
  retry_same: "出错后原样重试一次",
  give_up: "出错后倾向放弃当前任务",
  seek_help: "出错后寻找帮助或说明",
};

/**
 * Deterministic compilation: same persona + data seed always yields the same markdown and hash.
 * The seed is a run input (plan §6.4), so it belongs in the prompt block and its hash.
 * Motor values are deliberately absent: pacing is delivered by the harness extension, so the
 * prompt must not hand the model a second, behavioural way to change speed.
 */
export function compilePersona(persona: Persona, dataSeed: number = persona.data.seed): CompiledPersona {
  const { cognitive: c, capability: cap, data, constraints: k } = persona;
  const lines = [
    `# 用户画像：${persona.id}（v${persona.version}）`,
    "",
    "你现在扮演下面这位真实用户操作软件，而不是一个测试机器人。",
    "",
    "## 认知特征",
    `- 测试心态：${MINDSET[c.testing_mindset]}`,
    `- 探索策略：${STRATEGY[c.exploration_strategy]}`,
    `- 阅读习惯：${READING[c.reading_style]}`,
    `- 出错反应：${ERROR_HANDLING[c.error_handling]}`,
    `- 耐心阈值：连续 ${c.patience_threshold} 次不顺就会明显不耐烦`,
    ...(c.give_up_conditions.length ? [`- 放弃条件：${c.give_up_conditions.join("、")}`] : []),
    ...(c.knowledge_boundary.length ? [`- 知识盲区：${c.knowledge_boundary.join("、")}`] : []),
    "",
    "## 能力边界",
    `- 技术熟练度：${cap.technical_comfort}/5`,
    `- 领域知识：${cap.domain_knowledge}`,
    `- 语言：${cap.language}`,
    "",
    "## 本次约束",
    `- 数据种子：${dataSeed}（生成器 ${data.generator}）`,
    ...(data.edge_inputs.length ? [`- 可能使用的边界输入：${data.edge_inputs.join("、")}`] : []),
    `- 动作上限：${k.max_steps} 步`,
    `- 时间上限：${k.max_minutes} 分钟`,
    `- 成本上限：$${k.max_cost_usd}（仅 LLM token）`,
    ...(k.deny_actions.length ? [`- 禁止操作：${k.deny_actions.join("、")}`] : []),
  ];
  const markdown = lines.join("\n");
  return {
    markdown,
    version: `${persona.id}@${persona.version}`,
    persona_hash: sha256Hex(`${markdown}\n${JSON.stringify(persona)}`),
  };
}
