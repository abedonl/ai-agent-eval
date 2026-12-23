# Phase 2：多画像与度量结果（2026-11-26）

## 结论摘要

Phase 2 的核心验收项**已跑通并达标**，但有两项需要如实标注的边界：`oracle_conflict` 计数器已实现并抽检（本轮 0 冲突），行为树的 `duplicate_submit` finding 在本批 F1 数据上是**误报**（attempt 增加来自被拒输入，订单数未增加）。

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| 3 画像 | ✅ | `eval/personas/` 下 3 个画像，均通过 schema 校验 |
| `behavior_distance = 1 - Jaccard ≥ 0.3` | ✅ **0.6667**（max pairwise） | `eval/ab/multi-persona-v1/metrics.json` |
| 每画像覆盖率 ≥ 中位数 50% | ✅ 三画像均 0.1667，中位数 0.1667，无坍缩 | 同上；分母为 features.yaml `functional-v1` 6 项 |
| 画像参数效度 sanity check | ✅ effective=true（3/3 画像对分化） | 同上；改用可观测的"元素集合 + 步数"分化 |
| `oracle_conflict` 计数与抽检 | ✅ 字段落地 + 3 次 both oracle 抽检均 0 冲突 | `eval/ab/oracle-conflict-audit/`、5 个单测 |
| `hard_violation = 0` | ✅ | 9 个 run + 3 个 both run 均无拒绝动作 |
| `soft_deviation` 有报告 | ✅ 0（9 个 run 全 achieved） | metrics.json |
| 覆盖率含清单版本 | ✅ `functional-v1` / `2026-11-26` | metrics.json |
| 测试树能从 trace 重建 | ✅ 9 runs / 134 nodes / 5 red nodes | `eval/trees/multi-persona-v1.html` |
| 红节点 ↔ findings 对应 | ⚠️ 2 条 finding 均为误报，见下文 | `eval/ab/multi-persona-v1/findings.json` |

## 运行数据

三画像 × 3 次，场景 `desktop-order-create`（F1），共 9 run，**全部 achieved / oracle: hard / 0 工具错误级失败**：

| 画像 | 步数（3 次） | 耗时 | 交互元素集合 |
| --- | --- | --- | --- |
| p-lowtech-lowpatience-search | 10 | 31–33s | 3 个（仅基础输入框 + 提交按钮） |
| p-hitech-highpatience-systematic | 17 | 43–58s | 5 个（含订单号框、列表项、系统菜单） |
| p-exploratory-mediumpatience-random | 26 | 33–84s | 6 个（含 role 选择器、phone_input、textbox） |

**成对 Jaccard / distance**：

| 画像对 | Jaccard | distance |
| --- | --- | --- |
| exploratory × hitech | 0.3333 | **0.6667** |
| exploratory × lowtech | 0.5 | 0.5 |
| hitech × lowtech | 0.5 | 0.5 |

元素归一化按 plan §6.5 优先级：`AutomationId` → `(role + name)` → 选择器；订单号 `ORD-\d+`、手机号、时间戳替换为占位符。

## 画像效度 sanity check 的方法修正

初版用 `intent` 间隔中位数对照 `key_pause_ms` 配置，得到 `concordant=0 discordant=3`——三个画像全部被误判 `persona_not_effective`。诊断后确认这是**指标选错**，不是画像无效：

1. `intent` 间隔是 LLM 推理 + 工具往返（2–3 秒），完全淹没击键节奏（配置的 40–220ms）；
2. `computer_type` 是整段写值，不产生逐键 backspace，所以 `backspace_rate` 观测恒为 0；
3. 真实可观测的分化在**行为路径**：元素集合 3/5/6、步数 10/17/26，方向清晰。

已改判据为"元素集合或步数发生分化"，并把击键代理指标标为 `diagnostic_only`。这是 plan §6.5 所说的"sanity check 不是严格心理测量"的正确用法。

## oracle_conflict 抽检

- 新增 `detectOracleConflict()` 纯函数 + 5 个单测（`test/oracle-conflict.test.ts`），覆盖 hard 通过/judge 失败、hard 失败/judge 通过、一致、单边未运行、judge 故障五种情况。
- 判定结果写入 `run.json` 的 `oracle_conflict`、`trace.jsonl` 的 `outcome.payload.oracle_conflict`。
- 新建 `desktop-order-create-both.yaml`（`oracle` 推断为 `both`），跑 3 次：hard expect 两项全 true、judge-2 均 achieved、冲突 0。
- 口径：冲突仅记录与计数，**不改变**现有终态规则（hard 为准）；judge 故障算 harness error，不算冲突。

## 行为树 finding 的误报边界（重要）

行为树把 `signal.attempts_seen > 1` 直接判成 `duplicate_submit`（plan §6.10 的 fail 规则），但本批数据里：

| run | attempts | rejected | orders |
| --- | --- | --- | --- |
| A | 2 | 1 | 1 |
| B | 3 | 2 | 1 |

重复 attempt 来自**非法手机号被后端拒绝**或 agent 修正输入，并非重复下单；后端 `server.mjs:55-79` 对每次有效 attempt 才 push 订单，两次订单只发生在 F3 的双次有效提交场景（`orders_total=2`）。因此本批 2 条 finding（F-4bfaf7c9、F-70f734d3）应标为 `needs_review`，不能算作新发现。

建议的判据修正（未实施）：`duplicate_submit` 应以 `orders_total > 1` 或 `accepted attempts > 1` 为准，`attempts_seen` 只作线索。这与 F3 已确认缺陷的结论不冲突——F3 的证据是 `orders_total=2`。

## 产物

- `eval/ab/multi-persona-v1/` — 9 个 run + `metrics.json` + `findings.json`
- `eval/ab/oracle-conflict-audit/` — 3 个 both oracle run
- `eval/trees/multi-persona-v1.html` — 合并行为树
- `eval/config/features.yaml` — 功能清单 `functional-v1`（6 项，带 scenario 映射）
- `eval/reports/phase2-multi-persona.md` — 本报告
- 源码：`src/metrics/persona.ts`（新）、`src/cli.ts`（`metrics` 子命令）、`src/run/explore.ts`（`oracle_conflict`）、`src/config/schema.ts`（清单版本字段）、3 个画像 + 1 个 both 场景

## 命令复现

```bash
npm run typecheck && npm test
npm run eval -- run --scenario desktop-order-create --persona <id> --out eval/ab/multi-persona-v1/<id>-<n>
npm run eval -- metrics --dir eval/ab/multi-persona-v1 --out eval/ab/multi-persona-v1/metrics.json
npm run eval -- tree --dir eval/ab/multi-persona-v1 --out eval/trees/multi-persona-v1.html
npm run eval -- run --scenario desktop-order-create-both --out eval/ab/oracle-conflict-audit/run-<n>
```
