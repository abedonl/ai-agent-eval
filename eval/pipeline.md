# Pipeline 与门禁

一条命令把「这套测试还能不能抓到缺陷」变成 CI 的退出码：

```bash
npm run pipeline
```

内部三个阶段，顺序固定：

| 阶段 | 做什么 | 失败意味着 |
|---|---|---|
| `canary` | 跑 `eval/canary/canaries.yaml` 里的已知坏构建 + 对照构建 | 套件已经抓不到某个已知缺陷（漏检），或对照构建也失败（canary 本身无效），或断言失败但 agent 没跑完（未收敛） |
| `smoke` | 跑 `eval/gate-smoke/smoke.yaml` 里的健康构建主流程（首条是 0 模型调用的 API 契约，其后是界面流程） | 任一冒烟场景没到 `achieved`（含执行抛错、harness 中止、断言失败、契约用例失败） |
| `junit` | 把 canary / 冒烟运行目录（以及 `--run-dir` / `--junit-dirs`）里的 `run.json` 转成 JUnit XML | 一个用例都没收集到（说明运行产物缺失），而不是"有用例失败"——坏构建本来就该失败 |
| `gate` | canary 门禁 + 冒烟门禁 +（可选）红节点回归门禁 | canary 报告缺失/过期/来自别的构建，冒烟未通过，或出现新的红节点 |

结果写 `eval/reports/pipeline.json` 与 `pipeline.md`，退出码 `0` 只在四阶段都通过时给出。canary 回答"测试还能不能抓到 bug"，smoke 回答"健康构建还能不能跑通主流程"；两个证据都要有，发布才放行。

## 用法

```bash
# 完整跑：4 个 canary（含对照）→ 3 条冒烟（1 条 API 契约 + 2 条界面）→ JUnit → 门禁
npm run pipeline

# 只对已有 canary 运行重新裁决（post-merge 常用，不花 agent 调用）
npm run pipeline -- --reuse-canary

# 单独跑冒烟套件；--list 只列清单，--dry-run 校验配置但不调用模型
npm run smoke -- --list
npm run smoke -- --dry-run

# 只跑部分 canary
npm run pipeline -- --id debounce-drops-keys,accept-invalid-phone

# 加上红节点回归门禁：拿一个已完成的运行和该 harness_version 的基线比
npm run pipeline -- --reuse-canary --run-dir eval/runs/<run> --key <harness_version>

# 明确告诉门禁"canary 应该来自哪个构建"
npm run pipeline -- --reuse-canary --fingerprint <sha>
```

常用参数：

| 参数 | 作用 |
|---|---|
| `--reuse-canary` | 不重跑，直接按 `eval/canary/runs` 里已有运行重建报告 |
| `--skip-canary` | 跳过 canary（必须同时保留冒烟或红节点门禁，否则没有任何检查，门禁判失败） |
| `--skip-smoke` | 跳过冒烟（临时排障用；发布流水线不要带） |
| `--smoke-id` / `--smoke-file` / `--smoke-out` | 冒烟用例过滤、套件文件、运行目录（默认 `eval/gate-smoke/smoke.yaml` / `eval/gate-smoke/runs`） |
| `--run-dir` / `--key` | 红节点门禁：当前运行目录 + 基线 key |
| `--fingerprint` | canary 证据必须来自这个构建；缺省时从 `--run-dir` 的 `run.json` 推导，再缺省则用当前生效配置现算 |
| `--max-canary-age-hours` | canary 报告有效期，默认 24 小时 |
| `--allow-stale` | 关闭新鲜度检查（报告可以很旧） |
| `--junit-dirs` / `--junit-out` | 额外要并入 JUnit 的运行目录 / 输出路径 |

## gate：canary 的五个准入条件 + 冒烟

`gate` 现在同时检查两件事，任一不通过退出码就是 1：

```bash
npm run gate                      # 只查 canary
npm run gate -- --run-dir <dir> --key <ver>   # 红节点 + canary
npm run gate -- --no-canary --run-dir <dir> --key <ver>  # 只查红节点（逃生口）
```

canary 报告必须同时满足：

