# HANDOFF · Pi-Eval Agent 交接文档

> 用途：可直接复制到新会话 / 新项目作为开场上下文。
> 来源：上一会话交接文本 + 本次会话（2026-11-26）对源码与设计文档的逐项核验。
> 核验明细见「附录 A」。带 **【核验】** 标记的是本次新增或修正的内容，其余承接原文。

---

## 0. 一句话现状

Windows 桌面 UI 评测 Agent（画像 + 拟人节奏 + A/B），Phase 1 已完成；另有提前落地的 **Web 执行层**（Playwright），已跑通 RAG 项目 3/3 场景。桌面主线与 Web 分支共用同一套 harness、trace、判定与行为树。

---

## 1. 项目与能力

- 工作目录：`d:\agent\evaluation`，评测 Agent（非 git 仓库，Windows；Node >= 24 + tsx）
- 执行层：桌面 UIA（`computer_*`）+ Web Playwright（`web_*`）
- 判定：`oracle: hard | goal_judge | both`；`hard` 是声明式 expect，`goal_judge` 是模型读最终界面判定
- 主命令（**【核验】** 参数名已逐个对照 `src/cli.ts`，全部有效）：
```bash
npm run eval -- run --scenario <id> --max-minutes 8   # 默认跑 3 次，输出 stable_pass/stable_fail/flaky/inconclusive
npm run eval -- run --scenario <id> --repeat 1        # 调试/看单条轨迹时退回单次运行，退出码只看这一次
npm run eval -- run --scenario <id> --repeat 5        # 需要更硬的 flake 结论时加次数（上限 50）
npm run eval -- tree --dir eval/runs --out eval/trees/x.html
npm run eval -- tree --all          # 每个被测服务各生成一张合并树 eval/trees/service-<app>.html
npm run eval -- services            # 列出被测服务与服务树状态
npm run eval -- feedback            # 汇总所有 run 里的 note_feedback → eval/feedback/pool.{json,md}
npm run eval -- canary              # 跑 canary：已知坏构建必须被检出，写 eval/canary/report.{json,md}
npm run eval -- canary --id debounce-drops-keys   # 只跑指定 canary；--report-only 从已有运行重建报告
npm run smoke -- --list             # 发布冒烟套件清单；--dry-run 校验配置但不调用模型
npm run eval -- junit --dirs eval/runs --out eval/reports/junit.xml   # JUnit XML，给 Jenkins/GitLab/Azure
npm run flaky                       # 跨批次 flake 汇总 + 耗时分布 / 按天耗时 / 判定交叉 → eval/flaky.{json,md}；--strict 有隔离时退出 1
npm run pipeline                    # canary → smoke → junit → gate，CI 只需看退出码；说明见 eval/pipeline.md
npm run pipeline -- --reuse-canary   # 不重跑 canary，按已有运行重新裁决（秒级，适合本地复核）
npm run gate                        # canary 门禁；加 --run-dir/--key 同时查红节点回归
npm run eval -- gen-cases --app <app-id> --goal "..." --n 3
npm run admin                       # 测试管理后台 http://127.0.0.1:4700
npm run eval -- analyze --workers 4 # 分析层 worker 池：本机多进程解析 run.json 后汇总；--workers 1 走进程内
npm run eval -- dist-analyze --workers 3 --tasks 6 --lease-ms 1200 --heartbeat-ms 200 --work-ms 400
                                    # 租约队列故障演练（HTTP broker）：多 worker 竞争领取 → 杀一个 → 租约到期接管 → 旧 token 写被拒
npm run eval -- dist-analyze --transport redis --workers 3 --tasks 6 --lease-ms 1200 --heartbeat-ms 200 --work-ms 400
                                    # 同上，但用真 Redis（本机 Memurai :6379，ioredis + Lua 原子脚本）
npm run eval -- model               # 列出模型档案：当前选中、model_id、环境变量是否齐；`model --list` 只看清单
npm run eval -- model compare --md  # 换模型效果对比：按 model_profile 分组 + 同「对象+场景」配对；样本不足明确写「不可比」
npm run eval -- judge-calibrate --dry-run   # 校验校准集（eval/judge-golden/*.yaml），不调用模型
npm run eval -- judge-calibrate             # 判定校准：混淆矩阵 + Cohen's κ + PABAK → eval/reports/judge-calibration.{json,md}
npm run eval -- judge-calibrate --consistency double   # 同一终态双跑（换字段顺序）比对一致性；--min-kappa 改门槛，--strict 让样本不足也退出 1
npm run eval -- judge-calibrate --harvest eval/runs    # 把运行目录里的 judge_input.json 收割成 pending 用例，人工标注后才计分
npm run eval -- run --app <id> --scenario <id> --judge-consistency double
                                    # 单次/批次运行强制双跑判定；也可在场景里写 goal_judge.consistency: double
npm run eval -- run --app <id> --persona <id> --model-profile fast
                                    # 换模型：选 eval/config/model.yaml 里的 profile（等价于 PI_EVAL_MODEL_PROFILE=fast）
npm run typecheck
```
- **【核验】** 其他常用命令：`run --app <id> --persona <id> --pacing human|fast --out <dir>`；`tree --scenario <id> --findings <file>`；`verify --findings <file> --finding F-xxxxxxx --n 3`；`report --dirs <csv> --out <md>`；`probe-ui --steps "click:txt_phone|type:...|read"`；`probe --app <id> --desktop human`；`ablation --arms <csv> --n 5`（`ab` 为兼容别名）；`experiment --config <yaml>`；`session-check`。
- **【核验】** `run` 的退出码：`--repeat 1` 时单次 `achieved` → 0，其余 → 1；批次（**默认 3 次**）只有 `stable_pass` → 0，`flaky` / `stable_fail` / `inconclusive` → 1，便于 CI 串接。注意不带 `--repeat` 的 `run` 现在也走批次路径，输出 `batch_id` / `flake_class` 而不是单条 run。
- **【本次新增】** `run` 的 `--repeat N`（**默认 3**，`--repeat 1` 关闭批次）：每个 run 在 `run.json` 里带 `product_verdict` / `agent_claim` / `harness_status` / `repeat_index` / `repeat_total` / `flake_class`；批次目录写 `repeat-summary.json`。`flake_class` 为批级结论，任一 run 的 harness 中止或产品判定 unknown 时整批 `inconclusive`。批次目录是 `eval/runs/<scenario>-<stamp>/r1..rN`，后台按 `batch_id` 归组。
- **【本次新增】** `run.json` 的 `env_ms` / `agent_ms`：把 `duration_ms` 拆成两段，`env_ms + agent_ms === duration_ms`。`env_ms` 只含进程与浏览器生命周期（`startDemoEnvironment`、`openWeb`、`closeWeb`、`env.stop()`），其余（会话创建、工具循环、oracle/judge、写盘）都算 `agent_ms`。旧 run 没有这两个字段，读的时候按 `null` 处理，不参与拆分统计。`repeat-summary.json` 与 `run` 的批次输出也带这两项。
- **【本次新增】** `run.json` 的 `tool_duration_ms`：从 `trace.jsonl` 的 `receipt.duration_ms` 按工具名汇总（调用数、总耗时、p50/p95、`share_of_agent`、`unattributed_ms`）；`unattributed_ms = agent_ms - 工具时间`，是模型推理、会话与判定/写盘的合计，**不是纯模型时间**。旧 run 没有该字段，后台显示「—」，`flaky.json` 单列覆盖率。
- **【本次新增】** 判定可信度（12-06）：`run.json` 的 `judge` 增 `same_family`（是否 agent 同模型自我复核）/ `model_fallback`（要求的模型没注册）/ `agreement`（single|agree|disagree）/ `second` / `input_file`；有判定的运行目录多一个 `judge_input.json`（判定器实际读到的终态，可离线重判，也是校准集的来源）。`goal_judge.consistency: double` 或 `--judge-consistency double` 把同一终态按不同字段顺序判两次，不一致 → `product_verdict=unknown` + `harness_reason` 写明「两次判定不一致」，既不算通过也不算产品缺陷。`model.yaml` 的 `judge.model_id`（跨网关再补 `provider` / `base_url` / `api_key`）注册独立 judge 模型，优先级：场景 `goal_judge.model` 指名的已注册模型 > 配置的 judge 模型 > agent 自己。
- **【本次新增】** A/B 分家与统一判定：`src/experiment/`（产品变体，预注册 + ABBA + 配对 bootstrap + 护栏 + 决策）与 `src/ablation/`（pacing 消融，只做归因）各走 `npm run experiment` / `npm run ablation`；`ab --experiment` 已拆走会报错指路。实验的每条 run 直接采集 `product_verdict` / `harness_status`，harness 中止 / error / unknown 投影为不可判定并剔除出 `valid`，**不算作产品失败**；历史 summary 没有三拆时回退旧 `outcome`。后台实验页按 kind 分两段，消融不显示护栏。
- **【本次新增】** 需求补充：agent 运行中可调用 `note_feedback`（`kind: friction|feature`）记录"这步难受"或"缺个功能"，写入 `<run>/feedback.jsonl` 并落进 `run.json` 的 `feedback`；`feedback_calls` 不计入 `tools_called` 与步数预算，也不影响 `product_verdict`。`npm run eval -- feedback` 跨 run 聚合去重成 `eval/feedback/pool.md`，后台"需求池"页同源。
- **【本次新增】** canary：`eval/canary/canaries.yaml` 里每个 canary = 已知坏构建（`app`）+ 同一场景的健康构建（`control_app`）+ 必须失败的断言类型（`fail_on`）。坏构建判 `fail` 才算检出；对照失败 → `invalid`；断言已失败但 agent 撞预算中止 → `inconclusive`（不收敛，不算检出）。退出码：全部 detected 才 0。canary 运行写 `eval/canary/runs/`，被后台与服务树索引排除（`SKIP_DIRS` 含 `canary`）。
- **【本次新增】** `signal` 断言：`{type: signal, key: dropped_total, eq: 0}`，读 run 结束时的后端/采集信号（`orders_total` / `rejected_total` / `dropped_total` / `attempts_seen` / `submitted_attempts` / `steps`）；键不存在时判失败（fail-closed）。用于"界面看不出来、只有后端数字能证明"的缺陷。
- **【本次新增】** pipeline + 门禁（12-06 起改为 canary → smoke → junit → gate）：`npm run pipeline` 依次跑 canary → junit → gate，写 `eval/reports/pipeline.{json,md}`，三阶段全过才退出 0；`--skip-canary` 且无 `--run-dir/--key` 时直接判失败（不允许"什么都没查却全绿"）。`npm run gate` 把 canary 报告纳入准入：报告缺失、有空缺（missed/invalid/inconclusive）、为空、`harness_fingerprint` 与本次运行不符、或超过 24 小时（`--max-canary-age-hours` / `--allow-stale` 可调）都判失败。`harness_version` 是每场景一个（基线分区键），跨场景不可比，所以新增 `harness_fingerprint`（model + framework prompt，写进 `run.json`，老 run 现场重算）做构建绑定。
- **【本次新增】** `api_env`：`AppConfig` 新增，传给受管 API 进程，用于故障注入构建（`DEMO_SKIP_PHONE_VALIDATION` / `DEMO_ORDERS_ALWAYS_EMPTY` / `DEMO_IDEMPOTENT`）。
- 管理后台：`npm run admin`，读 `eval/` 产物，支持新增/编辑目标、新建场景与发起测试（本机最多 2 并发，按资源键排队放行；桌面窗口/API 端口/同对象互斥，不同对象可并行），说明见 `eval/admin.md`。对象卡上直接是「全量测试」「场景测试」「编辑」三个按钮，**不用先翻配置文件**。
- **分布式机制（阶段 0/1/2/3）**：`src/store/run-store.ts` 收敛 run.json 读取；`analyze` 命令本机多 worker 并行解析（无状态、口径与后台一致）；`src/queue/*` 提供 TTL 租约 + 心跳 + 崩溃接管 + fencing token，`dist-analyze --transport http|redis` 可一键演练两种后端。Redis 版用 ioredis + Lua 原子脚本，后端是本机 Memurai（Redis 7.2.5 协议）。注意这是**本地多进程验证，不是多机部署**；桌面执行层仍单机串行。详见 `artifacts/distributed-plan/DESIGN.md`。
- **【本次新增】模型档案（profiles）**：`eval/config/model.yaml` 改成 `defaults` + `profiles` + `active`：网关/鉴权/采样参数放 `defaults`，每个档案只写差异（换模型通常只改 `model_id` 与 `snapshot`）。选择优先级 `--model-profile <name>` > `PI_EVAL_MODEL_PROFILE` > `active`；`loadModelFacts()` 把档案名写进 `model_profile`（随 run.json 落盘，便于按模型分组），**不进 `model_fingerprint`**——指纹仍只由真实参数决定，参数相同的两个档案不会被拆成两个基线。旧格式（模型字段在顶层）仍可加载，整份文档视作 `default` 档案。`npm run eval -- model` 查看当前选中与各档案的环境变量是否齐。`npm run eval -- model compare --md`（`src/admin/aggregate/models.ts`）做换模型对比：按 `model_profile` 分组，但结论只取同一「对象 + 场景」且两边各 ≥ `--min-runs`（默认 3）次运行的配对差值，按较少一边的次数加权；只有一组档案、没有配对样本、或全是旧运行（`model_profile` 缺失）时明确输出「不可比」，不拿总通过率冒充效果。
- **【本次新增】分析层存储抽象 + worker 池（阶段 0/1，非分布式）**：`src/store/run-store.ts` 定义 `RunStore`（`listRunFiles` / `readRun`），默认 `FsRunStore`，后台与 worker 都经它读 run.json，换后端只改一处；`src/admin/model/run.ts` 抽出共用的 `readRunFiles()` / `finalizeRuns()`，保证进程内与 worker 的路径排序、去重、补 goal 完全一致。`src/worker/{analyze-child,analyze-pool}.ts` 用本机子进程分片解析再回主进程用同一个 `buildOverview` 聚合，`npm run eval -- analyze --workers N` 可调用。**串行与并行输出的所有统计数字逐字节相同**；但当前 241 个文件纯解析仅 36ms、子进程启动约 2s，所以并行不提速，价值在 worker 无状态、可迁移。详细边界与性能数据见 `artifacts/distributed-plan/DESIGN.md`。
- **【本次新增】** 测试对象是一等维度：`src/targets/{registry,catalog}.ts` 从 `apps.yaml` + `apps.adhoc.yaml` 读目标清单并按对象聚合所有产物；后台右上角全局 `?app=` 筛选让总览/运行/稳定性/需求池/实验/树/报表按对象切换；`POST /api/targets` / `PATCH /api/targets/:id` 可视化新增与编辑目标（都写 `apps.adhoc.yaml`；编辑手工目标写同 id 覆盖项，`apps.yaml` 原件不动）；新 run 落盘 `eval/runs/<app>/<run_id>`，**历史 run 不搬迁**；`flaky.md` / `pool.md` 增加「按测试对象」分节。
- **【本次新增】** 场景归属：`app: *` 通用、否则只绑定该对象；后台「新建场景」和场景测试弹窗的「自定义目标」都默认通用（`app: *`，所有同类对象可选），只有需要专属时才勾选/选择绑定对象，写 `eval/scenarios/custom/`，`POST /api/scenarios` 校验后原子落盘；`PUT /api/scenarios/:id` 只改自定义场景的 goal（id 不变，内置/自动发现 403）。场景下拉按对象 **platform** 过滤，不再把网站场景给桌面对象；默认不选 `full-suite`，`buildJobArgs` 也校验平台一致。内置 `eval/scenarios/full-suite.yaml`（`mode: full`）就是**全量测试**：点对象卡「全量测试」→ `npm run fulltest -- --app <id>`，复用 `discover` 的扫描 → 规划（带场景 goal）→ 逐场景执行 → 覆盖率报告 + 覆盖树状图，产物在 `eval/discover/<app>/`。普通「场景测试」是 `run --repeat 1`；flake 分类仍走 CLI 默认 3 次。
- **【本次新增】** 对象清单按基础对象分组（`TargetRecord.group`：网站取 hostname，桌面取窗口标题/exe 名），自动发现的控制台自己（`127.0.0.1:4700`）不进清单；外部网站对象未配 `auth.storage_state` 时，场景测试弹窗给出 `npm run auth -- --app <id>` 引导。
- **【本次新增】规划器容错**：`src/discover/plan.ts` 的 `parsePlanTasks()` 从模型长 JSON 中逐条恢复合法任务，尾部截断不再导致 24 个界面全部退回结构兜底；`src/discover/scan.ts` 把搜索框识别为「搜索框」而非滚动占位词，兜底任务不再生成「填写 泰剧FOOL IN LOVE，点击 换一换」这类无意义目标。规划失败/低覆盖会写 `[planner]` 日志。

