# Phase 4：A/B pilot 规则与端到端跑通（2026-11-27）

## 目标

先把 pilot 的样本/判定规则钉死，再用真实产品变体跑通一次 A/B 链路。pilot 只做方向性结论，不产出 ship 标签；confirmatory 仍属可选第二阶段。

## 规则闭合

- **设计分母**：`设计 run 数 = 画像数 × scenario 数 × replicate 数 × 2`；`设计 pair 数 = 画像数 × scenario 数 × replicate 数`。pilot 全量配置为 `2 × 1 × 10 × 2 = 40` run、`20` pair。
- **ABBA**：每个 replicate 只跑 A、B 各一次；顺序按 `A→B, B→A, B→A, A→B` 循环截断，N=10 得 A5/B5；奇数末 replicate 用实验 seed 决定先后并记录来源。
- **配对与种子**：同一 replicate 的 A/B 共享 `run_seed = hash(scenario.seed, persona.seed, replicate_index)`；默认不传 `--seed`，由 `runExplore` 派生；应用状态与 session 每 run 重置。
- **goal_judge 诊断态**：新增 `goal_judge.diagnostic_only`；pilot 场景 `oracle: hard`，judge 仍执行并记录 `judge.achieved`，但终态只看 hard expect，冲突写 `oracle_conflict`。
- **配对状态**：`complete / A_only_valid / B_only_valid / both_error`；McNemar 只用 complete pairs，bootstrap 以 pair 为重采样单元并按 persona/scenario 分层。
- **护栏**：有效率、complete pair rate、incomplete pair rate、both_error、重复提交、false_success、crash、hard_violation、超时放弃差。伤害类先行短路，充足性不足降级 `inconclusive`。
- **pilot 标签**：只输出 `signal / no_signal / inconclusive`；`ship_label` 恒为 null。`signal` 要求点估计 favor winner 且 bootstrap CI 同向排除 0。

## 实现

| 文件 | 作用 |
|---|---|
| `src/experiment/schema.ts` | `experiment.yaml` 校验与加载，仅允许 `variant_kind: app` |
| `src/experiment/stats.ts` | 终态汇总、配对分类、McNemar 精确检验、分层 pair bootstrap |
| `src/experiment/guardrails.ts` | pilot 护栏阈值与短路分类 |
| `src/experiment/decision.ts` | `evaluation_order` 短路求值，`signal/no_signal/inconclusive`，无 ship |
| `src/experiment/runner.ts` | ABBA 调度、冷 session、产品变体执行、summary/runs/report 落盘 |
| `src/experiment/report.ts` | 生成双臂指标、valid/all_executed 双口径、b/c、CI、护栏、限制 markdown |
| `eval/experiments/pilot-order-debounce/experiment.yaml` | A=`demo-desktop`，B=`demo-desktop-debounce`，全量 10 replicate |
| `eval/scenarios/desktop-order-create-ab.yaml` | hard oracle + diagnostic goal_judge |
| `src/cli.ts` | `experiment run`（`ab --experiment` 兼容别名） |

## 实跑（smoke，2 replicate/格）

命令（在 `D:\agent\evaluation`，需 Windows 原生路径启动 Vitest/Node）：

```powershell
$env:NO_PROXY = "apihub.agnes-ai.com,localhost,127.0.0.1,::1"
$env:no_proxy = $env:NO_PROXY
npm run eval -- experiment --config eval/experiments/pilot-order-debounce/experiment.yaml --replicates 2 --bootstrap-iters 2000 --out eval/experiments/pilot-order-debounce/runs/smoke-v1
```

结果：

