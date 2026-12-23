# 跨批次 flake 汇总

生成时间：2026-12-09T14:46:33.572Z · 窗口：最近 14 天（自 2026-11-25）

## 摘要

- 批次 242 个（重复 7，可判定 6，单次 235，未完成 1），共 254 次运行
- flaky 批次 0 个 · **flake rate 0.0%**
- stable_pass 5 · stable_fail 0 · inconclusive 1
- 有效通过率 100.0%（flaky 不计入分母）· 原始 重复批次通过率 83.3%
- 重复执行覆盖率 2.5% ⚠️ 偏低，flake rate 只代表被重复执行的那部分
- 耗时（254 次运行）：min 6.6s · p50 32.6s · p95 166.8s · max 606.0s · max÷min 91.85×
- 慢与失败：fail p50 / pass p50 = **1.57×**（pass 225 次 / fail 11 次）
- 工具耗时分解覆盖 25/254 次运行（9.8%），工具时间中位占比 14.0%

## 按测试对象

与后台「测试对象」页同源：直接按 run.app / batch.app 聚合，不经过场景分组（同一场景 id 可能在 canary 坏构建下复用）。有效通过率只取完整重复批次里的 stable_pass / (stable_pass + stable_fail)。

| 测试对象 | 运行数 | 场景数 | flaky 批次 | 隔离 | 有效通过率 | 耗时 p50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| demo-desktop | 141 | 12 | 0 | 否 | 100.0% | 30.9s |
| demo-desktop-debounce | 54 | 2 | 0 | 否 | — | 37.9s |
| rag-web | 27 | 15 | 0 | 否 | — | 25.4s |
| web-demo-playwright-dev | 11 | 2 | 0 | 否 | 0.0% | 36.5s |
| web-t-bilibili-com | 6 | 4 | 0 | 否 | — | 17.6s |
| demo-desktop-accept-invalid | 4 | 4 | 0 | 否 | — | 169.0s |
| web-www-bilibili-com | 4 | 4 | 0 | 否 | — | 78.1s |
| demo-desktop-idempotent | 3 | 1 | 0 | 否 | 100.0% | 6.6s |
| web-www-saucedemo-com | 3 | 2 | 0 | 否 | — | 16.2s |
| demo-desktop-semantic | 1 | 1 | 0 | 否 | — | 37.8s |

## 按天

| 日期 | 批次 | 可判定 | flaky | pass | fail | flake rate | 耗时 p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2026-11-26 | 60 | 0 | 0 | 0 | 0 | 0.0% | 37.8s | 122.3s |
| 2026-11-27 | 99 | 3 | 0 | 3 | 0 | 0.0% | 33.3s | 106.8s |
| 2026-11-28 | 2 | 0 | 0 | 0 | 0 | 0.0% | 14.2s | 24.2s |
| 2026-11-29 | 5 | 0 | 0 | 0 | 0 | 0.0% | 175.0s | 211.1s |
| 2026-12-02 | 2 | 0 | 0 | 0 | 0 | 0.0% | 78.1s | 356.9s |
| 2026-12-07 | 2 | 2 | 0 | 2 | 0 | 0.0% | 6.6s | 9.7s |
| 2026-12-09 | 10 | 1 | 0 | 0 | 0 | 0.0% | 41.8s | 606.0s |

## 最不稳定场景

窗口内没有出现 flaky 批次。

## 耗时与判定交叉

按 product_verdict 分组比较整次运行墙钟；这是相关性，不是因果——失败后的重试、撞预算等待同样会把 fail 组拖慢。

| 判定 | 运行数 | min | p50 | p95 | max | max÷min |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| pass | 225 | 6.6s | 31.5s | 105.7s | 424.6s | 64.36× |
| fail | 11 | 22.6s | 49.3s | 211.1s | 211.1s | 9.35× |
| unknown | 18 | 34.2s | 71.4s | 606.0s | 606.0s | 17.69× |

**fail p50 / pass p50 = 1.57×**。> 1 表示失败的运行整体更慢；≈ 1 表示两者没有明显耗时差异。

## 耗时分布

墙钟耗时，含被测服务启动与清理；按 p95 降序。max÷min ≥ 3× 标波动大，仅提示，不参与隔离。
env p50 = 环境生命周期（起停被测服务 + 开关浏览器）的中位数，括号内是它在总耗时里的占比；agent p50 = 其余（会话、工具循环、判定）。旧 run.json 没有这半个拆分，显示为 —。

