# RAG 项目 Web 功能评测报告（第一版）

- 被测应用：本地 `408-RAG`（Streamlit UI `:8501` + FastAPI `:8123` + 本地 Qdrant）
- 执行层：新增 Playwright Web 执行层（`web_navigate / web_snapshot / web_click / web_type / web_press / web_wait`），agent 自己观察页面、登录、提问
- 判定：`goal_judge`（模型读最终页面 + 运行中出现的提示）与 `web_text` 硬断言
- 运行目录：`eval/web/rag-v1/`；报告树：`eval/trees/rag-web-v1.html`
- 结论：3/3 通过，0 红节点

## 结果

| 场景 | 目标 | 结果 | 工具步数 | 耗时 | 关键证据 |
| --- | --- | --- | --- | --- | --- |
| `rag-web-login` | 测试账号登录，进入问答主界面 | achieved | 4 | 13s | 侧栏出现「新会话」「退出登录」，页面切换到问答页 |
| `rag-web-qa-citation` | 提问「栈和队列的区别」，回答需有检索证据 | achieved | 9 | 48s | 回答正文 + 8 个检索 chunk + 工具调用（含图检索）+「答案校验通过」 |
| `rag-web-register-validation` | 6 位密码应被拒绝，8 位以上注册成功 | achieved | 9 | 23s | `observed_alerts` 捕获「密码至少 8 位」；随后注册成功进入主界面 |

## 评测过程说明（重要）

1. **首次问答运行失败不是产品缺陷**：`rag-web-qa-citation` 首跑时 RAG 的 LLM 流式生成报
   `Connection error.`。单独探测其 LLM 客户端也复现，TLS 到 `apihub.agnes-ai.com` 握手被环境代理截断；
   设置 `NO_PROXY=apihub.agnes-ai.com` 重启 API/Streamlit 后恢复。该次失败未计入树与结论。
2. **规划门槛**：新账号没有复习规划时会被引导页拦住，问答不可用。因此每次运行前 harness 用
   `seed_sqlite` 复制一份真实规划（`eval/fixtures/rag-plan.json`）到该测试账号，属于测试夹具，不是产品行为。
3. **注册校验证据**：短密码提示是中间态，最终页面已消失。判定器新增 `observed_alerts`（运行过程中出现过的提示），
   使多步功能（先失败后成功）可被正确判定。
4. **自动生成用例**：`gen-cases --app rag-web` 已产出 3 条草稿
   （`eval/scenarios/generated/gen-rag-web-00{1,2,3}.yaml`）。其中 `gen-rag-web-002`（空输入直接发送）在当前
   Streamlit 聊天框上是客户端拦截，边界可能不可观测，建议人工调整后再跑。

## 复现

```bash
# 依赖：RAG 三件套已启动（qdrant :6333、API :8123、Streamlit :8501）
# 注意：本机需让 RAG 的 LLM 域名绕过代理，否则流式生成会 Connection error
npm run eval -- run --scenario rag-web-login --max-minutes 6
npm run eval -- run --scenario rag-web-qa-citation --max-minutes 8
npm run eval -- run --scenario rag-web-register-validation --max-minutes 6
npm run eval -- tree --dir eval/web/rag-v1 --out eval/trees/rag-web-v1.html
```

## 产物

- 每次运行的 `run.json` / `trace.jsonl`：`eval/web/rag-v1/<run_id>/`
- 行为树：`eval/trees/rag-web-v1.html`
- 用例草稿：`eval/scenarios/generated/`

## 已知限制

- Web 执行层目前是「整段填值 + 截图式可访问性快照」，不模拟逐字键入与鼠标轨迹；性能类时序实验仍只在桌面臂可用。
- `web_text` 只匹配最终页面；中间态断言依赖 `observed_alerts` 或 `goal_judge`。
- 报告树只包含通过的 3 次运行；环境故障那次运行保留在 `eval/runs/` 供追溯。