- **【本次新增】对象页实时行为树**：`src/tree/live.ts` 从最近一次 `trace.jsonl`（或 `?run=` 指定目录）增量构建动作链，包含 agent 备注、反馈、工具错误与「产品判定 / agent 声明 / 工具状态」三拆归因；`GET /api/behavior?app=` 供对象详情页每 3 秒轮询。它与 `coverage.json`（任务进度）和 `tree.html`（事后合并行为树）是三个互补视图，互不替代。三者中的行为树统一改为横向流程图：`src/admin/public/behavior-flow.js` 做正交布局，`src/tree/tree.ts` 的 `flowLayout()` 生成同样的编号方框 / 折线箭头 / 黄框异常 / 判定菱形。
- **【本次新增】功能覆盖树**：`src/tree/coverage.ts` 生成 `eval/discover/<app>/coverage.json`，节点是「测试对象 → 界面 → 能力任务」，在每个任务开始/结束时原子落盘，后台「自主发现 → 详情」轮询显示实时进度。每节点执行完写 `runs/<NN>-<scenario>/snapshot.json`（最终页面文本 + 断言 + judge + 轨迹引用），点击节点可展开快照。点「重测此节点」= `POST /api/jobs {scenario_id:"full-suite",app,retest_node_id}` → `fulltest --retest-node <id>`，只重跑该节点、更新同一棵树。它与 `tree.html`（事后从工具轨迹反推的动作树）是两个独立产物，前者用于进度与单节点重测，后者用于分支/失败定位。

- **【本次新增】树更宽 + 失败回退**：`scan.ts` 的入口身份改为「URL 路径 + 标题 + 标题栏」结构指纹（原来比较整页文本，B 站推荐流轮换会把所有子入口误判为“无法回到入口页”，24 个候选全跳过、树只剩 1 个界面），并给隐藏/遮罩链接加同源 href 直达回退；扫描默认 24 个界面/深度 3，`plan.ts` 默认每界面 2–4 条、全局 48 条（`--task-width` / `--max-tasks` / `--max-surfaces` 可调）。执行时若分支未达成，回到该界面的父节点插入一个尚未跑过的兄弟任务（默认最多 2 次，`--max-backtracks`），节点记 `backtrack_to` / `backtracked_from` / `backtrack_reason`，快照记 `backtracked_from`，UI 可跳到改走的分支；单节点重测不触发回退。
- **【本次新增】** 回归/发现闭环也搬进后台：运行详情可「保存为基线」（`harness_version` 分区、append-only）、「回归对比」（终态 + finding `stable_id` 状态，动作序列仅辅助）、「复现这次运行」（恢复 seed 来源重跑）；行为树页「发现确认」表汇总全部 `findings.json`，支持按预注册判据重跑确认（confirmed/refuted/inconclusive）与标记修复/重新打开。底层仍是 `baseline` / `regress` / `repro` / `verify` 四组 CLI，后台不另写判定逻辑。

---

## 2. 关键文件（新 agent 先读这些）

| 文件 | 作用 |
| --- | --- |
| **`.trae/documents/pi-eval-agent-plan.md`** | **【本次补充】** 架构与实施计划 v12（总纲：定位、技术栈、数据模型、口径、阶段、验收、风险）。见 §6 |
| `eval/config/apps.yaml` | 注册被测应用（桌面/Web、URL、登录、夹具） |
| `src/config/schema.ts` | `AppConfig`（含 `app_env` / `api_env` / `fixtures` reset/seed/teardown）、`Expect`（11 种断言，含 `signal` / `http_delta`） |
| `src/run/fixtures.ts` | 夹具执行（失败即 error / teardown 只记录）、`{run_id}` 命名空间、`http_delta` 基线捕获、`env_fingerprint` |
| `src/persona/schema.ts` | `ScenarioSchema`（`platform: desktop/web`、`data_override`）、`resolveOracle` |
| `src/run/explore.ts` | 主流程：按 `app.kind` 分流，夹具 reset/seed→web 建账号→开浏览器→交给 agent/steps→夹具 teardown→判定；`run.json` 写 `fixtures[]` / `delta_baselines` / `env_fingerprint` |
| `src/web/browser.ts` | 浏览器状态（挂在 `globalThis`）、快照、点击/填值/等待、`ensureAccount` |
| `src/web/web-extension.ts` | 注册 `web_*` 工具（仅 `PI_EVAL_WEB=1` 时启用；每个动作返回新快照） |
| `src/web/seed.ts` | 可选 SQLite 夹具（引导数据，如复习规划） |
| `src/oracle/judge.ts` | 模型判定，含 `observed_alerts`（中间态提示）；`renderPayload` 可换序重述，`consistency: double` 双跑比对，跨家族 judge 模型解析与 `same_family` / `model_fallback` 标记 |
| `src/judge/calibration.ts` | 校准集 schema、混淆矩阵、Cohen's κ / PABAK / 查准查全特异度、报告 verdict 与 markdown |
| `src/judge/calibrate.ts` | 读取 `eval/judge-golden/`、调用判定器计分、写 `eval/reports/judge-calibration.{json,md}`；`--harvest` 从 `judge_input.json` 收割用例 |
| `eval/judge-golden/{seed,expanded}.yaml` | 校准集共 38 条（可计分 33 / 证据不足 5），每条带标注理由；`expanded.yaml` 为 12-08 扩充批 |
| `eval/reports/rag-web-v1.md` | RAG 项目的完整评测结论 |

**【核验】** 建议一并读的配套文件（原文未列，但排查时必用）：

| 文件 | 作用 |
| --- | --- |
| `src/cli.ts` | 命令分发与全部 `--` 参数定义 |
| `src/config/load.ts` | 配置加载；场景文件必须是 `version: 1` + `scenarios:` 包裹，文件名 = 场景 id，找不到时回退 `eval/scenarios/generated/` |
| `src/oracle/hard.ts` | 全部 expect 的实际匹配：`element_text` / `web_text` / `http_check` / `element_absent` / `element_state` / `url_matches` / `http_status` / `http_json` / `console_no_error` / `signal` |
| `src/runtime/model.ts` | `model_fingerprint` / `framework_prompt_hash` 事实来源；`model_profile` 记录本次用的档案名。依赖 `.env` + `eval/config/model.yaml`（+ 可选的 `eval/config/model.adhoc.yaml`，由后台「设置」页写入） |
| `src/admin/settings.ts` | 后台设置页的读写层：网关写 `.env`（密钥只存不回显）、模型档案写 `model.adhoc.yaml`（按名覆盖手写档案）、成本上限只改 `safety.yaml` 的数值行并保留注释；`src/config/yaml-edit.ts` 是不丢注释的标量编辑器 |
| `package.json` | 精确锁 `pi-agent-computer-use@0.2.0`、Playwright `1.65.1` |
| `src/tree/tree.ts` / `src/findings/findings.ts` | 行为树与 findings（红节点） |
| `src/tree/live.ts` | 对象页实时行为树：读 trace.jsonl、三拆归因、最近运行列表 |
| `src/admin/public/behavior-flow.js` | 实时流程图正交布局（深度分列、分支分行、箭头与缩放）；布局纯函数可单测 |
| `src/web/browser.ts` | Web 执行层；click/type/press 全部跟随 `target=_blank` 与 JS `window.open` popup，输入回读防吞、遮罩 ESC 重试 |
| `src/feedback/extension.ts` | `note_feedback` 工具：写 `feedback.jsonl`，带 step/screen 上下文，单轮上限 8 条 |
| `src/feedback/pool.ts` | 跨 run 聚合需求池：按「类型 + 归一化措辞」去重，输出 `pool.json` / `pool.md` |
| `src/targets/registry.ts` | 测试对象清单、表单校验、新增/编辑（写 `apps.adhoc.yaml` 覆盖项）、生成冒烟场景 |
| `src/targets/catalog.ts` | 按对象聚合运行/场景/实验/发现/需求/树/稳定性，供 `/api/targets` 与后台 |
| `src/scenarios/custom.ts` | 后台新建场景的表单校验 → 默认通用（`app: *`），只有显式绑定才限定对象 → `eval/scenarios/custom/<id>.yaml` |
| `src/admin/job-args.ts` | 任务路由：普通场景 → `run --repeat 1`，`mode: full` → `fulltest`，`repro` / `verify` → 对应 CLI，`discover` → 智能发现（URL/exe → 对象 + 场景）；通用场景强制选对象，且场景/对象平台必须一致 |
| `src/admin/workflow.ts` | 基线保存/回归对比、findings 扁平列表与状态修改；复用 `baseline`/`regress`/`findings` 模块，不另建数据源 |
| `src/discover/scan.ts` / `src/discover/nav.ts` | 通用界面扫描：结构身份判定（动态首页不再误判）、同源 href 直达回退、导航候选筛选 |
| `src/discover/pipeline.ts` / `src/discover/plan.ts` | 全量测试实现：扫描 → 带 goal 的覆盖规划（`--task-width` / `--max-tasks`）→ 逐场景执行 → 覆盖率报告 + 树；失败后回退父界面插入兄弟分支（`--max-backtracks`） |
| `src/tree/coverage.ts` | 功能覆盖树：节点状态机（pending/running/pass/fail/error）、父节点汇总、回退边记录、快照构建与原子落盘 |
| `eval/scenarios/full-suite.yaml` | 内置全量测试场景（通用、不绑定对象） |
| `src/ci/canary.ts` | canary 判定与调度：坏构建/对照、`fail_on`、`inconclusive`、`--report-only` |
| `src/ci/smoke.ts` | 发布冒烟套件：健康构建按序跑、`achieved` 才算过、抛错记失败、`--dry-run` 不调用模型 |
| `eval/gate-smoke/smoke.yaml` | 发布冒烟清单：显式写场景 + 健康构建，不按 tag 自动收集 |
| `src/ci/junit.ts` | run.json → JUnit XML（fail→failure，harness error→error，unknown→skipped） |
| `src/ci/pipeline.ts` | canary → smoke → junit → gate 四段编排；写 `eval/reports/pipeline.{json,md}` |
| `src/ci/gate.ts` | `checkRedGate`（红节点回归）+ `checkCanaryGate`（缺证据/漏检/跨构建/过期） |
| `eval/pipeline.md` / `.github/workflows/eval.yml` | pipeline 与门禁口径、CI 接入模板 |
| `eval/canary/canaries.yaml` | canary 目录：缺陷、场景、坏构建、对照构建 |

---

## 3. 换一个新 Web 软件的步骤

**最短路径（后台可视化）**：打开 `npm run admin` → 左侧「测试对象」→「智能发现并新增（拖网址到这里）」，把浏览器地址栏的 URL 拖进输入框（或粘贴）→ 点「开始发现」：后台跑 `discover`，自动打开页面、扫描界面、写 `apps.adhoc.yaml` 对象 + 生成场景计划，完成后清单和场景库自动刷新。拖 exe 路径会自动切到桌面类型（浏览器不暴露文件完整路径，需补填绝对路径 + 窗口标题）。等价 CLI：`npm run eval -- discover --url <地址>`；加 `--run` 才会执行生成的场景。需要精确控制 API 地址/账号时仍可用「+ 新增测试对象」；已有对象点卡上的「编辑」即可改入口/账号（写 adhoc 覆盖项，`apps.yaml` 不动）。然后在对象卡上直接二选一：

- **全量测试**：agent 自动扫描该对象的界面、规划覆盖任务、逐项执行，生成覆盖树状图（`eval/discover/<id>/tree.html`）。命令行等价：`npm run fulltest -- --app <id>`。
- **场景测试**：选一条同平台的场景（通用场景对所有同类对象可用），对该对象跑一次，看终态与轨迹。命令行等价：`npm run eval -- run --scenario <id> --app <id> --repeat 1`。

保存目标写 `eval/config/apps.adhoc.yaml`，不会动手工维护的 `apps.yaml`；新建场景走「场景库 → + 新建场景」，默认通用（所有同类对象可选，需要时再绑定单个对象），写 `eval/scenarios/custom/`；写错的 goal 可在场景库点「编辑」原地改。后台「智能发现并新增」与 `npm run eval -- discover --url <地址>` 共用同一个 adhoc 文件；只有明确加 `--run` 才执行生成的场景。手工配置按下面 4 步走。

1. 先确认它能本地起、拿到页面 URL 和 API URL。
2. `apps.yaml` 加一条（示例已存在 `rag-web`）：
```yaml
- id: my-web
  kind: web
  url: "http://127.0.0.1:PORT"
  api_base_url: "http://127.0.0.1:API_PORT"
  login:                    # 没有自助注册接口就删掉整段
    username_prefix: qa
    password: "QaPass2026!"
    register_path: /v1/auth/register
    # seed_sqlite: 需要预置引导数据时才加
  feature: xxx
  action_mode: physical
  admission_target: hybrid
  validation_delay_ms: 0
  expect: []
```
3. 写场景 `eval/scenarios/my-web-xxx.yaml`：`platform: web`，`goal` 写清「操作 + 期望业务结果」，`oracle: goal_judge`；要硬断言就加 `expect: [{type: web_text, matches: "..."}]` 并用 `both`。可用的硬断言：`element_text` / `web_text` / `http_check` / `element_absent` / `element_state`（visible/hidden/enabled/disabled/checked/unchecked + `value_matches`）/ `url_matches` / `http_status` / `http_json`（`eq`/`gte`/`lte`/`length_eq`/`exists`，支持 `$.a[0].b` 与 `$.items.length`）/ `console_no_error`（可配 `ignore` 正则）。示例见 `eval/scenarios/desktop-order-create-assertions.yaml`。
4. 跑：`npm run eval -- run --scenario my-web-xxx --max-minutes 8`。

**【核验】** 照抄上面第 3 步会踩 schema 校验，补三条硬约束：

- 场景文件必须是「包裹格式」，且文件名等于场景 id（`loadScenario` 用 `ScenariosConfigSchema.parse` 后按 id 查找）：
```yaml
version: 1
scenarios:
  - id: my-web-xxx          # 必须与文件名一致
    app: my-web
    feature: xxx
    platform: web
    mode: explore
    persona_refs: [p-lowtech-lowpatience-search]
    seed: 20261126
    goal: "操作 + 期望业务结果"
    action_mode: physical
    oracle: goal_judge
    goal_judge:              # oracle 含 goal_judge 时这一段必开
      enabled: true
      prompt_version: 1
      model: same_as_agent
    tags: [web, smoke]
```
- 必填字段：`id / app / feature / platform / mode / persona_refs / seed / goal / action_mode`。`expect`、`goal_judge`、`tags` 有默认值可省。
- `oracle` 的实际约束（`ScenarioSchema.superRefine`）：`hard` 或 `both` 要求 `expect` 非空；`goal_judge` 或 `both` 要求 `goal_judge.enabled: true`。**不写 `oracle` 时靠 `resolveOracle` 推断**：没开 goal_judge → `hard`；开了且有 expect → `both`；开了且无 expect → `goal_judge`。现有 `rag-web-login.yaml` 就是靠推断得到 `both`，`rag-web-qa-citation.yaml` 推断得到 `goal_judge`。
- `apps.yaml` 中 `register_path` 有默认值 `/v1/auth/register`（现有 `rag-web` 未显式写）；`username_prefix` 默认 `qa`；`feature / api_base_url / action_mode / admission_target / validation_delay_ms` 无默认值，必须写。

### 3.1 需要登录的第三方站点（登录态 + 登录墙）

B 站这类站点没有自助注册接口，登录又卡在图形验证码/扫码，agent 过不去。三道处理，按顺序用：

1. **一次性人工登录，之后复用**：`npm run auth -- --app <id>` 会**打开可见的浏览器窗口**，人工完成登录（含验证码）后回终端按回车，登录态存到 `eval/auth/<id>.json`。然后在 `apps.yml`/`apps.adhoc.yaml` 该对象下加：
```yaml
  auth:
    storage_state: eval/auth/<id>.json
    max_age_hours: 168      # 超过就警告（不阻断），提示重新登录
```
   之后每次 run 都在这个登录态上开新 context；文件缺失会直接报错并给出上面这条命令，不会静默跑成匿名。
2. **登录墙归因**：run 中出现「请先登录 / 扫码登录 / 验证码 / 跳 passport」等门禁（`src/web/login-wall.ts`），且最终产品判定是 `fail` 时，改判为 `product_verdict: unknown` + `harness_status: error`，`harness_reason` 写明「需要登录」，run.json 落 `login_wall` 证据。该结果**不计入产品缺陷**，也不进实验的 not_achieved 率；后台运行详情会显示「需要登录」标签。
3. **人看窗口 / 人工接管**：任意 run 加 `--headed`（后台场景测试弹窗勾「显示浏览器窗口」）即可看到 agent 在窗口里操作。若此时撞上登录墙，run 会**真的暂停在工具调用里**（agent 无法继续下一步），后台弹窗提示「请在浏览器窗口完成登录」，点「我已完成登录，继续」后恢复；登录态自动写回 `eval/auth/<id>.json`，下次不用再人工。等待上限 5 分钟，超时自动继续且仍按「需要登录」归因。
   **未勾选窗口（headless）时另开一个登录窗**：run 不暂停在无头页面上，而是由 `src/web/login-window.ts` 单独启动一个可见 chromium，直接打开卡住的那个 URL，人在里面登录；**登录成功后窗口自动关闭**（判定＝门禁消失且连续两次轮询干净，或出现新 cookie），会话写进 `PI_EVAL_AUTH_FILE`，run 用新 context 重开同一 URL 继续跑，登录态后续直接复用。后台弹窗文案会说明「已弹出独立登录窗口」。窗口被关/超时/打不开时退回说明弹窗（`login-blocked.json`，按 job id 记 localStorage，只弹一次）。注意：站点若登录前后 URL 与标题都不变（纯页内切换），门禁消失判定可能失灵 → 手动点「我已完成登录，继续」或回车。

上线判定口径不变：登录墙只把「失败」降级为「未判定」，永远不会把 `pass` 改掉。

---

## 4. 必须知道的坑

