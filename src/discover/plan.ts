import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { ROOT } from "../config/load.ts";
import { createModelRuntime, loadModelFacts } from "../runtime/model.ts";
import { ScenarioSchema, type Scenario } from "../persona/schema.ts";
import { isDestructive, slugify } from "./nav.ts";
import type { CapabilityTask, DiscoveryReport, Surface } from "./types.ts";

/**
 * Turns a structural scan into runnable capability tasks. The model phrases goals from what the
 * surface actually exposes; the scenario envelope (app, platform, oracle, persona, seed) is fixed
 * here so a bad completion cannot invent targets. Every discovered surface gets at least one task,
 * even when the model skips it — coverage must not depend on the model remembering.
 */

const TASK_KINDS = ["happy_path", "validation", "search", "empty_state", "crud", "navigation", "state_transition"] as const;

const TaskSchema = z.object({
  surface_id: z.string().min(1),
  kind: z.enum(TASK_KINDS),
  goal: z.string().min(8),
  expect_hint: z.string().default(""),
});
export const DEFAULT_TASKS_PER_SURFACE = 4;
export const MAX_TASKS_PER_SURFACE = 8;
export const MAX_TASKS = 48;

const SYSTEM_PROMPT = `你是黑盒功能测试规划器。输入是一个应用被自动扫描出的界面清单：每个界面有 id、标题、导航路径、表单字段、按钮、表格列和可见文本。你不需要知道它是什么产品，只根据界面实际暴露的东西规划测试。

为每个界面规划 2-4 条任务，尽量覆盖不同能力类型：
- happy_path：用合理数据完成该界面的主流程，期望出现明确的业务结果（新记录、答案、成功提示）；
- validation：必填项留空或填非法格式后提交，期望出现校验提示且不产生脏数据；
- search：界面有搜索/筛选条件时，用关键词检索并期望结果范围变化；
- empty_state：仅当界面确实存在"结果为空"的表现形式时（例如列表有明确的空数据占位、结果计数）才规划，且期望写成「结果列表为空或显示无结果占位」；如果界面看不出空态长什么样，就不要规划 empty_state，改规划 search 或 navigation；
- crud：界面能新增/修改/删除时，完成一次并确认列表或详情同步变化；
- navigation：只有展示内容时，确认关键信息与入口可达。

硬性要求：
- surface_id 必须来自输入，不得编造；
- goal 写清「在哪个界面、操作哪个真实存在的控件、期望看到什么可观察结果」，不要写「验证功能正常」；
- 不得假设界面没有的字段或按钮；桌面应用用控件名称，网页用界面上的文案；
- 目标里出现的控件名必须来自该界面的「按钮」或「表单字段」列表；正文里出现的词不一定是可点的控件，不要引用；
- 每个界面至少 1 条；控件丰富的界面给 3-4 条，让覆盖树有足够多的兄弟分支；
- 若输入给出「登录状态」为扫码登录 / 弹窗登录 / 未登录：不要规划需要账号才能完成的操作（收藏、关注、投币、点赞、评论、私信、下单、个人中心等）；这类界面只验证入口可达或出现登录提示；
- 校验类任务期望写「出现校验提示且页面不崩溃」；成熟前端的常规交互（空输入被热词/默认值填充、搜索建议展开、提交后跳转搜索结果页）不是缺陷，不要写成「应停留在原处」；
- 搜索类任务必须给出真实、具体的关键词（书名、电影名、歌手名等），不要用 q、test、abc 这类占位字符；期望写清「加载完成后出现结果条目，或出现明确的无结果/空态提示」；
- 导航冒烟类任务（kind=navigation）的期望写成「跳转到目标页面或出现对应变化且没有报错」，不要求等待异步结果加载完成；功能类任务（happy_path）才要求看到结果条目或明确提示；
- 只输出 JSON：{"tasks":[{"surface_id":"...","kind":"happy_path","goal":"...","expect_hint":"判定时看什么"}]}`;

function extractText(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("\n");
}

