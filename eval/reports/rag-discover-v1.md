# RAG Web 自主发现测试（v1）

**结论**：用 `discover` 自动扫出 RAG 的 10 个页面，生成 12 条功能任务并全部执行完毕，**12/12 achieved、0 工具错误**，但这是 `goal_judge` 单判定的结果，不是硬断言通过。

## 为什么要做

此前 RAG 只测了 3 条手写场景（登录、问答引用、注册校验），左侧 9 个功能入口基本没覆盖。这次补的是「自主识别功能」的能力，而不是再加几条手写 YAML。

## 方法

```
discover scan  →  LLM 任务规划  →  写入 generated 场景  →  逐条 run  →  汇总 + 单树
```

1. **扫描**（`src/discover/scan.ts`）
   - 用 `ensureAccount` + 注册接口建测试账号，按 `user_id` 写入预置规划（写成 username 会停在引导页）。
   - Playwright 打开 `:8501`，登录，抓首页快照。
   - 侧边导航的 `a[href]` 共享同一个 href，`goto` 不会换页，必须**点击**；点击后轮询“可见文本 hash 是否变化”，最多 20s。
   - 每个页面记录 label、URL（已脱敏 JWT）、可见文本、控件清单；内容相同的页面记为跳过。

2. **规划**（`src/discover/plan.ts`）
   - 把页面 label / 控件 / 文本给模型，要求每个页面 1 条任务，对话类页面 2 条不同知识点的问题。
   - 模型只负责写 goal；场景外壳（app / platform / oracle / persona / seed）由代码固定，模型不能发明应用或 oracle。

3. **执行**：场景落到 `eval/scenarios/generated/discover-rag-web-pN.yaml`，逐条 `runExplore`，冷 session、每 run 重置账号与规划。

4. **汇总**（`src/discover/report.ts`）：表格 + 合并行为树。

## 扫描结果

10 个页面，0 跳过：首页/对话、💬 对话、🗓️ 今日任务、👤 用户画像、📕 错题本、📝 模考、📚 题库、🏆 我的成绩、⭐ 收藏、📊 周报 / 用量。

## 执行结果

| # | 页面 | 结果 | judge | 工具 | 错误 | 耗时 |
|---:|---|---|---|---:|---:|---:|
| 1 | 首页/对话 | achieved | pass | 7 | 0 | 23.7s |
| 2 | 首页/对话 | achieved | pass | 7 | 0 | 31.2s |
| 3 | 💬 对话 | achieved | pass | 7 | 0 | 25.4s |
| 4 | 💬 对话 | achieved | pass | 7 | 0 | 30.5s |
| 5 | 🗓️ 今日任务 | achieved | pass | 6 | 0 | 19.3s |
| 6 | 👤 用户画像 | achieved | pass | 6 | 0 | 18.2s |
| 7 | 📕 错题本 | achieved | pass | 8 | 0 | 21.2s |
| 8 | 📝 模考 | achieved | pass | 9 | 0 | 33.2s |
| 9 | 📚 题库 | achieved | pass | 9 | 0 | 30.7s |
| 10 | 🏆 我的成绩 | achieved | pass | 13 | 0 | 35.9s |
| 11 | ⭐ 收藏 | achieved | pass | 8 | 0 | 19.6s |
| 12 | 📊 周报 / 用量 | achieved | pass | 7 | 0 | 23.5s |

总耗时约 302s（5m02s，11 条批量）+ 30.7s（p9 单跑）。

## 判定证据抽查

- **p7 错题本**：`observed_alerts: "❌答错（正确答案 B）→ 已进错题本"`；错题本页面出现「2009-01 数据结构 · 错 1 次 · 缓冲区」，错题数 1。
- **p8 模考**：页面显示「科目 操作系统 / 题量 定制卷」，生成试卷 `991ad33a · 20 题`，历史试卷新增「⏳ 未交卷」。
- **p10 我的成绩**：提交判分后「答题 1 / 正确率 100% / 错题本 0」，模考成绩仍提示无记录，口径独立。

## 产物

- 扫描：`eval/discover/rag-web/pages.json`、`pages.md`
- 场景：`eval/scenarios/generated/discover-rag-web-p1..p12.yaml`
- 运行：`eval/discover/rag-web/runs/p1..p12/`
- 汇总：`eval/discover/rag-web/report.md`
- 行为树：`eval/trees/rag-web-discover.html`（12 run 合并，纵向布局，0 红节点）

## 命令

```powershell
# 只扫描
npm run eval -- discover --app rag-web --out eval/discover/rag-web

# 扫描 + 生成任务
npm run eval -- discover --app rag-web --plan

# 复用已有扫描结果生成任务
npm run eval -- discover --app rag-web --from eval/discover/rag-web/pages.json --plan

# 逐条执行（示例）
npm run eval -- run --app rag-web --scenario discover-rag-web-p9 --out eval/discover/rag-web/runs/p9

# 汇总 + 树
npm run eval -- discover report --app rag-web --runs eval/discover/rag-web/runs --out eval/discover/rag-web/report.md --tree eval/trees/rag-web-discover.html
```

## 局限（必须说清楚）

- **只有 goal_judge，没有硬断言**：12/12 是模型看终态文本判的；没有接口/数据库校验，误判为 pass 的风险真实存在。
- **只覆盖每页主路径**：没有自动生成非法输入、空数据、重复提交、权限越界等异常路径。
- **未验证数据一致性**：成绩、周报与后端 DB 是否同源未查；只看了页面文本。
- **“首页/对话”与“💬 对话”近重复**：两个快照文本略有差异，被当成两个页面，导致对话类任务有 4 条。
- **任务由模型一次性生成**：goal 里引用的按钮文案（如「🎯 出 8 题练这 5 个考点」）来自扫描文本，若页面改版会失效，需要重扫。
- **执行是串行的**：12 条约 5 分钟；浏览器是单例（`globalThis` 状态），不能并行。