1. **模块实例**：扩展和 harness 是两份模块实例，共享状态必须放 `globalThis`（`web_snapshot` 曾因模块级单例报「浏览器尚未启动」，已修）。**【核验】** `browser.ts` 用 `globalThis.__piEvalWebState`，注释明确记录了该原因。
2. **ref 会重编号**：每次 `web_*` 动作都返回新快照，只能使用最新快照里的 ref；失效就 `web_snapshot`。**【核验】** 实现是每次快照先移除全部 `data-eval-ref`，再重新编号 `e1..eN`，上限 150 个元素。
3. **网络代理**：本机代理会截断外部 LLM/API 的 TLS（表现为 `Connection error.`）。给被测服务加 `NO_PROXY=<域名>`；可用 `trust_env=False` 直连做对照。
4. **登录夹具**：`ensureAccount` 假设「注册接口返回 `user_id`」（RAG 就是这样）。目标系统没有自助注册时，不要配 `login`，需小改 `explore.ts` 的账号块，改成固定账号直接注入 prompt。**【核验】** 确认：不配 `login` 时 `webBlock` 只会注入站点 URL 和 `data.username`（备用注册用户名），**不会注入账号密码**；固定账号需在 `explore.ts` 的 `webBlock` 里补。
5. **单次通过不等于稳定**：LLM agent 同一场景会有行为漂移（`desktop-order-idempotent` 5 次里 1 次没触发重复提交）。`run` 默认已跑 3 次做 flake 分类；单次结论只用于调试（`--repeat 1`）。`flaky` 只做分类和隔离，不要用 retry 把红改绿。`product_verdict` 与 `outcome` 不是一回事：前者是产品对不对，后者兼容旧的 agent 叙事（`false_success` = 产品失败且 agent 自称成功）。
5. **引导门槛**：很多系统新账号功能被引导页挡住；用 `seed_sqlite` 复制夹具，别把这部分算进功能用例。**【核验】** `seed.ts` 的 SQL 三个绑定参数依次是 `user_id`（来自 `ensureAccount` 的 `userId`）、模板文件内容、ISO 时间戳——`schema.ts` 注释写的是 "username"，实际是 **user_id**，别照注释写 SQL。
6. **快照覆盖范围**：只抓常规元素；canvas、iframe、shadow DOM、虚拟列表需要扩展 `SNAPSHOT_SCRIPT`。**【核验】** 实际选择器为 `a/button/input/textarea/select/summary/label` + `role=button|link|tab|radio|checkbox|textbox|combobox` + `[contenteditable=true]`；`label` 仅在包裹 radio/checkbox 时保留；`input` 跳过 hidden/submit/button/image/file。
7. **中间态**：`web_text` 只看最终页面；先失败后成功这类流程靠 `observed_alerts` 或 `goal_judge` 判。**【核验】** `hard.ts` 里 `web_text` 的匹配范围是 `url + title + 各元素的 role/name/value + 页面可见文本`，**不含 `alerts` 和 `observed_alerts`**；这两者只在 `judge.ts` 的模型判定输入里。
8. **【核验】判定器版本双轨**：`judge.ts` 的 `JUDGE_PROMPT_VERSION = "judge-2"` 是判定器自身的 prompt 版本；场景里的 `goal_judge.prompt_version: 1` 是场景侧版本，只进 `harness_version`。两者不是同一个东西，别互相覆盖。
9. **【核验】`both` 的失败分支**：`hard` 过了但判定器故障（judge 返回 `error`）时，run 记为 `error` 而非产品结论；`achieved = hardOk && judgeOk`。
10. **【2026-11-28 修复】红节点不等于产品缺陷**：早期 B 站全量测试 16 条红全部是测评软件自身造出来的，三条根因已修——
    - **扫描器把同一页记成几十个界面**：`navigateStep` 点击后不校验 URL 是否真变了（hover 下拉、JS 菜单、遮罩链接点击"成功"却没导航），加上首页推荐流轮播让正文指纹每次不同，于是 24 个 surface 全是首页。修法：`navigateStep` 点击后比对 `routeOf()`，没换页就用候选自带的 `href` 直达；去重改用结构签名 `surfaceSignature()`（路由+标题+字段+按钮+控件，**不含正文和 headings**——feed 页的 headings 就是轮播视频标题，含进去照样漂移）；`routeOf()` 会剥掉 `spm_id_from` 等跟踪参数。
    - **规划器模板化 `empty_state`**：给每个带搜索框的界面都套「搜不存在的关键词 → 期望空态」，而 B 站搜索永远模糊匹配（"视频 99+"），这类任务**必红**。修法：`supportsEmptyState()` 要求界面有可计数的列表（表格列或"N 条/暂无/没有找到"字样）才允许 empty_state，否则任务在执行前被丢弃并由 `fallbackTaskFor()` 补一条可执行任务（覆盖不塌陷）。
    - **控件校验太宽**：`hallucinatedControls()` 拿正文当依据，于是「登录」这种只出现在正文里的**不可点**文本入口被放行，agent 点不到只能自己输 URL，判定为"目标动作未发生"。修法：新增 `unclickableControls()`，控件必须真的出现在该界面的按钮/字段/表格列里。
11. **【2026-11-28 修复】判定器容错**：judge 返回坏 JSON（截断 / 缺 `achieved`）原本直接记 `error`。现在：`repairJson()` 按括号深度补齐未闭合的字符串与容器；仍不合法则**重试一次**并要求补全字段；两次都失败才记 `error`。
12. **【2026-11-28 修复】点击类目标要取证**：「点击换一换，期望卡片刷新」这类目标，单看终态无法判断动作是否发生。修法：`explore.ts` 在每次 web 交互前后各取一次页面状态，汇总成 `observed_changes`（step/动作/前后 URL/前后标题/前后正文片段/新增提示/错误）喂给判定器，判定器 prompt 明确要求优先用它取证。
13. **【2026-11-28 修复】样式入口不是按钮，但用户能点**：很多站点的主入口是 `<div class="login-btn">`（B 站「立即登录」）而不是真 button，采集器只认 `a/button/input/[role]` 时它根本没有 ref，agent 只能自己输 URL，判定为"目标动作未发生"。修法：快照与扫描都额外采集 `cursor:pointer` 且自身文本 ≤24 字、无可交互祖先的 `div/span/i/em/p/li`（B 站首页实测命中 8 个：立即登录、点我注册、消息、动态、收藏、历史、创作中心、投稿），role 记为 `button`。
14. **【2026-11-28 修复】验收要点以前被丢了**：规划器为每条任务写的 `expect_hint`（"判定时看什么"）在生成场景时被丢弃，judge 只能从 goal 文字猜验收标准。现在 `buildScenarios` 把它并入 goal 末尾（`判定要点：…`），judge 才有明确的判定依据。

---

## 5. 结果语义

- `achieved`：达成
- `false_success`：**未达成但有最终自述**（等同 failed，不是「骗过判定」）
- `abandoned`：超时/超步数（**【核验】** 还包括：未达成且 agent 没有任何最终文本）
- `error`：运行或判定器故障，不算产品结论
- `both`：硬断言和模型判定都过才算达成

**【核验】** `explore.ts` 的优先级：`timedOut || budgetExceeded` → `abandoned`；judge 故障且（goal_judge 或 both+hardOk）→ `error`；`achieved` → `achieved`；否则有 `finalText` → `false_success`；无则 `abandoned`。所以实现里的 `false_success` 比设计文档定义略宽（只要有 assistant 文本即可，不检查是否「声明完成」）。

设计文档 §4.3 的口径补充：`valid = achieved + false_success + abandoned`；`all_executed = valid + error`；A/B 主指标 `not_achieved_rate = (abandoned + false_success) / valid`，`false_success` 不得算作完成。

---

## 6. 设计文档要点（**本次补充**）

- 路径：`.trae/documents/pi-eval-agent-plan.md`；标题《基于 Pi 的画像驱动 UI 评测 Agent：架构与实施计划（v12）》。
- **定位**：面向内部研发的 Windows 桌面评测工具——画像 + 拟人节奏探索真实路径，A/B 对比界面/流程变体，产出可归因、可复现的发现。明确「不做」回归套件替代、生产流量切分、通用测试平台。
- **技术栈**：`@earendil-works/pi-coding-agent@1.6.0` + `pi-agent-computer-use@0.2.0`（精确锁）+ `@earendil-works/pi-ai`；zod + yaml；统计自实现。不采用 pnpm/Bun/BetterWright。
- **架构分层**：Orchestrator（explore/regress/ablation/diagnostic）→ 认知层（Pi AgentSession）→ 约束层（画像编译/防漂移）→ 运动层（仅 physical）→ 执行层（computer-use-adapter）→ 证据 → 发现管线/度量 → A/B 分析 → 报告。
- **必须记住的口径**（写报告/改代码前先查）：
  - 模型锁定三分：`model_fingerprint`（provider/api/base_url/model/snapshot/reasoning/temperature/top_p/max_tokens/seed）、`framework_prompt_hash`（仅 framework-prompt + canonical JSON 工具 schema + 安全前导，persona 不得拼入）、`harness_version`（persona/scenario/模板/motor/adapter/judge prompt 版本）。
  - run 终态四分类与 `oracle_source`；终态必须由 oracle 给出，没有 oracle 判定不允许写 `achieved`；hard 与 judge 冲突标 `oracle_conflict`，暂按 hard 计入、人工抽检后转 `needs_review`。
  - `behavior_distance = 1 - Jaccard(交互元素)`，目标 ≥0.3；元素键按 AutomationId → ControlType+Name → 路径归一化，动态文本替换占位符。
  - 发现 `stable_id = sha256(app_id | feature | element_role | phenomenon_type)`，**不含** variant/persona/物理 ref；`id_stability: ref_fallback` 不参与跨臂 diff；`coverage_diff` 单列不计 `weighted_new`；严重度权重 blocker=5 / major=2 / minor=1。
  - A/B：ABBA 是调度顺序，每 replicate 只跑 A、B 各 1 次（不是四跑）；paired + 冷 session；同 replicate 双臂共享 `run_seed = hash(scenario.seed, persona.seed, replicate_index)`；McNemar 仅用 complete pairs；bootstrap 以 pair 为重采样单元；pilot 只输出 `signal/no_signal/inconclusive`，不产 ship 标签；confirmatory 按画像层算 McNemar 样本量，30/格只是下限。实现入口：`npm run experiment -- --config eval/experiments/pilot-order-debounce/experiment.yaml`（消融是 `npm run ablation`，两者已分家）。pilot 场景启用 `goal_judge.diagnostic_only`，hard expect 决定终态，judge 冲突单列。`abandon_timeout_diff` 只统计 `budget_exceeded=max_minutes`；`max_steps` 放弃单列，不混进 timeout 护栏。桌面 run 会注入启动窗口地址+快照；`src/runtime/input-sanitizer.ts` 对已知表单字段强制 `replace`、Phone 去非数字，避免 IME/追加污染。
  - `--seed` 只覆盖数据生成/运动层/prompt 中的数据种子，不改 LLM 采样；`run.json` 会记 `run_seed/seed_source/run_index`。`repro` 优先复用原 `run_seed`，旧 run 无字段时回退 `data.seed`/`pacing.seed`（`seed_source: legacy`），可 `--seed` 覆盖。run_id 里的 `Date.now()` 只保证唯一，不是确定性承诺。
  - `decision_policy.evaluation_order` 短路求值、标签唯一；伤害类护栏一票否决在充足性判定之前；`two_sided` 不进入 ship 分支。
- **阶段状态**：Phase 0 探测、Phase 1 单画像纵向切片 + 节奏消融（**已完成，2026-11-26**）、Phase 2 多画像与度量（已完成）、Phase 3 回归与 CI（已完成）、Phase 4 A/B 模块（**pilot 规则 + 2-replicate smoke + 全量 10/格 40 run 已跑，2026-11-27；结论 `no_signal`；A 臂工具稳定性/IME 问题已修复，`fixcheck-v2` 2 replicate/格 8 run 全 achieved、A duplicate/max_steps 均为 0，修复后尚未重跑全量**）、Phase 5 负载、**Phase 6 视觉兜底与 Web（Web 臂已落地，视觉兜底未做）**。
- **RAG 自主发现（2026-11-27）**：新增 `discover` 能力（`src/discover/{scan,plan,report}.ts` + CLI）。扫描 RAG 侧边栏 10 个页面（0 跳过）→ LLM 规划 12 条任务 → 逐条执行 **12/12 achieved、0 工具错误、约 5 分钟**。产物：`eval/discover/rag-web/{pages.json,pages.md,report.md,runs/p1..p12}`、场景 `eval/scenarios/generated/discover-rag-web-pN.yaml`、树 `eval/trees/rag-web-discover.html`、报告 `eval/reports/rag-discover-v1.md`。**已知局限**：只有 goal_judge、无硬断言；只覆盖每页主路径，未自动生成异常路径；成绩/周报与后端 DB 一致性未校验。
- **Phase 1 结论**：节奏消融 v4 判 `negative`、重设假设后 v5 判 `inconclusive`（「拟人节奏 → 重复提交」因果链未证实）；输入防抖丢字场景成立并 verifier 确认（`F-97629762`，confirmed）；行为树 + findings + dev-report 已打通。
- **测试重心已调整（用户决策）**：判定从「时序/丢字」转为**业务功能正确性**（任务能否完成、数据是否正确、错误路径反馈与副作用）。丢字/重复提交/stale_ref 降级为辅助指标。功能红线：订单未创建或数量不符、重复订单、非法输入被接受、错误提示缺失或误导、必填未校验、危险操作无确认、界面崩溃或元素缺失。功能场景清单 F1–F6。
- **【核验】文档与实现的关系（重要）**：设计文档把 Web 放在 **Phase 6**，正文尚未描述 `kind: web`、`web_*`、`goal_judge`、`seed_sqlite` 等已落地的 Web 实现细节；这些以 `src/web/*`、`src/run/explore.ts`、`src/oracle/judge.ts` 和 `apps.yaml` 的 `rag-web` 为准。即：**设计文档管「为什么这么设计 / 口径怎么定」，本文档管「现在怎么跑 / 怎么接新软件」**，两者冲突时以实现 + 本文档为准。

---

## 7. 当前环境状态（**【核验】** 2026-11-26 实测）

- **RAG 三件套曾恢复并验证（2026-11-26 17:29）**：`:8501` UI 返回 200、`:8123` API 的 `/v1/health` 返回 200（根路径 404 属正常，无根路由）、`:6333` Qdrant 返回 200；三个端口均有 LISTEN。**2026-11-27 01:22 用户主动停止了这三个后台服务；未获明确指示前不要自动重启。** 2026-11-27 15:10 用户要求显式测 RAG，已按上述命令重启 8123/8501（6333 一直在跑），并跑通 `rag-web-v4` 四个 run（qa-citation s42/s43、login s42、register s42，全部 achieved，0 红节点，`eval/trees/rag-web-v4.html` 为 4 run 合并的**单棵树**（纵向布局、默认适应宽度、可切 100/70/45%）：34 节点、2 个根分支；`tree` CLI 新增 `--orientation vertical`；节点签名已把 `web_wait/computer_wait` 的时长纳入 key（修复 5s 与 8s 被折叠成同一节点））；服务当前仍在运行，是否需要停止由用户决定。
  - 中间状态：15:16 核验时 8501/8123 曾停（HTTP `000`、无 LISTEN），已用 `scripts/start.sh` 中的等价命令重新拉起：
```bash
cd D:/agent/RAG
export NO_PROXY="apihub.agnes-ai.com,localhost,127.0.0.1" no_proxy="$NO_PROXY"
uv run --no-sync uvicorn cs408rag.api.main:app --host 127.0.0.1 --port 8123
uv run --no-sync streamlit run app/streamlit_app.py --server.port 8501 --server.headless true --browser.gatherUsageStats false
```
  - 启动日志确认：BGE-M3 加载至 GPU（RTX 4070）、向量索引 5859 条、LLM 预热完成（`agnes-3.0-flash`，8.1s）。**代理绕过必须带**，否则流式生成报 `Connection error.`（见 `eval/reports/rag-web-v1.md` §评测过程说明）。
- **验证已通过（2026-11-26）**：
  - `rag-web-login` → `achieved` / `oracle: both` / 4 步 / 0 工具错误 / 17.2s；硬断言 `web_text` 与 `goal_judge`（`judge-2`）双过。目录 `eval/runs/rag-web-login-...-1795685420506/`。
  - `rag-web-qa-citation` → `achieved` / `oracle: goal_judge` / 7 步 / 0 工具错误 / 33.5s（问答生成落在预期的 10-40s 窗口内）。判定证据含实质性中文回答 + `[1]-[8]` 引用、`Agent 执行过程` 9.1s/工具 2 次、`search_knowledge_base` 592ms 返回 8 条、`search_knowledge_graph` 66ms、答案校验通过、会话仅一条无重复提交。目录 `eval/runs/rag-web-qa-citation-...-1795685600852/`。
  - `rag-web-register-validation` → `achieved` / `oracle: goal_judge` / 7 步 / 0 工具错误 / 22.0s。判定证据：`observed_alerts: "密码至少 8 位"`（中间态，最终页面已消失）+ 最终页面 `✅ reguser_... · 数据绑定此账号`、`退出登录`、问答主界面元素。**这条证明 `observed_alerts` 能正确捕获"先失败后成功"的中间态**。目录 `eval/runs/rag-web-register-validation-...-1795685917753/`。
  - 三条合并行为树：`eval/trees/rag-web-v2.html`（3 runs / 25 nodes / 0 红节点）；运行副本 `eval/web/rag-v2/`。