| 场景 | 运行数 | min | p50 | p95 | max | max÷min | env p50 | agent p50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| web-todomvc-add | 10 | 34.2s | 36.1s | 482.4s | 482.4s | 14.08× ⚠️ | 4.2s (12%, 10/10) | 31.2s |
| discover-web-demo-playwright-dev-demo-playwright-dev-todomvc-navigation | 1 | 373.0s | 373.0s | 373.0s | 373.0s | 1× | 4.1s (1%, 1/1) | 368.8s |
| discover-web-www-bilibili-com-www-bilibili-com-validation | 1 | 356.9s | 356.9s | 356.9s | 356.9s | 1× | 3.4s (1%, 1/1) | 353.6s |
| discover-demo-desktop-accept-invalid-demo-order-navigation | 1 | 211.1s | 211.1s | 211.1s | 211.1s | 1× | 2.1s (1%, 1/1) | 209.0s |
| discover-demo-desktop-accept-invalid-demo-order-validation | 1 | 191.1s | 191.1s | 191.1s | 191.1s | 1× | 2.1s (1%, 1/1) | 189.1s |
| case-mx1yfztn | 1 | 175.0s | 175.0s | 175.0s | 175.0s | 1× | 3.6s (2%, 1/1) | 171.4s |
| discover-demo-desktop-accept-invalid-demo-order-happy-path | 1 | 169.0s | 169.0s | 169.0s | 169.0s | 1× | 2.1s (1%, 1/1) | 166.8s |
| desktop-order-create-ab | 64 | 19.2s | 36.5s | 144.9s | 291.5s | 15.16× ⚠️ | — | — |
| rag-web-qa-citation | 6 | 26.3s | 48.4s | 128.9s | 128.9s | 4.91× ⚠️ | — | — |
| desktop-order-debounce | 22 | 21.9s | 53.8s | 127.1s | 154.4s | 7.05× ⚠️ | — | — |
| discover-demo-desktop-accept-invalid-demo-order-validation-1 | 1 | 118.1s | 118.1s | 118.1s | 118.1s | 1× | 2.1s (2%, 1/1) | 116.0s |
| desktop-order-two-orders | 2 | 69.3s | 69.3s | 106.9s | 106.9s | 1.54× | — | — |

## flaky 批次明细

无。

## 人工覆盖

没有人工覆盖。

## 口径

- 波动率的分母是「完整的重复批次」（6 个）；单次运行无法判断是否波动，不参与计算。
- 波动批次既不算通过也不算失败，有效通过率 = 稳定通过 /（稳定通过 + 稳定失败）。
- 隔离规则：窗口内波动 ≥ 2 个批次，或重复批次 ≥ 3 且波动率 ≥ 34%。
- 隔离只用于标记与分流，不允许自动重跑至绿：重跑只用于分类，不改变首次结论。
- 耗时取整次运行的墙钟时间（duration_ms，含被测服务启动与清理）；0ms 或缺失的运行被排除，p95 用最近秩法（样本少时等于最大值）。
- 环境段（env_ms）与 agent 段（agent_ms）是同一段墙钟的拆分：环境只含进程与浏览器生命周期，agent 含会话、工具循环、判定与写盘，两者之和等于 duration_ms；旧 run.json 没有这两个字段，不参与拆分统计。
- max÷min ≥ 3× 只在页面上标为「波动大」，不参与隔离——判定与耗时是两条独立的信号。
- 耗时与判定交叉按产品判定（product_verdict）分组；失败与通过的中位耗时比 1.0 表示没有关联，0 表示样本不足（不等于「失败更快」）。相关性不等于因果：慢可能是失败后重试造成的。
- 工具耗时（tool_duration_ms）由 trace.jsonl 的 receipt 汇总而来，只有新 run.json 写入；本窗口 25/254 次运行带工具分解（覆盖率 10%），工具时间之外的 agent 段是模型推理、会话与判定/写盘的合计。
- 人工覆盖（eval/config/quarantine.yaml，可用 --quarantine-file 换位置）：release 生效 0 条、hold 0 条、已过期 0 条、被证伪 0 条。release 只是「我修好了」的声明：声明之后只要再出现一个 flaky 批次就自动恢复隔离。