- 8 次 run 全部 `achieved`；A/B 各 4 valid；`not_achieved_rate = 0`、`not_achieved_rate_all_executed = 0`。
- complete pairs = 4/4，incomplete = 0，both_error = 0；`valid_yield_on_design = 1.0`。
- 配对 bootstrap：点估计 `0.0000`，CI `[0.0000, 0.0000]`。
- 决策：`no_signal`，winner=A，`ship_label=null`，轨迹 `hypothesis_form pass → harm pass → sufficiency pass → sensitivity aligned → pilot_signal: no_signal`。
- 护栏全部 pass；`oracle_conflict=0`；judge 诊断 8/8，judge achieved rate 1.0。
- ABBA 实际顺序：lowtech r1 `A→B`、r2 `B→A`；hitech r1 `A→B`、r2 `B→A`。每 replicate 只跑两臂各一次。
- 配对 seed 一致：lowtech `2090039222 / 325565816`，hitech `573442810 / 1869267507`；同 replicate A/B 相同。
- 耗时 369.0s；产物 `eval/experiments/pilot-order-debounce/runs/smoke-v1/{summary.json,runs.json,report.md}`。

## 实跑（全量 pilot，10 replicate/格，40 run）

命令（与 smoke 同环境，`NO_PROXY` 包含 `apihub.agnes-ai.com,localhost,127.0.0.1,::1`）：

```powershell
npm run eval -- experiment --config eval/experiments/pilot-order-debounce/experiment.yaml --out eval/experiments/pilot-order-debounce/runs/full-v1
```

**先说质量问题**：这次结果不算干净。A 臂有 2 次 `abandoned`，都不是超时，而是 `budget_exceeded=max_steps`：`p-lowtech/.../r1/A` 41 步中 16 次工具错误，最终文本停在 “I'll start by loading the computer tools.”；`p-hitech/.../r8/A` 61 步中 10 次工具错误、2 次 stale_ref，并出现 IME 污染的手机号 `19836内内06524`。它们是 agent/harness 层失败，不应被写成“超时放弃”。原报告确实误写成了 `abandon_timeout_diff` fail，已修正统计口径并重新生成 summary/report：timeout 只认 `budget_exceeded=max_minutes`，`max_steps` 单列。

汇总结果：

- 40 run 全部执行完成，A/B 各 20 valid；`valid_yield_on_design = 1.0`，complete pairs 20/20，incomplete 0，both_error 0。
- A：`achieved 18 / abandoned 2`，`not_achieved_rate = 10%`，`duplicate_submit_rate = 10%`，`max_steps_abandon = 10%`，timeout abandon = 0。
- B：`achieved 20 / abandoned 0`，`not_achieved_rate = 0%`，`duplicate_submit_rate = 5%`，timeout abandon = 0，max_steps abandon = 0。
- 描述性方向是 B 更好（A - B = +0.10），但假设方向是 `A_better`，所以 `favors_winner=false`。
- 配对 bootstrap（10000 次，seed=20261127）：点估计 `0.1000`，95% CI `[0, 0.25]`，CI 包含 0；两层各 1 个 discordant pair（b=1, c=0），McNemar p=1.0。
- 标签：`no_signal`，`ship_label=null`。求值轨迹：`hypothesis_form pass → harm pass → sufficiency pass → sensitivity aligned → pilot_signal: no_signal`。
- 护栏：harm 全部 pass（B-A 重复提交 -5.0pp，false_success 0，crash 0），sufficiency 全部 pass；`oracle_conflict=0`，judge 诊断 A 90% / B 100%。
- 耗时 2321.8s（约 38.7 分钟）；产物 `eval/experiments/pilot-order-debounce/runs/full-v1/{summary.json,runs.json,report.md}`。

**怎么解读**：不能说 A/B 已证明有效。B 在本次样本里未达成率和重复提交都更低，但 CI 跨 0，且 A 的两次失败是工具错误/步数上限，不是产品交互结果。pilot 只能给方向性观察；要下结论需要先修工具稳定性，再按 confirmatory 样本量规则重跑。

## A 臂问题修复与 2 replicate 复验

定位到三个具体原因，不是“模型偶尔不听话”：

