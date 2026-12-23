# 测试管理后台（Eval Console）

本地管理界面：把 harness 已经写下的运行、实验、自主发现、场景和行为树汇总到一个后台，并支持从界面发起一次运行。

```bash
npm run admin                # 默认 http://127.0.0.1:4700
npm run admin -- --port 4800
```

服务只监听 `127.0.0.1`；数据直接读 `eval/` 下的文件，不写数据库，不做第二份存储。

## 页面

| 页面 | 内容 | 数据来源 |
|---|---|---|
| 总览 | 运行总数/达成率/judge 通过率、结果分布、来源批次、最近运行、需关注列表 | 递归扫描 `eval/**/run.json` |
| 运行记录 | 筛选行下方一条**终态分布条**（通过 / 假成功 / 未达成 / 环境阻塞 / 错误，计数取当前筛选结果）＋图例；按来源、终态、**归因（产品缺陷 / 工具侧 / 环境 / 证据不足）**、**时间范围（24h/7d/30d/90d）**、关键词筛选；每行终态下方标出归因，悬停看判定理由；右侧抽屉展示固定步骤结果、API 契约检查、视觉回归结果、断言、judge 证据、工具耗时分解、执行轨迹、产物文件；可重跑、复现、保存基线、回归对比 | `run.json` + `trace.jsonl` + `eval/baselines/` |
| 稳定性 | 跨批次 flake 率、按天趋势（含每天耗时 p50/p95）、耗时与判定交叉、耗时分布（min/p50/p95/max/波动比）、最不稳定场景、flaky 批次明细与隔离名单；可直接指派 owner | 全部 `run.json` 的 `batch_id` / `repeat_total` / `product_verdict` / `duration_ms` |
| 判定质量 | 校准（κ / PABAK / 查准查全特异度 / 混淆矩阵 / 结论与门槛 / 警告）＋运行侧（已判定数、同模型自我复核占比、两次判定一致数、按 judge 模型的运行分布）＋校准集（已标注 / 待标注 / 证据不足，附补齐建议） | `eval/reports/judge-calibration.json`、`eval/judge-golden/*.yaml`、每个 `run.json` 的 `judge` 块 |
| 实验结论 | 两段：**产品变体实验**（A/B 臂、决策、护栏、分层 McNemar、bootstrap）与 **harness 消融**（pacing 臂、达成率、主指标、verdict）；消融不显示护栏 | `eval/experiments/**/summary.json`、`eval/ab/**/summary.json` |
| 自主发现 | 每个目标的界面数、任务数、通过数、覆盖率；详情含**功能覆盖树**（逐节点进度/快照/重测）、**状态 / 路径覆盖**（状态/转移/路径分母、同路由变体、缺口）、覆盖矩阵、任务执行、未纳入入口、行为树入口 | `eval/discover/*/{coverage.json,pages.json,state-graph.json}` + `runs/**/run.json` |
| 场景库 | 所有场景（含自动生成），可新建；自定义场景点「编辑」可改目标、判定方式、断言与固定步骤（内置场景只读）；带步骤的场景按序由 harness 执行、不交给模型自由探索；场景不绑定项目，运行时选测试对象；内置 `full-suite` 全量测试 | `eval/scenarios/**/*.yaml`（含 `custom/`、`generated/`） |
| 行为树 | 每个被测服务一张卡（runs / 场景 / 通过率 / 红节点 / 是否过期），一键生成或重建，下方内置 iframe 预览；「发现确认」表可重跑确认红节点、标记修复/重新打开；历史单次树单列 | `eval/trees/service-<app>.html` + `eval/**/findings.json` + `eval/**/run.json` |
| 需求池 | agent 在运行中记下的体验摩擦与缺失功能：按严重度/频次排序，可按类型、应用、状态、关键词筛选，卡片直达证据运行，并可直接标记「采纳 / 已解决 / 不处理」 | 各 `run.json` 的 `feedback` 字段 + `eval/feedback/status.json` |
| 测试对象 | 每个被测网站/桌面程序一张卡，一个自适应网格（1600/1280/1024 宽分别是 4/3/2 列）：按最近使用排序、同应用聚在一起，类型与所属站点写在卡片副行，卡间等高；卡上两个主按钮「全量测试」「场景测试」，链接「测试报告」「对比实验」，编辑与删除在右上角；点进详情页即可看**本次行为实时流程图**（编号方框、正交折线箭头、黄框异常、判定菱形；含工具动作、agent 备注、工具错误与判定三拆），可切换最近运行；右上角下拉让所有页面按对象筛选；可直接新增、编辑、删除目标 | `eval/config/apps.yaml` + `apps.adhoc.yaml` + 全部 `run.json` / `trace.jsonl` |
| 设置 | 三块：**网关**（地址 / 接口格式 / 密钥 / 超时 / 重试，密钥只显示掩码）、**模型档案**（列表带来源「手写 / 控制台 / 手写·已覆盖」、模型 id 与解析后的快照、采样参数、judge 型号与是否自我复核；可新增、调整、设为生效、删除）、**成本与时限**（`max_cost_usd` / `max_tokens` / 超限动作）；保存后写明落到哪个文件 | `.env` + `eval/config/model.yaml`（只读基座）+ `eval/config/model.adhoc.yaml` + `eval/config/safety.yaml` |

## 总览口径

三拆归因（`product_verdict` / `harness_status`）在总览上必须能对上账，否则同一页会自相矛盾：

- 达成率 = **达成 / 全部运行**，分母包含环境阻塞的运行，所以它是「这台机器把一次运行跑成并达成目标的比例」，不是产品通过率；
- 五张指标卡是一条连体指标条（`stat-strip`），脚注只留一行：`K 达成 · M 未通过` 与「另有 N 次环境/工具问题未计入」，且 `K + M + N = 运行总数`；
- **没有「需要关注」列表**：它最多只显示 6 条 `product_verdict=fail` 的运行，和上方「最近运行」表重复。失败入口在指标条与「运行记录」页（可按归因筛选）；
- `harness_blocked` 是 `product_verdict=unknown` 的运行数（超时/预算/网址漂移/被墙），它们既不算达成也不算失败，稳定性页的「有效通过率」用的是同一原则；
- 「今日」按**本机日历日**统计，按天趋势的分桶同理：列表里的时间是本地时间，用 UTC 日切会让 00:00–08:00 的运行显示为今天却算到昨天。

### 终态（state）

列表、筛选、CSV、报告里的「终态」不是 `run.json` 的 `outcome` 字段，而是由三拆结果派生的 `state`（`src/run/state.ts`）：

| state | 含义 | 判定条件 |
|---|---|---|
| `achieved` | 通过 | `product_verdict=pass` |
| `false_success` | 假成功 | 判定失败，但 agent 自述成功（`agent_claim=success`） |
| `not_achieved` | 未达成 | 判定失败，agent 没有谎报 |
| `blocked` | 环境阻塞 | `harness_status=abandoned`（超时/预算），产品判定为 `unknown` |
| `error` | 错误 | `harness_status=error`（工具/环境中断、评审不可用） |
| `unknown` | 无法判定 | harness 完成但 oracle 没给出判定 |