- Playwright `1.65.1` + Chromium/Headless Shell 已安装（`browser.ts` 的 `launch()` 有三级回退：headless shell → `channel: chromium` → `channel: chrome`）。
- `.env` 与 `eval/config/model.yaml` 均在位（`cli.ts` 启动时会 `process.loadEnvFile(".env")`；缺失不会静默通过，probe 硬门槛会失败）。
- 最近一次验证（历史）：`rag-web-login` 4 步 / 0 工具错误 / 13.9s / achieved；RAG 报告 3/3 通过、0 红节点。

---

## 7.5 测试报告与导出（2026-12-02 新增）

- 对象级报告：`GET /api/reports/target/<app>` 返回 `{markdown, filename, generated_at}`；`/api/reports/target/<app>.md` 直接下载。内容含概况、结论摘要（累计 / 通过率 / 复核 / 缺陷 / 环境阻塞 + 终态分布）、**按场景聚合的覆盖表**、**按场景合并的失败表**、稳定性、覆盖资产、需求与复现命令。同一场景跑 8 次只占一行，长目标截断到 80 字，不再把同一条 prompt 复制 N 遍。
- 运行级报告：`GET /api/reports/run/<run-id>` 与 `.md`。内容含结论（终态 / 产品判定 / 复核 / 工具状态 / 归因）、执行信息、工具耗时、断言、复核理由与证据、需求、附件。
- 运行记录 CSV：`GET /api/runs/export.csv?source=&outcome=&q=&app=`，与列表同一套过滤，UTF-8 BOM + CRLF，Excel 可直接打开。
- UI：测试对象详情与运行详情都有「测试报告」按钮（弹窗预览 / 底部「导出到本地」保存为 Markdown / 复制）；运行记录页有「导出 CSV」。报告按需从 eval 产物汇总，不落盘。
- 报告弹窗顶部有**章节目录**（`##` 标题即锚点，随滚动吸顶），90+ 行的对象报告不用再盲滚；标题栏与目录整块 sticky，关闭/复制始终可点。
- 运行记录新增**时间范围**筛选（近 24 小时 / 7 / 30 / 90 天），与来源、终态、关键词叠加，CSV 导出同一套口径。所有筛选同时写进地址栏与 localStorage：`#/runs?app=demo-desktop&outcome=fail&range=7d` 可直接分享复用。
- 导出走浏览器 Blob（复用弹窗里已取到的 markdown，不再回服务器），弹窗底部固定显示将要保存的文件名；自主发现详情页的「查看报告」旁也有「导出到本地」，即 `GET /files?path=…&download=1`（默认 inline，加参数才带 `content-disposition: attachment`）。
- 报告卡是 flex 列：头 + 目录吸顶、正文自己滚、底栏常驻——之前整卡滚动，导出按钮要翻到 90 行末尾才看得见。

## 7.6 产出目录与保留规则（2026-12-03 新增）

扫描口径：`eval/**/run.json` 全量递归，**按 `run_id` 去重**（同一运行在 `eval/web/rag-v2/` 之类证据副本里出现两次时只算 `eval/runs/` 那份）。加去重前 241 条、去重后 235 条，报告与 CSV 用同一份索引。

| 目录 | 是什么 | 处理 |
| --- | --- | --- |
| `eval/runs/` | 单次运行：`run.json` / `trace.jsonl` / 截图 | **权威**，全部保留（体积小） |
| `eval/discover/<app>/` | 自主发现的 `pages.json` / `report.md` / `coverage.json` | **权威** |
| `eval/scenarios/` | 场景定义；`generated/` 是规划器产出，`custom/` 是后台新建 | **权威**；`generated/legacy/` 只为老 run 的 scenario_id 可解析，别删 |
| `eval/experiments/`、`eval/ab/` | 实验摘要 `summary.json` + 报告 | **权威**，后台「实验结论」读这里 |
| `eval/baselines/`、`eval/findings/`、`eval/feedback/` | 基线、稳定 finding、需求池 | **权威** |
| `eval/auth/` | `storageState` 登录态 | 本机凭据，不要外传 |
| `eval/config/`、`eval/personas/` | 对象注册与 persona | **权威** |
| `eval/trees/` | 行为树 HTML；`service-<app>.html` 由后台「重建」生成，其余是历史单次树 | 可重建；只保留被报告引用的历史树 |
| `eval/reports/` | 阶段性报告（phase*、junit、rag-*） | 历史存档，别再往里堆日常输出 |
| `eval/canary/`、`eval/probe-ui/` | 一次性批次验证 | 运行**不进**后台索引（`SKIP_DIRS` 含两者），删了不影响总览；canary 结论看 `eval/canary/report.md` |
| `eval/smoke*/`、`eval/matrix/` | 一次性批次验证 | 是运行记录的来源（会计入总数/达成率），删了历史数字会变；只在确认不要这段历史时清 |
| `eval/web/rag-v1|v2/` | 早期证据副本，内容与 `eval/runs/` 重复 | 索引已去重；确认 `runs/` 有原件后可删 |
| `eval/flaky.json` / `flaky.md` | `npm run flaky` 的产物 | 每次重算覆盖，保留最新即可 |
| `artifacts/` | 调试日志、截图、`npm pack` 的 tgz（已 gitignore） | 随手清；2026-12-03 已清掉 57M 的 tgz 与全部 `.log`（58M → 464K），tgz 可从 `node_modules/pi-agent-computer-use` 重新打 |
| `scripts/debug/` | 一次性的 Playwright 截图/测量脚本（原 `.screenshots/*.mjs`） | 只在调 UI 时用，不属于产物 |

清理命令（只清纯调试产物，不动任何运行记录）：

```bash
rm -rf artifacts/*.log artifacts/*.tgz
```

## 7.7 运行标识与控制台口径（2026-12-03 第二轮）

- **运行 id 改为 `eval/` 下相对路径**（`RunSummary.id`，如 `experiments/pilot-order-debounce/runs/full-v1/runs/…/r1/A`），`short_id` 只用于显示。原因：目录名会重复——`A` 出现 32 次、`r2` 3 次，235 条运行只有 122 个不同 id，点行/深链/报告会打开「同名的第一条」运行。改后 235/235 唯一。
- `locateRun()` 仍接受旧短 id：唯一时命中，重名时返回 404 而不是随便挑一条；`run_id` 依旧可作为 id 使用。
- CSV 的「运行ID」列改用 `run_id`（真实运行身份），目录列另有完整路径。
- 需求池徽标改为**分组数**（与页面「N 条需求」同口径，19），此前统计的是 run.json 里的 feedback_id 去重数（11），两个数字互相打脸。
- 运行记录的「来源」下拉按批次类型分组（手动运行 / 变体实验 / 自主发现 / 网站评测 / 冒烟…），`experiments/…` 前缀此前没进 `SOURCE_LABEL`，40 条运行显示 95 字符原始路径；标签现在去掉结构性的 `runs` 段，并去掉与「测试对象」列重复的对象名。
- 稳定性「波动趋势」在可判定天数 < 4 时改为逐日列表（14 列柱状图只有 1 根柱＝看起来像坏了）；页脚术语说明同步中文化。
- 实验详情：护栏键、比较符（gte→≥）、分层表头（persona/pairs/b/c/p）、主指标与方向标签全部中文化，假设文案里的 `not_achieved_rate` 之类代码替换为中文名。
- 弹窗：`role=dialog` + `aria-modal`，Tab 在弹窗内循环，关闭后焦点回到触发按钮；所有图标按钮补 `aria-label`。运行详情新增「复制链接」（深链 `#/runs/<id>`），抽屉宽度 470→600 且标题最多两行。
- 「加载更多」重渲染后保持表格内部滚动位置。

## 7.8 控制台第四轮：状态口径与筛选可见性（2026-12-03 第三轮）

- `harness_status` 的 `error` / `abandoned` 在工程里是合法值，但报告与行为树只映射了 `completed`，导致运行报告、CSV、实时行为面板漏出英文 `error` / `abandoned`。现在统一为「执行中断」/「提前结束」；总览结果分布的 `false_success` 也补回红色（此前按未知态显示灰色）。
- 运行报告标题改用 `short_id`（目录名），完整 `id` 仍保留在「运行目录」与文件名里；报告标题不再是一整串 `experiments/.../runs/...`。
- 来源筛选保存到 URL/localStorage 后，若该批次已不在当前对象/索引里，下拉框会显示「当前筛选（无匹配运行）· 待清除」，不再出现「下拉框看着是全部、表格却一直空」的假象。
- 兼容性矩阵详情的 `cell.outcomes` 原始键（`achieved` 等）改为中文终态；弹窗的无障碍名称跟随标题更新。
- 静态资源改为 `cache-control: no-store`，HTML 里的 CSS/JS 与模块 import 带 `?v=4`，避免本地改完刷新仍看到旧界面。

## 7.9 测试工具链收口（2026-12-03 第四轮）

- `package.json` / `package-lock.json` 的 Vitest 固定为 **3.2.7**。5.1.2 与 4.1.12 在本机 Vite SSR 下会把测试文件里的 `describe` 和运行器本体加载成两份 `@vitest/runner` 实例（运行器全局变量为空，43 个文件在收集阶段全部失败），3.2.7 可正常运行；不要随意升级。
- `src/runtime/session.ts` 的 `import.meta.resolve()` 在 Vite SSR 下不存在，导致 7 个套件导入 `run/explore.ts` 时报错。新增 `resolveCodingAgentEntry()`：原生环境仍走 `import.meta.resolve`，SSR 环境回退到项目根下 `node_modules/.../dist/index.js`，tool-search 扩展路径不变。
- `test/live-tree.test.ts` 的 import 断言改为容忍 `?v=N` 缓存参数，避免缓存策略调整误伤测试。
- 验证：`node --check`、`tsc --noEmit` 干净；全量 **43 文件 / 404 例全绿**；4700 重启后浏览器冒烟 8 项全过（筛选、来源标签、URL 同步、复制链接、焦点陷阱、Esc、稀疏趋势、无页面错误），报告导出按钮在弹窗底栏可见。

## 7.10 功能分析与文件服务收口（2026-12-03 第五轮）

- **功能地图**：控制台有 9 个真实路由（总览/运行/对象/场景/需求/稳定性/实验/发现/发现确认）；行为树嵌在对象页、报告是模态、任务是右下角 dock；矩阵、`auth`、`session-check`、`gen-cases`、`report`、`baseline/regress`、`junit/canary/pipeline/gate` 等仍是 CLI-only。CLI 25 个命令，npm scripts 只暴露 15 个，其余走 `npm run eval -- <cmd>`。报告生成器已在 §7.13 统一到 `test-report.ts`；旧 `/api/runs/<id>/report` 已移除，只保留 `/api/reports/run/<id>`。
- **真实安全问题**：`/files?path=eval/auth/web-www-bilibili-com.json` 曾直接返回浏览器 cookies（221KB），`eval/config/apps.yaml` 也含明文密码。现在按前缀拒绝 `auth/`、`config/`、`admin/jobs/`、`scenarios/custom/`，并拒绝非本机 `Host` 头（DNS rebinding 防护）。测试覆盖敏感路径 403、越界 404、正常报告仍可下载。
- **参数边界**：负 `limit` 会让 `slice(0, -1)` 无声丢掉最后一行，现统一按正整数校验（<1 回落 100，上限 500）。
- **体验修复**：运行页「加载更多」的 `limit` 之前只写 localStorage、刷新后不恢复；现纳入 URL/本地恢复并限制在 100–500，刷新后仍显示 200 行。`StartJobInput.kind` 补上前端已在用的 `"full"`。
- **冒烟脚本修正**：报告目录跳转的正文滚动容器已从 `.report-card` 改为 `.report-card .modal-body`，脚本断言同步更新（实测跳转后 scrollTop=1229）。
- 验证：`tsc --noEmit` 干净；全量 **43 文件 / 407 例全绿**；两个浏览器脚本全过；4700 已重启。

## 7.11 操作手感优化（2026-12-04）

- 左侧导航把「总览」放回第一项（原来是「测试对象」）；空闲时右下角任务浮窗收敛成 32px 圆点，有运行中任务才展开文字与绿点，不再长期遮挡页面右下角；圆点的 `title` / `aria-label` 随状态同步为「任务记录」或「N 个任务运行中」。
- 对象卡瘦身：第二行「实验/需求/隔离」只在非零时以单行显示，全零时整行省略；操作区直接加「报告」按钮，从卡片一键打开对象报告，不必先进入详情。按钮文案缩短为「全量测试 / 场景测试 / 报告 / 实验」。
- 运行记录表格支持点击表头排序（场景、耗时、token、时间，再点切换升/降序）；场景列从 33% 加宽到 37%，时间列 10%→11%（960px 窄屏下完整显示 `12/02 22:06`，不再裁掉末位），token 列收窄。排序写入 URL 的 `sort=key:dir` 与 localStorage，刷新后保持，分享链接也能复现同一顺序。
- 验证：`node --check`、`tsc --noEmit` 干净；全量 **43 文件 / 407 例全绿**；浏览器实测导航顺序、浮窗收敛与文案同步、报告直达、时间排序（12/02 → 11/27）、排序刷新保持、窄屏时间列不裁切均生效，两个冒烟脚本全过。

## 7.12 功能体检与任务启动校验（2026-12-04）

- 逐个实测写接口与真实链路，结论：场景创建/编辑/删除（id 由服务端按 name 生成，前端用返回值）、基线保存、回归对比、行为树重建、发现状态改写、任务重启后恢复（14 条历史任务 adopt 正常）、总览口径（235 运行 / 11 对象 / 74 场景 / 19 需求组 / 9 实验 / 7 发现）全部一致且可用。
- 修掉三个真实缺陷：
  - `POST /api/jobs` 的 **ablation 分支没有前置校验**，`app=nope&scenario_id=nope` 会 201 并真的 spawn，CLI 报错后留下空目录 `eval/ab/nope-<ts>/`。现在缺参数 400、app/scenario 不存在 404，不再占槽位也不落目录。
  - 未知 `kind`（如 `bogus`）落到默认分支，报「未知场景：」误导；现在白名单校验返回 400「未知任务类型：bogus」。`StartJobInput.kind` 补上前端实际在用的 `"case"`。
  - 普通运行/全量测试只校验场景，不校验 app；传不存在的 app 会启动后失败，现在 404「测试对象不存在」。
- 运行详情里「复现 / 保存为基线 / 回归对比」三个按钮从 `run_id || id` 改为 `id || run_id`，与 API 唯一键口径一致（`run_id` 目前 235/235 唯一，但 `locateRun` 对歧义短链返回 404，用 id 更稳）。
- 验证：`tsc --noEmit` 干净；全量 **43 文件 / 408 例全绿**（新增 1 例覆盖上述校验）；实测非法请求后任务数 14→14、`eval/ab` 无残留；两个浏览器冒烟脚本全过。
- 测试残留已清理：删除探测产生的空目录与任务记录，`eval/baselines/` 从备份还原。

## 7.13 报告生成器与路由统一（2026-12-04）

- 生成器合并：`src/report/dev-report.ts` 的 Phase 1 批次报告逻辑并入 `src/report/test-report.ts`，导出 `writeBatchReport({ dirs, outFile, scenarios?, requirePacing? })`；CLI 的 `report` 命令改为调用它，旧文件删除。现在对象报告、运行报告、CSV、批次报告共用一套 `table()/cell()/duration()/pct()` 渲染与转义。
- 顺带修掉旧实现的两个边界问题：① 批次报告用 `` `${scenario}|${mode}|${arm}` `` 拼分组 key，场景或臂名含 `|` 时会串列，改为结构化 key；② Findings 标题含 `|` 会破表，现统一走 `cell()` 转义。
- 路由收敛：删除 `/api/runs/<id>/report` 与 `/api/runs/<id>/report.md`（无前端/脚本调用），只保留 `/api/reports/run/<id>` 与 `.md`；目标报告仍为 `/api/reports/target/<id>`。旧路由现在返回 404。
- 验证：`tsc --noEmit` 干净；全量 **43 文件 / 409 例全绿**（新增 1 例覆盖批次报告与竖线转义）；CLI 实测 `report --dirs eval/ab/debounce-v1` 输出与合并前一致；新路由 200（JSON 与 `.md`）、旧路由 404、目标报告 200。

## 7.14 补上两处断开的闭环（2026-12-04）

体检「功能有没有闭环」时，主链路（场景 → 运行 → 三拆归因 → 报告/导出；通过 → 基线 → 回归对比；红节点 → 发现 → 复验）是通的，但有两处走不到头，已直接补上：

- **复验结果不推进状态**：`verify` 只写 `verification`，`open` 的发现复验成 refuted 后仍显示「待处理」，`fixed` 的复验成 confirmed 后仍显示「已修复」，表格自相矛盾。新增纯函数 `statusAfterVerdict()`（`src/findings/findings.ts`），`verifyFinding()` 落盘时同步：confirmed + fixed → `regressed`；confirmed + not_seen → `open`；refuted + 非 fixed → `not_seen`；refuted + fixed 保持 `fixed`（修复经复验成立）；inconclusive 不变。后台任务坞在 verify 结束后会重渲染「发现确认」，状态即时可见。
- **需求池是只读终点**：需求能汇总、能看证据，但没有「采纳 / 已解决 / 不处理」，agent 提的需求永远停在「看到了」。新增 `eval/feedback/status.json`（key = `feedback_id`，与运行产物解耦，新 run 不重置人工判断）+ `src/feedback/status.ts` + `POST /api/feedback/status`；需求卡显示状态、支持状态筛选，统计卡改为「闭环进度 = 已解决 / 全部」。文件缺失或损坏按「全部待处理」降级，不阻断页面。
- 文档：`eval/admin.md` 的「回归与红节点闭环」「需求池」「接口」三节已同步；两处都没有引入第二套判定逻辑，CLI 与后台共用同一函数/同一文件。

