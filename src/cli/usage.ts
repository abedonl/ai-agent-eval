/**
 * The one screen a first-time user gets.
 *
 * The CLI has 45 subcommands and, before this file, exactly zero of them were discoverable:
 * running `cli.ts` with no argument silently started a probe, and `help` answered
 * "Unknown command". A tool whose entry point is invisible is not finished, no matter how
 * good the machinery behind it is.
 *
 * Keep this list honest: every line here must be a command that actually exists in `main()`.
 * Unknown-argument handling points back to this screen instead of dying with one vague line.
 */

export interface CommandLine {
  usage: string;
  summary: string;
}

export interface CommandGroup {
  title: string;
  note?: string;
  items: CommandLine[];
}

export const COMMAND_GROUPS: CommandGroup[] = [
  {
    title: "先做这个",
    note: "第一次拿到仓库时按顺序跑这三条",
    items: [
      { usage: "doctor", summary: "检查网关连通性、密钥、接口格式；不通就直说哪一项配错" },
      { usage: "admin [--port <n>]", summary: "打开后台控制台（默认 4700 端口）" },
      { usage: "run --scenario <id>", summary: "跑一个场景；--repeat 1 单次，默认 3 次批次" },
    ],
  },
  {
    title: "日常评测",
    items: [
      { usage: "run --scenario <id> [--app <id>] [--persona <id>] [--repeat 1] [--max-steps <n>] [--max-minutes <n>] [--headed]", summary: "单场景执行（web / 桌面）" },
      { usage: "fulltest --app <id>", summary: "对一个测试对象做全量扫描 + 执行" },
      { usage: "gen-cases --app <id> --goal \"<功能目标>\" [--n 4]", summary: "由目标生成场景草案" },
      { usage: "scenario-from-finding --findings <file> --stable-id <id|F-id>", summary: "把缺陷固化成回归场景并进套件" },
      { usage: "verify --finding <id> [--n 3]", summary: "复验某条缺陷是否还在" },
      { usage: "finding fix --findings <file> (--stable-id <id>|--finding <F-id>)", summary: "把某条缺陷标记为已修复（列表看 triage）" },
    ],
  },
  {
    title: "场景与资产",
    items: [
      { usage: "discover --url <地址> [--id <名称>] [--run]", summary: "自主发现界面并生成场景计划（--id 自定义对象名）" },
      { usage: "discover report", summary: "发现结果的覆盖率报告" },
      { usage: "tree --app <id>", summary: "行为树（覆盖 / 未覆盖 / 失败）" },
      { usage: "suites", summary: "套件计划：哪些该跑、哪些从没跑过" },
      { usage: "reqs", summary: "需求覆盖矩阵" },
      { usage: "metrics [--trend <天>] [--md]", summary: "度量汇总：通过率 / 抖动 / 成本" },
      { usage: "metrics --dir <批目录> [--out <file>]", summary: "某批运行的人设距离 / 覆盖度量" },
      { usage: "state-coverage --app <id> [--md]", summary: "界面状态与导航路径覆盖" },
      { usage: "feedback", summary: "需求池" },
      { usage: "baseline <list|save> [--run-dir <dir>]", summary: "视觉基线" },
      { usage: "prune [--apply] [--runs <天>] [--traces <天>] [--media <天>] [--all]", summary: "清理过期运行 / 轨迹 / 媒体（默认只列要删的）" },
    ],
  },
  {
    title: "判定与稳定性",
    items: [
      { usage: "triage [--set <key> ...] [--export csv|md]", summary: "缺陷台账：owner / 优先级 / 根因 / 终结态" },
      { usage: "flaky [--days 14] [--strict]", summary: "波动率、慢用例、隔离名单" },
      { usage: "flaky --release <scenario> --reason \"...\"", summary: "人工解除隔离（再翻一次会被证伪）" },
      { usage: "judge-calibrate [--dry-run] [--limit <n>]", summary: "用人工标注集校准 judge，得 κ" },
      { usage: "rejudge --run <run.json|目录> [--write]", summary: "对单条已保存的终态重判，不必重跑场景" },
      { usage: "api --app <id>", summary: "后端契约覆盖：列出用例与缺口（只统计，不执行）" },
      { usage: "visual --app <id>", summary: "视觉回归对比" },
      { usage: "a11y --app <id>", summary: "可访问性检查" },
      { usage: "differential --run-dir <dir>", summary: "差分比对" },
    ],
  },
  {
    title: "实验",
    items: [
      { usage: "experiment run --experiment <name> [--seed <n>]", summary: "A/B 产品变体实验（配对 + 护栏；实验在 eval/experiments/<name>/）" },
      { usage: "ablation [--scenario <id>] [--arms a,b] [--n <n>]", summary: "工具层消融，只做归因" },
      { usage: "matrix --app <id> --scenario <id>", summary: "画像 × 场景矩阵" },
      { usage: "model", summary: "模型档案列表" },
      { usage: "model compare [--baseline <id>]", summary: "按模型横向比较运行结果" },
    ],
  },
  {
    title: "CI 与门禁",
    note: "每一步都可以单独跑，CI 只是把它们串起来",
    items: [
      { usage: "pipeline [--run-dir <dir>]", summary: "完整流水线：canary → smoke → 回归 → 门禁" },
      { usage: "gate [--run-dir <dir>] [--fingerprint <id>]", summary: "只跑发布门禁" },
      { usage: "canary", summary: "金丝雀：注入已知缺陷，看套件还抓不抓得住" },
      { usage: "smoke", summary: "冒烟：健康构建还能不能过核心流程" },
      { usage: "regress --run-dir <dir>", summary: "与历史基线的回归比对" },
      { usage: "junit [--run-dir <dir> | --dirs <a,b>]", summary: "输出 JUnit XML" },
      { usage: "preflight", summary: "会话预检（浏览器 / 登录态 / 环境）" },
      { usage: "repro --run-dir <dir>", summary: "复现某次运行" },
    ],
  },
  {
    title: "诊断与维护",
    items: [
      { usage: "probe --app <id>", summary: "环境探测：包、模型、桌面、E2E" },
      { usage: "probe-ui", summary: "界面可读性探测" },
      { usage: "session-check", summary: "检查登录态是否还有效" },
      { usage: "auth --app <id>", summary: "人工登录一次，复用登录态" },
      { usage: "safety", summary: "危险动作规则与成本上限" },
      { usage: "services", summary: "服务清单" },
      { usage: "analyze [--workers <n>]", summary: "批量分析历史运行" },
      { usage: "dist-analyze [--workers <n>]", summary: "分布式机制演练（租约竞争）" },
    ],
  },
];