`outcome` 是历史投影：产品失败且 agent 未谎报时写成 `abandoned`，字面意思是「agent 主动停手」，与同一次运行的「产品判定失败」冲突。所以页面、CSV 与报告统一读 `state`；`outcome` 只保留在老 `run.json` 与批次报告里。旧链接里的 `?outcome=` 仍被接受（`abandoned` 映射到 `blocked`）。

## 测试对象

「测试对象」= `apps.yaml` / `apps.adhoc.yaml` 里注册的一个网站或桌面程序，id 与 `run.json` 的 `app` 一致。所有数据都按它归类：

- **后台**：右上角「全部测试对象」下拉会给每个 `/api` 请求注入 `?app=<id>`，总览、运行记录、稳定性、需求池、实验结论、场景库、行为树一次性切换口径；「测试对象」页每个对象一张卡，点进去看该对象专属的运行与资产。总览另有「按测试对象」分组卡，点击直接切换全局筛选。
- **筛选与链接**：对象筛选和运行记录的筛选（来源 / 终态 / 时间范围 / 关键词）、每页条数 `limit` 与表头排序 `sort`（如 `sort=token:desc`）都会写进地址栏，也会记在 localStorage；刷新、复制链接、发给同事都能复现同一个视图，形如 `#/runs?app=demo-desktop&outcome=fail&range=7d&limit=100&sort=time:desc`。时间范围取当前时刻往前推，收藏的链接不会过期成固定日期。
- **报表**：`eval/flaky.md` 与 `eval/feedback/pool.md` 都有「按测试对象」分节；`flaky.json` 的 `by_app` 与后台对象页同源（直接按 `run.app` / `batch.app` 聚合，不经过会被 canary 坏构建复用的场景分组）。`pool.json` 仍是全局产物，后台按对象实时重算，不另存一份。
- **口径差异**：对象卡上的「场景」是场景库里归属该对象的场景数；`flaky.md` 里的「场景数」是统计窗口内实际跑过的不同场景数，二者不必相等。实验/需求同理按各自产物统计。
- **落盘**：新 run 写到 `eval/runs/<app>/<run_id>`，重复批次是 `eval/runs/<app>/<batch>/r1..rN`；**历史 run 仍在 `eval/runs/` 根目录，不搬迁**——run id、`flaky.json` 的 `run_ids`、行为树证据与报告路径都引用了旧目录。扫描是递归的（`maxDepth 12`），新旧布局同时可读。
- **运行标识**：`RunSummary.id` 是相对 `eval/` 的目录路径（唯一），深链与 `/api/runs/:id` 都用它；`short_id` 只用于界面显示。目录名会重复（A/B 臂、`r1..rN`），按目录名定位会打开同名的另一条运行；旧短链在唯一时仍兼容，重名时返回 404。
- **引入新目标**：后台「测试对象 → + 新增测试对象」填表即可（网站填 URL，桌面填 exe 路径 + 窗口标题），保存后写 `apps.adhoc.yaml` 并默认生成一条 `goal_judge` 冒烟场景，可直接在场景库运行。等价命令行：`npm run eval -- discover --url <地址> --run`（桌面用 `--exe <路径> --window <标题>`），两者写同一个文件。手工配置仍走 `eval/config/apps.yaml`，见 `eval/HANDOFF.md` §3。
- **编辑目标**：对象卡与详情页都有「编辑」，修改写回 `apps.adhoc.yaml`。手工配置（`apps.yaml`）不会被改写；同 id 的编辑项作为覆盖项生效，运行时 `loadAppsConfig` 也优先取覆盖项。密码留空 = 保留原值，冒烟场景随入口地址同步更新；`app_env/api_env/ui_labels/expect`、fixture 与节奏参数不属于表单，原样保留。
- **删除目标**（`DELETE /api/targets/:id`）：控制台新增的对象直接从 `apps.adhoc.yaml` 移除；手工维护的 `apps.yaml` 对象写一条 `hidden: true` 墓碑覆盖项，原文件不动，`listTargets` / `loadAppsConfig` 都跳过隐藏项（想恢复就删掉那条覆盖项，或用编辑表单保存一次）。自动生成的 `<id>-smoke` 场景一并删除，**历史运行不删**，会落进「未注册 app」提示里，仍可查看。
- **清单排序**：按「最近活跃」倒序——`added_at`（控制台新增时间）与 `last_run_at` 取较新者；分组头按组内最新成员排序，组内也按该顺序。只有一个成员的分组不再显示组头，直接平铺，避免一堆单卡分组把新对象压到页面下方。
- **未注册 app**：历史运行里出现过、但配置里没有的 app 会在页面和 `/api/targets` 的 `unregistered` 里提示；数据仍可查看，补一条配置即可归类。
- **口径边界**：实验/消融的历史 `summary.json` 没有 `app` 字段时，从 `config.variants.*.app` 回退推断；实在推断不出的实验在「全部」下可见、在单对象筛选下不显示，不会硬塞给某个对象。

## 全量测试与场景测试

**场景不区分项目**：场景文件里的 `app` 可以是 `*`（通用），测试对象在运行时选择。后台把 `app` 作为参数传给 CLI，同一条场景可以打到任意对象上；`POST /api/jobs` 对通用场景和全量场景强制要求 `app`，否则 400。

**全量测试**就是场景库里的 `full-suite`（`mode: full`，`app: *`），点对象卡上的「全量测试」会直接启动它。执行链路复用自主发现能力：`npm run fulltest -- --app <id>` → 扫描界面 → 模型规划覆盖任务（带场景 goal）→ 逐条执行 → 覆盖率报告 + 覆盖树状图。产物在 `eval/discover/<app>/{pages.json,pages.md,report.md,tree.html,coverage.json,runs/}`（`tree.html` 在有执行记录时生成），生成的场景落在 `eval/scenarios/generated/`。单次「场景测试」仍是 `run --repeat 1`；要做 flake 分类走命令行 `npm run eval -- run --scenario <id>`（默认 3 次）。

**分支宽度**：默认每个界面规划 2–4 条兄弟任务、全局最多 48 条；扫描默认最多 24 个界面、深度 3。命令行可用 `--task-width <1-8>`、`--max-tasks <n>`、`--max-surfaces <n>` 调整（`fulltest` 与 `discover` 都支持）。入口身份按「URL 路径 + 标题 + 标题栏」判定，推荐流/轮播内容变化不会再让所有子入口被误判为“无法回到入口页”。

**功能覆盖树（`coverage.json`）与行为树（`tree.html`）是两件事**：前者在执行中增量落盘，节点是「测试对象 → 界面 → 能力任务」，状态随执行从 `pending → running → pass/fail` 变化，可在后台「自主发现 → 详情」里看到实时进度；后者是事后从工具轨迹反推的动作树，用于定位分支与失败点。每个任务节点执行完写一份 `runs/<NN>-<scenario>/snapshot.json`（最终页面文本、断言、judge、轨迹引用）。在覆盖树上点「重测此节点」= `npm run fulltest -- --app <id> --retest-node <id>`，只重跑该节点并更新同一棵树，其余节点保持原状态。

