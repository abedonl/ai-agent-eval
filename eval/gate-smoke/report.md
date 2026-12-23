# 发布冒烟

> 生成时间：2026-12-07T15:51:51.554Z
> 结论：**通过**（3/3）

| 用例 | 结果 | 场景 | 测试对象 | 终态 | 说明 |
|---|---|---|---|---|---|
| api-contract | ✅ 通过 | api-demo-contract | demo-desktop | achieved | 达成目标 |
| order-create | ✅ 通过 | desktop-order-create | demo-desktop | achieved | 达成目标 |
| fast-input-intact | ✅ 通过 | desktop-order-debounce | demo-desktop | achieved | 达成目标 |

判定口径：只有 `achieved` 算通过；执行抛错、断言失败、 harness 中止都算失败。