const COLUMN = 54;

function renderLine(item: CommandLine): string {
  const text = `  ${item.usage}`;
  if (text.length >= COLUMN) return `${text}\n${" ".repeat(COLUMN)}${item.summary}`;
  return `${text}${" ".repeat(COLUMN - text.length)}${item.summary}`;
}

export function usageText(): string {
  const lines: string[] = [
    "Eval Console — AI agent 评测台",
    "",
    "用法：npx tsx src/cli.ts <command> [options]          要管道/jq 时用这条",
    "      npm run --silent eval -- <command> [options]   等价；--silent 去掉 npm 横幅",
    "      npm run eval -- <command> [options]            只给人看；横幅会写进 stdout，| jq 会失败",
    "",
    "先确认网关：npm run eval -- doctor（不通会直接说改哪一项；不会重试到挂死）",
  ];
  for (const group of COMMAND_GROUPS) {
    lines.push("", `── ${group.title} ──`);
    if (group.note) lines.push(`   ${group.note}`);
    for (const item of group.items) lines.push(renderLine(item));
  }
  lines.push(
    "",
    "常用参数（各命令通用）：",
    "  --app <id>              指定测试对象（省略时按场景或默认对象）",
    "  --model-profile <name>  固定模型档案（默认读 model.yaml 的 active）",
    "  --headed                显示浏览器窗口，便于观察或人工接管登录",
    "  --skip-preflight        跳过开跑前的网关预检（CI 里已有独立探活时用）",
    "",
    "退出码：0 成功 · 1 结果未达成或 CI 告警（如 suites 必需套件超期）· 2 用法错误 · 3 环境未就绪 · 4 生成文件冲突 · 5 套件写入失败",
    "",
    "更多：eval/HANDOFF.md（架构与阶段）、eval/admin.md（后台）、eval/pipeline.md（门禁）",
  );
  return lines.join("\n");
}

export function printUsage(stream: "out" | "err" = "out"): void {
  const text = usageText();
  if (stream === "err") process.stderr.write(`${text}\n`);
  else process.stdout.write(`${text}\n`);
}

/** Called for `help`, `--help`, `-h` and a mistyped command: same screen, honest exit code. */
export function printUnknownCommand(command: string): void {
  process.stderr.write(`未知命令：${command}\n\n`);
  printUsage("err");
}