**状态 / 路径覆盖（`state-graph.json` + `state-coverage.md`）补的是「同一界面的不同状态」**：每次发现都把界面当状态、导航面包屑当转移、同 URL 不同控件当状态变体，写进 `eval/discover/<app>/`。后台「自主发现 → 详情」在覆盖树上方显示状态 / 转移 / 路径三条分母、状态变体新增控件、前 12 条转移与高危缺口；命令行用 `npm run state-coverage -- --app <id> [--md]` 查看同一份图。**扫描到不等于测过**：只有执行通过的 run 才记 `covered`，其余是 `attempted` 或 `uncovered`。安全的状态迁移任务会进入覆盖树；结账/支付/下单等危险动作只作为「需人工授权」缺口，不会在无人值守发现中自动执行。旧扫描没有图时会从 `pages.json` 现场构图，此时所有覆盖都是未覆盖。

**对象页的「本次行为 · 实时过程」是第三种视图**：`src/tree/live.ts` 直接读最近一次（或指定的）`trace.jsonl`，在 `run.json` 写出之前就能看到入口、每次工具调用、agent 备注、反馈与工具错误；对象详情页每 3 秒刷新，可切换最近 6 次运行。判定栏同时显示**产品判定 / agent 声明 / 工具状态**三拆与归因提示：工具状态不是 `completed` 时，红节点不能直接算产品缺陷。它回答「现在在做什么、卡在哪一步」，`tree.html` 回答「事后从轨迹看走了哪条分支」。

**树图画法**：实时行为树和导出的 `tree.html` / `service-<app>.html` 现在都是**横向流程图**——节点按执行深度分列、分支按行展开，连线用正交折线 + 箭头；方框内是两位序号与业务动作，黄框表示工具异常/环境阻塞/agent 备注，红框表示失败判定，菱形是最终判定。实时页默认 70% 缩放，可切「适应宽度 / 100% / 70%」，点节点展开完整备注；轮询刷新会保留滚动位置与缩放。布局算法在 `src/admin/public/behavior-flow.js`，导出的静态树由 `src/tree/tree.ts` 的 `flowLayout()` 生成。

**规划器假红节点**：模型一次要给 24 个界面输出长 JSON，尾部偶尔截断/格式坏；旧代码整段 `JSON.parse` 失败后把所有界面都换成结构兜底，兜底模板「填写 <字段>，点击 <按钮>」又把 B 站搜索框的滚动占位词（如「泰剧FOOL IN LOVE」）当成业务字段、把「换一换」当成提交按钮，生成一批必然失败的任务。现在 `parsePlanTasks()` 逐个恢复合法任务对象（坏尾巴只丢那一条），扫描器把 `class`/`form` 含 `search` 的输入识别为「搜索框」、占位词与 title 相同的输入标记为「输入框」，兜底不再把它们当可填写业务字段；规划失败会打印 `[planner]` 日志而不是静默全量兜底。

**已识别的 harness 假红节点**：① 网站顶部导航常以 `target=_blank` 或 JS `window.open` 打开新标签页，旧版 `clickRef`/`typeRef`/`pressKey` 点击或回车后仍停留在旧页，judge 会写成「点击/回车无反应」的产品缺陷（B 站顶部搜索就是 Enter 开新 tab，原 tab URL 不变）。现在 `src/web/browser.ts` 的**所有交互**（click、type+submit、press）都监听 popup 并切换过去，不再区分锚点还是 JS 按钮。② 登录二维码遮罩等弹层盖住目标：`locator.click`/`fill` 先按 ESC 清一次遮挡再重试；输入值被重渲染吞掉（输入框回读为空）会抛「输入未生效」工具错误（黄节点），不再静默假定输入成功。③ 规划器跨界面借控件（「在番剧页点换一换」但该页根本没有）：`normalizeTasks` 用 `hallucinatedControls()` 对照该界面实测的按钮/字段/页面文本，引用不存在控件的任务直接丢弃并打 `[planner]` 日志，不会再执行幻影任务。工具错误不再直接推导产品失败。

**失败回退**：一条分支未达成时，执行器回到同一界面的父节点（下一次运行从干净入口重新进入），优先插入一个尚未跑过的兄弟任务，最多 2 次（可用 `--max-backtracks <n>` 调整，0 关闭）。两棵树节点分别记 `backtrack_to` / `backtracked_from` / `backtrack_reason`，快照记 `backtracked_from`，UI 显示「↩ 回退后改走」并可点「查看改走分支」。单节点重测不触发回退。

## 回归与红节点闭环

运行详情抽屉里的按钮接的是 CLI 里原有、但之前没有界面的能力：

- **保存为基线**：`POST /api/baselines`，把该 run 存成基线，key 是 `run.json` 的 `harness_version`（模型/prompt/适配器变了就换 key，不跨版本误比）。语义与 `baseline save` 一致：append-only，红节点来自同目录场景树，通过基线 = achieved 且零红节点。没有 `harness_version` 的老 run 明确拒绝，不猜测。
- **回归对比**：`POST /api/regress`，拿当前 run 与**同一场景（同 persona 优先）** 在该 key 下的最新通过基线比：终态必须一致，原有 finding 的 `stable_id` 状态不能无故变化；动作序列编辑距离只作辅助展示，不参与判定。没有基线时 409 提示先保存。
  基线目录只按 `harness_version` 分桶，同一版本下会存在多个场景的基线，所以查询必须再按当前 run 的 `scenario_id` / `persona_id` 收窄（`latestPassing(root, key, scope)`，CLI 的 `regress`、`--no-canary` 的红节点门禁与后台按钮共用）——否则会拿另一个场景的基线比红节点 id，得到假回归或漏报。
- **复现这次运行**：`POST /api/jobs {kind:"repro", run_id}`，从 `run.json` 恢复 scenario/persona/seed 来源再跑一次，进度在右下角任务坞；结果不匹配不是崩溃，任务仍算 succeeded。
- **红节点确认**：行为树页「发现确认」表汇总所有 `findings.json`（按 `stable_id` 跨运行追踪）。「重跑确认」按预注册判据跑 N 次（默认 3，上限 10），输出 confirmed / refuted / inconclusive；「标记修复」只改 status，不篡改证据。两者都不把红节点直接改绿。

确认结果会推进状态，避免「未复现」和「待处理」长期并排：confirmed 命中已修复的条目 → `regressed`；confirmed 命中未再出现的条目 → `open`；refuted 且未标记修复 → `not_seen`（已修复的保持 `fixed`，表示修复经复验成立）；inconclusive 不改状态。规则是纯函数 `statusAfterVerdict()`，CLI 与后台共用，确认跑完页面自动刷新到新状态。

## 写操作与安全边界

后台的写操作都只写项目内 `eval/` 的文件（网关与密钥写根目录 `.env`），不写数据库：

**1. 发起测试**（`POST /api/jobs`）：

