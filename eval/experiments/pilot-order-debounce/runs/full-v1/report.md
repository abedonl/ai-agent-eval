# pilot-order-debounce — pilot 报告

- 配置：`D:\agent\evaluation\eval\experiments\pilot-order-debounce\experiment.yaml`
- 假设：A 版（无输入防抖）相对 B 版（60ms 输入防抖）不提高 not_achieved_rate，且不增加重复提交
- 方向：`A_better`；主指标：`not_achieved_rate`
- 设计：2 画像 × 1 scenario × 10 replicate × 2 变体
- 本次执行：replicates=10（配置 10）
- 顺序：ABBA；每 replicate 只跑 A/B 各 1 次；冷 session=true
- 耗时：2321.8s；开始：2026-11-26T16:47:49.792Z

## 调度顺序

| persona | scenario | replicate | 执行顺序 | 顺序来源 |
|---|---|---:|---|---|
| p-lowtech-lowpatience-search | desktop-order-create-ab | 1 | A→B | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 2 | B→A | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 3 | B→A | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 4 | A→B | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 5 | A→B | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 6 | B→A | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 7 | B→A | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 8 | A→B | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 9 | A→B | abba_cycle |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 10 | B→A | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 1 | A→B | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 2 | B→A | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 3 | B→A | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 4 | A→B | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 5 | A→B | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 6 | B→A | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 7 | B→A | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 8 | A→B | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 9 | A→B | abba_cycle |
| p-hitech-highpatience-systematic | desktop-order-create-ab | 10 | B→A | abba_cycle |

## 双臂指标

| arm | app | n | valid | not_achieved(valid) | not_achieved(all) | false_success | duplicate_submit | timeout_abandon | max_steps_abandon | oracle_conflict | judge 诊断 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| A | `demo-desktop` | 20 | 20 | 10.0% | 10.0% | 0.0% | 10.0% | 0.0% | 10.0% | 0 | 90.0% |
| B | `demo-desktop-debounce` | 20 | 20 | 0.0% | 0.0% | 0.0% | 5.0% | 0.0% | 0.0% | 0 | 100.0% |

`judge 诊断` 只记录 goal_judge 的判定率；终态以 hard expect 为准，冲突进 `oracle_conflict` 单列。
`timeout_abandon` 只统计 `budget_exceeded=max_minutes`；`max_steps_abandon` 单列，不混入 timeout 护栏。

## 配对与分层分析

配对状态：complete=20，incomplete=0，both_error=0，设计 pair=20。

| persona | scenario | designed | complete | b(A差B好) | c(A好B差) | discordant | π_d | risk_diff (A-B) | McNemar p |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| p-hitech-highpatience-systematic | desktop-order-create-ab | 10 | 10 | 1 | 0 | 1 | 10.0% | 0.1000 | 1.0000 |
| p-lowtech-lowpatience-search | desktop-order-create-ab | 10 | 10 | 1 | 0 | 1 | 10.0% | 0.1000 | 1.0000 |

McNemar 只用 complete pairs；bootstrap 以 pair 为单位，在 persona/scenario 层内重采样。

## 方向与结论

- 点估计（A - B 的 not_achieved_rate）：0.1000
- 95% 配对 bootstrap CI：[0.0000, 0.2500]（10000 次，seed=20261127）
- 标签：`no_signal`；winner=A；ship_label=null
- favors_winner=false；CI 同向排除 0=false
- 原因：point_estimate_not_favoring_winner
- 求值轨迹：hypothesis_form: pass → harm_guardrails: pass → sufficiency: pass → sensitivity: aligned → pilot_signal: no_signal

pilot 不产出 ship_A / ship_B / mixed / do_not_ship 标签。

## 护栏

| 检查 | 类别 | 实测 | 阈值 | 结果 | 说明 |
|---|---|---:|---:|---|---|
| valid_yield_on_design | sufficiency | 1.0000 | ≥ 0.7500 | pass | valid 40 / designed runs 40 |
| complete_pair_rate | sufficiency | 1.0000 | ≥ 0.5500 | pass | complete 20 / designed pairs 20 |
| incomplete_pair_rate | sufficiency | 0.0000 | ≤ 0.4500 | pass | A_only + B_only 0 / designed pairs 20 |
| both_error_rate | sufficiency | 0.0000 | ≤ 0.1000 | pass | both_error 0 / designed pairs 20 |
| repeated_submit_rate_increase | harm | 0.0000 | ≤ 0.0500 | pass | B-A -5.0pp; runs with duplicate submit / all_executed |
| false_success_rate_increase | harm | 0.0000 | ≤ 0.0500 | pass | B-A 0.0pp |
| crash_rate | harm | 0.0000 | ≤ 0.0100 | pass | max(A,B) error / all_executed |
| hard_violation_count | harm | 0.0000 | ≤ 0.0000 | pass | not instrumented in harness v1; deny-rule events are recorded in trace but not counted here |
| abandon_timeout_diff | sufficiency | 0.0000 | ≤ 0.0500 | pass | |A-B| 0.0pp; max_minutes-abandoned / all_executed; max_steps 另列 |

## 限制

- `hard_violation_count` 当前只记录未插桩；trace 有 denied/wrong_foreground 事件类型，但本实验未做自动计数。
- 成本未在 run.json 中直接分账；pilot 预算按配置阈值保留，不做自动 USD 断言。