1. **框架提示过期**：`eval/config/framework-prompt.md` 还写着 computer_* 工具需要先 `tool_search`，与运行时已预激活工具冲突，agent 会先花一步“加载工具”。已改为“已激活、直接调用”，并补了精确地址、ref 消耗、结构化操作优先的规则。
2. **启动窗口信息没有交给 agent**：`runExplore` 启动时已经 `findWindow` + `readWindow`，但结果只用于 oracle，没有进 prompt。agent 只能重新 search，并容易拼出无效的 `computer:window/...`。现在把精确地址和启动快照注入 prompt（`renderDesktopWindowContext`）。
3. **物理节奏层把 `replace` 删掉了**：`pacing-extension.ts` 为保持 physical 模式会 `delete input.replace`，导致重复 `computer_type` 追加到旧值，出现截图里的 `9323299636...` 重复串和污染手机号。新增 `src/runtime/input-sanitizer.ts`，在 pacing 之后执行：已知表单字段强制 `replace:true`，Phone 字段只保留数字。

复验（2 replicate/格，8 run）：

| 批次 | 条件 | A achieved | A duplicate_submit | A max_steps abandon | 结果 |
|---|---|---:|---:|---:|---|
| `fixcheck-v1` | prompt/窗口上下文修复，未加 sanitizer | 4/4 | 25% | 0 | 仍出现一次 Phone 追加/截断，随后重填才成功 |
| `fixcheck-v2` | 追加 input sanitizer | 4/4 | 0% | 0 | A/B 各 4 valid，8/8 achieved |

`fixcheck-v2` 关键点：
- A/B 全部 4/4 achieved，complete pairs 4/4，护栏全 pass，`no_signal`，`ship_label=null`。
- A 的 Phone 提交值精确为 `15290322911` / `19323299636`，没有重复或非数字字符。
- 高耐心画像 A 从全量时的 61 步降到 5 步；低耐心 A 从 41 步降到 6 步。
- 仍保留 1 次无害 `computer_wait` 参数错误（低耐心 r1/A），不是 Phone 追加或 max_steps。
- 产物 `eval/experiments/pilot-order-debounce/runs/fixcheck-v2/{summary.json,report.md}`。

结论：两个 A 臂问题已在 2 replicate 复验中消失；但这只证明执行层修复有效，不改变全量 pilot 的 `no_signal` 结论，也不替代 confirmatory。

## 验证

- `npm run typecheck` 通过。
- `npm test`：**13 文件 / 71 tests** 全通过。原有 `test/pilot-experiment.test.ts` 覆盖 ABBA 截断、配对分类、McNemar、pair bootstrap、充足性失败、诊断 judge 冲突；新增用例覆盖 `max_steps` 不进 timeout 护栏、窗口上下文注入、Phone 字段 replace/去非数字。
- 报告生成器曾按 `duration_ms` 误排执行顺序，已改为按 `schedule_position` 重排并重新生成 smoke 报告。
- 全量原始 run 保留在 `runs/full-v1/runs/`；`summary.json` 与 `report.md` 已按修正口径重算（未重跑实验）。

## 未闭合

- 全量 pilot 已跑，但结论是 `no_signal` 而非正向信号；A 臂 2 次 `max_steps` 放弃暴露的工具稳定性/IME 问题已在 `fixcheck-v2` 的 2 replicate 中复验消失，但尚未重跑全量确认。
- `findings-diff.ts`（按 `stable_id` 做跨臂 weighted_new / weighted_resolved）尚未实现，因此全量报告仍没有发现 diff。
- confirmatory 的按画像层 π_d 计算 McNemar 样本量、CI 半宽 ≤ MDE 与 ship 决策未实现。
- `hard_violation_count` 未自动插桩；成本未在 run.json 中分账，只保留配置预算阈值。
- 本次 A/B 变体为无防抖 vs 60ms 防抖；全量中 B 描述性更好但 CI 跨 0，且 A 的失败主要来自工具错误/步数上限，不能据此判断产品变体优劣。`fixcheck-v2` 只验证修复后执行稳定，不改变全量 `no_signal`。

## 复现命令

```powershell
npm run eval -- experiment --config eval/experiments/pilot-order-debounce/experiment.yaml --out eval/experiments/pilot-order-debounce/runs/full-v1
```
