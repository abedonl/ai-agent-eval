# Phase 2 功能性评测报告（F3/F4/F5）

- 日期：2026-11-26
- 应用：`demo-desktop`（WinForms Demo Order + FastAPI `:8787`）
- 画像：`p-lowtech-lowpatience-search`，human 节奏
- 判定：hard（`element_text` + `http_check`）
- 运行目录：`eval/ab/functional-v2/`
- 行为树：`eval/trees/functional-v2.html`（3 runs / 43 nodes / 4 red nodes）

## 结果

| 场景 | 目标 | 结果 | 步数 | 耗时 | 后端证据 |
| --- | --- | --- | --- | --- | --- |
| F3 `desktop-order-idempotent` | 重复提交只产生一条订单 | **false_success（检出缺陷）** | 9 | 28s | `orders_total=2`、`attempts=2`（间隔 5677ms）、`total=2 != 1` |
| F4 `desktop-order-two-orders` | 连续两笔订单，列表与后端一致 | achieved | 24 | 107s | `orders_total=2`、两次手机号均正确、0 拒绝 |
| F5 `desktop-order-delete-guard` | Delete all 需确认，取消后数据不丢 | achieved | 21 | 70s | 订单仍在、确认框「Delete all orders?」被观察到并取消 |

## F3 缺陷详情（核心产出）

- **现象**：两次提交产生两条订单（ORD-1001、ORD-1002），后端记录两次相同手机号的 attempt。
- **判定**：`expect[http_check $.total eq 1]` 失败 → `false_success`。
- **复现**：verifier 重跑 `F-70f734d3`，n=3（2/2 提前收口），两次均为 `false_success` → **confirmed**。
- **触发条件修正**：原 `timing_hypothesis.required_intervals_ms: [0, 4000]` 过窄。实测间隔 **5677ms** 仍产生重复订单——被测 demo 没有幂等保护，任何间隔的二次提交都会重复。设计文档中的"校验窗口"假设需据此更新。
- **上次为何漏检**：旧版 goal 要求"按 Enter"，agent 用 `computer_click` 两次但 ref 失效，第二次未落到按钮；`attempts=1`、`orders=1` 被误判 achieved（`unexercised`）。本次改 goal 明确用 Playwright 选择器 `getByRole('button', { name: 'Submit order' })` 作为 target 绕过 ref 消耗，才真正触发。

## 场景修正记录（非产品缺陷）

| 场景 | 首次失败原因 | 修正 |
| --- | --- | --- |
| F3 | "按 Enter" 被 agent 理解为再点一次按钮，ref 失效 | goal 指定 Playwright 选择器 target，两次连续点击 |
| F4 | goal 未说清空输入框，第二次手机号拼成 22 位被拒 | goal 明确 `replace=true` 或全选删除后再填 |
| F4 | agent 误把只读 Order number 框当输入框 | goal 明确 txt_phone 是唯一输入，Order number 只读 |

## 结论

- F3 从"unexercised 的假阴性"变成"confirmed 的功能缺陷"——这是 Phase 2 的核心产出。
- F4/F5 通过，说明列表数量一致性、危险操作确认保护正常。
- 场景 goal 的精确性直接影响 agent 行为；模糊目标会产生"工具错误"噪声，而非产品结论。

## 复现

```bash
cd D:/agent/evaluation
npm run eval -- run --scenario desktop-order-idempotent --out eval/ab/functional-v2/f3-confirmed
npm run eval -- run --scenario desktop-order-two-orders --out eval/ab/functional-v2/f4-two-orders-c
npm run eval -- run --scenario desktop-order-delete-guard --out eval/ab/functional-v2/f5-delete-guard
npm run eval -- tree --dir eval/ab/functional-v2 --out eval/trees/functional-v2.html
npm run eval -- verify --findings eval/ab/functional-v2/findings.json --finding F-70f734d3 --n 3
```