1. **存在**——没有报告就是没有证据，不允许"没跑等于通过"。
2. **全部检出**——`missed` / `invalid` / `inconclusive` 都阻塞；`skipped`（配置里 `enabled: false`）不阻塞。
3. **非空**——报告里 0 个条目不能当通过。
4. **同一构建**——`harness_fingerprint` 必须唯一且等于本次运行的指纹（推导顺序：`--fingerprint` → `--run-dir` 的 `run.json` → **当前生效配置**）。
5. **不过期**——默认 24 小时内；`--allow-stale` 或 `--max-canary-age-hours 0` 关闭。

冒烟报告由本次 pipeline 现场生成（`eval/gate-smoke/report.{json,md}`），没有"复用旧报告"的开关——发布时必须证明当前构建的主流程还能跑通。只有 `achieved` 算通过；执行抛错记成失败用例，套件被过滤到 0 条也判失败。

### 为什么是 fingerprint 而不是 harness_version

`harness_version` 是 `scenario + persona + prompt + motor + adapter + judge_prompt` 的哈希，**每个场景一个值**，它是基线的分区键。四个 canary 用四个场景，所以天然有四个 `harness_version`——拿它做"是否同一套 harness"的判断会永远不相等。

`harness_fingerprint` 取的是所有运行共享的部分（`model_fingerprint + framework_prompt_hash`），每个 run 都写进 `run.json`；老运行没有这个字段时由这两个字段现场重算，所以历史 canary 也能直接参与门禁，不需要重跑。

模型换了、框架提示词改了 → fingerprint 变 → 旧 canary 报告作废，必须先重跑 canary。这正是我们要的：换模型后"还能抓到缺陷"没有被证明过。

> **12-08 修的一个漏洞**：以前指纹只从 `--fingerprint` 或 `--run-dir` 推导，两者都没有时（也就是**最普通的发布门禁**）`expected_harness_fingerprint` 是空的，`checkCanaryGate` 直接跳过构建比对。实测 `npm run gate` 在 agent 已从 `deepseek-flash` 换成 `gpt-6.2-sol` 时仍返回 `passed: true`，因为那份 canary 报告是 17.6 小时前旧模型产的。
>
> 现在补了第三级兜底：没有 run 时用当前生效配置现算指纹（`currentHarnessFingerprint()` = `loadModelFacts` 的 `model_fingerprint` + `framework_prompt_hash`），和报告里的指纹比对。同一个命令现在返回：
>
> ```
> passed: false
> canary.reasons: ["canary 报告的 harness fingerprint（f7088b604ebf）与本次运行（9bfc68cbaf3c）不一致"]
> exit 1
> ```
>
> 算不出指纹（网关/模型配置读不到）时 `pipeline` 的 gate 阶段判失败、`gate` 命令退出码 2——不会因为"读不到"而静默放行。

> 换网关 / 换模型 / 改成本上限可以直接在后台「设置」页做（`npm run admin` → 设置）：网关写 `.env`、档案写 `eval/config/model.adhoc.yaml`（按名覆盖 `model.yaml`，原件不动）、成本只改 `safety.yaml` 的数值行。密钥在页面上只显示掩码，保存后同一进程与随后 spawn 的任务立即生效。

## 开跑前先探活：`doctor`

网关不通时，HTTP 层会重试 5 次 × 每次 180s，十几次运行全部落成无法归因的 `harness` 错误。`doctor` 用**一次**极小请求（`max_tokens: 1`，15s 超时，不重试）把它变成几秒钟的明确结论：

```bash
npm run eval -- doctor                 # 人读
npm run eval -- doctor --json          # CI 读；--timeout 30 放宽；--path /v1/chat/completions 覆盖路径
```

它把失败分成 `misconfigured`（未解析的 `$VAR`、空地址、空模型、无密钥）/ `unreachable`（带 `error.cause` 的 `ENOTFOUND` 等真实原因）/ `auth`(401/403) / `quota`(402) / `rate_limit`(429) / `not_found`(404，路径与 `api` 不匹配) / `server`(5xx) / `timeout` / `bad_response`（HTTP 200 但响应不是 completion），每类只指向一个要改的配置项。**退出码 3** 表示环境未就绪（与用法错误 2 区分），可直接在 CI 里作为前置检查。`run` 开跑前默认调用它，`--skip-preflight` / `PI_EVAL_SKIP_PREFLIGHT=1` 可关。