/**
 * Model completions for 20+ surfaces are long and occasionally come back with a truncated
 * or malformed tail. Parsing the whole array made one bad comma throw away every valid task,
 * so normalizeTasks then filled all surfaces with generic fallbacks. Recover task objects
 * one by one instead: a broken last entry only loses that entry.
 */
export function parsePlanTasks(text: string): CapabilityTask[] {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced?.[1] ?? text;
  const out: CapabilityTask[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(/\{[^{}]*\}/g)) {
    let raw: unknown;
    try {
      raw = JSON.parse(match[0]) as unknown;
    } catch {
      // A truncated final object can swallow the array's closing brace; skip it.
      continue;
    }
    const parsed = TaskSchema.safeParse(raw);
    if (!parsed.success) continue;
    const task = parsed.data;
    const key = `${task.surface_id}|${task.kind}|${task.goal}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...task, surface_label: "" });
  }
  return out;
}

function renderSurfaces(surfaces: Surface[]): string {
  return surfaces
    .map((surface) => {
      const lines = [
        `### [${surface.id}] ${surface.label}`,
        `路径：${surface.path.length ? surface.path.join(" > ") : "入口"}`,
        `标题：${surface.title || "（无）"}`,
        `表单字段：${surface.fields.map((field) => `${field.label || "(未命名)"}${field.required ? "*" : ""}`).join("、") || "（无）"}`,
        `按钮：${surface.buttons.slice(0, 12).join("、") || "（无）"}`,
        `表格列：${surface.columns.map((columns) => columns.join("/")).join("；") || "（无）"}`,
        `可见文本：${surface.text.slice(0, 600)}`,
      ];
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * Extracts quoted tokens that the goal treats as CONTROLS ("点击「换一换」"、"「订阅」按钮").
 * Quoted values after 输入/填写 are test data, not controls, and are never validated —
 * "输入「zzzz不存在的关键词」" must stay legal for empty-state tasks.
 */
function controlTokens(goal: string): string[] {
  const tokens: string[] = [];
  const quoted = /(?:「([^」]+)」|“([^”]+)”|"([^"]+)")/g;
  for (const match of goal.matchAll(quoted)) {
    const token = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!token) continue;
    const before = goal.slice(Math.max(0, match.index! - 8), match.index!);
    const after = goal.slice(match.index! + match[0].length, match.index! + match[0].length + 8);
    const isControl =
      /(点击|打开|选择|勾选|切换|进入|点按|按下|触摸)/.test(before) ||
      /(按钮|链接|入口|图标|标签|选项|菜单|控件|开关)/.test(after);
    if (isControl) tokens.push(token);
  }
  return tokens;
}

/**
 * The planner occasionally borrows controls from a sibling surface ("在番剧页点击「换一换」"
 * when only the homepage has it). Such tasks can never succeed and read as product defects,
 * so they are dropped before execution; fallbackTask re-covers the surface if nothing else
 * remains. Matched loosely (either side contains the other) against labels and page text.
 */
export function hallucinatedControls(goal: string, surface: Surface): string[] {
  const labels = [...surface.fields.map((field) => field.label), ...surface.buttons, ...surface.columns.flat()]
    .filter((label): label is string => Boolean(label));
  const haystack = [surface.label, surface.title, surface.text, ...labels].join("\n").toLowerCase();
  const bad: string[] = [];
  for (const token of controlTokens(goal)) {
    const needle = token.toLowerCase();
    if (haystack.includes(needle)) continue;
    if (labels.some((label) => label.toLowerCase().includes(needle) || needle.includes(label.toLowerCase()))) continue;
    bad.push(token);
  }
  return bad;
}

/**
 * A quoted control is only actionable when the page exposes it as an interactive control.
 * A word that merely appears in the body text ("登录" in a tooltip, "订阅" in a headline) is
 * usually not clickable, and planning a click on it produces a task that can never run.
 */