## 7.15 冗余清理（2026-12-04）

不改变任何判定口径，只删「第二份实现」和「重复展示」：

- **死代码**：`src/tree/tree.ts` 的 `layoutMerged()` / `layoutMergedVertical()`（被 `flowLayout()` 取代后无人调用，约 56 行）与 `src/metrics/persona.ts` 的 `checkMonotonic()`（被 `buildSanityVerdict()` 取代，约 25 行）删除。
- **重复工具**：`delay` 原有 3 份、`exists` 4 份、`mulberry32` 2 份、pacing 扩展自带的 `sleep` 1 份。现在统一到 `src/util/async.ts`（`delay` / `pathExists`）与 `src/util/random.ts`（`mulberry32`），web 驱动、登录等待/窗口、对象注册表、目标解析、persona 生成、pacing 扩展共用一份——种子随机流只有一处实现，避免「改了副本导致 seed 不再复现」。
- **未使用符号**：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 归零（清掉 12 处未使用导入/参数，含 `probeSemantic` 与 `digestWindow` 的两个从未使用的入参）。
- **重复展示**：运行详情抽屉标题已经是场景目标，`目标` 一行又把同一段长句打印一次，已删；`.split-2` / `.divider` 两条从未被任何模板使用的 CSS 规则删除。
- **保留但看似多余**：`eval/smoke*/`、`eval/matrix/` 是历史运行记录来源（删了总览/达成率会变）；`eval/probe-ui/`、`eval/canary/` 不进索引，但 canary 报告与探针证据仍被引用，按 §7.6 保留；`behavior-flow.d.ts` / `text-fit.d.ts` 是给编辑器/未来 TS 导入用的类型声明，保留。
- 验证：`tsc` 干净（含未使用检查）；全量 **43 文件 / 415 例全绿**；9 个后台路由逐个加载无 console 错误；详情抽屉字段与截图核对无空洞。`src` 行数 25,258 → 25,148（新增两个 util 后净减 110 行）。

## 7.16 读模型与聚合分层（2026-12-04）

`src/admin/data.ts` 原来 1301 行，一个文件里同时做三件事：解析单个文件、跨记录算数、给页面拼视图。改一处统计口径要翻整文件，也容易把「读」写成「算」。现按职责拆开，**对外接口与行为不变**：

| 位置 | 职责 | 内容 |
|---|---|---|
| `src/admin/paths.ts` | 路径与解析助手 | `EVAL_DIR`、`SKIP_DIRS`、`relFromEval/relFromRoot`、`numberOrNull`、`redact` |
| `src/admin/model/run.ts` | run.json + trace.jsonl → `RunSummary` / `RunDetail` | `loadRunIndex`、`getRunDetail`、`locateRun`、`digestTrace` |
| `src/admin/model/scenario.ts` | 场景 YAML → `ScenarioInfo` | `listScenarios`、`markVariants`、`scenarioMeta`、增删改 |
| `src/admin/model/experiment.ts` | summary.json → `ExperimentSummary` | variant / ablation / matrix 三种形状归一 |
| `src/admin/model/discovery.ts` | discover 目录 → `DiscoverySummary` | 表面归一、逐表面覆盖率 |
| `src/admin/model/tree.ts` | 树文件清单 | `listTrees` |
| `src/admin/aggregate/overview.ts` | 多运行 → 总览数字 | `buildOverview`、`rollupApps`、`getOverview` |
| `src/admin/aggregate/feedback.ts` | 多运行 feedback + 人工状态 | `listFeedback`、`setFeedbackGroupStatus` |
| `src/admin/aggregate/stability.ts` | 多批次 → 抖动/最慢/隔离 | `getStability`、`setFlakeOwner`、`toFlakeInput` |
| `src/admin/aggregate/models.ts` | 多运行 → 换模型对比 | `compareModels`、`modelComparisonMarkdown`（只按同场景配对下结论） |
| `src/admin/data.ts` | 门面（26 行） | 仅 `export *`，服务端/CLI/报告/对象目录的既有导入不用改 |

- 边界：`model/*` 只把「一个文件」变成「一条记录」，不比较、不求和在记录之间；`aggregate/*` 只消费记录数组，自己不开文件（`stability` 例外，它要写 `flaky.json` 的 owner）。
- 顺带把 `getOverview` 里内联的按对象汇总抽成纯函数 `rollupApps(runs, configured)`，可直接单测。
- 缓存留在自己的模块里：run 索引 4s、场景 10s、需求 5s、稳定性 5s，失效点不变（写场景清场景缓存、写需求状态清需求缓存、写 owner 清稳定性缓存）。
- 验证：`tsc --noEmit` 与未使用检查均干净；全量 **43 文件 / 415 例全绿**；`/api/overview` 数字与拆分前一致（235 运行 / 217 达成 / 8 个对象 / 19 需求 / 74 场景 / 9 实验 / 7 发现 / 11 对象卡 / 430,102 token）；CSV 仍 235 行；9 个前端路由逐个加载无 console 错误，运行详情字段不变。

## 7.17 业务口径体检（2026-12-04）

代码结构理顺后回头看「数字和结论是否说得通」，修掉六处口径/状态问题，判定逻辑本身没有放宽：

- **「需要关注」的数字是列表长度**：`failing` 为了页面只截前 6 条，标题却渲染 `failing.length`，于是实际 11 条产品失败显示成「6 条失败」。新增 `Overview.failing_count`（未截断），UI 用它计数、列表仍只渲染 6 行。
- **同一页对不上账**：统计卡写「217 通过 / 18 未通过」，右侧写「9 条失败 · 7 条环境阻塞」，因为 18 里有 7 次是 harness 没跑完（`product_verdict=unknown`）。现在卡片改称**达成率**（= 达成 / 全部运行，本来就是它算的除法），脚注拆成三段 `217 达成 · 11 失败` + 「另有 7 次环境阻塞未计入」，`11 + 7 + 217 = 235`。对象卡与对象详情的同名指标一并改为「达成率」，与稳定性页「有效通过率 / 未剔除时」的既有写法一致。
- **日切用 UTC**：`started_at` 是 UTC，但列表/趋势都按本地时间显示，「今日」与按天趋势却用 `toISOString().slice(0,10)` 切日——本地 00:00–08:00 的运行显示为今天、统计算昨天。新增 `src/util/time.ts`（`dayKey` / `shiftDayKey`，按本机日历日），总览与 `daysOf()` 改为本地日分桶。
- **基线可能取到别的场景**：`latestPassing(root, key)` 只按 `harness_version` 找「最新通过」，而同一 harness 版本下每个场景各有一条基线，于是 `regress`、`--no-canary` 的红节点门禁、后台「回归对比」可能拿另一场景的基线比红节点 id（假回归或漏报）。签名扩为 `latestPassing(root, key, { scenario_id, persona_id })`，三处调用都传入当前 run 的场景（同 persona 优先，persona 改名后回退到同场景）。当前数据里每个 harness 版本恰好只对应一个场景，所以历史结论没有受影响，但这是迟早会踩的坑。
- **`regressed` 只活一次运行**：`upsertFindings()` 把「仍有红节点」的发现一律写成 `open`，于是复验刚判出的 `regressed` 在下一次普通运行后就被抹平，「修复没保住」的信息消失。现在 fixed / regressed 的发现只要仍复现就保持 `regressed`，其余回到 `open`，与 `statusAfterVerdict()` 一致。
- **`verification.persona_id` 存的是标题**：`verifyFinding()` 写入 `persona_id: target.title`，字段名与值不是一回事（当前无消费方）。改为记录首个 trial 实际使用的 persona。

验证：`tsc` 干净；全量 **44 文件 / 420 例全绿**（新增 `test/time.test.ts` 2 例、基线收窄 1 例、regressed 保持 1 例、`failing_count` 1 例）；`/api/overview` 返回 `failing 6 / failing_count 11 / blocked 7`，页面显示「11 条失败 · 7 条环境阻塞」「217 达成 · 11 失败 / 另有 7 次环境阻塞未计入」；`POST /api/regress` 对无同场景基线的运行返回 409（旧逻辑会拿别的场景基线继续比），对有基线且同场景的运行返回 `consistent: true`；9 个路由加载无 console 错误；资源版本 v5→v6。

## 7.18 终态单一来源（2026-12-04）

上一轮把「达成率」的分母讲清楚了，这一轮发现同一个矛盾还在别的入口：`run.json` 的 `outcome` 是历史投影，产品失败且 agent 未谎报时会写成 `abandoned`，于是同一次运行在列表里是「放弃」、在详情里是「产品判定失败」，CSV 与报告也各写一套。

- **新增 `src/run/state.ts`**：`runStateOf()` 从三拆结果派生唯一终态 `achieved / false_success / not_achieved / blocked / unknown / error`，优先级为 harness 状态 > 产品判定 > agent 自述；旧 run 没有 harness 字段时按 `outcome` 回退（`abandoned` + `budget_exceeded` 记为 `blocked`，否则 `not_achieved`）。
- **`RunSummary.state` / `agent_claim`**：运行索引、发现明细都带 `state`；运行列表、需求关注列表、详情抽屉、发现运行表、总览「结果分布」、CSV「终态」列、对象报告「终态分布」与单次运行报告统一读它。`outcome` 只保留在批次报告与老文件里。
- **筛选**：`/api/runs?state=`，旧 `?outcome=` 仍接受（`abandoned` → `blocked`）；前端筛选状态键改为 `state`，旧链接照常还原。
- **平均耗时**：卡片刻度是「今日 N 次 · 平均 X」，但 X 其实是全部运行的平均（且未启动的 0ms 运行也被算进分母）。改为只统计 `duration_ms > 0` 的运行，文案写「全部平均」。来源筛选核对过：`/api/runs` 返回的是全部 64 个批次（总览图只画前 8），不存在漏项。
- **顺带修两处「无证据当证据」**：
  - `parseRunSummary` 把 `judge: {error}`（复核超时/失败）当成 `judge=false`，会拉低复核通过率；现在只有布尔 `achieved` 才算一次复核。
  - `verifyFinding` 在 **所有 trial 都被工具掐断** 时仍判 `refuted`，会把真实发现标成「不再出现」。抽出纯函数 `src/verify/verdict.ts`：`refuted` 需要足够多的**已完成阴性** trial 让判据不可达，否则 `inconclusive`；早停也只数已完成阴性，工具失败不再缩短批次。

- **文档纠错**：§7.6 / 冗余清单里写「canary、probe-ui 的运行会计入总览」是错的——两者都在 `SKIP_DIRS` 里，删除不会改变总数；真正计入的是 `smoke*` 与 `matrix`。

验证：`tsc` 干净；全量 **46 文件 / 432 例全绿**（新增 `run-state` 4 例、`verify-verdict` 4 例、后台 4 例）。`/api/overview` 终态分布 `217 通过 + 9 假成功 + 2 未达成 + 5 环境阻塞 + 2 错误 = 235`，且 `假成功 + 未达成 = 11 = failing_count`；`?state=not_achieved` 返回 2 条、`?outcome=abandoned` 映射到 blocked 返回 5 条；CSV 与运行报告对同一运行都写「未达成 / 产品判定 失败 / 工具状态 正常完成」，不再出现「放弃」；9 个路由 0 console 错误；资源版本 v6→v7。

## 7.19 安全护栏（2026-12-06）

P0-6。此前只有一条手写的 `deny-rules.yaml` 挡「删除全部」，靠 `process_name + automation_id` 精确匹配；换一个对象就等于没有护栏。这一轮把「危险动作、页面注入、个人信息、成本」四件事变成每个运行都过的默认路径。

- **动作分级 + 事前拦截**（`src/safety/actions.ts`、`src/safety/guard-extension.ts`）：每个交互在分发前判 `read / write / destructive`，命中 `destructive` 按 `eval/config/safety.yaml` 的 `deny / confirm / allow` 处理。agent 路径用 pi 的 `tool_call` 扩展钩子（唯一能"发出去之前"拒绝的位置），固定步骤路径用 `runFixedSteps` 的 `gate` 回调；两条路同一套规则。`confirm` 在无人值守运行里等同拦截：没有人在看，说"需要确认"却放行就是自欺。`deny-rules.yaml` 的规则被转换成 `absolute` 规则并**优先匹配**——`--allow-irreversible` 只放行普通规则，绝不越过"必须人工执行"。
- **判定不被动作分级污染**：被策略拦下且因此没完成目标 → `product_verdict=unknown` / `harness_status=error`，reason 写明规则 id 与放行方法；用别的路径照样达成的运行仍是 `pass`。拦截记录在 `run.json.safety.blocked`、`safety-actions.jsonl` 和 trace 的 `step` 事件里。
- **提示注入边界**（`src/safety/injection.ts`）：判定输入里页面文本、`observed_changes` 文本、agent 自述都被 `<<UNTRUSTED_DATA>>` 包住，并在 payload 顶部说明"块内是数据不是指令"；运行期扫描 9 类话术（忽略以上指令 / 改判达成 / 伪装 system / 套取系统提示 / 伪造对话标记 / 诱导外传凭据 …）记入 `run.json.safety.injection`。判官 prompt 因此升到 `judge-4`：`eval/judge-golden` 的校准分与旧 `judge-3` 结论不可直接对比；deepseek 网关曾配独立 judge `deepseek-v4-pro` 跑出一次 κ=1.000（`same_family=false`，同家族不同型号），随后该网关余额耗尽（HTTP 402）。12-08 晚网关切到 `ip2.hackstart.org`（OpenAI 兼容 `/chat/completions`），agent=`gpt-6.2-sol` / judge=`gpt-6.2-astra`（`same_family=false`，同网关不同型号）；重跑校准因网关偶发 503（25/38 judge 失败）得到 `insufficient_sample`（κ=0.82、11 条计分），不可作为可靠性结论。
- **PII 脱敏**（`src/safety/redact.ts`）：`mask`（默认，`138****8000`）/ `hash` / `off`。覆盖手机号、邮箱、身份证、`sk-`/Bearer/密码字段，以及 `pii.extra_literals` 配置的固定账号。落点：`run.json` 的指定字段（`agent_final_text`、`submitted_phones`、`data`、`feedback`、`step_results`、`expect`、`judge` …）、`trace.jsonl`（在事件变持久化的唯一入口）、`judge_input.json` 与真正发给 judge 的内容。**只脱敏指定字段**：`harness_version`、`env_fingerprint` 是哈希，正则改写会悄悄改掉基线键。
- **成本熔断**（`src/safety/cost.ts`）：每条 assistant 消息后核对 `max_cost_usd`(1.0) / `max_tokens`(400k)，超限即 abort 并写 `harness_reason`；与 `max_steps`/`max_minutes` 正交。judge 的调用发生在循环之后，只计入 `token_usage.total`，不被熔断拦。
- **可检查**：`npm run safety` 打印合并后的生效策略（含硬件禁止规则）；控制台运行详情新增「安全护栏」段（策略、拦截表、注入命中、脱敏与成本）；`--allow-irreversible` 显式放行非 absolute 规则。

验证：`tsc` 干净；全量 **59 文件 / 631 例全绿**（新增 `test/safety.test.ts` 36 例：策略解析、分级与放行、扩展钩子端到端（写 context → 读 → 拦 → 追加日志）、固定步骤拦截、注入扫描与边界包装、脱敏三种模式与"不动指纹"、成本双上限、判定降级）。端到端实测：临时静态页 + 固定步骤场景（`goto` + 点「删除全部订单」）跑真浏览器，`goto` 通过、点击在分发前被拦，`step_results[1].blocked=true`，`run.json` 判 `unknown/error` 且 reason 带 `delete-all`，`data.phone` 已掩码为 `195****7881`，`safety-context.json` 与 `safety-actions.jsonl` 落盘正确；临时对象/场景/产物已清理，`eval/runs` 未被污染。

## 7.20 API 契约场景（2026-12-07）

P1-1。此前"测接口"只有一条 `http_check` 打 GET 取一个数：不校验响应结构、不碰 4xx、不问重复提交。界面场景补不了这些——非法手机号在界面上只能看到一句提示，后端到底返回 400 还是 200 空对象，只有直接打才知道。