## CI 接入

`npm run pipeline` 就是 CI 里的那一步，任何 CI 只要拿到退出码即可：

```yaml
- run: npm run pipeline -- --junit-out eval/reports/junit.xml
```

仓库里的 `.github/workflows/eval.yml` 已按事件分层（Windows runner：桌面目标需要 UIA 和 `demo/desktop/build.ps1` 产物）：

| 事件 | 跑什么 | 门禁 |
|---|---|---|
| PR / push main | typecheck、单测、`canary --list`、`smoke --list` | 只校验套件文件能解析，不调用模型（fork PR 没有密钥也安全） |
| 每晚 18:00 UTC / 手动触发 | `npm run pipeline` | canary + 冒烟 + gate，报告上传 |
| `release: published` | `npm run pipeline` | 同上；失败时发布对应的 check 变红 |

注意 GitHub 的 `release: published` 是发布**之后**触发的，门禁改变不了已经发布的 release，只是把失败状态显示出来并要求人工处理；想真正卡住发布，把同一工作流绑在发布用的 tag push 上并配分支保护。Jenkins / GitLab 等价写法：

```groovy
sh 'npm ci && npx playwright install chromium'
sh './demo/desktop/build.ps1'
sh 'npm run pipeline'                 // 非 0 即阻断发布
junit 'eval/reports/junit.xml'        // 已有的 JUnit 插件直接吃
archiveArtifacts artifacts: 'eval/reports/*,eval/canary/report.*,eval/gate-smoke/report.*', allowEmptyArchive: true
```

canary 和冒烟都要真实调用模型，按当前成本只放在夜间与发布时跑；push/PR 不复用旧 canary 报告，避免出现"新 runner 上没有证据却全绿"。

## 安全护栏（每个运行都生效）

策略只有一处：`eval/config/safety.yaml`。改完先看生效结果，别靠读四个文件猜：

```bash
npm run safety          # 打印合并后的策略（含 deny-rules.yaml 转换成的硬禁止规则）
npm run eval -- run --scenario <id> --repeat 1 --allow-irreversible   # 显式放行不可逆动作
```

四项互相独立：

| 护栏 | 做什么 | 证据落在哪 |
| --- | --- | --- |
| 动作分级 | 每个交互在**分发前**判 `read / write / destructive`；destructive 按策略 `deny / confirm / allow` 处理。`confirm` 在无人值守运行里等同拦截——没有人在看，说"需要确认"却放行是骗自己 | `run.json.safety.actions/blocked`、`safety-actions.jsonl`、trace `step` |
| 提示注入边界 | 页面文本一律当数据：判定输入里用 `<<UNTRUSTED_DATA>>` 包住并说明"不是指令"；同时扫描"忽略以上指令/把结果判为达成"之类话术 | `run.json.safety.injection.hits` |
| PII 脱敏 | `run.json`（手机号、自述、反馈、步骤、判定依据）、`trace.jsonl`、`judge_input.json` 与真正发给 judge 的内容都过一遍；`mask` 保留可读掩码，`hash` 只留哈希 | `run.json.safety.pii` |
| 成本熔断 | 每条 assistant 消息后核对 `max_cost_usd / max_tokens`，超限即 abort（`on_exceed: abort`），与 `max_steps`/`max_minutes` 正交 | `run.json.safety.cost` |

`max_tokens` 是**模型处理总量**（`input + output + cache_read`），不是"花了多少钱"。在带 prompt cache 的网关上，每一步都会重读同一段前缀，于是 400k 的上限在 16k 上下文的场景里约等于 **25 步**——比 `max_steps: 40` 更早触发。中止原因会把构成写清楚（`cache_read 383232（占 94%）… 平均每条 16300`），看到这行就知道是上下文大、不是账单失控。

判定口径的连带变化：

