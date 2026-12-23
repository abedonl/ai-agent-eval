# 大众成熟网站实测记录与评测软件优化（豆瓣）

- 日期：2026-12-22
- 目标：用当前评测软件（Eval Console）实测一个大众型成熟网站，记录过程与结果，评估记录暴露的问题，并据此优化评测软件。
- 对象：豆瓣 `https://www.douban.com/`（替代原定的 B 站；B 站既有记录作为历史证据复核）

## 1. 测试方式与边界

- 正式测试只使用当前软件：`npm run eval -- discover ...`（`src/discover/*` + `src/web/*`），过程与产物落在 `eval/discover/web-www-douban-com*/`、`apps.adhoc.yaml`、`state-graph.json` 等，可复现。
- 环境探测用的临时 Playwright 脚本只用于判断站点可达性/页面结构，不产出评测记录，已清理。
- 网关状态：`npm run eval -- doctor` 返回「网关预检：失败（unreachable）」，`https://ip2.hackstart.org` 连接超时（ConnectTimeout 10s）。因此本轮能完整执行的是**不依赖模型的自主发现扫描阶段**（`--scan-only`）；规划 / 执行 / 判定阶段待网关恢复后补跑（命令见第 6 节）。这一点如实记录，不把扫描结果冒充完整功能评测。

## 2. 测试过程（优化前，基线）

命令（当前软件，未改动代码）：

```bash
npm run eval -- discover --url https://www.douban.com/ --id web-www-douban-com \
  --scan-only --max-surfaces 12 --budget-ms 300000 --out eval/discover/web-www-douban-com
```

产出：`eval/discover/web-www-douban-com/`（`pages.json` / `pages.md` / `report.md` / `state-graph.json` / `state-coverage.md` / `coverage.json`）。

结果：识别界面 12（达到 `--max-surfaces` 上限），跳过 26，耗时 163.5s，登录判定「页面没有密码输入框，按公开访问处理」。

12 个界面：豆瓣、豆瓣同城、豆瓣小组、下载豆瓣客户端、**iPhone**、**Android**、播客、游戏、舞台剧、北京、上海、广州。

## 3. 对记录的评估

对照 `pages.json` / `pages.md` 与历史 B 站记录（`eval/discover/web-*-bilibili-com/`、`eval/runs/web-www-bilibili-com/`），成熟大众站点上暴露了 6 类问题：

| # | 问题 | 记录中的证据 | 影响 |
|---|---|---|---|
| P1 | 跨子域产品线被当外链丢弃 | 豆瓣 12 个界面里没有读书/电影/音乐/阅读/时间/豆品；`COLLECT_SCRIPT` 只保留 `location.origin` 完全相同的链接，`book.douban.com`、`movie.douban.com`、`music.douban.com` 全被过滤；预算被同城/城市页/客户端下载页占满 | 成熟门户按子域拆分产品线，扫描只看到边角功能，核心功能区缺席 |
| P2 | 站外与下载跳转被记成功能界面 | 基线界面含 `iPhone`（实际是 `apps.apple.com`）与 `Android`（实际是 `nenya.doubanio.com` 的 APK 地址） | 覆盖树与后续规划被非产品页面污染 |
| P3 | 站点风控/安全拦截页被当普通界面 | 基线第 6 个界面是腾讯云 EdgeOne 418 页：「请求已被站点的安全策略拦截…请求 ID: 6807685842506890742」；探针访问京东也遇到「内容太火爆了，请稍后再试」 | 风控页被当作产品功能，后续可能被判成产品缺陷 |
| P4 | 弹窗/扫码/iframe 登录被误判为公开访问 | 豆瓣登录入口是 `accounts.douban.com/passport/login_popup` iframe 弹窗（扫码 + 密码 tab），落地页无密码输入框；`authenticate()` 只看密码框，记录为「页面没有密码输入框，按公开访问处理」 | 规划器不知道站点未登录，会规划收藏/关注/评论等需要账号的任务，失败后污染缺陷统计 |
| P5 | 常驻营销文案被当作登录墙 | B 站历史运行 `eval/discover/web-www-bilibili-com/runs/02-.../run.json`：最终 URL 是 `search.bilibili.com/...`，却因页面出现「登录后你可以」被判 `harness_reason: 需要登录…`、`outcome: error`；B 站每页头部都常驻「登录后你可以：免费看高清视频」 | 成熟站点失败被降级为不可判，真实产品判定被掩盖 |
| P6 | 记录证据与状态收尾失真 | ① `snapshot.json` 的 `page.text` 实际写的是 `agent_final_text`（见 B 站 `runs/01.../snapshot.json` 与 `pipeline.ts`），不是页面文本；② B 站全量测试被中断后 `coverage.json` 永远停在 `running`，`runs/03-*` 只剩 `trace.jsonl` | 复盘证据被 agent 自述替代；后台进度永远显示运行中 |

