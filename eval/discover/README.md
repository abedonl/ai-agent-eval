# 通用功能发现与测试（discover）

给一个网站地址、一个已配置应用或一个桌面程序，自动完成：

**识别界面 → 规划功能任务 → 执行 → 覆盖报告 + 行为树**

不依赖任何产品专属选择器。RAG、saucedemo、Demo Order 走的是同一套代码。

## 用法

```bash
# 任意网站（账号已存在，static 登录，不会注册/改数据）
npm run eval -- discover --url https://www.saucedemo.com/ \
  --username standard_user --password secret_sauce

# 任意网站，跑完识别后直接执行任务（--limit 控制本轮跑几条）
npm run eval -- discover --url https://example.com --run --limit 3

# 已配置应用（Web 或 Windows 桌面，复用 apps.yaml 的登录/环境）
npm run eval -- discover --app rag-web --run

# 任意 Windows 程序（需给出窗口标题片段）
npm run eval -- discover --exe "C:\Program Files\YourApp\app.exe" --window "YourApp"

# 只扫描不规划 / 复用上次扫描结果 / 调整预算
npm run eval -- discover --url ... --scan-only
npm run eval -- discover --url ... --from eval/discover/<id>/pages.json
npm run eval -- discover --url ... --max-surfaces 12 --budget-ms 180000
```

产物在 `eval/discover/<appId>/`：

| 文件 | 内容 |
|---|---|
| `pages.json` / `pages.md` | 识别到的界面：路径、字段、按钮、表格列、可见文本、未纳入入口 |
| `report.md` | 覆盖矩阵（界面 × 任务 × 结果）+ 任务明细 |
| `tree.html` | 合并行为树，每个 run 一条路径 |
| `runs/` | 每条任务的 run.json / trace.jsonl |

临时目标写入 `eval/config/apps.adhoc.yaml`，保证生成的场景可复跑；不会改动 `apps.yaml`。

## 实现要点

1. **目标接入**（`target.ts`）：`--url` 生成 adhoc 应用；`--exe` 生成桌面应用；`--app` 直接复用配置。
2. **通用登录**（`auth.ts`）：只认“存在密码框”这一结构信号，用户名取密码框上方第一个文本框，提交按钮按常见登录动词匹配，成功以密码框消失为准。第三方站点 `provision: static`，绝不调注册接口。
3. **通用爬取**（`scan.ts` / `desktop.ts`）：
   - Web：从 `nav/aside/header/[role=navigation|tablist|menu]` 加全页链接中提取候选，按导航优先排序；点击后以**内容哈希**（而非 URL）判断是否进入新界面，再回溯入口继续；展开式菜单只取其中导航项，不单独记为界面；`删除/清空/退出/支付` 等破坏性标签一律不点。SPA 的 `href="#"`、图标链接（`aria-label`/`href` 段名）都能识别。
   - 桌面：读取 UIA 树，只点击菜单/标签/导航类控件，系统窗口按钮（最小化/关闭/系统菜单）排除；文本由控件名与值重组，不把工具观察头当界面内容。
4. **能力规划**（`plan.ts`）：模型只负责“按界面写目标”，场景外壳（app/platform/oracle/persona/seed）由代码固定；模型漏掉的界面用启发式任务补齐；未知界面 id、破坏性目标会被丢弃。
5. **执行与汇总**（`pipeline.ts` / `report.ts`）：串行执行生成的场景，输出覆盖矩阵、未覆盖界面与合并树。

## 验证结果（2026-11-27）

| 目标 | 配置改动 | 识别界面 | 执行 | 结果 |
|---|---|---:|---|---|
| saucedemo（第三方站点） | 无，仅 `--url` + 账号 | 8（商品列表、购物车、5 个详情、隐藏目录） | 2 条 | 2/2 achieved，登录与操作均走网页 UI |
| Demo Order（桌面 exe） | 无，仅 `--exe` + `--window` | 1（窗口级，字段/按钮齐全） | 0 | 扫描通过；任务执行需应用自身环境 |
| RAG（`--app rag-web`） | 复用原配置 | 本轮未复跑 | — | 账号预置要写工作区外 `profile.db`，审批超时；原结果见 `eval/discover/rag-web/` |

## 已知边界

- **状态依赖流程**：空购物车时不会出现结账按钮，爬虫不会先“加购”再找结账。需要预置数据或人工给出前置步骤。
- **登录**：只处理单页账号密码；验证码、SSO、二次验证、注册流程不支持。
- **判定**：生成任务用 `goal_judge` 文本判定，没有后端硬断言；关键业务建议后续补 `expect`（`http_check` / `element_text`）。
- **桌面执行**：通用桌面应用默认 `managed_env: false`，不重启、不清库；没有导航控件时只做窗口级清单。
- **预算**：默认最多 14 个界面 / 150 秒；菜单浮层等不可达路径会消耗预算，`pages.json` 的 `budget.exhausted` 会标明是否被截断。