- 场景 id 必须在场景库中存在，否则 404；通用/全量场景必须带 `app`，否则 400；
- 同时最多 2 个任务；普通场景执行 `tsx src/cli.ts run --scenario <id> --app <id> --repeat 1 [--seed]`，全量场景执行 `tsx src/cli.ts fulltest --scenario <id> --app <id>`；
- 覆盖树单节点重测传 `retest_node_id`（正则 `^task:<id>:<n>$` 校验），执行 `fulltest --retest-node <id>`，只重跑该节点并更新 `eval/discover/<app>/coverage.json`；
- 覆盖树文件查询走 `GET /api/coverage?app=`，后端限制 app 只能含字母/数字/`_`/`-`，避免路径穿越；
- 任务进程可取消，日志只保留末尾 12KB；状态落盘，后台重启后自动恢复（见下文）；
- 请求可带 `model_profile`：只对这次任务生效，服务不用重启。控制台把选中档案写成 CLI 的 `--model-profile`，CLI 在**读 `model.yaml` 之前**把它导出为 `PI_EVAL_MODEL_PROFILE`，所以实验/消融/全量测试派生出的每一条 run 都继承同一个档案；档案名来自 `eval/config/model.yaml` 的 `profiles`，未知或缺环境变量当场 400（宁可 400，也不让子进程跑到一半才失败、白占一个任务槽）；
- 档案名会写进 `run.json` 的 `model_profile`（`model_fingerprint` 仍只由真实参数决定，参数相同的两个档案共用一个基线），运行列表可按 `model=` 筛选、CSV 多一列「模型」，于是「换模型后通过率是否下降」是同一张表上的两次筛选，而不是两套环境的口头对比；
- 没有删除 run、修改场景、写入评测结果的接口。

**2. 新增 / 编辑测试对象**（`POST /api/targets`、`PATCH /api/targets/:id`）：

- 都只写 `eval/config/apps.adhoc.yaml`，**不会改动手工维护的 `apps.yaml`**；编辑手工目标时写的是同 id 覆盖项，清单与 `loadAppsConfig` 都以覆盖项为准；
- 新增时 id 只能用小写字母/数字/`_`/`-`（2–64 位），与 curated 或已有 adhoc 目标重名一律 409 拒绝；编辑时 id 固定，不接受改名；
- 网站只接受 http/https 的完整 URL；桌面程序要求 exe 路径真实存在且给出窗口标题；账号密码成对提供才写入，默认 `provision: static`；编辑时密码留空保留原值；
- 新目标默认 `managed_env: false`（外部目标，harness 不启动、不重置），并可选生成一条 `goal_judge` 冒烟场景到 `eval/scenarios/generated/`；编辑会同步更新该冒烟场景的入口地址；
- 表单不暴露的 harness 字段（`app_env`、`api_env`、`ui_labels`、`expect`、fixture、节奏参数）原样保留；
- 配置写入是「临时文件 + rename」原子替换，避免与 `discover --url` 并发时写坏 YAML。

**3. 新建场景**（`POST /api/scenarios`）：

- 只写 `eval/scenarios/custom/<id>.yaml`，不动 `apps.yaml` 和其它场景文件；
- goal 必须 8–4000 字，类型只能是 `case` / `full`，平台只能是 `web` / `desktop`；
- 名称转小写 slug，重名 id 返回 409，不静默覆盖；
- 场景统一是 `app: *` + `goal_judge`，写入前走 `ScenarioSchema` 校验，临时文件 + rename 原子落盘。

**4. 编辑自定义场景**（`GET /api/scenarios/:id`、`PUT /api/scenarios/:id`）：

- 只对 `eval/scenarios/custom/` 下的场景开放；内置 curated 与自动发现的场景返回 403，避免界面改动手写资产；
- 可改四样：`goal`、`oracle`（`goal_judge` / `hard` / `both`）、`expect`（断言列表）、`steps`（固定步骤列表）；都是整体替换，只传其中一项时其余保持原样；
- 断言与 YAML 走**同一个** `ExpectSchema`：十一种类型（`element_text` / `element_state` / `element_absent` / `web_text` / `url_matches` / `http_status` / `http_json` / `http_delta` / `http_check` / `console_no_error` / `signal`）都校验，错误信息按「第 N 条断言（字段）：原因」返回，不会写出加载不了的 YAML；
- `http_delta` 是相对基线断言（增量 `eq` / `gte` / `lte`）：基线在夹具之后、动作之前取一次，适合脏数据的外部应用；基线读不到时断言判失败，不当成 0；
- 判定方式为 `hard` / `both` 时至少要留一条断言（否则运行没有可判的依据，400）；`goal_judge` 必须已启用 `goal_judge.enabled`，否则拒绝改成模型判定；
- 文件里若存在界面读不出来的手写断言或步骤，保存会被 409 拒绝——宁可让人去改 YAML，也不静默删掉一条断言/一步；
- 校验通过后仍是「临时文件 + rename」原子替换，场景 id 不变，历史运行照旧对得上。

**4.1 固定步骤场景**（可选 `steps:`，界面「编辑 → 固定步骤」）：

- 五种动作：`goto`（网站地址）、`click` / `fill`（`by` 定位：`automationId` / `role` / `name` / `text`，至少一项）、`waitFor`（毫秒）、`assert`（复用同一套 `ExpectSchema`）；`automationId` 只用于桌面，网站用 `role` / `name` / `text`；
- **有步骤就不调用模型**：harness 按行执行，任何一步失败立即停止、后续标「跳过」，不转交模型兜底；不跑目标复核，终态由步骤结果 + 最终断言决定（通过 / 未达成）；没有步骤的场景行为完全不变，历史场景零迁移；
- `assert` 步检查的是**当时那一刻**的页面快照（元素状态、URL、文本、控制台错误），与结尾的 `expect` 列表互补；`signal` 类断言依赖后台汇总，在步骤里可能拿不到值，建议放到结尾断言；
- `run.json` 记 `step_mode: true` 与 `step_results[]`（每行 index / action / label / status / detail / duration_ms），运行详情展示逐步结果；`harness_version` 包含步骤内容哈希，步骤变更不会和旧基线混用；
- 桌面场景支持 `click` / `fill` / `waitFor` / `assert`，`goto` 会直接判失败；上限 100 步，错误按「第 N 步（字段）：原因」返回。

**4.2 API 契约场景**（可选 `api:`，只读 YAML，界面只展示）：

- 场景里写 `api:` 列表，`mode: api`；与固定步骤互斥、`goal_judge` 必须关闭（没有界面终态可复核）；这类场景由 CLI / pipeline 运行，控制台场景库能看到但不能在界面上编辑接口体；
- 运行详情新增「API 契约」段：按声明顺序列出每条用例的 method + url、实际与期望状态、检查项（状态码 / 响应头 / 字段 / schema / 幂等 / 数量增量）与失败原因；顶部给状态码分布与"不启浏览器、不调模型"的说明；
- `run.json` 记 `api_mode`、`api_cases[]`、`api_summary`；`model_profile` 为 null（没有模型参与，不要让它混进模型对比）；
- 候选集与缺口看 `npm run api`：接口/状态码分布，以及哪些测试对象只有界面场景。

**4.3 视觉回归场景**（可选 `visual:`，只读 YAML，界面只展示）：

