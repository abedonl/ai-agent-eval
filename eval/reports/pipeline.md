# Pipeline 报告

> 生成时间：2026-12-07T15:51:51.566Z
> 结论：**通过**
> harness fingerprint：f7088b604ebf

| 阶段 | 结果 | 耗时 | 说明 |
|---|---|---|---|
| canary | ✅ 通过 | 0.0s | 4/4 检出（复用已有运行） |
| smoke | ✅ 通过 | 80.1s | 3/3 冒烟通过 |
| junit | ✅ 通过 | 0.0s | 12 tests / 5 failures / 0 errors / 0 skipped |
| gate | ✅ 通过 | 0.0s | canary、冒烟与红节点均在门槛内 |

## Canary

- debounce-drops-keys: `detected`
- accept-invalid-phone: `detected`
- orders-read-blind: `detected`
- duplicate-submit: `detected`

## 冒烟

- api-contract: 通过（达成目标）
- order-create: 通过（达成目标）
- fast-input-intact: 通过（达成目标）

## JUnit

`eval/reports/junit.xml`：12 tests / 5 failures