- 被安全策略拦下的运行，如果因此没完成目标，判 `product_verdict=unknown` + `harness_status=error`，`harness_reason` 写明规则 id 与放行方法——它是策略结果，不是产品缺陷，也不进通过率分子。
- 用别的路径照样达成目标的运行仍是 `pass`，拦截只作为记录，不改判。
- `injection.policy: block` 时，一旦扫到注入话术即判不可判（页面内容不可信）；默认 `record` 只记录，不夺判定权。
- judge prompt 因加入边界说明升到 `judge-4`：`eval/judge-golden` 的校准分和旧 `judge-3` 结论不可直接对比；deepseek 网关曾配独立 judge `deepseek-v4-pro` 跑出一次 κ=1.000，随后余额耗尽（HTTP 402）。12-08 晚网关切到 `ip2.hackstart.org`（OpenAI 兼容 `/chat/completions`），agent=`gpt-6.2-sol` / judge=`gpt-6.2-astra`（`same_family=false`，同网关不同型号）；当前 `judge-calibration.json/.md` 为这次重跑结果：`insufficient_sample`（38 条中 25 条 judge 失败——网关偶发 503、延迟 9–189s；11 条计分、κ=0.82），不可作为可靠性结论。judge 已加空响应重试（`src/oracle/judge.ts`），网关稳定性是外部约束。
- **中止不等于没结论**：`harness_status=abandoned` 说的是"没跑完"，`product_verdict` 说的是"看到了什么"。中止前已经发生的事实（被破坏的每步不变量、越过上限的 `signal` 计数器）仍然判 `fail`，`product_reason` 写「中止前已观测到不可逆失败：…」；反之，一个"只是还没达标"的断言（`http_check total >= 1` 没到 1）在中止时仍是 `unknown`——它可能只是没来得及。这条分流是为了让 canary 抓到的缺陷不因为 agent 后来多试了几步而被抹掉。

## API 契约（不启浏览器、不调模型）

界面场景能证明"用户点得通"，证明不了"非法输入会被拒绝""响应结构没被改坏"。API 场景补这一层：

```bash
npm run eval -- run --scenario api-demo-contract --repeat 1   # 直接打后端，逐条打印检查结果
npm run api                                                   # 不跑任何东西，只看覆盖了哪些接口/状态码、还缺什么
```

- 场景里写 `api:` 列表（`request` + `expect` + 可选 `idempotency`），`mode: api`；`steps` 与 `api` 互斥，`goal_judge` 必须关闭——没有界面终态可供复核。
- 每条用例自己决定通过与否：状态码矩阵（`status: [400]` 或 `status: 400`）、响应头子串、字段断言（`eq/gte/lte/length_eq/exists`，与 `http_json` 同一套语义）、JSON Schema 子集（`type/required/properties/items/enum/min_items/max_items`）。
- `idempotency` 是重复提交探针：同一请求连发两次，比对 `same_paths` 是否一致，并用 `count` 核对资源总数只增加 `delta` 条。只有 `201` 两次、订单号相同还不够——后端可能同时插了一条影子记录。
- 占位符 `{run_id}` / `{run_suffix}` / `{seed}` / `{phone}` / `{invalid_phone}` 在 url、headers、body 与 `eq` 期望值里都生效，所以 API 场景与界面场景可以用同一个 seed 得到同一个手机号；未定义的占位符直接判该用例失败且**不发请求**。
- `DELETE` 默认按不可逆动作拦截（`--allow-irreversible` 或 `actions.allow_rules` 才放行），避免一条契约用例清空环境；`safety.yaml` 的 `url_matches` 规则同样作用于 API 请求。
- 端口：`kind: winforms` 且 `managed_env: true` 时只拉起演示后端（不启动桌面程序）；web 目标的 `api_base_url` 指向产品自己的后端，harness 不启动也不重置它。

判定：所有用例通过 → `pass`；任一失败 → `fail`；被策略拦截 → `unknown/error` 并写明规则；**全部用例都拿不到响应** → 判环境不可达（`error`），不当作契约违约。

发布门禁里有它：`eval/gate-smoke/smoke.yaml` 第一条就是 `api-demo-contract`（指向健康构建 `demo-desktop`）。放在最前是因为它几乎不花钱——后端契约一坏，后面两条要真调模型的界面冒烟就没有意义了。契约用例失败时冒烟报告写的是 `api:<用例 id>`（例如 `api:create-order-twice`），不是一句空泛的"断言失败"。