- 开关在任何场景里加 `visual.shots`：`viewport` / `full_page` / `element`（后者必须给 `selector`），可配 `masks`（遮罩选择器）、`threshold`、`pixel_tolerance`；`mode: api` 会被拒载并说明原因（[invariants.md](invariants.md)）。桌面场景配 `desktop_capture` 后只出**证据图**（状态 `evidence`），不建基线也不比对。
- 运行详情新增「视觉回归」段：逐张列出截图尺寸、状态（匹配 / 差异 / 尺寸不一致 / 配置变化 / 新基线 / **证据图** / 跳过 / 失败）、差异占比与允许阈值、基线键、**基线年龄**；有差异的截图直接展示缩略图与「差异图」「基线」链接。桌面证据图单独展示，并标出焦距参数（`max_long_edge` / `scale`）。
- 顶部一排给出**门禁口径**：「未入门禁」（没声明 `visual.gate`）/「门禁通过」/「门禁拦住 N 张」；桌面证据图固定显示「仅证据 · 不比对」。旁边写清门槛状态（例如 `diff/size_mismatch`）。命中门禁的那一行结果里再标一个红色「门禁」小标，不用回头数。
- `at: [terminal, step]` 的固定步骤场景在详情里多一块「每步截图」，按步骤列出中间态证据图；失败的步骤截图单独列出原因。`prune_stale: true` 自动清理过期基线后，顶部会显示「已清理过期基线 N」。
- `run.json` 写 `visual.summary` / `visual.shots[]`（含 `current` / `diff` / `baseline` 相对路径、`age_days`、`blocking`、`evidence_capture`）、`visual.evidence_only`、`visual.step_shots[]`、`visual.prune` 与 `visual.gate`（`enabled` / `on` / `blocking`），图片通过 `/files/...` 提供。
- 视觉结果**默认不改终态**：差异不把 `achieved` 变成 `not_achieved`。只有场景声明了 `visual.gate.enabled`，命中 `on` 的截图才把产品判定改成 `fail`，并在详情顶部「失败原因」里写明哪张截图差多少（口径见 [invariants.md](invariants.md)）。
- 基线超过 `max_baseline_age_days`（默认 90 天）时顶部提示「基线 N 张超过 N 天」：这些基线仍可能匹配，但比的是历史页面。
- 基线推进不在界面上做（避免误点），只能用命令：`npm run visual -- --promote-from eval/runs/<run>`。过期基线清理同理：`npm run visual -- --prune`（预览，`--apply` 才删）。

**4.7 每步不变量**（`invariants:` 声明后出现；界面只展示）：

- 段落标题就带口径：「每步不变量（校验 9 次 · 破坏 1 条）」。旁边的 pill 区分三种情况——「N 条破坏判定」（阻塞）/「仅提醒」（`on_fail: warn`）/「全程成立」。
- **「未校验」是一个红色 pill**：声明了不变量却一次都没校验（运行没有动作）不等于成立，这一条最容易在别的工具里被省略，而省略就等于撒谎。
- 「已达上限」（`max_checks` 到顶，后续步骤没校验）与「探测失败」（不变量本身跑不起来，不是产品问题）也用黄色 pill 单独标出。
- 破坏表一行一条：不变量 id、**首次**破坏的步号（`另有 N 次` 表示后续还出现过）、判定（破坏 / 提醒）、当时的状态（`orders_total=2（期望 1）` 这类原始断言详情）。只记首次，因为同一件事失败 40 次是一个缺陷。
- 详情顶部徽标：`不变量未校验` / `不变量破坏 N` / `每步不变量`（正常）。
- `run.json` 写 `invariants`：`configured` / `checks` / `evaluated` / `violations[]` / `exhausted` / `error`。

**失败原因单独一行**：任何由非断言原因（性能预算、视觉门禁、每步不变量）造成的 `fail`，详情头部会有一行「失败原因：…」，而不是只显示一个红色的「假成功」让人去翻 run.json。

**4.4 可访问性**（web 场景默认扫描，只读，界面只展示）：

- 运行详情新增「可访问性」段：状态（未达门槛 / N 项达到失败门槛 / 扫描失败）、规则数、按影响分级计数（严重/高/中/低）、键盘遍历摘要（Tab 实际停靠数 · 页面可聚焦控件数 · 是否因上限截断）；引擎与标签一行写清（例如 `axe-core 4.14.1`、`wcag2a / wcag2aa / wcag21a / wcag21aa / wcag22aa`）。
- 关键的一行是覆盖口径：**「自动化只覆盖 23/55 条 WCAG 2.2 A/AA 准则，其余 32 条本次完全没有自动检查」**——它就在违规表上方，而不是折叠在末尾，因为「0 项违规」最容易被读成「可访问」。
- 违规表：规则 id、影响级别、节点数、对应准则号（`1.4.3` 这类编号，不是 axe 原始标签）、规则说明外链。
- 焦点问题单独成条：N 个焦点元素没有可见焦点指示 / 被遮挡 / 跑到视口外；键盘探测没跑完时显示「键盘探测未完成」，而不是「Tab 0 次」。
- 两个折叠区：`incomplete`（axe 判不了、需要人工复核，未计入通过）与人工清单（本次完全没有自动规则的准则，带编号 + 级别 + 标题）。
- `run.json` 写紧凑的 `a11y` 块（无节点 HTML、无键盘轨迹）；完整明细在 `<run>/a11y.json`，界面上以「完整报告」链接打开（含节点选择器、HTML 片段、逐停靠点轨迹）。
- 结果**不改终态**、不进发布门禁；扫描失败判 `error` 并进 `harness_notes`，不当产品缺陷。

**4.5 性能预算**（`perf:` 存在才判，只读，界面只展示）：

- 运行详情新增「性能预算」段：状态（未超预算 / N 项超预算 / 仅采集 / 采集失败）、`enforce` 是否开启、声明的预算项、文档数。
- 指标表一行一个：TTFB、DOMContentLoaded、LCP、CLS、请求 p50/p95、传输 KB、长任务（个数 / 总时长）。
- 超预算单独一张表：预算项、实测、预算——数字并排，避免"超了 3 倍"这种没有量纲的说法。
- **「N 项预算无法判定」用黄色 pill 而不是省略**：预算写了但指标没采到（例如没有布局偏移就采不到 CLS）不能算通过，`unmeasured` 逐条列出原因。
- 观察器没装上时直接标「数字不可信」，而不是继续展示 0。
- 最慢请求折叠在末尾，附 URL 与耗时；`perf.json` 里有完整样本。

**4.6 故障注入**（`faults:` 声明后出现）：

- 规则表：规则 id、动作（status/delay/abort）、匹配 glob、**命中次数**。命中为 0 时用黄色 pill 标出，顶部提示「N 条未命中」。
- 这一段的用途是把「我注入了 500」变成证据：命中计数非零才说明注入真的发生过；未命中通常是流程没走到或 glob 写错。
- 列表页在运行行上标「性能 N」「注入未命中 N」，与「视觉差异 N」「可访问性 N」同一行。

**5. 保存基线**（`POST /api/baselines`）：只往 `eval/baselines/<harness_version>/` 追加记录，不覆盖历史；run 不存在或没有 `harness_version` 直接拒绝。

**6. 修改发现状态**（`POST /api/findings/status`）：只改 `eval/**/findings.json` 里指定 finding 的 `status`（open / regressed / fixed / not_seen），保留证据与 verification；路径经 `realpath` 校验且必须是 `eval/` 内的 `findings.json`，越界 403；status 非法 400、finding 不存在 404。