## 4. 优化修改

| 修改 | 文件 | 行为变化 |
|---|---|---|
| 同站跨子域导航 | `src/discover/nav.ts`、`src/discover/scan.ts` | 新增 `registrableDomain` / `isAuthHost` / `isSameSiteUrl`；同注册域的子域（`book.douban.com`、`list.jd.com`）纳入导航，登录子域（`passport.` / `accounts.` 等）与第三方域仍排除；同站过滤移到 Node 侧，可单测 |
| 站外跳转剔除 | `src/discover/scan.ts` | 点击后落点不在同站（如 `apps.apple.com`、`nenya.doubanio.com`、`doubanfm.kuwo.cn`）→ 记入 skipped「跳转到站外」，不计为功能界面 |
| 风控页识别 | `src/web/block-page.ts`（新增）、`src/discover/scan.ts`、`src/run/verdict.ts` | `detectBlockedPage` 识别 EdgeOne 安全拦截、「请稍后再试」「当前页面异常」「访问过于频繁」等；扫描时跳过，入口页被拦截直接报错；运行期证据命中则在 `GATE_EVIDENCE` 中判为门禁（不可判），不算产品缺陷 |
| 弹窗/扫码/iframe 登录识别 | `src/discover/auth.ts` | 无密码框时读取全部 frame 文本与 iframe 地址，必要时点一次登录入口；识别 `扫码登录/二维码登录/密码登录/短信登录` 与 `passport/login_popup` 类 iframe；记录「页面为弹窗登录…规划任务时避开需要登录的操作」，并关闭弹窗/恢复入口 URL |
| 登录墙去噪 | `src/web/login-wall.ts`、`src/run/verdict.ts` | 「登录后你可以 / 登录后即可 / 登录后才能」移出强门禁短语（仅在真实门禁信号存在时才算）；补充扫码/密码/短信登录与「请在下图依次点击」「点选验证」等验证码短语 |
| 规划提示 | `src/discover/plan.ts` | 规划输入加入「登录状态」；未登录/扫码登录时禁止规划需要账号的任务；校验类任务期望改为「给出校验提示且不崩溃」，不把热词填充、搜索建议等成熟前端常规行为当缺陷 |
| 记录证据修正 | `src/run/explore.ts`、`src/discover/pipeline.ts` | `run.json` 的 `web` 增加 `final_text`（真实终态页面文本）；覆盖快照 `page.text` 改用 `final_text`，不再用 `agent_final_text` 冒充 |
| 中断收尾 | `src/discover/pipeline.ts` | 收到 SIGINT/SIGTERM 时把 running 任务记为中断错误、完成覆盖树并落盘；retest 复用旧树时关闭遗留的 running 节点 |

测试补充：`test/web-gates.test.ts`（新增）、`test/discover.test.ts`、`test/login-wall.test.ts`、`test/run-verdict.test.ts`。
验证：`npm run typecheck` 通过；定向 7 个测试文件 118 条用例通过；全量 `npx vitest run` 结果见第 7 节。

## 5. 复测（优化后）

命令：

```bash
npm run eval -- discover --url https://www.douban.com/ --id web-www-douban-com-v2 \
  --scan-only --max-surfaces 12 --budget-ms 300000 --out eval/discover/web-www-douban-com-v2
```

产出：`eval/discover/web-www-douban-com-v2/`。耗时 164.0s，界面 12，跳过 23。

