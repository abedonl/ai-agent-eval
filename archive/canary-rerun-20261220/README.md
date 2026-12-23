# 2026-12-20 canary 重录尝试（环境不稳，未恢复检出证据）

12-20 16:50–17:17 重跑 `pipeline` 时的 canary 阶段实况。网关（ip2.hackstart.org）间歇卡死、桌面 computer-use 层偶发丢窗口引用，
4 个 canary 里只有 `orders-read-blind` 正常完成检出；其余运行被中止，`eval/canary/runs` 已还原为当天开始前的快照
（`archive/canary-runs-backup-20261220/`），本目录保留今天实际跑出来的记录，供复盘。

## 今天的运行结果

| canary | 运行 | 结果 | 说明 |
| --- | --- | --- | --- |
| debounce-drops-keys | bad-1 | `false_success / fail`，11 步，312s | 缺陷确实发生：快打后手机号框只留「1」，重试留「11」，agent 拒绝用错误号码提交，未触发 `/api/orders` 的 attempt。失败断言是 `element_text`、`http_check`，而 `fail_on: [signal]` 要求 `dropped_total > 0`，`orders_total=0` 导致 `input_drops=0`，`signal` 断言反而通过 → 按现有规则算 `missed` |
| debounce-drops-keys | control | `abandoned / max_minutes`，3 步，363s | 08:57–09:01 UTC 网关单次调用卡住约 4 分钟，健康构建没跑完 |
| accept-invalid-phone | bad-1 | `error / error`，11 步，372s | `Unknown or closed window reference`（computer-use 窗口引用丢失），`orders_total=1` 但断言未执行 |
| accept-invalid-phone | control | `achieved / pass`，4 步，193s | 正常 |
| orders-read-blind | bad-1 | `false_success / fail`，4 步，91s | 失败断言 `http_check`（在 `fail_on` 内），按规则算 `detected` |
| orders-read-blind | control | `achieved / pass`，5 步，18s | 正常 |
| duplicate-submit | bad-1 | 停在 step 0（17:13:30 之后无新事件） | 首个模型调用卡住，流水线在 6 分钟超时前后被手动停止 |

## 指纹

今天新跑出的所有运行 `harness_fingerprint = 9bfc68cbaf3c…`，12-07 的旧运行是 `f7088b604ebf6e5…`。即使只重录部分 canary，完整报告也会因
指纹不一致被 gate 拒绝（`canary 报告的 harness fingerprint 不一致`），要过 gate 必须在同一构建上把 4 个 canary 全部重跑。

## 遗留的判断

1. **debounce canary 存在盲区**：缺陷发生在 UI 输入层，但 `dropped_total` 只在 app 提交订单（POST `/api/orders`）时才累加；
   agent 发现号码被吞后放弃提交，信号就永远是 0，`fail_on: [signal]` 不认这次失败。要么让 app/探针在输入层统计按键丢失，
   要么在 canary 里把「输入框内容与输入不一致」也作为可计数的信号；直接放宽 `fail_on` 会把"agent 放弃"也算成检出，不建议。
2. **网关与桌面层不稳定时不要重跑 canary**：6 分钟上限对一次卡死调用（180s 超时 × 重试）没有余量，很容易把健康对照跑成超时，
   反而扩大证据损坏面。重跑前先用 `doctor` + 连续几次小请求确认稳定，并先把 `eval/canary/runs` 备份到别处。