**7. 设置页写入**（`/api/settings*`）：三类文件，各有明确的边界：

- **网关 → `.env`**：只改 `PI_EVAL_BASE_URL` / `PI_EVAL_GATEWAY_TIMEOUT_MS` / `PI_EVAL_GATEWAY_ATTEMPTS`（以及提交了新密钥时的 `OPENAI_API_KEY`），其它行（含注释、其它变量）逐字保留，写入是「临时文件 + rename」。密钥只显示 `sk-…后四位（长度）`，**永远不回传明文**；保存后同一进程的 `process.env` 同步更新，紧接着发起的任务继承新网关。若 `model.yaml` 把地址/密钥写成字面量而不是 `$变量`，拒绝写入并说明原因——控制台不猜哪一份是权威。**接口格式**（`api`）不是环境变量，改它写进 `model.adhoc.yaml` 的 `defaults.api`；改回手写文件里的原值时删掉这条覆盖，不留冻结的旧值。
- **模型档案 → `eval/config/model.adhoc.yaml`**：`model.yaml` 保持手写与可 review，控制台新增/调整的档案写在覆盖层里，按名字覆盖同名档案；删掉覆盖项就是回到手写定义。保存前用**运行时的同一份 zod schema** 校验（缺环境变量按占位符补齐后校验结构），所以页面存不出一个跑起来才炸的档案。生效档案不允许直接删除：静默换模型比多点一次「设为生效」危险。覆盖层空了（没有档案、没有非默认 active、没有 removed）就删掉整个文件，不留一个空壳。
- **成本上限 → `eval/config/safety.yaml`**：只改 `cost:` 段里的 `max_cost_usd` / `max_tokens` / `on_exceed` 三行数值，行尾注释原样保留；改完立刻整文件解析 + schema 校验，失败就不落盘。取消上限要手改文件删行——页面不做「删掉一句带注释的配置」这种事。

其余接口全部只读：

- `/files` 只允许读 `eval/` 内文件，`realpath` 校验，拒绝路径穿越；`eval/auth/`、`eval/config/`、`eval/admin/jobs/`、`eval/scenarios/custom/` 不再提供下载（浏览器登录态、明文口令、任务控制文件），返回 403。服务端只监听 127.0.0.1，并拒绝非 `localhost` / `127.0.0.1` 的 `Host` 头，防止 DNS rebinding 读到本机 JSON。
- `/api/runs?limit=N` 只接受正整数，小于 1 或非数字回落到 100，上限 500；负 limit 曾触发 `slice(0, -1)` 无声丢掉最后一行。
- `POST /api/jobs` 在 spawn 之前做完整前置校验，非法请求一律不占任务槽位、不落任何目录：未知 `kind` → 400「未知任务类型」；消融缺 app/scenario → 400，app 或 scenario 不存在 → 404；普通运行/全量测试的 app 不存在 → 404「测试对象不存在」；复现的 run、确认的 finding、实验的 config、发现的 URL 都先校验再启动。（消融曾经不校验就 spawn，CLI 报错时已留下空的 `eval/ab/<app>-<ts>/` 目录。）

### 本机并发与资源锁

后台仍是**单机**调度（`src/admin/{scheduler,resources}.ts`），不是分布式：所有任务都是本机 `spawn` 的子进程，协调只靠内存锁表。相比旧的「全局 2 个槽，第 3 个直接 429」，现在按资源键放行，互不争抢的任务可以并行：

- `desktop`：Windows 前台窗口 / computer-use 会话是全局单例，所有桌面任务串行。
- `port:<端口>`：受管 demo API 绑定固定端口且启动即 `/api/reset`，同端口任务串行。
- `app:<对象id>` / `scenario:<场景id>`：同一网站对象共享登录态与后端种子数据，串行；不同对象可并行。
- `origin:<host>`：智能发现按目标主机串行，避免登录态与限速冲突。

任务先落 `queued` 记录（含 `resource_keys` / `queue_reason` / `queued_at`），拿到槽位才 spawn 并写 `pid`；任务结束或崩溃时释放锁，按 FIFO 唤醒等待任务，但会跳过仍被锁住的队头（防止队头阻塞）。并发上限固定 2，等待队列上限 32，超限时才返回 429。排队任务可以直接取消。后台重启后仍在排队的任务标为 `interrupted`（从未 spawn，不能伪装成功）；仍在运行的任务重新占用它原有的锁，避免新任务撞上已接管的子进程。

## 接口

所有 `GET` 接口都接受 `?app=<测试对象id>`，口径与后台右上角下拉一致；不带该参数时为全局。