| 维度 | 优化前 | 优化后 |
|---|---|---|
| 登录判定 | 页面没有密码输入框，按公开访问处理 | 页面为弹窗登录（未检测到密码框），未登录状态下按公开访问继续扫描；规划任务时避开需要登录的操作 |
| 核心界面 | 读书 / 电影 / 音乐 / 阅读 / 时间 / 豆品 全部缺席 | 豆瓣读书、豆瓣电影、豆瓣音乐、豆瓣阅读、豆瓣时间、豆瓣豆品 全部进入（另有 豆瓣、豆瓣同城、豆瓣小组、下载豆瓣客户端、播客、游戏） |
| 站外页面 | `iPhone`（apps.apple.com）、`Android`（doubanio.com APK）被记为界面 | 全部跳过并标注「跳转到站外」，另有 豆瓣FM → doubanfm.kuwo.cn |
| 风控页 | EdgeOne 418 拦截页被记为界面 | 识别并跳过（单元测试覆盖 EdgeOne / 请稍后再试 / 当前页面异常） |
| 预算分配 | 12 个界面里 8 个来自同城/城市/下载分支 | 前 9 个界面即覆盖书影音与核心产品线 |

## 6. 深度测评补跑（已完成，见第 8 节）

```bash
# 复用已扫描的 pages.json，直接进入规划 → 执行 → 判定
npm run eval -- discover --app web-www-douban-com-v2 \
  --from eval/discover/web-www-douban-com-v2/pages.json --run
```

预期：规划输入会带上「弹窗登录」状态，避开收藏/关注/评论等需登录任务；运行期若出现登录弹窗或风控页，判定为门禁（unknown），不计入产品缺陷。

## 7. 全量测试

`npx vitest run --reporter=dot`：88 个测试文件、1075 条用例全部通过（原 87 个文件 / 1062 条，本轮新增 `test/web-gates.test.ts` 及若干用例）。`npm run typecheck` 通过。

## 8. 深度测评执行记录（2026-12-22 14:35–14:52）

网关恢复：`doctor` 预检通过（`https://ip2.hackstart.org`，openai-completions，模型 `gpt-6.2-sol`，5937ms）。

命令（复用优化后的扫描结果，限 4 条任务）：

```bash
npm run eval -- discover --app web-www-douban-com-v2 \
  --from eval/discover/web-www-douban-com-v2/pages.json \
  --run --task-width 1 --limit 4 --max-backtracks 1
```

产物：`eval/discover/web-www-douban-com-v2/report.md`、`tree.html`、`coverage.json`、`runs/01..04/run.json|trace.jsonl`，计划文件 `eval/scenarios/generated/discover-web-www-douban-com-v2-plan.yaml`。

### 8.1 结果

- 12 个界面，规划 4 条任务（1 条 happy_path + 3 条 navigation）；功能 0/1，导航冒烟 3/3；未覆盖界面 8；状态覆盖 3/12；4 条运行 `harness_status` 均为 `completed`，无「需要登录」降级、无 WAF 门禁。
- 报告登录行：「页面为弹窗登录（未检测到密码框），未登录状态下按公开访问继续扫描；规划任务时避开需要登录的操作」——4 条任务均不涉及收藏/关注/评论等需登录操作。

| # | 界面 | 类型 | 结果 | judge | 工具 | 耗时(s) | 终态 |
|---:|---|---|---|---|---:|---:|---|
| 1 | 豆瓣 | happy_path | false_success | fail | 6 | 539.6 | `https://www.douban.com/search?q=q`，只有分类导航，无结果条目也无空态提示 |
| 2 | 豆瓣读书 | navigation | achieved | pass | 5 | 197.1 | `search.douban.com/book/subject_search?search_text=哈利波特&cat=1001`，页面显示「正在搜索...」 |
| 3 | 豆瓣电影 | navigation | achieved | pass | 5 | 198.3 | `search.douban.com/movie/...海上钢琴师...`，页面显示「正在搜索...」 |
| 4 | 豆瓣音乐 | navigation | achieved | pass | 6 | 138.5 | `search.douban.com/music/...周杰伦...`，页面显示「正在搜索...」 |

任务 1 判定原文：「已进入关键词 q 的搜索页，但操作记录和最终页面均未显示搜索结果条目，也没有明确的无结果或错误提示。」

### 8.2 对本次记录的评估

**优化生效的证据**
- 弹窗登录状态写进报告并进入规划输入，规划出的任务里没有需登录操作（P4 修复生效）。
- 4 条运行均 `completed`，页面头部常驻文案没有被误判为登录墙（P5 修复生效）。
- `run.json` 的 `web.final_text` 记录了真实终态页面文本（如「正在搜索...」），覆盖快照证据不再用 agent 自述（P6 修复生效）。
- 核心界面（读书/电影/音乐）来自跨子域扫描，3 条导航冒烟全部达成（P1 修复生效）。

