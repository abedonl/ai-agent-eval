# Phase 2 收尾报告：F6 边界输入 + 行为树判据修正

- 日期：2026-11-26
- 应用：`demo-desktop`（WinForms Demo Order + FastAPI `:8787`）
- 判定：`oracle: both`（hard `element_text`+`http_check` 与 goal_judge 双过）
- 相关任务：修行为树 `duplicate_submit` 误报、补 F6 边界输入场景

## 1. 行为树 duplicate_submit 误报修正

**问题**：行为树在两处用 `signal.attempts_seen > 1` 直接标红节点并生成 finding：
- `src/tree/tree.ts` trace signal 节点：`status: attempts > 1 ? fail : ok`
- run 级 duplicate 节点：`if (attempts_seen > 1) push({status: fail})`

这导致被拒输入的重试也被误报为"重复提交缺陷"。多画像批（`eval/ab/multi-persona-v1`）就有 2 个 run：attempts=2/3 但 `orders_total=1`、`rejected_total=1/2`（手机号 `12345`、空号被拒），订单从未重复。

**修正**：抽纯函数 `src/tree/duplicate.ts::isDuplicateSubmitDefect()`，判据改为
`attempts > 1 && orders_total > 1 && (有硬断言失败 || outcome == "false_success")`。
两类反例均不报：被拒重试（orders=1）、刻意两笔订单（F4，expect 全过 + achieved）。

**验证**：
| 行为树 | 修正前 | 修正后 |
| --- | --- | --- |
| 多画像批（误报批） | 5 红节点 / 2 duplicate finding open | **0 红节点**，finding 降为 `not_seen` |
| F3 缺陷批（functional-v2） | 4 红节点 | **4 红节点不变**，finding 仍 open |

新增单测 `test/duplicate-submit.test.ts`（6 例）：F3 真缺陷、仅 outcome 失败、被拒重试、F4 合法两笔、无订单落地、字段缺失降级。全套 29 tests 通过。

## 2. F6 边界输入场景（新增）

新增 `eval/scenarios/desktop-order-boundary-input.yaml`：一次提交超长纯数字（30 位）手机号，验证被优雅拒绝且不崩溃。

**结果**：`achieved` / `oracle: both` / `oracle_conflict: false` / 8 步 / 0 工具错误 / 30.7s。
- 证据：`submitted_phones=["138001380001380001380001380001380"]`、`rejected_total=1`、`orders_total=0`、状态栏 `输入有误`、Order number 为空、窗口与按钮仍 enabled。
- 运行：`eval/ab/functional-v2/f6-boundary-input/`（已移入独立通过批 `eval/ab/functional-v3/f6-boundary-input/`）。

## 3. 环境发现：宿主中文输入法污染键盘输入

F6 前两次失败暴露了环境问题，非产品缺陷：

- 第一次用「超长数字+字母+特殊字符」混合串：agent 用 stale ref 的 `replace=true` 导致第二次输入追加在第一次之后；judge 判未按要求清空。
- 第二次用 `abc!@#...@#xyz`：实际提交值变成 `按不出！按不出！@#...需要咋不吃！...`——**宿主 Windows 中文输入法（zh-Hans-CN / ChsIME）把 ASCII 字母按拼音转换成汉字**（abc→按不出，xyz→需要咋不吃）。agent 自身在 `agent_final_text` 中如实诊断出这一点。
- 两次都触发了 `oracle_conflict: true`（hard 因 orders=0 通过、judge 因输入不符判失败）——这是本评测框架 `oracle_conflict` 字段**首次真实触发**，证明该检测不是摆设。

**规避**：F6 改用纯数字超长串（不含字母/符号），避开 IME 拼音转换；同时在 goal 中明确 `target` 用 `getByTestId('txt_phone')` 选择器而非会失效的 ref。第三次即通过。

**遗留**：凡是依赖键盘输入字母/符号的桌面场景，在此宿主环境下都不可靠。若要测特殊字符边界，需先关闭宿主中文输入法或改用剪贴板粘贴路径。设计文档已记此限制。

## 4. 行为树目录组织（finding 身份稳定性）

`findingId` 含 `merged.defect` 作为 salt（来自场景 `timing_hypothesis.defect`），而只有 F3 场景配了 `defect: duplicate_submit`。把 F3/F4/F6 混在同一目录生成树时，合并树的 defect 取最后一个场景的值，导致 finding ID 漂移（旧 ID 全变 `not_seen`，新 ID 冒出 `open`）。

**修正**：按场景/判定族群拆分运行目录：
- `eval/ab/functional-v2/` — 仅 F3 缺陷批（1 run / 4 红节点 / 4 finding open）
- `eval/ab/functional-v3/` — F4+F6 通过批（2 runs / 0 红节点 / 0 finding）
- `eval/ab/multi-persona-v1/` — 多画像批（0 红节点，误报已消除）

对应树：`eval/trees/functional-v2.html`、`eval/trees/functional-v3.html`、`eval/trees/multi-persona-v1.html`。

## 5. 结论

- F1–F6 功能场景全部有确定结论：F3 唯一 confirmed 缺陷（重复提交），F1/F2/F4/F5/F6 通过。
- F6 验证被测 demo 对超长输入不崩溃、优雅拒绝、无误下单。
- 本轮产出两个工具链改进：duplicate 判据修正（消除误报）+ IME 环境限制识别；`oracle_conflict` 字段经真实冲突验证。
- 剩余已知限制：宿主中文输入法使字母/符号输入不可靠（非产品问题）；行为树 finding ID 依赖场景 defect，需保持每场景独立目录。