```
GET  /api/targets                    # 测试对象清单 + 每个对象的数据统计 + 未注册 app
GET  /api/targets/:id                # 单个对象详情（运行、场景、实验、发现、需求、树、稳定性）
POST /api/targets                    # 新增测试对象，写 apps.adhoc.yaml（+ 可选冒烟场景）
PATCH /api/targets/:id               # 编辑测试对象，写 apps.adhoc.yaml 覆盖项（+ 同步冒烟场景）
DELETE /api/targets/:id              # 删除：adhoc 直接移除；curated 写 hidden 墓碑；连带删自动冒烟场景
GET  /api/overview?app=
GET  /api/models                     # 可选的模型档案：active + 每个档案的 model_id / usable / note（不可用的也列出，前端置灰并给原因）
GET  /api/settings                   # 设置页数据：gateway（地址/接口/密钥是否已设置+掩码/超时/重试）、models（active + 每个档案的来源/参数/judge/可用性）、limits
POST /api/settings/gateway           # {"base_url","api","api_key"?,"timeout_ms"?,"attempts"?} → 写 .env；密钥只进 .env，绝不回显
POST /api/settings/models            # {"name","model_id",...采样参数,judge_*,"activate"?} → 写 model.adhoc.yaml；校验用的是运行时的同一份 schema
POST /api/settings/models/active     # {"name"} → 覆盖层里的 active
DELETE /api/settings/models/:name    # 控制台档案直接删；手写档案删的是覆盖层（回到 model.yaml 定义）；生效中的档案拒绝删除
POST /api/settings/limits            # {"max_cost_usd"?,"max_tokens"?,"on_exceed"?} → 只改 safety.yaml 的数值行，注释保留
GET  /api/runs?source=&state=&attribution=&model=&q=&limit=&offset=&app=   # state 见「终态」；旧参数 outcome= 仍兼容；model=__none__ 取未记录模型的老运行
# 返回 states / attributions / models（按筛选后的集合算，供分布条与下拉）与 facets（每个维度扣掉自身筛选后计数，供下拉选项）；否则选中一个筛选项后，其它选项的数字会一起归零
# 另有 models 数组：这批运行实际用过的档案名（全为空时不渲染模型下拉，避免一个永远只有「全部」的空控件）
GET  /api/runs/:id                  # id 为相对 eval 的目录路径（如 runs/<id>、experiments/…/r1/A）
GET  /api/reports/run/:id            # 运行报告（返回 JSON markdown；加 .md 直接下载）
GET  /api/reports/target/:id         # 对象报告（返回 JSON markdown；加 .md 直接下载）
GET  /api/experiments?app=
GET  /api/experiments/:id            # id 为相对 eval 的目录，如 experiments/pilot-order-debounce/runs/full-v1
GET  /api/coverage?app=                 # 功能覆盖树（执行中增量更新，用于进度展示）
GET  /api/behavior?app=&run=<相对目录>  # 实时行为树（读 trace.jsonl，运行期间可轮询；run 限定在 eval/ 内）
GET  /api/discoveries?app=
GET  /api/discoveries/:id
GET  /api/scenarios?app=&refresh=1      # app 筛选时通用场景（app=*）仍可见；每行带 expect_count / step_count
POST /api/scenarios                    # {"goal":"...","kind":"case|full","name":"...","platform":"web|desktop"}
GET  /api/scenarios/:id                # 编辑器用：goal / oracle / goal_judge_enabled / expects / unparsed_expects / steps / unparsed_steps / editable
PUT  /api/scenarios/:id                # {"goal":"...","oracle":"goal_judge|hard|both","expect":[...],"steps":[...]}，只对 custom 场景
GET  /api/trees?app=
GET  /api/services?app=
GET  /api/feedback?app=               # 需求池：stats + status_counts + groups（?refresh=1 跳过 5 秒缓存）
POST /api/feedback/status             # {"feedback_id":"FB-...","status":"open|accepted|resolved|declined"}
GET  /api/stability?days=14&app=      # 跨批次 flake 汇总（?refresh=1 跳过 5 秒缓存）
GET  /api/judge                      # 判定质量：校准报告（文件缺失时为 null）+ 校准集统计 + 全量运行侧判定统计（?refresh=1 跳过 30 秒缓存）
POST /api/stability/owner             # {"scenario_id":"...","owner":"team-order"} 写入 eval/flaky.json
GET  /api/baselines?key=              # 基线记录（按 harness_version 分区）
POST /api/baselines                   # {"run_id":"..."} 存为基线
POST /api/regress                     # {"run_id":"...","key"?: "..."} 与最新通过基线对比
GET  /api/findings                    # 所有 findings.json 的扁平列表（含 verification）
POST /api/findings/status             # {"file":"eval/.../findings.json","finding_id":"F-...","status":"fixed"}
GET  /api/jobs
POST /api/jobs                       # {"scenario_id":"...","app":"<对象id>","seed":20261125,"retest_node_id":"task:s1:0","model_profile":"fast"}
                                     # model_profile 可省略；给了就只影响这一次任务，未知档案或缺环境变量当场 400，不占槽位
                                     # 或 {"kind":"repro","run_id":"..."}
                                     # 或 {"kind":"verify","finding_id":"F-...","findings_file":"eval/.../findings.json","n":3}
POST /api/jobs/:id/cancel                 # running 与 queued 都可取消
GET  /files?path=eval/trees/xxx.html
```

## 服务级行为树

每个被测服务（`run.json` 里的 `app`）都有一张合并树，路径 `eval/trees/service-<app>.html`：

- 内容 = 该服务所有场景、所有 run 的合并结果，按「场景」分节，页面顶部是目录，问题场景排在前面；
- 每个场景单独一张 SVG，而不是把所有场景塞进一张图（否则会变成无法阅读的森林）；
- 正常的 `computer_read/search/view` 节点会被折叠并重挂子节点，失败与 `等待` 节点保留；页面标注折叠数量；
- 节点悬停显示完整名称，点击看该节点在每个 run 里的证据；
- 树比最新 run 旧时列表标「已过期」，可一键重建。

命令：`npm run eval -- tree --app <app-id>` 生成单个，`tree --all` 重建全部，`services` 列出服务与树状态。

## 需求池

运行中的 agent 觉得「这步难受」或「缺个功能」时，调用 `note_feedback` 记一条。数据源是每次 `run.json` 的 `feedback` 数组，不改写运行产物；**处理状态**单独落盘，让「看到了」能走到「采纳 / 已解决 / 不处理」。

- 字段：`kind`（`friction` / `feature`）、`severity`（`blocker` / `major` / `minor`）、`summary`、`detail`、`suggestion`、`where`、`step`、`surface`、`app`、`scenario_id`；
- `feedback_id` = 类型 + 归一化措辞的哈希，同一句话在不同 run、不同应用里会合并成一条，卡片上的「N 次」是命中次数；
- 状态：`open`（待处理）/ `accepted`（已采纳）/ `resolved`（已解决）/ `declined`（不处理），卡片右上显示，可按状态筛选；统计卡「闭环进度」= 已解决 / 全部；
- 状态存 `eval/feedback/status.json`，key 是 `feedback_id`，所以新跑出来的运行不会重置人工判断；文件缺失或不合法时按「全部待处理」读，不会让需求池打不开；
- 计数口径：统计卡的「需求条目」是去重后的 `groups`，「N 条记录」是原始 `records`；
- 与判定的关系：反馈进入需求池，**不影响** `product_verdict` / `harness_status`，也不计入 `tools_called` 与步数预算（`feedback_calls` 单列）；
- 运行详情抽屉里的「本次记录的需求」按 `step` 标注，能看出是在第几步撞上的；
- 命令行等价：`npm run eval -- feedback` 写 `eval/feedback/pool.json` 与 `pool.md`，用的是同一套聚合逻辑（`src/feedback/pool.ts`），后台结果与文件不会不一致；
- 已知边界：只做措辞归一化，不做语义聚类——同一个问题的不同说法会成为多条，需要人工合并；`--repeat` 批次里每次运行都各记一条，「N 次」因此会随重复次数上升；「已解决」是人工判断，不自动证明修复有效，要确认请用对应场景重跑或走红节点「重跑确认」。

## 稳定性

跨批次回答「某个场景是不是老在翻」。数据不另存：后台按 `batch_id` 把 `run.json` 重新分组，再用批次内的 `product_verdict` / `harness_status` 重新算一遍分类，**不信任** `run.json` 里的 `flake_class`（批次被重跑或清理一半后，那个戳会过期）。

