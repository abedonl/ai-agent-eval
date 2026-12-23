# Eval Console — AI agent 评测台

让一个 GUI agent（Web / Windows 桌面 / CUA）去完成真实业务任务，然后判定它**到底做没做成**，并把失败归因到产品、工具还是环境。

它不是通用回归测试框架：执行由模型驱动，同一场景跑两次路径可能不同。所以它的核心机制是「重复批次 + 波动归类 + 硬断言优先 + 假成功识别」，而不是确定性重放。如果你的目标是毫秒级、可精确重放的 UI 回归，用 Playwright。

当前规模：186 个 TypeScript 源文件（约 3.7 万行）、45 个 CLI 子命令、11 页本地控制台、78 条在用场景（另有 240 条 legacy 生成场景）、91 个测试文件 1087 条用例。

## 能力地图

| 环节 | 机制 |
|---|---|
| 执行 | 桌面 UIA（`computer_*`）与 Web Playwright（`web_*`）双执行层，共用同一套 harness / trace / 判定 / 行为树；3 个画像、拟人节奏（human / fast）、步数 / 时长 / 成本上限 |
| 判定 | `hard` / `goal_judge` / `both` 三种 oracle；11 类硬断言（元素文本、Web 文本、HTTP 状态 / JSON / 增量、控制台错误、后端 signal 等）；产品判定 / agent 声明 / harness 状态三路结论；假成功识别；登录门禁、工具故障、安全拦截记为不可判。门禁只认真实信号（扫码/密码/短信登录、验证码、WAF 风控页），常驻营销文案（「登录后你可以…」）不算 |
| 校准 | judge 校准集 38 条（33 条可计分）：κ = 0.814、PABAK = 0.818、一致率 90.9%；支持双跑一致性检查与离线重判 |
| 波动 | 默认 3 次重复批次 → `stable_pass` / `stable_fail` / `flaky` / `inconclusive`；跨批次 flake 汇总与人工隔离 |
| 实验 | A/B 产品变体：ABBA 配对调度、精确 McNemar 检验、10000 次分层 bootstrap、伤害 / 充足性护栏、决策短路（signal / no_signal / inconclusive） |
| 自主发现 | 从 URL / 窗口扫描界面（Web 上限 24 个）→ 模型规划任务（每界面默认 4 条、全局上限 48）→ 全量测试 → 覆盖树；失败可回退父界面补充分支（默认 2 次）。同站跨子域导航（`book.douban.com`、`list.jd.com`）纳入、登录子域与站外跳转剔除、风控拦截页不计为界面；弹窗/扫码/iframe 登录会被识别并提示规划器避开需登录任务 |
| 缺陷闭环 | `stable_id = sha256(app\|feature\|角色\|现象类型)`；行为树、分诊台账、复验、回归场景生成 |
| CI 门禁 | canary（注入已知坏构建，必须被检出）→ smoke → JUnit → gate；pipeline 串起四段，退出码即结论 |
| 专项 | 可访问性（axe-core + 键盘遍历）、视觉回归、性能预算、故障注入、差分比对、API 契约覆盖、状态与导航覆盖、需求矩阵、套件超期、画像 × 场景矩阵、pacing 消融、需求池（`note_feedback`） |
| 后台 | 11 页本地控制台（`127.0.0.1:4700`）：总览、测试对象、运行记录、稳定性、判定质量、实验结论、自主发现、场景库、发现确认、需求池、设置；最多 2 并发，按资源键（desktop / port / app / origin）互斥排队 |
| 分析层 | `RunStore` 抽象 + 本机 worker 池并行解析；租约队列（TTL / 心跳 / 接管 / fencing token），HTTP 与 Redis（Lua 原子脚本）两种传输 |

## 5 分钟跑起来

前置：Node ≥ 24（`engines` 声明；22.x 实测可跑 CLI 与测试，以 24 为准）、一个有额度的网关。

```bash
npm install

# 1. 配网关：地址 + 密钥（模型与接口格式在 eval/config/model.yaml）
cp .env.example .env
#   编辑 .env：
#     PI_EVAL_BASE_URL=https://your-gateway.example.com   # 根地址，不要带 /v1
#     OPENAI_API_KEY=sk-...

# 2. 先确认网关通不通（失败会直接说改哪一项，不会重试到挂死）
npm run eval -- doctor

# 3. 桌面目标先做环境探测（几十秒，不调模型）
#    这一步会检查窗口可读、physical 输入能否真正落到控件；不做就直接 run 可能在超时后才失败
npm run eval -- probe --app demo-desktop --skip-e2e

# 4. 打开后台
npm run admin            # http://127.0.0.1:4700

# 5. 跑第一条：后台「测试对象」→ 选对象 → 「场景测试」
#    或命令行（--repeat 1 表示单次，默认 3 次批次）
npm run eval -- run --scenario desktop-order-create --repeat 1
```