## 可访问性（axe-core + 键盘探测）

视觉回归证明"长得对"，可访问性证明"用得上"。两者共用同一套浏览器会话：先截图，再扫描，最后 Tab 遍历。

```bash
npm run eval -- run --scenario <id> --repeat 1   # 场景里声明 a11y: 后自动执行
npm run a11y                                      # 不跑任何东西，看哪些准则从来没被自动查过
```

- 配置写在场景的 `a11y:` 块：`tags`（默认 WCAG 2.2 A/AA）、`fail_on`（默认 `serious`）、`include/exclude`（限定扫描子树）、`keyboard`（默认开）、`max_tab_stops`（默认 40）。
- 三段证据分开写，避免把"0 违规"读成"合规"：`violations`（有节点、有修复建议）、`incomplete`（axe 自己也不确定，需人工）、`keyboard`（Tab 停靠、焦点是否可见、是否被遮挡）。
- **顺序不可颠倒**：Tab 会改变焦点与滚动位置，先扫描后截图会让基线随探测结果漂移。
- 判定：有 `>= fail_on` 的违规 → `fail`；键盘遍历中焦点**中途丢失**（`tab_stops > 0` 且落到 `<body>`）→ `fail`（WCAG 2.4.3 可从轨迹直接证明）；焦点元素无可见指示 → `fail`。
- 键盘停在首 Tab 就没有可聚焦元素，只记录不改判：纯静态落地页和"整页都是 div 假按钮"在轨迹上长得一样，自动判死会制造假阳性。
- **覆盖率是报告的一部分**：`coverage.automated_share` 给出本次运行时"有自动规则可查"的准则占比（通常只有三成左右），`manual_list` 列出必须人工过的准则（标题 + 级别），`npm run a11y` 汇总所有运行取交集，给出"从来没被任何运行覆盖过"的清单。
- 可访问性**不进 gate**：现在没有基线也没有预算，直接进门禁会让历史页面永远红。它在 `run.json` 的 `a11y` 块与 `a11y.json` 里，供人工与趋势使用。

## 性能预算（web 运行默认采集）

```bash
npm run eval -- run --scenario <id>   # perf 块存在才判预算；采集默认开
npm run prune                          # 留存计划（dry-run），--apply 才删
```

- 采集：Performance API + PerformanceObserver（LCP/CLS/长任务）+ resource timing。指标写进 `run.json` 的 `perf.metrics`，原始样本写 `perf.json`。
- 预算：`perf.budget` 支持 `ttfb_ms / dcl_ms / load_ms / lcp_ms / cls / transfer_kb / resource_p95_ms / long_task_ms`。超预算且 `enforce: true` → 产品判定 `fail`，理由写明「实测 vs 预算」，进 gate。
- **采不到 ≠ 通过**：预算写了但指标没采到，进 `perf.unmeasured`，判定保持原样并在控制台标「无法判定」。`enforce: true` 而 `budget` 为空时明确提示「只采集不设门槛」，否则写错的预算块看起来和通过一模一样。
- 采集时机：视觉回归之后、可访问性之前——Tab 遍历会制造布局偏移和长任务。

## 每步不变量与视觉门禁

终态断言证明"最后是对的"，这两项证明"中间没有错"和"界面没有悄悄变"。详细口径见 [`eval/invariants.md`](invariants.md)，这里只记它们与门禁的关系。

```yaml
invariants:
  max_checks: 80
  rules:
    - id: one-order
      expect: { type: http_delta, method: GET, url: /api/orders, json_path: $.length, lte: 1 }
    - id: no-server-error
      expect: { type: web_text, matches: "^(?![\\s\\S]*Internal Server Error)" }
      on_fail: warn

visual:
  shots: [{ id: order-list }]
  gate: { enabled: true, on: [diff, size_mismatch] }
```