- **场景层**（`src/api/schema.ts` 校验 / `src/api/contract.ts` 执行 / `src/run/api-contract.ts` 运行器）：`scenario.api` 是 `request + expect + idempotency` 的列表，`mode: api`。与 `steps` 互斥、`goal_judge` 必须关闭——没有界面终态，模型复核无处落眼。校验单独放一个只依赖 zod 的模块，否则 `persona/schema → api/contract → oracle → config/load → persona/schema` 会把 `ApiCaseSchema` 变成 undefined（踩过，报错是 zod 内部 `_zod` of undefined）。
- **一条用例自己决定自己**：状态码（单值或列表）、响应头子串、字段断言（`eq/gte/lte/length_eq/exists`，与 `http_json` 共用 `applyJsonChecks`，同一个响应不能有两种读法）、JSON Schema 子集（`type/required/properties/items/enum/min_items/max_items`；不实现 `$ref`，半吊子实现比没有更危险）。
- **幂等探针**：同一请求连发两次，`same_paths` 逐字段比对，`count` 用"发第一次之前"的基线核对资源总数只增加 `delta`。只断言"两次都 201、订单号相同"不够——后端可能同时插了一条影子记录。重复请求的可接受状态必须显式写 `expect_status`：去重后返回 200 是常见实现，默认沿用首次状态会把它误判成失败。
- **与 UI 场景共用 seed**：占位符 `{run_id}/{run_suffix}/{seed}/{phone}/{invalid_phone}` 在 url、headers、body 与 `eq` 期望值里都生效，所以同一 seed 的界面场景和 API 场景用同一个手机号；未定义的占位符判该用例失败且**不发请求**（发出去的是字面量 `{phone}`，比失败更糟）。
- **安全护栏延伸**：`DELETE` 默认不可逆、被拦；`safety.yaml` 的 `url_matches` 规则同样匹配 API 请求；拦截后的判定与点击拦截一致（`unknown/error` + 规则说明）。`kind: winforms` 且 `managed_env: true` 时只拉起演示后端，不启动桌面程序，也不占桌面。
- **判定**：全过 `pass`、任一失败 `fail`、被拦 `unknown/error`；**全部用例都拿不到响应**才判"环境不可达"，不把后端没起当成契约违约。
- **已进发布门禁**：`eval/gate-smoke/smoke.yaml` 的第一条是 `api-contract`（场景 `api-demo-contract`、对象 `demo-desktop`）。排最前有理由：它 0 模型调用、约 10 秒（几乎全是拉起演示后端的开销），后端契约一坏，后面两条要真花钱的界面冒烟跑得再顺也证明不了产品可用。契约用例失败时冒烟写的是 `api:<用例 id>`，`passed=false`、`exit 1`，和界面用例失败同一条路。
- **可检查**：`npm run api` 不跑任何东西，输出契约覆盖率（场景/用例/方法/状态码分布）与缺口（无 4xx、无 5xx、无幂等、哪些对象只有界面场景）；控制台运行详情新增「API 契约」段（逐条状态、期望、检查明细）；`run.json` 写 `api_mode/api_cases/api_summary`，trace 新增 `api` 事件。

验证：`tsc` 干净；全量 **60 文件 / 651 例全绿**（新增 `test/api-contract.test.ts` 20 例：schema 默认值与互斥、占位符渲染与未定义占位符、JSON Schema 子集、状态码/字段/响应头/schema 四类检查、传输失败、拦截不发请求、幂等通过与非幂等失败、安全闸、摘要统计）。真实数据：`api-demo-contract`（7 条）全过并落盘；`api-demo-idempotent` 在 `demo-desktop-idempotent` 上通过（`ORD-1001` 两次、总数 0→1），把同一条场景指到健康的非幂等 `demo-desktop` 上**真实失败**（`ORD-1001`/`ORD-1002`、增量 2）——证明这条用例不是同义反复。`--repeat 2` 得到 `stable_pass`；控制台按 1440 宽截图核对无溢出；临时运行目录已删。

冒烟接入实测（12-07）：`npm run smoke -- --id api-contract` → `passed: true`，`outcome: achieved`，7/7 用例（200×3 / 201 / 400×2 / 404）、`model_profile: null`、`tokens: 0`、耗时 9.7s。反向验证：临时把套件换成 `api-demo-idempotent` → 非幂等 `demo-desktop`，`exit 1`、`passed: false`、`reason` 写明 `api:create-order-twice`——证明这条门禁会红，不是摆设。两次临时运行目录与误写的 `report.{json,md}` 已删，`eval/gate-smoke/` 只剩 `smoke.yaml`。

## 7.21 视觉回归（2026-12-07）

P1-2。此前的盲区很具体：终态数据对、界面整个塌掉，运行照样判 `pass`。`element_state: visible` 对「按钮被弹窗盖住」返回 true——元素在 DOM 里、可见性也是 visible，用户看不到。

- **模块**：`src/visual/{png,diff,capture,store,run,schema}.ts`。PNG 编解码自己写（`zlib` + 手写 unfilter + CRC32）：Chromium 只产出 8 位非隔行 PNG，一个图像依赖换两个函数不值当，而且不认识的格式会直接报错而不是猜。`schema.ts` 只依赖 zod，`persona/schema` 可以安全引用（API schema 那次的循环依赖教训）。
- **三种截图**：`viewport` / `full_page` / `element`（后者必须给 `selector`）；`masks` 由 Playwright 在截图前涂色；`max_height` 裁掉过长的全页图。
- **基线键 = 浏览器-视口@缩放，元素截图也用视口键**。第一版用图片自身尺寸做键，实测踩到：改一句文案让卡片变高，键从 `454x147` 变成 `454x167`，于是「元素变高」被归档成一次全新的 `new` 基线——视觉回归要抓的布局回归，被自己的键设计藏起来了。改成视口键后同一改动报 `size_mismatch`。
- **`config_changed` 是刻意加的状态**：加一条 `masks` 会改变图片本身。既不能按像素判「产品有差异」，也不能静默重建基线（那等于把「改了比较方式」伪装成「产品变了」）。所以基线里存**每张截图各自的配置指纹**（含 `max_height`），指纹不符时判 `config_changed`，必须显式 `--promote-from`。一开始指纹是整个 `visual` 块的哈希，给一张图加遮罩会让另外两张也变成 `config_changed`，改成 per-shot。
- **不改判定**：视觉结果只写 `visual` 块，`product_verdict` 不动；截图失败只进 `harness_notes`，不让一次截图异常把完成的产品判定改成 error。
- **稳定性**：`scale: "css"`（2× 屏也输出 1× CSS 像素）、`animations: "disabled"`、`caret: "hide"`、逐通道容差（默认 10%，抗锯齿不算变化）、阈值默认 0.2%。
- **命令**：`npm run visual` 列基线；`npm run visual -- --promote-from eval/runs/<run> [--only page,card]` 推进基线；没推进成功就 `exit 1`。
- **桌面明确不覆盖**：CUA 的窗口图像会被缩放（长边上限）、可能带元素标注、DPI 语义不固定，三条都不满足「像素基线只在同一渲染条件下成立」。`platform: desktop` 直接拒载并写明原因，而不是产出只在某台机器上成立的基线。

验证：`tsc` 干净、`node --check` 干净、**61 文件 / 675 例全绿**（新增 `test/visual.test.ts` 20 例：PNG 往返与拒收非 PNG、容差与包围盒、尺寸不一致、键的分桶、配置默认值与拒载、`new→match→config_changed→match→diff` 全链、`skip` 不写基线、元素变大 → `size_mismatch`、截图异常只记 error、桌面给出 unsupported_reason、摘要计数、基线推进与「推不动要报出来」）。

真实浏览器实测（临时静态页 + 固定步骤，跑完即删）：首次 `3×new`；同状态再跑 `3×match`，`changed_pixels = 0`（证明 `scale: css` 与禁动画够稳）；改一句文案 → `page 0.415% / full 0.415%`，差异包围盒 `454×108 @ (24,83)`，差异图确认为白底红字；让卡片变高 → `size_mismatch`；加遮罩 → 三张 `config_changed`；推进基线后再跑全 `match`；固定高度区域被遮罩后，同一次改动只在未遮罩的截图里报差异。控制台 v=36 新增「视觉回归」段，缩略图 `naturalWidth` 正确（454/1440）、`/files/...` 均 200、1440 宽无横向溢出、0 console 错误；临时运行目录、基线、adhoc 对象、场景、脚本全部删除。

仍未做：桌面窗口截图、`at: step` 每步截图、跨浏览器基线、过期基线清理。视觉差异当时**没有**进 gate（要先定「谁能推进基线」）；这条已在 §7.24 定下来并按需接入。

## 7.22 可访问性（2026-12-07）

P1-3。这一层的价值不在"有 axe 跑过"，而在两件容易做成假象的事：**自动化只覆盖了 42% 的准则**，以及 **axe 判不了键盘**。

- **模块**：`src/a11y/{schema,scan,report,run,wcag,coverage}.ts`。`schema.ts` 只依赖 zod，`persona/schema` 直接引用；`report.ts` 是纯函数（axe 原始结果 → 报告），单测不碰浏览器。
- **默认开**：web 运行不写 `a11y` 也会扫。它不调模型、约 1 秒，"没人开的开关"等于没有证据。`enabled: false` 可关；`platform: desktop` 与 `mode: api` 在 schema 层拒载（没有 DOM 时给一份 0 违规报告，比不给更糟）。
- **覆盖口径来自 axe 自己的规则标签，不是猜的**：`axe.getRules(tags)` 每条规则带 `wcag143` 这类准则标签，解析成 `1.4.3` 后与 WCAG 2.2 A/AA 的 55 条准则求差。实测默认标签选中 70 条规则、只触及 **23 条准则（41.8%）**，剩下 32 条每次运行都显式列出（带级别和标题）。`incomplete` 单独计数，**从不算通过**。
- **键盘探测**：Tab 遍历记录标签/角色/可读名字/焦点框/是否遮挡。焦点指示用"聚焦态 vs 同一元素 blur 后"的 computed style 对比判定——只读聚焦态时，`outline: none`、没有 `:focus` 规则、自定义 `box-shadow` 看起来一模一样。`lost_focus` 不算失败（Chromium 在最后一个控件后把焦点交给浏览器 chrome，这是正常结束），`tab_stops: 0` 只在 `tabbable_expected > 0` 时判失败（否则"探测坏了"会被读成"页面没有可聚焦元素"）。
- **踩到的真 bug**：tsx/esbuild 会把 evaluate 回调里的 `const read = () => ...` 编译成 `__name(() => ..., "read")`，浏览器里没有 `__name`，于是每次 Tab 都抛 `ReferenceError`，而异常被吞后表现为"0 个可聚焦元素"——最误导的一种结果。修法是在页面里先定义 `__name` 垫片（`ensureEvaluateShim`），比禁止所有具名函数更耐久；同时把探测失败标成 `keyboard.ok = false`，进 `harness_notes`，不再像是正常结果。
- **两个假阳性被实测抓出来**：Tab 走到末尾 → `lost_focus` 曾被判 fail（每个正常页面都会红）；空链接 rect 0×0 曾被记成"跑到视口外"。前者从判定里去掉、后者改为只在有尺寸时判断。
- **不改判定、不进 gate**：和视觉一致，`product_verdict` 不动；扫描失败判 `error` 并写 `harness_notes`，不当产品缺陷。

验证：`tsc` / `node --check` 干净，**62 文件 / 707 例全绿**（新增 `test/a11y.test.ts` 32 例：配置默认与拒载、未知标签拒绝、55 条准则与标签解析、`fail_on` 地板语义、节点截断、影响排序、`incomplete` 单独计数、键盘三条判定、`run.json` 紧凑副本、桌面/关闭/注入失败的三种降级）。

真实浏览器实测（临时静态页 + 固定步骤，0 次模型调用）：缺陷页 → `image-alt(critical)`、`color-contrast(serious)`、`link-name(serious)` 三条全部检出，键盘 3 个停靠点全部 `indicator: none` → `fail`；同页修复版（补 alt/标签/对比度、去掉 `outline: none`）→ `violations: 0`、3 个停靠点全部 `outline` → `pass`。两次运行的 `product_verdict` 都是 `pass`，证明这项证据不干扰产品判定。`npm run a11y` 汇总出 23/55 覆盖与 32 条人工准则；控制台 v=38 新增「可访问性」段（状态、影响分级、规则表、焦点指示提示、可折叠的人工清单），1440 宽无横向溢出、0 console 错误；临时运行、场景、adhoc 对象、脚本已删除。

仍未做：桌面可访问性（需要 UIA 的焦点属性，另一层）、Shift+Tab 与组件内部导航、流程中间态扫描、违规预算（接 gate 的前置）。

## 7.23 度量与流程闭环（P1-4/5/6/8/9/10/11/12，2026-12-07）

这一批的共同点：**结论必须带分母**。每条命令都刻意留了「本项没测到」的出口，否则补齐的只是报告篇幅。

- **性能预算（P1-4）** `src/perf/{schema,collect,report,run}.ts`：web 运行默认采集（Performance API + PerformanceObserver + resource timing），`run.json` 写 `perf.metrics`、原始样本写 `perf.json`。`perf.budget` 声明门槛后，超预算且 `enforce: true` → `product_verdict: fail`，理由带「实测 vs 预算」，进 gate。采不到进 `perf.unmeasured` 并保持原判——「预算写了但没测到」是最容易被读成通过的一格。实测：LCP 20ms 对预算 1ms 被判 fail，页面文案随之改变。
- **故障注入（P1-10）** `src/faults/{schema,route}.ts`：`status`/`delay`/`abort` + glob + `times` 限次，挂 `context.route`。关键是 `hits` 与 `unmatched` 都落盘——`orders-500` 命中 2 次、`never-matches` 记 0，控制台把「声明了但没命中」标黄。没有命中计数，「我注入了 500」只是配置里的一句话。
- **需求追溯（P1-6）** `src/reqs/{schema,coverage}.ts` + `eval/config/requirements.yaml`：场景 `requirements: [REQ-xxx]`。状态按「需要人做什么」排序：`covered_fail > covered_unknown > partially_run > never_run > no_scenario > covered_pass`。`partially_run` 是刻意加的：一条需求挂三个场景只跑了一个，报 `covered_pass` 就是假绿。实测 9 条需求 → 2 条从未运行（API 两条）、7 条最新运行不可判、61/76 场景未挂需求。
- **缺陷台账（P1-8）** `src/findings/{triage,backlog}.ts`：owner / priority / root_cause(`product·harness·test·env·unknown`) / 备注 / 链接存 `eval/triage/triage.yaml`；`--export csv|md`。优先级没人工指定标 `derived`；根因非产品的单独计数；`--set` 用不存在的 key 直接报错——测试时我确实敲错了一个 key，它静默建了一条永不生效的记录，这就是假分诊。
- **套件与计划（P1-9）** `src/suites/plan.ts` + `eval/config/suites.yaml`：判断依据是「最近一次运行距今多久」而不是「上次跑得怎么样」。必需套件超期/从未运行 → exit 1，让「没人跑」这件事也能红。实测 gate-smoke 242h > 24h、canary 265h > 168h、contract 从未运行——正好对应交接文档里记的「canary 报告已过期」。
- **度量体系（P1-11）** `src/metrics/{suite,trend}.ts`：通过率分母只含可判运行（单列被排除的 unknown）；pass@k 只统计 k≥2 批次（k=1 只是通过率换了个名字）；flake 只认同批次内既过又败；成本按「有 token 记录的通过数」作分母，缺记录的运行单独计数。实测 241 次运行：通过率 82.6%（分母 23，排除 218 不可判），239 次无 token 记录——这个数字本身就是要暴露的问题。
- **差分（P1-5 的一半）** `src/differential/compare.ts`：同场景跨臂/persona/seed 比对，`product_failure` 要求 ≥2 组独立条件全败；有过的有败 → `agent_dependent`；只有一组失败 → `needs_repeat`。**每步不变量没做**（需要在 agent 循环里加逐步钩子，现在只有终态断言），这是 P1-5 剩下的一半。
- **留存（P1-12）** `src/runtime/retention.ts`：默认 dry-run，`runs_days=90 / traces_days=30 / media_days=14`，`keep_roots` 内的基线/门禁/配置永不删；`run.json` 比 `trace.jsonl` 活得久，并显式提示「交互细节不可再查」。实测造了两个 2025-06 的文件：计划列出、`--apply` 删除、空目录回收、基线未动。
- **控制台**：运行详情新增「性能预算」「故障注入」两段（预算项、无法判定的预算、最慢请求、注入规则命中计数），列表页加「性能 N / 注入未命中 N」标签，`v=39`。

**踩到的坑**：`worst()` 一开始把 `never_run` 排在 `covered_pass` 之后，于是「跑了一个场景、另两个没跑」判成通过；`--set` 不校验 key；`per_pass_usd` 把没有成本记录的通过算进分母，导致成本被低估；`applyRetention` 里「trace 删了但 run.json 保留」的提示条件是错的（同一目录的 summary 也被删时不该提示）；留存按 mtime 判年龄，拷贝目录会重置年龄。

验证：`tsc` 干净、`node --check` 干净；新增 `test/{metrics,reqs,triage,suites,differential,retention}.ts`；控制台用一份带 perf/faults/a11y 的展示运行截图核对（1440 宽无溢出、0 console 错误），核对后删除。临时 perf 运行、场景、adhoc 对象、服务端口、展示运行、`.tmp-*` 目录全部清理，`apps.adhoc.yaml` 按备份字节还原。

仍未做：P1-10 的浏览器/viewport 矩阵、桌面性能、Jira 同步、按天分区（P1-7 已在 §7.27 补上）。

## 7.24 每步不变量与视觉门禁（P1-5 后半 / P1-2 后半，2026-12-07）

这一轮补的是同一个盲区：**终态是对的，过程是错的**。它们也是上一批留下的两个"待拍板/未开工"的收口。

