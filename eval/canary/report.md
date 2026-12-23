# Canary 报告

> 生成时间：2026-12-07T15:50:31.417Z
> 运行目录：`eval/canary/runs`
> harness fingerprint：f7088b604ebf（4 个场景版本）
> 结论：**全部检出**

| Canary | 注入的缺陷 | 结果 | 检出 | 对照 | 说明 |
|---|---|---|---|---|---|
| debounce-drops-keys | 快速输入时字符被静默丢弃 | ✅ 检出 | 1/1 | 1/1 | 坏构建被 signal 断言抓到（1/1） |
| accept-invalid-phone | 非法手机号也能下单 | ✅ 检出 | 1/1 | 1/1 | 坏构建被 http_check/element_text 断言抓到（1/1） |
| orders-read-blind | 写入成功但读取接口永远为空 | ✅ 检出 | 1/1 | 1/1 | 坏构建被 http_check 断言抓到（1/1） |
| duplicate-submit | 校验期内重复提交产生两条订单 | ✅ 检出 | 2/2 | 1/1 | 坏构建被 http_check 断言抓到（2/2） |

判定口径：坏构建上场景判 `fail` 才算检出；对照构建（健康构建 + 同一场景）必须通过，否则 canary 无效。
若缺陷信号已出现但断言未判失败，说明测试套件对该缺陷是盲的——这正是 canary 要暴露的问题。