export function unclickableControls(goal: string, surface: Surface): string[] {
  const interactive = [
    ...surface.fields.map((field) => field.label),
    ...surface.buttons,
    ...surface.columns.flat(),
  ]
    .filter((label): label is string => Boolean(label))
    .map((label) => label.toLowerCase());
  if (interactive.length === 0) return [];
  const bad: string[] = [];
  for (const token of controlTokens(goal)) {
    const needle = token.toLowerCase();
    if (interactive.some((label) => label.includes(needle) || needle.includes(label))) continue;
    bad.push(token);
  }
  return bad;
}

/**
 * Whether the surface shows evidence of an empty-result state. A site whose search always
 * fuzzy-matches (B站 returns "视频 99+" for nonsense keywords) has no empty state at all, so an
 * empty_state task there can never pass. Only plan one when the surface exposes a list with a
 * countable or placeholder-able result set.
 */
export function supportsEmptyState(surface: Surface): boolean {
  const text = `${surface.title} ${surface.text}`;
  const hasCountableList = surface.columns.length > 0 || /\d+\s*条|共\s*\d+|条结果|无结果|暂无|没有数据|空空如也|没有找到/.test(text);
  return hasCountableList;
}

/**
 * An empty_state goal that promises a specific empty-state wording cannot be verified when the
 * surface never shows one. Rewriting it to the observable part ("结果列表为空或显示无结果占位")
 * keeps the capability under test and lets the judge decide on what the page actually shows.
 */
export function emptyStateGoalIsAchievable(goal: string, surface: Surface): boolean {
  if (supportsEmptyState(surface)) return true;
  // The goal only claims emptiness; without a known empty state the task is a guaranteed failure.
  return !/空态|无结果|没有找到|为空|没有数据|暂无/.test(goal);
}

/** Coverage floor: one concrete task per surface the model left out. */
export function fallbackTask(surface: Surface): CapabilityTask {
  // Search boxes are navigation, not data-entry fields; their placeholder must not be filled
  // as if it were a business input paired with the nearest button.
  const namedFields = surface.fields
    .map((field) => field.label)
    .filter((label) => label && !/搜索框|输入框|关键词|search/i.test(label));
  const primaryButton = surface.buttons.find(
    (label) => label && !/(取消|关闭|返回|cancel|close|back)/i.test(label) && !isDestructive(label),
  );
  const base = {
    surface_id: surface.id,
    surface_label: surface.label,
    surface_url: surface.url,
    expect_hint: "界面上出现与该操作对应的结果或明确提示",
  };
  if (namedFields.length > 0 && primaryButton) {
    return {
      ...base,
      kind: "happy_path",
      goal: `在「${surface.label}」填写 ${namedFields.slice(0, 2).join("、")}，点击「${primaryButton}」，确认界面出现对应的业务结果。`,
    };
  }
  if (primaryButton) {
    return {
      ...base,
      kind: "navigation",
      goal: `在「${surface.label}」点击「${primaryButton}」，确认页面跳转或出现对应变化且没有报错（导航冒烟不要求等待异步结果加载完成）。`,
    };
  }
  return {
    ...base,
    kind: "navigation",
    goal: `打开「${surface.label}」，确认标题、主要信息或列表正常显示。`,
  };
}

/**
 * Coverage floor for a surface whose only planned tasks were dropped as unachievable. Without
 * it the interface would disappear from the tree entirely, which hides a real coverage gap.
 */
export function fallbackTaskFor(surface: Surface): CapabilityTask {
  const base = fallbackTask(surface);
  // The fallback must itself be executable: clicking a control the page does not expose is
  // exactly the failure mode this floor exists to avoid.
  if (unclickableControls(base.goal, surface).length) {
    return {
      ...base,
      kind: "navigation",
      goal: `打开「${surface.label}」，确认标题、主要信息或列表正常显示。`,
    };
  }
  return base;
}

