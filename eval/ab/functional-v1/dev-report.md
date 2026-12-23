# Phase 1 dev report

生成时间：2026-11-26T05:55:41.573Z

## eval/ab/functional-v1

共 3 runs

| 场景 | 动作 | 节奏 | n | achieved | p50 | p95 | tools p50 | 丢字(runs) | stale_ref | trace_incomplete |
|---|---|---|---|---|---|---|---|---|---|---|
| desktop-order-create | physical | human | 1 | 1 | 25.7s | 25.7s | 8 | 0 (0) | 1 | 0 |
| desktop-order-invalid-phone | physical | human | 1 | 1 | 32.0s | 32.0s | 8 | 0 (0) | 1 | 0 |
| desktop-order-idempotent | physical | human | 1 | 1 | 36.9s | 36.9s | 8 | 0 (0) | 2 | 0 |

- 非 achieved：0
- 重复提交：0 runs（signal.attempts_seen > 1）

## 偏差与限制

- `goal_judge` 未启用（Phase 1 固定 `judge_prompt_version: none`），结论只来自 hard expect + signal。
- `fixed` 不由 verifier 自动推断；verifier 只确认缺陷是否存在。
- 现有 trace 尚未记录元素数/字节数，`trace_incomplete` 只覆盖 observe/action/receipt/signal/outcome 五类事件缺失。
- 2026-11-26 之前生成的 run 没有 `metrics` 字段，stale_ref / trace_incomplete 一律显示 0，不代表当时未发生。
