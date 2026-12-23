# Phase 1 dev report

生成时间：2026-11-26T05:38:07.846Z

## eval/ab/debounce-v1

共 8 runs

| 动作 | 节奏 | n | achieved | p50 | p95 | tools p50 | 丢字(runs) | stale_ref | trace_incomplete |
|---|---|---|---|---|---|---|---|---|---|
| physical | fast | 3 | 3 | 59.3s | 59.5s | 20 | 70 (3) | 0 | 0 |
| physical | human | 3 | 3 | 30.7s | 31.3s | 10 | 0 (0) | 0 | 0 |
| physical | semantic | 2 | 2 | 53.8s | 84.7s | 19 | 30 (2) | 0 | 0 |

- 非 achieved：0
- 重复提交：0 runs（signal.attempts_seen > 1）

## eval/ab/debounce-semantic-v1

共 2 runs

| 动作 | 节奏 | n | achieved | p50 | p95 | tools p50 | 丢字(runs) | stale_ref | trace_incomplete |
|---|---|---|---|---|---|---|---|---|---|
| semantic | fast | 2 | 2 | 24.4s | 29.2s | 11 | 0 (0) | 0 | 0 |

- 非 achieved：0
- 重复提交：0 runs（signal.attempts_seen > 1）

## eval/ab/pacing-v4

共 10 runs

| 动作 | 节奏 | n | achieved | p50 | p95 | tools p50 | 丢字(runs) | stale_ref | trace_incomplete |
|---|---|---|---|---|---|---|---|---|---|
| physical | fast | 5 | 5 | 22.6s | 39.6s | 13 | 0 (0) | 0 | 0 |
| physical | human | 5 | 5 | 31.4s | 37.3s | 12 | 0 (0) | 0 | 0 |

- 非 achieved：0
- 重复提交：1 runs（signal.attempts_seen > 1）

## eval/ab/pacing-v5

共 20 runs

| 动作 | 节奏 | n | achieved | p50 | p95 | tools p50 | 丢字(runs) | stale_ref | trace_incomplete |
|---|---|---|---|---|---|---|---|---|---|
| physical | fast | 10 | 10 | 23.7s | 43.3s | 11 | 0 (0) | 0 | 0 |
| physical | human | 10 | 10 | 27.1s | 118.9s | 10 | 0 (0) | 0 | 0 |

- 非 achieved：0
- 重复提交：0 runs（signal.attempts_seen > 1）

## Findings

| finding | 标题 | 状态 | verifier | 命中 runs | 臂 |
|---|---|---|---|---|---|
| F-97629762 | input dropped # chars | open | confirmed | 5 | fast, semantic |

## 偏差与限制

- `goal_judge` 未启用（Phase 1 固定 `judge_prompt_version: none`），结论只来自 hard expect + signal。
- `fixed` 不由 verifier 自动推断；verifier 只确认缺陷是否存在。
- 现有 trace 尚未记录元素数/字节数，`trace_incomplete` 只覆盖 observe/action/receipt/signal/outcome 五类事件缺失。
- 2026-11-26 之前生成的 run 没有 `metrics` 字段，stale_ref / trace_incomplete 一律显示 0，不代表当时未发生。