export interface BreadthOptions {
  /** Max sibling branches planned for one surface (1-8). */
  perSurface?: number;
  /** Total task cap across the whole pass. */
  maxTasks?: number;
  /** Deterministic tasks derived from the state graph; kept before model suggestions so key flows win the cap. */
  extraTasks?: CapabilityTask[];
}

function breadthOf(options?: BreadthOptions): { perSurface: number; maxTasks: number } {
  const perSurface = Number.isFinite(options?.perSurface)
    ? Math.min(MAX_TASKS_PER_SURFACE, Math.max(1, Math.floor(options!.perSurface!)))
    : DEFAULT_TASKS_PER_SURFACE;
  const maxTasks = Number.isFinite(options?.maxTasks)
    ? Math.min(MAX_TASKS, Math.max(1, Math.floor(options!.maxTasks!)))
    : MAX_TASKS;
  return { perSurface, maxTasks };
}

/** Keeps tasks tied to real surfaces and bounded, then fills coverage gaps. */
export function normalizeTasks(surfaces: Surface[], tasks: CapabilityTask[], options?: BreadthOptions): CapabilityTask[] {
  const { perSurface: limit, maxTasks } = breadthOf(options);
  const byId = new Map(surfaces.map((surface) => [surface.id, surface]));
  const kept: CapabilityTask[] = [];
  const perSurface = new Map<string, number>();
  const seenKeys = new Set<string>();
  const candidates = [...(options?.extraTasks ?? []), ...tasks];
  for (const task of candidates) {
    const key = `${task.surface_id}|${task.kind}|${task.goal.trim()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const surface = byId.get(task.surface_id);
    if (!surface) continue;
    // Autonomous passes run on apps whose data nobody owns: destructive goals are not executed
    // unless a human writes them into a scenario with an explicit guard.
    if (isDestructive(task.goal)) continue;
    // Drop goals that reference controls this surface never exposed (planner borrowed them
    // from a sibling surface): they can never execute and would read as product defects.
    const phantom = hallucinatedControls(task.goal, surface);
    if (phantom.length) {
      console.error(`[planner] 丢弃幻影任务（「${surface.label}」没有 ${phantom.map((token) => `「${token}」`).join("")}）：${task.goal.slice(0, 60)}`);
      continue;
    }
    // A quoted control that the page only mentions in text is not clickable: the agent would
    // hunt for it, fail to click, and the run would be reported as a product defect.
    const unclickable = unclickableControls(task.goal, surface);
    if (unclickable.length) {
      console.error(`[planner] 丢弃不可点任务（「${surface.label}」的 ${unclickable.map((token) => `「${token}」`).join("")}）不是可交互控件）：${task.goal.slice(0, 60)}`);
      continue;
    }
    // An empty_state goal on a surface with no empty-state representation can never pass.
    if (task.kind === "empty_state" && !emptyStateGoalIsAchievable(task.goal, surface)) {
      console.error(`[planner] 丢弃空态任务（「${surface.label}」没有可验证的空态表现）：${task.goal.slice(0, 60)}`);
      continue;
    }
    const count = perSurface.get(task.surface_id) ?? 0;
    if (count >= limit) continue;
    perSurface.set(task.surface_id, count + 1);
    kept.push({ ...task, surface_label: surface.label, surface_url: surface.url });
  }
  for (const surface of surfaces) {
    if (!perSurface.has(surface.id)) kept.push(fallbackTaskFor(surface));
  }
  return kept.slice(0, maxTasks);
}

export async function planTasks(report: DiscoveryReport, goal?: string, options?: BreadthOptions): Promise<CapabilityTask[]> {
  if (!report.surfaces.length) return [];
  const { config } = await loadModelFacts();
  const { runtime, model } = await createModelRuntime(config);
  const prompt = [
    `应用：${report.app}（${report.platform === "web" ? "Web 网站" : "Windows 桌面程序"}）`,
    `共 ${report.surfaces.length} 个界面。`,
    `登录状态：${report.auth?.detail ?? "未知"}`,
    ...(goal ? ["", `本次全量测试目标：${goal}`, "围绕该目标分配任务，但仍要保证每个界面至少 1 条。"] : []),
    "",
    renderSurfaces(report.surfaces),
  ].join("\n");
  try {
    let text = "";
    let tasks: CapabilityTask[] = [];
    // Gateways occasionally answer with an empty body (200 but 0 characters). One retry keeps a
    // transient blank from collapsing the whole pass into structural fallbacks.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const message = await runtime.complete(model, {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      });
      text = extractText(message as { content: Array<{ type: string; text?: string }> });
      tasks = parsePlanTasks(text);
      if (new Set(tasks.map((task) => task.surface_id)).size > 0) break;
      console.error(`[planner] 模型返回 ${text.length} 字符但没有可解析任务${attempt === 0 ? "，重试一次" : "，全部使用结构兜底"}`);
    }
    const covered = new Set(tasks.map((task) => task.surface_id)).size;
    if (covered === 0) {
      return normalizeTasks(report.surfaces, [], options);
    }
    if (covered < report.surfaces.length * 0.5) {
      console.error(`[planner] 模型只覆盖 ${covered}/${report.surfaces.length} 个界面，其余用结构兜底`);
    }
    return normalizeTasks(report.surfaces, tasks, options);
  } catch (error) {
    // A planner outage must not collapse the pass: structural fallbacks still exercise every surface.
    console.error(`[planner] 规划失败，全部使用结构兜底：${error instanceof Error ? error.message : String(error)}`);
    return normalizeTasks(report.surfaces, [], options);
  }
}

export function buildScenarios(input: {
  appId: string;
  platform: "web" | "desktop";
  tasks: CapabilityTask[];
  actionMode?: "physical" | "semantic";
  persona?: string;
  seed?: number;
}): Scenario[] {
  const persona = input.persona ?? "p-lowtech-lowpatience-search";
  const seed = input.seed ?? 20261125;
  const used = new Set<string>();
  const out: Scenario[] = [];
  input.tasks.forEach((task) => {
    const base = `discover-${input.appId}-${slugify(task.surface_id, "surface")}-${slugify(task.kind, "task")}`;
    let id = base;
    let suffix = 0;
    while (used.has(id)) {
      suffix += 1;
      id = `${base}-${suffix}`;
    }
    used.add(id);
    // The planner writes an explicit acceptance hint ("what to look at"). Carrying it into the
    // goal is what lets the judge decide on the intended evidence instead of guessing from the
    // goal text alone.
    const goal = task.expect_hint.trim()
      ? `${task.goal.trim()} 判定要点：${task.expect_hint.trim()}`
      : task.goal.trim();
    const raw = {
      id,
      app: input.appId,
      feature: `${input.appId}.discover`,
      platform: input.platform,
      mode: "explore" as const,
      persona_refs: [persona],
      seed,
      goal,
      ...(input.platform === "web" && task.surface_url ? { start_url: task.surface_url } : {}),
      action_mode: input.actionMode ?? "physical",
      oracle: "goal_judge" as const,
      goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent" },
      tags: ["discover", task.kind, task.surface_id],
    };
    const parsed = ScenarioSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`任务「${task.surface_label}」无法转成场景：${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    }
    out.push(parsed.data);
  });
  return out;
}

export async function writeScenarios(scenarios: Scenario[], outDir?: string): Promise<string[]> {
  const dir = outDir ?? path.join(ROOT, "eval", "scenarios", "generated");
  await mkdir(dir, { recursive: true });
  if (!scenarios.length) return [];
  const first = scenarios[0];
  if (!first) return [];
  const app = first.app;
  // One plan file per app, fully overwritten on each pass: a re-scan replaces the batch
  // instead of appending one file per scenario, which is what let a single app accumulate
  // 200+ strays. Stable route-anchored surface ids mean the rewrite targets the same names.
  const file = path.join(dir, `discover-${app}-plan.yaml`);
  await writeFile(file, YAML.stringify({ version: 1, scenarios }), "utf8");
  return [file];
}