跑完在后台「运行记录」看终态、判定、轨迹与截图；「判定质量」看 judge 是否可信。

> **脚本里要 JSON 时**：`npm run` 会把横幅写进 stdout，`| jq` 会报 `Unexpected token '>'`。用 `npx tsx src/cli.ts <command>` 或 `npm run --silent eval -- <command>`。下面示例是给人看的，直接用 `npm run eval --` 没问题。

退出码：`0` 成功 · `1` 结果未达成或 CI 告警（如 `suites` 必需套件超期）· `2` 用法错误 · `3` 环境未就绪（如网关不通）· `4` 生成文件冲突 · `5` 套件写入失败。

## 常用命令

CLI 共 45 个子命令，分七组；不带参数或 `help` 打印完整清单。

| 分组 | 命令 |
|---|---|
| 先做这个 | `doctor` · `admin` · `run` |
| 日常评测 | `run` · `fulltest` · `gen-cases` · `scenario-from-finding` · `verify` · `finding fix` |
| 场景与资产 | `discover` · `discover report` · `tree` · `suites` · `reqs` · `metrics` · `state-coverage` · `feedback` · `baseline` · `prune` |
| 判定与稳定性 | `triage` · `flaky` · `judge-calibrate` · `rejudge` · `api` · `visual` · `a11y` · `differential` |
| 实验 | `experiment run` · `ablation` · `matrix` · `model` · `model compare` |
| CI 与门禁 | `pipeline` · `gate` · `canary` · `smoke` · `regress` · `junit` · `preflight` · `repro` |
| 诊断与维护 | `probe` · `probe-ui` · `session-check` · `auth` · `safety` · `services` · `analyze` · `dist-analyze` |

最常打交道的几条：

```bash
npm run eval -- run --scenario desktop-order-create --repeat 1   # 单次运行；不带 --repeat 默认 3 次批次
npm run eval -- fulltest --app rag-web                           # 扫描 + 规划 + 逐场景执行 + 覆盖树
npm run eval -- discover --url http://127.0.0.1:8501 --run       # 自主发现并生成场景计划
npm run eval -- judge-calibrate                                  # 用人工标注集校准 judge，得 κ
npm run eval -- flaky --days 14                                  # 波动率、慢用例、隔离名单
npm run eval -- pipeline                                         # canary → smoke → junit → gate
npm run eval -- tree --app demo-desktop --out eval/trees/x.html  # 行为树（覆盖 / 未覆盖 / 失败）
```

## 目录一览

