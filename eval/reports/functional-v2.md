# Phase 1 dev report

生成时间：2026-11-26T06:13:27.254Z

## eval/runs

共 7 runs

| 场景 | 动作 | 节奏 | n | achieved | p50 | p95 | tools p50 | 丢字(runs) | stale_ref | trace_incomplete |
|---|---|---|---|---|---|---|---|---|---|---|
| desktop-order-create-goal | physical | human | 1 | 1 | 43.6s | 43.6s | 8 | 0 (0) | 1 | 0 |
| desktop-order-create | physical | human | 1 | 1 | 33.8s | 33.8s | 8 | 0 (0) | 1 | 0 |
| desktop-order-delete-guard | physical | human | 2 | 1 | 71.4s | 73.2s | 14 | 0 (0) | 1 | 1 |
| desktop-order-idempotent | physical | human | 1 | 0 | 51.5s | 51.5s | 10 | 0 (0) | 1 | 0 |
| desktop-order-invalid-phone | physical | human | 1 | 1 | 29.5s | 29.5s | 10 | 0 (0) | 1 | 0 |
| desktop-order-two-orders | physical | human | 1 | 1 | 69.3s | 69.3s | 19 | 0 (0) | 1 | 0 |

- 非 achieved：desktop-order-delete-guard-p-lowtech-lowpatience-search-20261125-1795673241922(error)、desktop-order-idempotent-p-lowtech-lowpatience-search-20261125-1795673106276(false_success)
- 重复提交：1 runs（signal.attempts_seen > 1）
- 模型判定（goal_judge）：1 runs（achieved 1）

## 偏差与限制

- `goal_judge` 仅在场景声明 `oracle: goal_judge|both` 时生效；其余场景结论来自 hard expect + signal，模型不参与判定。
- `fixed` 不由 verifier 自动推断；verifier 只确认缺陷是否存在。
- 现有 trace 尚未记录元素数/字节数，`trace_incomplete` 只覆盖 observe/action/receipt/signal/outcome 五类事件缺失。
- `stale_ref` / `tool_errors` 属于采集侧噪声（元素引用过期后重新读取），不计入功能缺陷。
- 2026-11-26 之前生成的 run 没有 `metrics` 字段，stale_ref / trace_incomplete 一律显示 0，不代表当时未发生。