**记录暴露的新问题（大众成熟站点语境）**
1. **规划器给出占位关键词**：首页功能任务写成「填写 q，点击搜索，确认界面出现对应的业务结果」。`q` 是占位字符，豆瓣 `/search?q=q` 只有分类导航，既无结果条目也无空态提示；judge 判 fail，agent 自称成功 → `false_success`。这是任务设计问题，不是豆瓣缺陷，但对评测软件来说造成 1/1 功能任务的假失败。
2. **异步加载态被当作完成证据**：读书/电影/音乐三条导航都停在「正在搜索...」。按导航冒烟口径（跳转成功、有变化、无报错）判过可以接受，但功能任务不能把加载提示当业务结果。
3. **单任务耗时异常**：任务 1 用时 539.6s 但只有 6 步工具（trace 显示 138s 完成交互，之后约 6.5 分钟在判定/模型往返）；其余 138–198s。网关单次 ping ~6s 是主要因素，不是页面卡顿。
4. **覆盖范围受预算限制**：只执行 4 条任务，12 个界面中 8 个未覆盖，状态覆盖 3/12；这是 `--limit 4` 的取舍。

### 8.3 基于本次记录的第二轮优化

| 修改 | 文件 | 内容 |
|---|---|---|
| 搜索任务关键词与期望 | `src/discover/plan.ts` | 搜索类任务必须给真实具体的关键词（书名/电影名/歌手名），禁止 q、test、abc 等占位字符；期望写清「加载完成后出现结果条目，或出现明确的无结果/空态提示」 |
| 加载态判定口径 | `src/oracle/judge.ts` | 明确「正在搜索...」「加载中」「Loading...」是过渡提示、不算业务结果；功能任务只有加载提示而要求结果时判失败；纯导航任务只需确认跳转目标页且无报错 |

验证：`npm run typecheck` 通过；`test/discover.test.ts`、`test/run-verdict.test.ts`、`test/login-wall.test.ts`、`test/web-gates.test.ts` 共 4 个文件 86 条用例通过。第 8.1 节的 `false_success` 记录产生于本轮提示词优化之前，优化效果需下次重跑（或 `rejudge`）确认。

## 9. 复测与剩余任务补跑（2026-12-22 15:10–15:13 / 23:24–23:39）

### 9.1 验证性复测 v3（discover，限 3 条）

```bash
npm run eval -- discover --url https://www.douban.com/ --id web-www-douban-com-v3 \
  --from eval/discover/web-www-douban-com-v2/pages.json --out eval/discover/web-www-douban-com-v3 \
  --run --task-width 1 --limit 3 --max-backtracks 1
```

- 产物：`eval/discover/web-www-douban-com-v3/`（runs/01、02、03）。
- 规划阶段模型返回 0 字符（网关空响应），退回结构兜底，任务仍为「填写 q」。
- 任务 01 首页 happy_path：`false_success`（product fail；judge：已进入搜索页但只有分类导航，无结果条目也无空态提示）。
- 任务 02 读书 navigation：`false_success`（product fail；judge：仅出现「正在搜索...」，未出现结果条目或明确完成提示）。
- 任务 03 电影 navigation：交互完成、`judge_input.json` 已落盘，但判定阶段卡住，未产出 `run.json`；`coverage.json` 停在 `running`，后台进程已退出（属于进程被强杀、信号处理无法执行的情形）。

### 9.2 剩余任务补跑（movie navigation，独立 run）

```bash
npm run eval -- run --scenario discover-web-www-douban-com-v3-movie-douban-com-navigation \
  --repeat 1 --max-minutes 15
```

- 产物：`eval/runs/web-www-douban-com-v3/discover-web-www-douban-com-v3-movie-douban-com-navigation-p-lowtech-lowpatience-search-20261125-1797953106196/run.json`（首次）与 `...-1797953960486/run.json`（后台任务重跑，exit code 1 为结束后沙箱对 chromium debug.log 的权限噪音，run.json 完整有效）。
- 结果（两次一致）：`outcome=false_success`，`product_verdict=fail`，`agent_claim=success`，`harness_status=completed`；首次 14 步、815.9s、tokens 209,430；重跑 16 步、515.1s、tokens 247,885；终态 `https://search.douban.com/movie/subject_search?search_text=海上钢琴师&cat=1002`。
- judge：「搜索已触发且未观察到报错，但结束时仅显示“正在搜索...”，未出现搜索结果或明确的结果提示。」（重跑：「…按目标要求不能仅凭加载中过渡状态判定达成。」）
- agent 行为：按新提示连续 `web_wait` 等待超过 40 秒，页面仍停在「正在搜索...」后如实报告未通过，并记录 friction「电影搜索等了8秒仍然没有结果」。