```
src/
  run/           执行主流程（explore / steps / verdict 三路判定 / attribution / fixtures）
  web/           浏览器执行层（Playwright、登录态、popup、web_* 工具）
  runtime/       模型会话、computer-use 适配、输入清洗
  persona/       画像、场景 schema、oracle 解析
  motor/         拟人节奏（pacing）
  oracle/        硬断言（11 类 expect）与 LLM judge
  judge/         校准（混淆矩阵 / Cohen's κ / PABAK / 双跑一致性）
  experiment/    A/B：ABBA 调度、配对分类、McNemar、bootstrap、护栏、决策
  ablation/      工具层（pacing）消融
  matrix/        画像 × 场景矩阵
  discover/      界面扫描、任务规划、全量测试流水线、覆盖树
  tree/          行为树与实时流程图、功能覆盖树
  findings/      缺陷生命周期、stable_id
  regress/       基线与回归比对
  verify/        缺陷复验
  flake/         波动池、隔离名单与人工覆盖
  metrics/       度量汇总（达成率 / 判定通过率 / 趋势 / 画像度量）
  feedback/      note_feedback 工具与需求池聚合
  targets/       被测对象注册表与按对象聚合
  scenarios/     场景校验、自定义场景落盘
  ci/            canary、smoke、JUnit、pipeline、gate
  baseline/      视觉基线
  visual/        视觉回归（截图、diff、门禁）
  a11y/          可访问性（axe-core + 键盘遍历）
  perf/          性能预算采集与判定
  faults/        故障注入路由
  differential/  两次运行的差分比对
  statecoverage/ 界面状态与导航图覆盖
  api/           后端契约用例与覆盖
  reqs/          需求覆盖矩阵
  suites/        套件计划与超期检测
  safety/        危险动作规则、提示注入检测、成本上限、脱敏
  queue/         租约队列（HTTP broker / Redis + Lua）
  worker/        分析 worker 池与租约 worker
  store/         RunStore 读取抽象
  trace/         TraceRecorder 事件落盘
  report/        运行 / 对象报告与 CSV / Markdown
  admin/         本地控制台（HTTP 服务、聚合读模型、任务调度、静态页）
  cli/           命令清单（usage.ts）
  config/        配置加载与 schema（apps / model / safety / suites / quarantine / requirements）
  cases/         用例草稿生成（gen-cases）
  probe/         桌面环境探测（窗口可读、输入回读、前台绑定）
  util/          通用工具（hash / 时间 / 文本等）
eval/
  scenarios/     场景 YAML：根目录 17 条 + custom 2 条 + generated 59 条 + generated/legacy 240 条
  config/        apps / model / safety / suites / quarantine / requirements / deny-rules / features
  personas/      3 个画像
  experiments/   A/B 实验配置与运行
  judge-golden/  人工标注校准集（38 条）
  canary/        canary 目录与报告
  gate-smoke/    发布冒烟清单与报告
  runs/          每次运行的证据（run.json / trace / 截图）
  reports/       校准、流水线、阶段报告
  *.md           口径文档（见下）
```

## 已知边界

诚实版，避免误用：

- **两个通过率分母不同**：`达成率 = 达成 / 全部运行`（环境/工具问题计入分母），`判定通过率 = 通过 / (通过 + 失败)`（排除不可判）。命令行 `metrics --md` 与后台「总览」共用同一去重运行集合，两个数都带分母，别混用；判定质量页的「记录了 judge 结果」又是第三件事，纯硬断言场景不会调 judge。
- **判定可信度有数，但样本有限**：judge 校准（`judge-calibrate`，提示词 `judge-4`、判定模型 `gpt-6.2-astra`、单跑）在 38 条人工标注用例中可计分 33 条：κ = 0.814、PABAK = 0.818、一致率 90.9%（查准 100%、查全 80%），达到 κ ≥ 0.75 门槛；其余 5 条标为「证据不足」未计入。查全 80% 意味着 3 条人标达成被 judge 判成未达成（偏严），且 33 条样本规模有限，结论只适用于该提示词与模型组合。纯硬断言场景不受影响。
- **区分度未验证**：A/B 只跑过 `pilot-order-debounce`（2 变体 × 2 画像 × 10 replicate = 40 run / 20 pair），结论 `no_signal`（点估计 0.10、95% CI [0, 0.25] 跨 0、McNemar p = 1.0）；两个不同 agent 的对比从未跑过。
- **场景偏简单**：78 条在用场景（另有 240 条 legacy 生成场景）大多落在「正常路径能完成」这一档，缺边界与失败路径题，容易天花板效应。
- **隔离不影响执行**：隔离名单目前只作用于报告与页面，`run` 阶段不会跳过。
- **不是通用测试平台**：没有性能压测、移动端、多用户/权限、容器化部署、Jira 同步。
- **分布式只到本机多进程**：worker 池与租约队列是本地演练，桌面执行层仍单机串行。
- **慢**：一次模型往返 10–20 秒是常态，一个 12 步场景 3 分钟起。请据此设 `--max-minutes`。

## 文档

| 文件 | 内容 |
|---|---|
| `eval/HANDOFF.md` | 架构、阶段状态、决策与坑（最全） |
| `eval/admin.md` | 后台每页的数据来源与口径 |
| `eval/pipeline.md` | 门禁、canary、指纹绑定、退出码 |
| `eval/visual.md` | 视觉回归与基线 |
| `eval/a11y.md` | 可访问性检查口径 |
| `eval/flaky.md` | 波动归类与隔离名单 |
| `eval/invariants.md` | 不变量与安全红线 |
| `eval/testing-gaps.md` | 明确的缺口清单与优先级 |
| `eval/reports/douban-mature-site-eval.md` | 豆瓣（大众成熟站点）实测记录、记录评估与优化前后对比 |

## 开发

```bash
npm test           # vitest，91 个文件 / 1087 条用例
npm run typecheck  # tsc --noEmit
```
