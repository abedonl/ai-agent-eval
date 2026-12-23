import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { loadAppConfig, ROOT } from "../config/load.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { ScenarioSchema, type Scenario } from "../persona/schema.ts";

const SYSTEM_PROMPT = `你是软件功能测试用例设计器，被测对象可能是桌面软件或 Web 应用。
根据给定的应用信息和测试目标，产出 3-5 条可执行的功能用例。要求：
- 一条用例只验证一个业务功能点，goal 用中文写清楚「做什么操作 + 期望的业务结果」；
- 覆盖正常路径与至少一个边界/异常路径（如非法输入、重复提交、危险操作）；
- 不依赖任何私有测试接口，只描述用户在界面上能做的操作；
- 每条用例使用模型判定作为 oracle：oracle: goal_judge，goal_judge.enabled: true；
- platform 必须与应用类型一致（桌面填 desktop，网页填 web）；
- 输出一个 YAML 列表，不要代码块，不要解释。每条用例字段：
  id, app, feature, platform, mode: explore, persona_refs, seed, goal,
  action_mode: physical, oracle: goal_judge,
  goal_judge: {enabled: true, prompt_version: 1, model: same_as_agent},
  tags
`;

const DEFAULT_PERSONA = "p-lowtech-lowpatience-search";

function extractText(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/** Tolerates fenced blocks, multiple YAML docs, a bare list, or a {scenarios: [...]} wrapper. */
function parseCandidates(text: string): unknown[] {
  const bodies: string[] = [];
  const fence = /```(?:ya?ml)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text))) bodies.push(match[1]!);
  if (!bodies.length) bodies.push(text);
  const out: unknown[] = [];
  for (const body of bodies) {
    for (const doc of YAML.parseAllDocuments(body)) {
      const value = doc.toJS();
      if (!value) continue;
      if (Array.isArray(value)) out.push(...value);
      else if (typeof value === "object" && Array.isArray((value as { scenarios?: unknown[] }).scenarios)) {
        out.push(...(value as { scenarios: unknown[] }).scenarios);
      } else if (typeof value === "object" && "id" in (value as Record<string, unknown>)) {
        out.push(value);
      }
    }
  }
  return out;
}

export interface GenCasesOptions {
  appId: string;
  goal: string;
  count?: number;
  outDir?: string;
}

export interface GenCasesResult {
  app: string;
  files: string[];
  scenarios: string[];
  errors: string[];
}

/**
 * Model-generated functional cases are drafts: they land in eval/scenarios/generated/ and are
 * only used once a human has reviewed the goal and moved the file up one level.
 */
export async function generateCases(options: GenCasesOptions): Promise<GenCasesResult> {
  const app = await loadAppConfig(options.appId);
  const { config } = await loadModelFacts();
  const { runtime, model } = await createModelRuntime(config);
  const count = options.count ?? 4;
  const platform = app.kind === "web" ? "web" : "desktop";
  const user = [
    `应用：${app.id}`,
    `类型：${platform}`,
    ...(app.window_title ? [`窗口标题：${app.window_title}`] : []),
    ...(app.url ? [`站点地址：${app.url}`] : []),
    `功能域：${app.feature}`,
    `测试目标：${options.goal}`,
    `请产出 ${count} 条用例。每条用例的 id 以 "gen-${app.id}-" 开头，app 固定为 "${app.id}"，platform 固定为 "${platform}"，`,
    `persona_refs 固定为 ["${DEFAULT_PERSONA}"]，seed 固定为 20261125。`,
  ].join("\n");

  const message = await runtime.complete(model, {
    systemPrompt: SYSTEM_PROMPT,
    messages: [{ role: "user", content: user, timestamp: Date.now() }],
  });
  const text = extractText(message as { content: Array<{ type: string; text?: string }> });
  const candidates = parseCandidates(text);

  const base = {
    app: app.id,
    platform: (app.kind === "web" ? "web" : "desktop") as "web" | "desktop",
    mode: "explore" as const,
    persona_refs: [DEFAULT_PERSONA],
    seed: 20261125,
    action_mode: "physical" as const,
    oracle: "goal_judge" as const,
    goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
    tags: ["generated", "draft"],
  };

  const scenarios: Scenario[] = [];
  const errors: string[] = [];
  const used = new Set<string>();
  candidates.forEach((candidate, index) => {
    const raw = { ...base, ...(candidate as Record<string, unknown>), app: app.id };
    const parsed = ScenarioSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`#${index + 1}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
      return;
    }
    const scenario = parsed.data;
    if (!scenario.id.startsWith(`gen-${app.id}-`)) scenario.id = `gen-${app.id}-${scenario.id}`;
    while (used.has(scenario.id)) scenario.id = `${scenario.id}-${used.size}`;
    used.add(scenario.id);
    scenarios.push(scenario);
  });

  const outDir = options.outDir ?? path.join(ROOT, "eval", "scenarios", "generated");
  await mkdir(outDir, { recursive: true });
  const files: string[] = [];
  for (const scenario of scenarios) {
    const file = path.join(outDir, `${scenario.id}.yaml`);
    const header = [
      `# DRAFT — generated for goal: ${options.goal}`,
      "# Review the goal and the oracle before running; move to eval/scenarios/ to promote it.",
      "",
    ].join("\n");
    await writeFile(file, header + YAML.stringify({ version: 1, scenarios: [scenario] }), "utf8");
    files.push(file);
  }

  return { app: app.id, files, scenarios: scenarios.map((scenario) => scenario.id), errors };
}
