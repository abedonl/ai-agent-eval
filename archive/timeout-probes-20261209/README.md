# 归档：2026-12-09 超时探针运行（web-todomvc-add）

## 为什么在这里

2026-12-09 13:54–14:02（UTC）对 `web-todomvc-add` 连着跑了 7 次，全部是
`outcome=abandoned / harness_reason=max_minutes`，耗时只有 34–42 秒。场景使用的 persona
（`p-lowtech-lowpatience-search`）约束是 `max_minutes: 15`，所以这批不是正常任务运行，
而是当时用 `--max-minutes` 小值验证「超时中止」行为留下的探针记录。

它们留在 `eval/runs` 里会让后台「运行记录」的最新 7 条全是 `blocked / harness`，看不出
和产品缺陷无关；其中 2 条的两条硬断言其实都已通过（`expect: true,true`），仍按
`src/run/verdict.ts` 的规则（abandoned 优先，只有 irreversibleFailure 才能改判 fail）
记为 unknown。

## 内容（7 条运行，4 个目录）

| 目录 | 时间（UTC） | 运行数 | 说明 |
|---|---|---:|---|
| `web-todomvc-add-20261209135428` | 13:54:28–13:55:40 | 3（r1/r2/r3，含 `repeat-summary.json`） | 第一次重复批次，34–36s 全部 max_minutes |
| `web-todomvc-add-20261209135709` | 13:57:09–13:57:46 | 2（r1/r2，含 `repeat-summary.json`） | 第二次重复批次，34–36s 全部 max_minutes |
| `web-todomvc-add-p-lowtech-lowpatience-search-20261209-1796824789581` | 13:59:49 | 1 | 单次，36s max_minutes |
| `web-todomvc-add-p-lowtech-lowpatience-search-20261209-1796824926412` | 14:02:06 | 1 | 单次，42s max_minutes（硬断言 true,true） |

原始路径：`eval/runs/web-demo-playwright-dev/<目录>`。本目录按相同层级保留完整运行目录
（`run.json` / `trace.jsonl` / `a11y.json` / `perf.json` 等），需要恢复时整目录移回原处即可。

## 不参与统计

归档目录位于项目根 `archive/` 下，不在 `eval/` 扫描范围（后台与 `store/run-store` 只扫
`eval/`），因此不会进入通过率、稳定性、套件与 JUnit 统计。

## 关联

- 判定顺序：`src/run/verdict.ts`（abandoned 时 product_verdict 保持 unknown）
- 套件周期与证据：`eval/config/suites.yaml`