评估：agent 不再停在加载中立即结束，但豆瓣搜索结果页在无头环境下 40s+ 不出结果；导航冒烟任务仍被 judge 判 fail，说明加载态的判定口径需要更明确，且等待必须设上限；持续加载/疑似风控应采集证据并归为环境门禁，而不是直接当产品缺陷。

### 9.3 根据复测的补充修改

| 修改 | 文件 |
|---|---|
| 扫描字段标签：`name` 为短查询键（q/wd/s 等）时优先用 placeholder；placeholder 含「搜索」直接标为「搜索框」 | `src/discover/scan.ts` |
| 规划器：模型返回空内容时重试一次，仍为空才退回结构兜底 | `src/discover/plan.ts` |
| 规划器：导航冒烟任务期望写明「跳转或出现对应变化且无报错，不要求等待异步结果加载完成」 | `src/discover/plan.ts` |
| Agent 提示：加载中最多等 3 次（每次 2–5 秒），仍加载中则如实结束，不无限等待 | `src/run/explore.ts` |
| Judge 提示：「正在搜索/加载中」按目标类型区分（导航只需跳转且无报错；功能任务需结果条目或明确提示） | `src/oracle/judge.ts` |

验证：`npm run typecheck` 通过；`test/discover.test.ts`、`test/run-verdict.test.ts`、`test/login-wall.test.ts`、`test/web-gates.test.ts` 共 4 个文件 86 条用例通过。

## 10. 提速改动（2026-12-22）

针对复测暴露的耗时问题（单条任务 515–816s，其中模型往返与判定占大头）做三项改动：

| 改动 | 文件 | 效果 |
|---|---|---|
| 导航冒烟确定性判定：discover 的 navigation 任务用 `deriveNavigationSmokeVerdict` 按「路由变化或内容变化 + 无超时/步数/启动阻塞」直接判定，不再调用 judge 模型；功能任务（happy_path）仍走 LLM judge | `src/run/nav-smoke.ts`（新增）、`src/run/explore.ts` | 每条导航任务省一次模型判定（此前 judge 单次可达数分钟） |
| 单任务上限：discover 任务固定 `maxSteps=10`、`maxMinutes=6`；`RunOptions` 与 `run` CLI 新增 `--max-steps`，usage 同步 | `src/run/explore.ts`、`src/discover/pipeline.ts`、`src/cli.ts`、`src/cli/usage.ts` | 避免 40 步人设上限让一个加载中页面空转 10+ 分钟 |
| 直达界面 URL：`ScenarioSchema` 新增可选 `start_url`，`CapabilityTask` 携带 `surface_url`，`buildScenarios` 为 Web 任务写入 `start_url`，运行时直接从该 URL 打开并作为路由基线 | `src/persona/schema.ts`、`src/discover/types.ts`、`src/discover/plan.ts`、`src/run/explore.ts` | 省掉「入口页 → 点导航」的 1–2 步模型往返 |

测试补充：`test/nav-smoke.test.ts`（新增 4 条）、`test/discover.test.ts`（start_url 1 条）。
验证：`npm run typecheck` 通过；全量 `npx vitest run` 89 个测试文件 1080 条用例全部通过。

## 11. 提速改动后的验证轮次 v4（2026-12-23 15:00–15:28）

```bash
npm run eval -- discover --url https://www.douban.com/ --id web-www-douban-com-v4 \
  --out eval/discover/web-www-douban-com-v4 --run --task-width 1 --limit 3 --max-backtracks 1
```