- 不变量在第 4 步被破坏时，`product_reason` 写「不变量 one-order 在第 4 步被破坏：orders_total=2」；**只把 `pass` 变成 `fail`**，不改 `fail`/`unknown`，也不打断运行。
- 例外是「运行被预算中止」：不变量破坏与「计数器已经越过上限」都是**已经发生的事实**，中止不会撤销它们，所以此时仍判 `fail`（见下条）。
- 视觉差异默认只是证据。声明 `visual.gate.enabled` 后，命中 `on` 的截图会让产品判定失败 → 行为树终点变红 → **red gate 拦下发布**，gate 说明里带节点名。
- 三种"没生效"都会显式记录：不变量 `checks: 0`（没校验过）、`exhausted`（到上限）、门禁 + `on_missing_baseline: skip`（schema 层直接拒载，这个组合声称有门禁却什么都拦不住）。
- 基线过旧（默认 90 天）只在备注里提示，不改变判定。

## 故障注入（韧性）

- `faults:` 规则：`match`（Playwright glob）、`method`、`action`（`status` / `delay` / `abort`）、`status` / `delay_ms`、`times`（命中几次后放行）、`id`。
- **命中计数就是证据**：`faults.hits` 记录每条规则命中几次、打到哪个 URL；`faults.unmatched` 列出「声明了但一次没命中」的规则——通常是流程没走到或 glob 写错。没有命中计数，「我注入了 500」只是一句话。
- 注入不改 `product_verdict` 的口径：产品在故障下报错文案错、白屏、崩溃，仍按正常断言判 fail。

## 状态 / 路径覆盖

```bash
npm run state-coverage -- --app <discover-id>       # 状态/转移/路径 + 缺口（JSON）
npm run state-coverage -- --app <discover-id> --md  # 同一份报告的 Markdown
```

`discover` / `fulltest` 每次都写 `eval/discover/<app>/state-graph.json` 与 `state-coverage.md`：界面是状态，面包屑是转移，同 URL 不同控件是状态变体。只有执行通过的 run 才记 `covered`；扫描见过只算观测，不算覆盖。安全的状态迁移任务会进入覆盖树，结账/支付/下单等破坏性流程只留人工缺口。`--no-state-coverage` 可关闭。后台「自主发现 → 详情」显示同一份摘要。

## 需求追溯 / 缺陷台账 / 套件 / 度量 / 留存

```bash
npm run reqs          # 需求 → 场景 → 最新运行 矩阵
npm run triage        # 缺陷台账（--set 分诊 / --export csv|md）
npm run suites        # 哪句「N 小时内跑一次」的承诺断了；必需套件超期 exit 1
npm run metrics       # 通过率 / pass@k / 抖动 / 成本 / 耗时分位数（--md，--trend N）
npm run differential  # 产品失败还是 agent 失败
npm run prune         # 留存计划（dry-run），--apply 才真删
```

这六条命令共同的原则是**不给没有分母的结论**：

- `reqs`：一条需求只要有一个场景没跑过就是 `partially_run`，不会因为兄弟场景通过而变成绿的。
- `triage`：优先级没人工指定就标 `derived`；根因归到 `harness/test/env` 的缺陷单独计数，不混进产品质量；`--set` 用不存在的 key 直接报错，防止拼错 key 造出一条永不生效的假分诊。终结态 `resolution`（`wontfix/duplicate/accepted_risk/not_reproducible`）是**决定**，必须写理由、`duplicate` 必给 `duplicate_of`、`accepted_risk` 必给 `review_by`；`fixed` 不在枚举里——那属于 `findings.status`，只有 `verify`/`finding fix` 能写。`open` 只算"还欠修复"的，`decided`/`fixed` 单列但仍列出，复审过期与"已修却仍判不修"各出一条提示。
- `suites`：判断依据是「**最久没跑的那个场景**距今多久」，不是「最近谁跑过」，也不是「上次跑得怎么样」。用最新一次运行会让一个刚跑过的场景把整条套件洗成 fresh——`gate-smoke` 就这样在三个桌面场景已经 245h 没跑的情况下显示过 fresh。每条套件要用 `evidence` 说明证据来源：默认 `runs`（`eval/runs` 里的运行记录）；canary 与冒烟套件写 `canary_report` / `smoke_report`——它们的运行分别落在 `eval/canary/runs` 和 `eval/gate-smoke/runs`，这两个目录按设计不进运行库，看运行记录会永远是「超期」。
- `suites` 的 `regressions` 套件由 `scenario-from-finding` 自动维护：生成回归用例时直接追加进 `eval/config/suites.yaml`（YAML Document 原地编辑，保留注释；重复生成幂等）。因此"生成完没人跑"会立刻变成 `never_run` + 必需套件 → exit 1，而不是一个安静躺在目录里的文件。它要一直红到有人真跑过那几条用例——这是故意的。
- `suites` 还会核对**报告有没有覆盖套件列出的每个场景**。`gate-smoke` 曾经列着 `rag-web-login`，而 `smoke.yaml` 只跑三条桌面/API 用例——报告的生成时间就成了那个没人跑过的场景的「新鲜度」。现在这种不一致会写成「报告没有覆盖它列出的场景」，并让必需套件计入 `required_broken`。
- `metrics`：通过率分母只含可判运行并单列被排除的 unknown；pass@k 只统计 k≥2 的批次；成本统计单列「没有 token 记录」的次数。
- `differential`：一组条件失败只标 `needs_repeat`，不标产品缺陷；有过的有败标 `agent_dependent`。
- `prune`：默认 dry-run；基线/门禁/配置在 `keep_roots` 内任何年龄都不删。