- 批次分类：`single`（只跑了 1 次，无法判断）、`pending`（`repeat_total` 没跑满）、`stable_pass`、`stable_fail`、`flaky`（同一批次 pass/fail 混合）、`inconclusive`（有 harness 失败或 unknown）；
- **flake rate 的分母只有完整的重复批次**，单次运行不参与，否则会把比例稀释成 0；页面对覆盖率低于 20% 的情况显式告警；
- **flaky 既不算通过也不算失败**：有效通过率 = `stable_pass / (stable_pass + stable_fail)`，同时并列显示未剔除 flaky 的口径，避免「隔离之后全是绿的」；
- 隔离规则：窗口内 flaky ≥ 2 个批次，或重复批次 ≥ 3 且 flake rate ≥ 34%；`stable_fail` 永远不隔离——那是缺陷，不是噪声；
- owner 直接写进 `eval/flaky.json` 的 `owners`，下次 `npm run flaky` 不会清空；
- **人工解除/保持隔离**（`eval/config/quarantine.yaml`，页面上的隔离列直接显示它）：`release` 是「我修好了」的声明，只在声明之后没有新 flaky 批次时压制隔离，又翻一次即 `falsified` 并恢复隔离；`until` 到期交回自动规则；`hold` 是「证据过期但问题没修」的反向声明。页面与 `npm run flaky` 读同一份文件，不各算一套；文件读不出来时退回自动规则并在报告 note 里说明；
- **耗时分布**（与 flake 并列的第二条信号）：每个场景统计窗口内所有运行的 `duration_ms` → `min` / `p50` / `p95` / `max` / `max÷min`，按 `p95` 降序；分布条以窗口内最慢的 `max` 统一刻度，蓝 = min→p50、橙 = p50→max 长尾；`max÷min ≥ 3×` 标「波动大」，**只提示、不参与隔离**；
- 耗时口径：`duration_ms` 是整次运行的墙钟；`env_ms` / `agent_ms` 是它的两段拆分——`env` 只含进程与浏览器生命周期（起停服务、开关浏览器），其余（会话、工具循环、判定、写盘）算 `agent`；`0ms` 或缺失的运行被排除（失败启动不能伪装成「最快的一次」）；`p95` 用 nearest-rank，样本少时等于最大值，所以行内同时给出样本数 `n`；旧 `run.json` 没有拆分，显示「—」，不参与 env/agent 中位数；
- **按对象稳定率趋势**：`by_app[]` 每行都带 `days[]`，用与全局趋势完全相同的批次规则按 `app` 过滤重算；页面一行一个对象，共用柱高刻度（柱高＝当天可判定批次、橙色＝波动），并列可判定数、波动率、有效通过率。某对象没有重复批次时显示「无重复批次」，不拿单次运行算波动；
- **耗时与判定交叉**：按 `product_verdict` 分三组比较墙钟，`fail p50 / pass p50` 作为关联强度（1.0 = 无差异，0 = 样本不足）；这是相关性不是因果，失败后的重试同样会拖慢 fail 组。趋势卡同时列出每天的耗时 `p50 / p95`；
- **工具耗时分解**（运行详情抽屉）：`trace.jsonl` 里带 `duration_ms` 的 `receipt` 按工具名聚合，给出调用数、总耗时、p50/p95、占 `agent_ms` 的比例；剩余部分是模型推理、会话与判定/写盘的合计，尚未细分，旧 run 没有这个字段显示「—」；
- 命令行等价：`npm run flaky`（`--days 30` / `--out eval` / `--owner a=me` / `--strict` 有隔离场景时退出码 1），产物 `eval/flaky.json` + `eval/flaky.md`，CLI 输出里另带 `slowest` 前 5 名与 `quarantine_overrides`；写覆盖用 `npm run flaky -- --release|--hold <scenario> --reason "..." [--release-days 7]`、`--unrelease <scenario>`，场景名不在窗口内会拒绝（`--force` 才预置）；
- 已知边界：只有做了重复的批次才有 flake 结论；`run` 默认已跑 3 次（`--repeat 1` 关闭），后台「重跑」按钮固定传 `--repeat 1`，只在需要单条轨迹时使用；禁止自动重跑至绿，重跑只用于分类；工具耗时分解只有新 `run.json` 才有，覆盖率低时不要拿中位占比下结论。

## 判定质量

回答「这个 judge 凭什么可信」。分两半看，不合成一个分数：

- **校准**：`eval/judge-golden/*.yaml` 是人工标注的终态集（`achieved` / `not_achieved` / `insufficient` / `pending`），`npm run eval -- judge-calibrate` 逐条重判并算 **Cohen's κ**（另附 PABAK、原始一致率、查准/查全/特异度、混淆矩阵），写 `eval/reports/judge-calibration.{json,md}`；页面读这份报告，显示结论（`ok` / `below_threshold` / `insufficient_sample` / `not_scored` / `dry_run`）与门槛 κ ≥ 0.75；
- **为什么用 κ**：类别失衡时「一致率 90%」可能只等于瞎猜。κ 扣掉机遇一致，`fn` 高说明 judge 偏严、`fp` 高说明偏松；
- 样本少于 30 条时结论固定为 `insufficient_sample`——κ 照样显示，但**不允许**因此判绿；页面据此把 κ 从绿色降为 amber，并在第一张卡**之前**放一条警示条（「κ 不可引用：可计分 N 条，少于 30 条」），第一张卡的脚注改成「样本不足，不可引用 · 需 ≥ 30 条」，样本卡脚注同时给出「已标注 N 条 · 可计分 N/30」——因为「38 条已标注」与「11 条可计分」的差额（调用失败、证据不足）最容易被误读成样本够了；
- **独立性**：每条 run 的 `judge.same_family` 标明是否 agent 同模型自我复核，`model_fallback` 标明要求的模型没注册；页面统计自我复核占比。同模型占比过半时会显式提示「结论不能当作独立证据」；
- **一致性**：`goal_judge.consistency: double`（或 `--judge-consistency double`）让同一终态按不同字段顺序判两次；两次不一致时 `product_verdict = unknown`，`harness_reason` 写「两次判定不一致」，**不算通过也不算产品缺陷**，需人工复核；
- **判定输入可重放**：有判定的运行目录里多一个 `judge_input.json`（判定器实际读到的终态），`judge-calibrate --harvest eval/runs` 把它转成 `pending` 用例——裁判自己的结论不会变成标注；
- 已知边界：κ 只覆盖「同一 prompt + 同一模型」下的可靠性；换 prompt / 换模型后必须重跑校准；`insufficient` 用例不进 κ，只单独看 judge 有没有硬猜。

## 兼容性

- 旧扫描产物用 `pages[]`、新产物用 `surfaces[]`，后台两种都读；
- 旧发现任务把界面标签写进 `tags[2]`，新任务写界面 id，覆盖统计对两者都匹配；
- 运行目录深度支持到 12 层（实验批次会嵌到 `persona/scenario/r1/A`）。

## 任务账本与重启恢复

任务状态落盘在 `eval/admin/jobs/<job-id>.json`（原子写，日志最多 12KB，保留最近 200 条）。后台启动时先 `restoreJobs()` 回读，再对外提供服务，所以重启后任务面板不会变空。重启时仍标记为 `running` 的记录按证据判定：

| 证据 | 结果 | 说明 |
|---|---|---|
| pid 仍存活 | `running` + `recovered: adopted` | 进程接管，可取消；日志无法续接，每 3 秒轮询 pid，进程消失后自动收尾 |
| 找到该场景在启动之后产生的 run | `succeeded` + `recovered: artifact` | 按运行产物补记，note 里带 run id 与 outcome |
| 两者都没有 | `interrupted` + `recovered: lost` | 明确标为中断，不伪装成成功或失败 |

`interrupted` 是新增终态，前端显示为黄色「已中断」，不计入失败。

## 已知边界

- 后台不缓存 run 内容，只缓存 4 秒的运行索引；新 run 完成后会自动失效。
- 恢复只能依赖 pid 与 run 产物；pid 被系统复用时可能误判为「仍在运行」（note 会提示日志无法续接）。
- 轨迹抽屉只展示前 40 条事件，完整内容看 `trace.jsonl`。