- 产物：`eval/discover/web-www-douban-com-v4/`（14 个界面，3 条 search 功能任务，0 条导航冒烟）。
- 扫描：15:00:15–15:03:29（约 194s）；豆瓣阅读 `page.goto` 10s 超时被跳过。
- 规划：模型首次返回 0 字符 → 触发新加的重试（日志 `[planner] 模型返回 0 字符但没有可解析任务，重试一次`）；重试成功，网关慢导致规划阶段约 9.5 分钟。
- 规划结果（修复生效）：
  - 关键词具体化：`某种物质的爱`、`复仇者联盟5`，不再是 `q`；
  - 3 条场景均写入 `start_url`：`https://www.douban.com/`、`https://book.douban.com/`、`https://movie.douban.com/`；
  - 扫描字段标签：豆瓣首页搜索框 label 变为 `书籍、电影、音乐、小组、小站、成员`（不再取 `name="q"`）。
- 任务结果：3 条均 `false_success`（product fail / harness completed），judge 均为 gpt-6.2-astra，理由都是搜索页停在「正在搜索...」，无结果条目或空态提示。

| 任务 | 步数 | 总耗时 | 交互阶段 | judge 阶段（估算） |
|---|---:|---:|---:|---:|
| 01 豆瓣首页搜索 | 4 | 161.3s | 约 60s | 约 100s |
| 02 豆瓣读书搜索 | 5 | 539.4s | 约 57s（15:15:55–15:16:52） | 约 480s |
| 03 豆瓣电影搜索 | 5 | 207.1s | 约 174s（15:25:03–15:27:57） | 约 30s |

对比 v3/v2：单条任务步数从 14–16 步降到 4–5 步（直达界面 URL + 关键词具体化 + 加载中最多等 3 次），交互阶段降到约 1–3 分钟；但 search 任务仍走 LLM judge，judge 延迟在 30s–8 分钟间波动，成为剩余主要耗时。本轮规划器没有产出 navigation 任务，确定性导航判定只由单元测试覆盖，尚未在真实 run 中触发。

## 12. 功能补充（2026-12-23）：持续加载门禁 + Judge 超时收口

### 12.1 持续加载/风控归因（环境门禁）

- `src/web/browser.ts`：`attachDiagnostics` 新增 `requestfailed` 与 HTTP >= 400 响应采集，存入 `network_errors`（与 `console_errors` 同生命周期，每次 `openWeb` 重置，run.json 的 `web` 字段同步记录 `network_errors`）。
- `src/web/loading-gate.ts`（新增）：`detectStuckLoading` 要求两半证据——终态可见文本含加载短语（正在搜索/正在加载/加载中/正在处理/正在查询/请稍候/Loading...），且存在脚本或网络异常（pageerror、is not defined、Failed to load resource、requestfailed、net::ERR、403/412/429/503）。仅有加载短语不判门禁。
- `src/run/verdict.ts`：`deriveRunVerdict` 新增 `loadingGate` 输入；仅当产品判定为 `fail` 且非不可逆失败时，降级为 `product_verdict=unknown`、`harness_status=error`、`outcome=error`，原因写明「页面持续加载且脚本/请求异常（疑似环境/风控门禁）」；已达成的 pass 不受影响。
- `src/run/explore.ts`：终态快照后计算 `loadingGate`，写入 verdict 输入与 run.json（`web.loading_gate`）。豆瓣 v4 的 3 条 search 运行都命中此门禁（终态「正在搜索...」+ pageerror `$ is not defined` / `DetectBrowser is not defined`），今后会归为环境门禁而非产品 fail。

### 12.2 Judge 超时收口

- `src/oracle/judge.ts`：新增 `DEFAULT_JUDGE_TIMEOUT_MS = 90_000`（可用 `PI_EVAL_JUDGE_TIMEOUT_MS` 或 `judgeScenario({ timeoutMs })` 覆盖）；`invokeJudge` 的每次 `runtime.complete` 都受总 deadline 约束，超时立即终止重试并返回 `error: "judge 超时：90s 内未返回判定（疑似网关阻塞）"`。
- 超时后 `deriveRunVerdict` 按 judge outage 处理：`product_verdict=unknown`、`harness_status=error`、`outcome=error`，run.json 正常落盘，不再出现判定阶段卡死、coverage 停在 running 的情况。

测试补充：`test/loading-gate.test.ts`（4 条）、`test/judge-timeout.test.ts`（1 条）、`test/run-verdict.test.ts` 新增 2 条 loadingGate 判定用例。
验证：`npm run typecheck` 通过；全量 `npx vitest run` 91 个测试文件 1087 条用例全部通过。