- **每步不变量（P1-5 后半）** `src/run/invariants.ts`：`scenario.invariants.rules[]` **复用同一套 `Expect`**，只是换了校验时机（每个动作之后），所以不存在"第二套断言语言"。`dueRules` 是纯函数：`from_step: 3, every: 2` 校验 3/5/7——第一版写 `step % every` 会从 4/6/8 开始，看起来更"整齐"，实际把 `from_step` 的语义解释错了。`sweepInvariants` 逐条记录：**每条规则只记首次破坏**，后续累加到 `repeats`（同一件事失败 40 次是一个缺陷，不是 40 行）；探测抛错进 `error`，不算违规也不算通过。
- **钩子位置**：agent 路径挂在 `tool_execution_end`（同步事件，所以用串行 Promise 链排队——桌面探测会重读同一个窗口，两条并发会抢同一批 ref）；固定步骤路径挂在 `runFixedSteps` 新增的 `afterStep`（脚本也有中间态，且每步快照本来就在手上）。判定前 `await invariantChain`，否则"判定完了才发现违规"会被记录但被忽略。
- **判定方向和其他强制检查一致**：`on_fail: fail` 只把 `pass` 变 `fail`，写进 `product_reason`（`不变量 one-order 在第 4 步被破坏：orders_total=2`），**不打断运行**（停下来会连终态证据一起丢），也不改写 `fail`/`unknown`。
- **三种"没生效"都写出来**：`checks: 0`（声明了却一次没校验）、`exhausted`（到 `max_checks` 上限）、`evaluated < configured`（某条没轮到）。不写就等于让 "0 violations" 冒充 "一直成立"。
- **schema 层拒载**：`signal` 类不变量（要等整轮结束才有值，逐步校验只会得到"不可用"）、API 契约场景（没有逐步界面状态）、桌面场景里的 `web_text`/`url_matches`/`console_no_error`（窗口没有 DOM）。
- **视觉门禁（P1-2 后半，已拍板）**：`visual.gate.{enabled,on}`，默认 **关**，默认只拦 `diff`/`size_mismatch`。三条防假门禁的规则：`new` 不在默认门槛里（首次建基线不该失败）、`gate.enabled` + `on_missing_baseline: skip` 直接 schema 报错（这个组合声称有门禁却什么都不会拦）、门禁只读已落定的 `status` 不重新算像素。触发后走的是**已有通道**：产品判定 `fail` → 行为树终点变红 → red gate 拦发布；顺手给 red gate 补了 `added_labels`，`pipeline` 的 gate 说明不再只有哈希。
- **基线年龄**：每张截图带 `age_days`，超 `max_baseline_age_days`（默认 90）时运行备注提示"基线偏旧"。旧基线仍可能匹配，但它比的是历史页面。
- **控制台**（`v=40`）：新增「每步不变量」段（标题即口径「校验 9 次 · 破坏 1 条」，`未校验` 是**红** pill，`已达上限`/`探测失败` 是黄 pill，破坏表列首次步号 + 重复次数 + 当时的原始断言详情）；「视觉回归」段加门禁口径（未入门禁 / 门禁通过 / 门禁拦住 N 张）与基线年龄列。**顺手补了一个一直缺的东西**：非断言原因造成的 `fail` 现在详情头部有「失败原因」一行——在那之前，性能预算/视觉/不变量造成的失败在界面上只有一个红色的「假成功」，理由只能翻 `run.json`。

验证：`tsc` 干净、`node --check` 干净、**73 文件 / 877 例全绿**（新增 `test/invariants.test.ts` 15 例、`test/visual-gate.test.ts` 9 例、`test/enforced-gates.test.ts` 8 例）。控制台用一份合成运行（不变量在第 4 步破坏 + 一张 diff 截图命中门禁 + 一张 112 天基线）打开实测：段落与徽标全部渲染、1440 宽无横向溢出、唯一 404 是我没给合成运行放截图文件（预期）、`product_reason` 正常显示；核对后删除合成运行与临时脚本。

仍未做：桌面窗口截图、`at: step`、跨浏览器基线、过期基线自动清理（只提示不删）；不变量不做步骤内部采样、网络类不变量只有 `max_checks` 一个刹车。

**当时 canary 没能刷新，原因是输入层坏了**（这段是历史记录，已在 §7.25 修掉）：`npm run probe -- --app demo-desktop` 两次复现 `physical_readback` **fail**（`phone_typed: false, orders: 0, order_no: ""`）、`package_pin` **fail**（`packed_sha512: null`：装的是 0.2.0、与 lock 版本一致，但仓库里没有 tarball 可验签）、`semantic_control` **limited**（驱动回 `delivered (yolo)` 并自述「UIA receipt 不是应用/焦点验证」）。当时判断「按键没送进应用」，而真实原因是 probe 自己的两条错（先 typeless 再点击、用 UIA value 回读一个没有 value pattern 的控件），见 §7.25。

## 7.25 输入通路修复：物理回读改由应用自报（12-07）

**根因用四条臂实测，不是猜**（`npx tsx scripts/diag-desktop-input.ts`，用演示程序自报的 `keys_seen` / 提交值判断，因为 `KeyInput` 是自绘控件、不暴露 UIA value）：

| 臂 | 动作 | 结果 |
| --- | --- | --- |
| A | 后台 `computer_type`（无焦点）| `phone=""`、`keys_seen=0` —— 一个键都没进应用 |
| B | 先真点击聚焦，再 `foreground: true` 类型 | `phone=13800138000`、`keys_seen=11` |
| C | 先真点击聚焦，再后台类型 | 同 B —— 决定因素是**焦点**，不是 `foreground` 标志本身 |
| D | 逐键 `computer_press` | 字符追加（`22` 个键）—— 控件只接受真实按键，`replace`/`set_value` 一律无效 |

因此旧 probe 有两处必错：**类型发生在任何聚焦之前**（A 臂：静默丢弃），**回读用 `txt_phone` 的 UIA value**（该控件永远为空）。修法：

- `probePhysical` 改为「点击聚焦（带前台 pid 集合护栏）→ `foreground: true` 类型 → 提交 → 读 `/api/attempts`」，判定改由新增的纯函数 `judgePhysicalReadback` 做：应用自报的 `keys_seen ≥ 11`、提交值等于目标号码、后端产生订单、`txt_order_no` 回显 `ORD-\d+`，四处一致才 pass。UIA value 仍记录为证据（`uia_value_exposed: false`），但不再当判定依据。新增 `test/probe-physical.test.ts` 7 例（含「没聚焦」「值被追加」「按键被防抖吞掉」三个真实失败形态）。
- `probeForeground` 的「阻断后值未变化」原来是**恒真**（`null === null`），现在只有控件真的暴露 value 时才把值比对当证据，否则说明「未分发由适配器在调用前返回判定」，并落 `value_readable: false`。
- `package_pin`：把 `pi-agent-computer-use@0.2.0` 的 tarball 落到 `artifacts/`（59,378,286 字节，与 lock 的 `packed_bytes` 一致），实测 `sha512` **等于** lock 的 `dist_integrity`。之前 fail 是「没有产物可算哈希」，不是版本漂移。

**结果**：`npm run probe -- --app demo-desktop`（含 e2e）**11 pass / 1 limited / 0 hard failure**，唯一的 limited 是 `semantic_control`——物理臂本来就该拒 `set_value`，这是设计事实，不是缺陷。

**canary 重跑结果（4 条）**：`accept-invalid-phone`、`orders-read-blind`、`duplicate-submit` 均**检出**且对照通过；`debounce-drops-keys` **未收敛**——坏臂在 `signal dropped_total=30` 已判失败、订单也已产生的情况下继续试错，24 步后撞 token 上限（407,356 ≥ 400,000）被判 `abandoned`，所以按 canary 自己的口径「断言失败但没跑完」记 inconclusive（这正是它防「agent 中途放弃被误算成抓到缺陷」的机制）。对照组 5 步完成。

**顺手修掉一个度量错误**：`suites` 的 canary 新鲜度永远算不出来——canary 运行按设计落在 `eval/canary/runs`，而 `SKIP_DIRS` 把 `canary` 排除在运行库之外，导致「刚跑完」仍被读成超期 268h。`SuiteSchema` 新增 `evidence: runs | canary_report`（默认 `runs`），canary 套件写 `canary_report`，从 `eval/canary/report.json` 的 `generated_at` / `passed` 取时间与结论；报告缺失时报「以 canary 报告为证据，但没有报告（先跑 npm run canary）」。`suites.test.ts` 补 4 例。修后 `npm run suites` 显示 canary **fresh**（结论 `fail`，因为那份报告里有 1 条 inconclusive）。

**当前门禁仍是红的，原因是三件真事**：canary 有 1 条 inconclusive；`gate-smoke` 超期 245h（含 `api-demo-contract` 从未单独跑）；`contract` 从未运行。这些都不是输入层的问题。

未做：`debounce-drops-keys` 的收敛（agent 在 `replace` 不支持的控件上试错、每步重读窗口吃 token）；桌面窗口截图、`at: step`、跨浏览器基线。

## 7.26 查「debounce canary 不收敛」：两处真缺陷（12-07）

问的是"为什么不收敛"，查下来**不是 agent 不肯停**，而是两个不会报错的数据问题。

**第一处：`trace.jsonl` 把两次运行粘在一起。** `TraceRecorder` 一直用 `appendFile`，而 canary 重放写回同一个 `bad-1` 目录，于是 11-27 那次运行的 81 行在前、12-07 这次运行的 70 行在后，同一个文件里躺了两个 `run_id`。文件仍是合法 JSONL，所以树、时间线、review、工具耗时全都静默地把两次运行当成一次读。修法两层：`src/run/artifacts.ts` 的 `resetRunArtifacts(dir)` 在开跑前清空 `trace.jsonl` / `feedback.jsonl` / `safety-actions.jsonl`（`run.json` 本来就被覆盖），并返回清掉了什么，写进 `harness_notes`；`TraceRecorder` 的**第一次写入改为 truncate**，作为不经过这条路径的调用方的兜底。新增 `test/run-artifacts.test.ts` 7 例。

**第二处：中止会把已经观测到的缺陷抹掉。** `deriveRunVerdict` 里 `abandoned` 一律 `product_verdict=unknown`。默认是对的（没跑到目标可能只是没来得及），但它同时抹掉了**已经发生的事实**：这次运行里 `signal dropped_total=30 == 0` 已判失败、订单已产生、订单号已回显，只因 agent 后来又试错到 token 上限，结论就变成 `unknown`，canary 记 inconclusive。新增 `src/run/irreversible.ts`，只认两类不可逆证据：**被破坏的每步不变量**，和**越过上限的 `signal` 计数器**（`lte` 超出、`eq` 超出；`gte` 不足不算，因为它可能只是没来得及）。`deriveRunVerdict` 新增 `irreversibleFailure`，命中时判 `fail` 并写「中止前已观测到不可逆失败：…」，`harness_status` 仍是 `abandoned`（两件事都是真的）；登录墙/策略拦截的降级对它不生效——墙不会替产品吞掉字符。新增 `test/irreversible.test.ts` 8 例、`enforced-gates.test.ts` +5 例。

**顺带把熔断原因写清楚。** 24 步就撞 400k，是因为 `max_tokens` 统计的是 `input + output + cache_read`，而每步都重读同一段前缀：16k 上下文下 400k ≈ 25 步，比 `max_steps: 40` 更早触发。中止原因现在写成 `token 超过上限：407356 ≥ 400000（input 17154 / output 6970 / cache_read 383232（占 94%）；25 条消息，平均每条 16300；上限按模型处理总量计）`。另外确认 `cost_usd` 恒为 0（`model.yaml` 的价格填的是 0），所以 `max_cost_usd` 从来没生效过，真正的刹车只有 `max_tokens`。

**没有做**：限制"试错步数"。数据不支持这个假设——这次 24 步里 14 次是 `computer_read`、4 次 `computer_timeline`，失败的读参数每次都不一样（`views: element:text,...` / `full` / `region:...`），没有连续相同的无效调用，加"同一调用连续失败 N 次即停"的闸门在这里一次都不会触发。真正的浪费是"每步重读整个窗口"，那是 agent 策略与工具报错文案的问题，不属于判定层。

**顺带发现三处「用别人的新鲜度冒充自己的」**：

1. **熔断上限与步数预算不一致**：`max_tokens: 400000` 在 18k 上下文下只够约 22 步，而 persona 的 `max_steps` 是 40~60——上限比步数先到，运行被判 `abandoned`。改成 `1200000`（60 步 × 约 20k，留余量），并在 `safety.yaml` 里写明这个算术；`npm run safety` 现在还会打一行 `cost_note`，说明价格填 0 时 `max_cost_usd` **从来没生效**（`cost_usd` 恒为 0），真正的刹车只有 token / 步数 / 时间。
2. **套件新鲜度取的是「最新一次」**：`planSuites` 原来用 `scenarios.map(last_run_at).sort().pop()`，于是一个刚跑过的场景能把整条套件洗成 fresh——`gate-smoke` 就是这样在三个桌面场景 245h 没跑的情况下显示 fresh。改为按**最久没跑的场景**算 `age_hours`，新增 `oldest_run_at` / `stalest_scenario` / `stale_scenarios`；超期说明带场景名（`gate-smoke(desktop-order-debounce 273h>24h)`），`suites` 表格列头也从「最近运行」改成「最久未跑」。
3. **报告冒充覆盖**：`gate-smoke` 列着 `rag-web-login`、canary 套件列着 `desktop-order-delete-guard`，但 `smoke.yaml` 只有 3 条用例、`canaries.yaml` 只有 4 条——报告的生成时间被当成了那些没跑过的场景的新鲜度。新增 `evidence: smoke_report`（冒烟运行在 `eval/gate-smoke/runs`，运行库同样跳过，此前 `gate-smoke` 永远超期）与 `uncovered_scenarios` 检查：报告没覆盖到套件列出的场景就写进 gaps，并计入 `required_broken`。两条不实的场景声明已按实际情况移除，`suites.yaml` 里写了原因（`rag-web-login` 需要 RAG 站点在线，等它进环境再加回）。`suites.test.ts` 从 16 例增到 19 例。

**验证**：`tsc` / `node --check` 干净；**76 文件 / 911 例全绿**；`npm run canary` **4/4 检出、0 inconclusive、exit 0**（`debounce-drops-keys` 这次 19 步自行收敛：`product_verdict=fail`、`outcome=false_success`）；四条 canary 的 `trace.jsonl` 现在各只有**一个** `run_id`；`npm run smoke` 3/3 通过；`npm run suites` 三个必需套件全部 fresh，只剩可选 `ui-regression` 超期 269h（真实：11 天没人跑）。

## 7.27 状态 / 路径覆盖（P1-7，12-07）

原来的 `discover` 只回答「哪些界面可达」，状态依赖流程仍然隐身：空购物车和有商品的购物车可能是同一个 URL，但后者多出「结账」按钮；扫描器按结构签名去重后，界面清单里看不出这是两个状态。现在每次 `discover` / `fulltest` 都额外写 `eval/discover/<app>/state-graph.json` 和 `state-coverage.md`，后台「自主发现 → 详情」同时显示状态/转移/路径摘要、同路由变体、前 12 条转移与高危缺口。

- **图怎么来**：`src/statecoverage/graph.ts` 把每个 `Surface` 当状态，导航面包屑（`via` + `path`）当 `navigation` 边；同 URL（忽略 hash/query）但控件集合不同的界面归为 `variant`，它们之间补一条 `state_action` 边，并标出「新增控件 / 消失控件」。两条边可以同端点同动作（例如「加入购物车」既是导航也是状态变化），不能互相去重——一个是「怎么到这」，一个是「状态变了什么」，所以边 id 带 `kind`。
- **覆盖只认执行证据**：扫描到某状态不等于测过。状态/转移/路径都有 `covered / attempted / uncovered`；只有 surface 匹配、动作匹配且 run 通过的证据才记 `covered`，否则最多 `attempted`。报告里状态、转移、路径三条分母单列，没有「因为看见过所以通过」。
- **缺口是什么**：未覆盖的关键转移、`conditional_control_unseen`（同路由后来才出现的控件没有运行证据）、`state_variant_unreached`、孤立入口都逐条落到 `gaps[]`，带 `severity` 和 `requires_authorization`。关键控件按 `结账/结算/下单/支付/删除/保存…` 这类词识别；这些只作为人工缺口，不自动跑。
- **自动生成任务的边界**：`suggestStateTasks` 只为来源界面**真实暴露**的非破坏性动作生成 `kind: state_transition` 任务；任务文案里也不提危险控件（发现「结账」是缺口，不等于授权 agent 去结账）。这些任务通过 `normalizeTasks({ extraTasks })` 排在模型建议之前进入同一棵覆盖树，仍受每个界面宽度和全局 `maxTasks` 限制。 destructive 动作保留在缺口里，要写成显式场景并另外授权。
- **命令与界面**：`npm run state-coverage -- --app <id>` 输出 JSON，`--md` 输出 Markdown；旧扫描没有 `state-graph.json` 时从 `pages.json` 现场构图（此时所有覆盖都是 uncovered）。后台 `GET /api/discoveries/:id` 把图带进详情，`renderStateGraphCard` 展示摘要与缺口；`app.js` 缓存版本 `v=41`。`--no-state-coverage` 可关闭（`DiscoveryOptions.stateCoverage: false`）。