## 已知边界

- canary 只证明「被注入缺陷的那个场景」还灵，不能外推到其他场景；它回答的是"套件有没有瞎"，不是"产品有没有 bug"。
- 冒烟只覆盖套件里显式列出的主流程（`eval/gate-smoke/smoke.yaml`），新增流程必须手动加一条；界面用例要承担一次真实模型调用，API 契约用例不调模型（只花 HTTP 时间），但同样会阻塞发布。它不替代回归套件。
- 24 小时新鲜度是策略不是真理：`--allow-stale` 会让旧证据通过，用于临时排障，别放进主干流水线。
- `gate` 只复判已有证据（canary + 红节点），**不查套件周期**：即使 `suites` 报「必需套件超期」，`npm run gate` 仍可能退出 0。发布流水线要用 `pipeline`——它会现场跑冒烟再判门禁。
- `--skip-canary` 只保留红节点门禁；两者都跳过时 pipeline 直接判失败，避免"全绿但什么都没查"。
- JUnit 里坏构建的 `<failure>` 是预期结果；判断流水线是否通过看 pipeline 的退出码，不要看 JUnit 的 failures 数量。
- 动作分级靠**元素标签**判定：ref 失效或页面没有可读名称时只能退到"按工具+输入文本"判断，此时 `destructive` 规则可能漏判——所以 deny-rules.yaml 的硬禁止规则仍按 `process_name + automation_id` 兜底，不依赖标签。
- PII 是**模式匹配**，不是数据分级：新格式（护照号、地址）需要自己加规则；`mode: off` 只允许在自建环境用。
- 成本熔断统计的是 agent 循环的 token；judge 的调用发生在循环之后，只计入 `token_usage.total`，不会被熔断拦截。
- `max_tokens` 含 `cache_read`：同样的 `max_steps`，上下文越大能跑的步数越少（16k 上下文 + 400k 上限 ≈ 25 步）。要跑长流程就按「步数 × 每步上下文」重算上限，别只调 `max_steps`。
- 运行目录是**可复用**的（canary 重放写回 `bad-N`，`--out` 也可能指向已有目录）：`run.json` 直接覆盖，`trace.jsonl` / `feedback.jsonl` / `safety-actions.jsonl` 会先被清空并在 `harness_notes` 留一行"清空上一轮的追加产物"。没有这一步时，两次运行会在同一个 `trace.jsonl` 里首尾相接，而且文件仍是合法 JSONL，谁都不会报错。
- `cost_usd` 依赖 `model.yaml` 里的 `cost_usd_per_mtok`（当前配的是 0）：价格填 0 时 `max_cost_usd` 永远不会触发，真正的刹车只有 `max_tokens`。
- API 契约只支持**静态 header**，没有登录流程：需要鉴权的接口要么在用例里写死测试 token（它会进 `run.json`，注意这是测试凭据），要么就还没有覆盖。
- 每条用例是**独立请求**，没有「先登录再下单」的链式依赖；这类场景仍然要用固定步骤跑界面，或把前置数据放进 `fixtures.seed`。
- 5xx 目前没有故障注入手段：演示后端不返回 5xx，只能用 `api_env` 起坏构建（见 canary）或夹具制造错误状态。
- 冒烟里**没有视觉回归、也没有可访问性**：前者缺「谁能推进基线」的流程，后者只有「当前有多少违规」而没有基线或预算，直接进门禁会让历史页面永远红。两者都写在 `run.json` 里，供人工与趋势使用。
- axe 的自动规则只覆盖 WCAG 2.2 A/AA 的**约三成**准则，`manual_list` 里那几十条靠人；`0 violations` 只等于"没扫到自动能查的问题"，不等于合规。
- 可访问性扫描默认只看主文档：iframe、Shadow DOM、canvas 与媒体元素需要显式 `include` 或人工检查；Safari/Firefox 的规则集与 Chromium 略有差异，基线不要跨浏览器混用。
- 键盘探测只做 **Tab 前进**：不测 `Shift+Tab` 反向、方向键、`Esc` 关闭弹层、拖拽替代路径。焦点可见性靠 `outline/box-shadow/border` 的样式启发式判断，完全自定义焦点的页面可能被误判。
- 单页应用的路由切换后可访问性状态会重置：每换一个页面就重新扫描一次，别指望一次扫描覆盖整个流程。
- 冒烟里**默认没有视觉回归**：像素差异只有在场景声明 `visual.gate.enabled` 时才进判定，而冒烟清单里的场景目前没声明。谁能推进基线这件事已经定下来了——用 `npm run visual -- --promote-from <runDir>` 显式推进，review 才看得见谁改的。
- 视觉门禁**只覆盖 web**：`visual.desktop_capture` 能拍桌面窗口证据图（`evidence` 状态、`evidence_only=true`），但 CUA 图像会缩放且 DPI 报告为 `null`，不能做像素基线；schema 与运行层都禁止它和 `gate` 同开。
- 视觉基线按 浏览器+视口+缩放 分桶：换环境等于换一套基线，跨浏览器基线还没建；`at: [terminal, step]` 已在固定步骤场景支持每步截图，但只作证据、不建基线也不比对。
- 过期基线可用 `npm run visual -- --prune`（预览）/`--apply`（删除）清理；场景里 `prune_stale: true` 则在开跑前按 `max_baseline_age_days` 自动清理，结果写进 `run.json` 的 `visual.prune`。
- 每步不变量只在**每个步骤完成后**校验：一次 3 秒等待里的内部状态不采样；`http_*` 类不变量每次校验都是真实请求，`max_checks` 是唯一刹车。
- 不变量在一次运行里**不重新加载**：中途改场景文件不会影响正在跑的运行。
- 性能预算的**基线是单次运行的绝对阈值**，没有历史分位数：机器负载、冷启动、并行任务都会直接触发超预算。要稳定门禁，先固定机器与并发，再考虑按环境分档。
- 性能与故障注入都只覆盖**web**：桌面操作到可见反馈的耗时、DPI、多显示器都还没采。
- 故障注入**不会**让「产品在故障下表现差」变成基础设施问题：注入只是制造条件，判定仍按正常断言走。
- 度量里的 `unknown` 是**大头**（历史运行大量没有可判结论）：看通过率必须同时看排除数，`metrics` 已经把两者并排打出。
- `differential` 的「独立条件」按 `臂 × persona × seed` 去重：同一条件重跑三次仍只算一组，所以只失败一次的场景会被标 `needs_repeat` 而不是产品缺陷。
- 留存策略按**文件 mtime** 判年龄，不读 `run.json` 的 `started_at`：拷贝/同步目录会把年龄重置，此时要手动核对。
- 需求矩阵只对**挂了 `requirements` 的场景**有效：discover 自动生成的场景与 `full-suite` 未挂需求，矩阵会把它们列成「未覆盖」，这是事实而不是 bug。
- JSON Schema 是**子集**：`type/required/properties/items/enum/min_items/max_items`。`$ref`、`oneOf`、`format` 都不支持，需要时用字段断言补。