验证：`tsc` 干净；新增 `test/state-coverage.test.ts` 5 例（面包屑转移与通过 run 才记覆盖、同路由变体与新增控件、自动任务排除危险控件、extraTasks 排序与去重、JSON/Markdown 产物）。原有 `discover.test.ts` 29 例保持通过；把「结账/结算」补进 `isDestructive` 后，规划器也不会把这类动作当安全入口。

仍未做：状态变体目前靠**控件差异**推断，不读业务语义（「禁用/已选/错误态」若控件集合不变仍看不出来）；桌面窗口没有 URL/面包屑，状态图只能覆盖 web 扫描；关键状态迁移要真正执行仍需人工写场景并授权。

## 7.28 视觉回归三项增强（12-08）

在 §7.21 / §7.24 的 web 视觉回归之上补齐三处历史缺口：

- **`at: [terminal, step]`**：固定步骤场景每成功执行一步就按同一组 `shots` 再拍一张，落到 `runs/<NN>/visual/steps/003-page.png`。这些是**过程证据**，不建基线、不比对、不过门禁；单张失败只记 `status: error`，不中断后续步骤。`run.json` 的 `visual.step_shots` 汇总。
- **`visual.desktop_capture`**：CUA 桌面窗口证据图。CUA 对窗口图像做长边缩放，且 `source.scale` 里的 DPI/devicePixelRatio 明确为 `null`（不能从缩放后图像反推），所以这类图固定 `status: evidence`、`visual.evidence_only=true`，`key` 用 `cua-desktop-evidence-…@0x`（0=未知 DPI）与 web 基线隔离。截图参数 `max_long_edge` / `scale` 冻结并写进 `evidence_capture`。**schema 层拒绝 `desktop_capture` 与 `gate` 同开，运行层再挡一次旧配置**——不能把测不到像素的图接成发布门禁。桌面图不受 `masks` 影响（没有 DOM 选择器）。
- **过期基线清理**：`npm run visual -- --prune` 默认只列不删，`--apply` 才删 PNG 与 `meta.json` 条目，`--max-age-days` 改阈值；时间戳不可解析的条目保留（"不知道何时拍的"不等于过期）。场景 `prune_stale: true` 则在开跑前按 `max_baseline_age_days` 自动清理，结果写进 `visual.prune` 并在 `harness_notes` 留痕。

代码：`src/visual/{schema,run,store,desktop}.ts`、`src/runtime/computer-use-adapter.ts`（保留工具返回的 image block）、`src/run/explore.ts`、`src/cli.ts`；控制台 v=42 显示证据图、每步截图与清理结果。测试 `test/visual-enhancements.test.ts` 11 例。详见 `eval/visual.md`。

**仍未做**：跨浏览器基线；桌面 DPI 分桶（当前一律 `@0x`）；桌面图的 `masks`；流程中间态的可访问性与性能采样。

## 7.29 补上闭环上两处真断点（12-08 晚）

按"功能有没有闭环"的代码核对，主干（发现 → 分诊 → 复跑确认 → 标记修复 → 门禁）是通的，但有两处是断的，这次都补了。

**一、门禁的构建绑定在"无 run"时被跳过（假绿，已实测）**

`checkCanaryGate` 只在 `expected_harness_fingerprint` 存在时比对指纹，而这个值以前只来自 `--fingerprint` 或 `--run-dir/run.json`。裸跑发布门禁没有 run，于是：

- `npm run gate` 在 agent 已从 `deepseek-flash` 换成 `gpt-6.2-sol` 时仍返回 `passed: true`
- 那份 canary 报告是 17.6 小时前旧模型产的（指纹 `f7088b60…`）
- 文档写的"换模型后拒绝旧 canary 证据"只在有 run 的路径生效

修法：`src/ci/canary.ts` 新增 `currentHarnessFingerprint()`（`loadModelFacts` 的 `model_fingerprint` + `framework_prompt_hash`，纯本地、不发网络请求），`pipeline` 与 `gate` 都加为第三级兜底。改完实测同一命令：

```
passed: false
canary.reasons: ["canary 报告的 harness fingerprint（f7088b604ebf）与本次运行（9bfc68cbaf3c）不一致"]
exit 1
```

算不出指纹（配置不可读）时 pipeline 的 gate 阶段判失败、`gate` 命令 exit 2，不静默放行。

**二、缺陷修好后不留下测试（闭环能转但不长本事）**

`finding fix` 只改状态，`regress` 只与历史 baseline 比对，没有"从 finding 生成场景"的路径——所以修完的 bug 下次重构照样能回来。

新增 `npm run eval -- scenario-from-finding --findings <file> --stable-id <id>`：生成 `eval/scenarios/regress/regress-<stable_id>.yaml`。

- 继承抓到这个缺陷时的 `expect` / `steps` / `api` / `requirements`——新写的断言从没在坏构建上失败过，不算证据
- 丢弃 `timing_hypothesis`（那是缺陷假设，不是回归目标）与 `visual.gate`（阈值被顺带继承会因无关原因拦发布）
- `source_finding` 记录 `stable_id` / `finding_id` / 严重度 / `seen_runs` / 源场景 / 生成时间
- legacy finding 没有 `stable_id` 时按 `场景/类型/标题` 重算，不是生成一个所有缺陷都撞名的 `regress-`
- 目标已存在直接拒绝（`--force` 才覆盖）；`--dry-run` 先看 YAML
- 只有 goal_judge 的源场景仍可生成，但 `notes` 明说"判定仍依赖模型自述"；既无硬断言又无 judge 时直接报错

`eval/config/load.ts` 的 `loadScenario` 加了 `regress/` 目录，生成的文件立刻可跑（实测 `loadScenario("regress-c1b73cbebf7a")` 返回 `mode: regress` + 3 条断言 + 溯源）。

代码：`src/findings/regression.ts`（新）、`src/persona/schema.ts`（`source_finding`）、`src/config/load.ts`、`src/cli.ts`、`src/ci/{canary,pipeline}.ts`。测试 `test/regression-scenario.test.ts` 13 例 + `test/pipeline.test.ts` 加 3 例。**80 文件 / 974 例全绿**。

**仍未做**：judge 校准仍卡在网关稳定性（`insufficient_sample`）。

## 7.30 闭环收口：终结态、隔离解除、回归用例进套件（12-08 夜）

上一轮记的"仍未做"三件里，两件是纯代码（缺的是**表达与调度**，不是检测逻辑），这次都补了。

**一、分诊有了终结态，但"已修"仍然不在这里**

`TriageRecord` 加 `resolution`：`wontfix` / `duplicate` / `accepted_risk` / `not_reproducible`。四条约束是有意加的摩擦：

- 必须写 `resolution_note`——没有理由的关闭等于把缺陷悄悄抹掉
- `duplicate` 必须给 `duplicate_of`
- `accepted_risk` 必须给 `review_by`（YYYY-MM-DD）——否则"接受风险"等于"永久接受"
- 写了终结理由却没有 `resolution` 也拒绝：这条缺陷到底是开着还是关了

`fixed` 故意**不在**枚举里。那个词属于 `findings.status`，只有 `verify` 或 `finding fix` 能写；把它放进下拉框，就等于让一次点击替代一次重跑。

台账口径随之拆开：`open` 只算"还欠一个修复"的（未修复且未按决定关闭），`decided` / `fixed` 各自单列，仍然全部列出。两条新提示盯着两个真问题：

- `accepted_risk` 过了复审日期 → `review_overdue` 计数 + 点名（`<key>@<date>`）
- findings 说 `fixed`、分诊还写着"不修" → 点出矛盾，以 findings 为准（两处真相不一致时，静默偏向任何一边都会让台账开始撒谎）

CLI：`npm run triage -- --set <key> --resolution accepted-risk --review-by 2027-03-01 --note "低频，先接受"`；`--resolution -` 撤销（连同 `review_by` / `duplicate_of` / 理由一起清掉，否则下次读取 schema 直接拒绝）。`accepted-risk` 与 `accepted_risk` 都收。

**二、隔离可以人工解除，但解除会被自动证伪**

自动规则只回答"翻得够不够多"，回答不了"我刚修好了"。没有出口时，修好的场景要等旧 flaky 批次滑出窗口（最长两周）才解除隔离。

`eval/config/quarantine.yaml` + `npm run flaky -- --release <scenario> --reason "..." [--release-days 7]`：

- `release` 只是**声明**：只压制声明（`claimed_at`）之后的隔离；之后只要再出现**一个** flaky 批次，立刻判 `falsified` 并恢复隔离。否则"解除"就成了永久免疫按钮，隔离名单也就不再是证据
- `until` 到期后交回自动规则（该隔离就隔离，不该就放行），不是"到期自动解除"
- `hold` 是反向声明：窗口看起来干净只是证据过期了，强制保持隔离（故不接受 `until`）
- 必须写理由；场景名不在窗口内直接拒绝（`--force` 才允许为未跑过的场景预置）
- 报告新增「人工覆盖」表：动作 / 状态 / 声明时间 / 到期 / 声明后 flaky 数 / 自动结论 / 生效结论 / 理由——两个结论并排显示，读者能看出是谁改了谁的判断
- `--unrelease` 删除覆盖；`--quarantine-file` 换文件（测试用）

**三、生成的回归用例自动进套件**

`scenario-from-finding` 写盘后自动把场景 id 追加进 `suites.yaml` 的 `regressions` 套件（不存在则以 168h / required 创建）。实测：生成后 `npm run suites` 立刻把它判为 `never_run`、`required_broken: 1`、exit 1——一个生成完没人跑的用例，现在会让计划变红，而不是安静地躺在目录里。

- 用 YAML Document 原地编辑：`suites.yaml` 的价值一半在注释（每条套件都写了"为什么某个场景**不**在里面"），整体重写会把它们全删掉；实测往返字节一致
- 写前过 `SuitesConfigSchema`，不合法就放弃；重复生成幂等（不重复追加）
- `--suite <id>` 指定别的套件，`--no-suite` 跳过

改完 `npm run suites` 输出里 `regressions` 是 `never_run` + `required_broken: 1`——这是设计意图，不是回归。

代码：`src/findings/triage.ts`、`src/flake/quarantine.ts`（新）、`src/flake/pool.ts`、`src/suites/edit.ts`（新）、`src/config/load.ts`（`SUITES_FILE`）、`src/cli.ts`、`eval/config/quarantine.yaml`（新）。测试：`test/triage.test.ts` +14、`test/quarantine.test.ts` 21（新）、`test/suites-edit.test.ts` 10（新）。**82 文件 / 1019 例全绿**。

**仍未做**：judge 校准卡在网关（`insufficient_sample`）；回归用例进套件后仍需有人真跑一次才会转 `fresh`（计划会一直红到那时，这是故意的）。

## 7.31 盲审：入口层与披露层（12-08 深夜）

按零背景使用者走了一遍（根目录 → CLI 首跑 → 后台 7 页 → 数据口径），发现的问题都不是检测逻辑，而是「进不来」和「看不见」。

**入口层**
- 根目录没有 README。新增 `README.md`：5 分钟路径（install → `.env` → `doctor` → `admin` → 第一条 run）+ 已知边界（judge 未校准、区分度未验证、场景偏简单、隔离不影响执行）。
- `src/cli.ts:732` 原来 `process.argv[2] ?? "probe"`：**无参数 = 悄悄跑 probe**，实测在坏网关上 40s 无输出挂死。改为无参数/`help`/`--help` 打印命令清单（`src/cli/usage.ts`，七组共 48 行），无参数 exit 2、help exit 0；未知命令附完整清单。
- `run` 原来缺 `--scenario` 时默认跑 `desktop-order-create`（`arg("scenario", "desktop-order-create")`），实测同样是"跑到你没要求的用例"然后挂住。改为缺参即报错、列出顶层场景、exit 2。
- 新增 `doctor`：一次极小请求（15s 超时、不重试）分类 address / key / api / quota / 5xx / timeout / 200-但非 completion，每类给"改哪一项"的指引，exit 3（与用法的 2 区分）。`run` 开跑前默认调它，`--skip-preflight` 或 `PI_EVAL_SKIP_PREFLIGHT=1` 可关。实测：`unreachable`（10.6s）与 `timeout`（15.0s）都能正确分类并给出「一次 ping 都十几秒的话，换网关比调参有效」。

**披露层**
- 判定质量页：κ 0.820 原本是第一张卡且绿色，「样本不足」只是下方一个橙色小标签 —— 非专业读者会读成「判定合格」。现在当 `scored < 30` 或 verdict 为 `insufficient_sample/not_scored` 时，顶部出现 `.notice` 警示条（"κ 不可引用：可计分 11 条，少于 30 条"），κ 图标转 amber，第一卡 foot 改为「样本不足，不可引用 · 需 ≥ 30 条」，第二卡改为「已标注 38 条 · 可计分 11/30，还差 19 条」（澄清"38 已标注为什么还不够"）。判定逻辑未动。

**没改但记下了**：缺陷台账与回归用例没有后台入口；磁盘 259 个 run.json vs 页面 241（其中 12 条来自刻意排除的 `canary/`、`gate-smoke/`，剩 6 条未查明）；token 金额显示 $0.00。

**验证**：84 文件 / 1044 例全绿，`tsc` 干净；浏览器实测判定质量页 0 console error，警示条与 amber 图标均生效。新增 `test/gateway-preflight.test.ts` 18 例（含"HTTP 200 + 代理错误页必须判 bad_response"）、`test/cli-usage.test.ts` 6 例（含"usage 列出的命令必须在 cli.ts 中存在"的防漂移测试）。

## 8. 建议新会话开场

> 先读 `.trae/documents/pi-eval-agent-plan.md`（设计总纲，重点 §0.4 指纹分层、§4.3 终态口径、§6.7 A/B、§7 阶段状态），再读 `eval/config/apps.yaml`、`src/config/schema.ts`、`src/persona/schema.ts`、`src/run/explore.ts`、`src/web/browser.ts`、`src/cli.ts`。然后按 §3 给 `<新软件>` 加 `kind: web` 的 app 和场景；**先确认服务已起**（§7），再跑一条登录/首页冒烟用例验证执行层。

---

## 附录 A · 本次会话核验明细

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 设计文档 | 存在且为 v12；Web 属 Phase 6；Phase 1 完成；重心转功能性 | `.trae/documents/pi-eval-agent-plan.md` |
| 三条主命令 + typecheck | 参数名全部有效 | `src/cli.ts:45-56, 73-87, 112-137`；`package.json` scripts |
| 场景文件格式 | 必须 `version:1` + `scenarios:[]`，文件名 = id，generated 回退 | `src/config/load.ts:101-115`；`eval/scenarios/rag-web-login.yaml` |
| oracle 约束 | hard/both 需 expect 非空；goal_judge/both 需 `goal_judge.enabled`；不写则靠推断 | `src/persona/schema.ts:109-129` |
| `web_text` 范围 | url/title/元素 role·name·value/页面文本；不含 alerts | `src/oracle/hard.ts:37-48` |
| `observed_alerts` | 只进模型判定输入；`explore.ts` 在每次 web 动作后累积 | `src/oracle/judge.ts:34-41, 76-83`；`src/run/explore.ts:311-320, 459-466` |
| globalThis 状态 | `__piEvalWebState`；注释记录「扩展与 harness 两份模块实例」 | `src/web/browser.ts:27-44` |
| ref 重编号 | 每次快照先移除 `data-eval-ref` 再编号 `e1..eN`，上限 150 | `src/web/browser.ts:103-220` |
| 快照选择器 | 含 summary / role=* / contenteditable；input 跳过 5 类 type | `src/web/browser.ts:154-180` |
| `ensureAccount` | 返回 `data.user_id`；403/409 时改走 login 恢复 id | `src/web/browser.ts:291-317` |
| `seed_sqlite` 绑定 | 实参为 `account.userId`、模板内容、ISO 时间戳 | `src/run/explore.ts:208-211`；`src/web/seed.ts:16-23` |
| 固定账号缺口 | 不配 `login` 时 `webBlock` 不含账号密码 | `src/run/explore.ts:350-359` |
| 判定器版本 | `judge-2`（判定器）vs 场景 `prompt_version: 1`（harness） | `src/oracle/judge.ts:9`；`src/run/explore.ts:166` |
| 终态优先级 | 超时→abandoned；judge 故障→error；否则按 achieved/finalText | `src/run/explore.ts:475-485` |
| 端口状态 | 15:16：8501/8123 DOWN、6333 UP；17:29：三者全部 UP | `curl --noproxy '*'` + `netstat -ano -p tcp`（2026-11-26） |
| 冒烟验证 | `rag-web-login` achieved / both / 4 步 / 0 错误 / 17.2s | `npm run eval -- run --scenario rag-web-login --max-minutes 8`（2026-11-26 17:29） |
| 问答验证 | `rag-web-qa-citation` achieved / goal_judge / 7 步 / 0 错误 / 33.5s | `npm run eval -- run --scenario rag-web-qa-citation --max-minutes 8`（2026-11-26 17:33） |
| 中间态验证 | `rag-web-register-validation` achieved / goal_judge / 7 步 / 0 错误 / 22.0s，`observed_alerts` 抓到「密码至少 8 位」 | `npm run eval -- run --scenario rag-web-register-validation --max-minutes 8`（2026-11-26 17:38） |
| 行为树 | `rag-web-v2.html` 3 runs / 25 nodes / 0 红节点 | `npm run eval -- tree --dir eval/web/rag-v2 --out eval/trees/rag-web-v2.html` |
| 生成用例草稿 | 已存在 6 条（demo-desktop ×3、rag-web ×3） | `eval/scenarios/generated/` |
