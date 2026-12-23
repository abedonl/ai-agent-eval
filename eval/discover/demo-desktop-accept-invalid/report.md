# demo-desktop-accept-invalid 自主发现测试汇总

- 目标类型：桌面程序
- 入口：desktop:Demo Order
- 登录：桌面应用，无需登录
- 识别界面：1，生成任务：4，achieved：0
- 未覆盖界面：0

## 覆盖矩阵

| 界面 | 路径 | 任务 | 通过 | 能力类型 |
|---|---|---:|---:|---|
| Demo Order | 入口 | 4 | 0 | happy_path/validation/navigation |

## 任务明细

| # | 界面 | 类型 | 结果 | judge | 工具 | 错误 | 耗时(s) | 任务 |
|---:|---|---|---|---|---:|---:|---:|---|
| 1 | Demo Order | happy_path | abandoned | fail | 41 | 0 | 169.0 | 在 Demo Order 界面的 Phone input 中填入 13800138000，在 Order number 中填入 A1001，然后点击 Submit order，期望… |
| 2 | Demo Order | validation | abandoned | fail | 41 | 0 | 191.1 | 在 Demo Order 界面让 Phone input 留空，仅在 Order number 中填入 B2002，然后点击 Submit order，期望界面给出必填或格式校验提… |
| 3 | Demo Order | validation | abandoned | fail | 41 | 0 | 118.1 | 在 Demo Order 界面的 Phone input 中填入非法内容 abc，在 Order number 中填入 C3003，然后点击 Submit order，期望出现电话… |
| 4 | Demo Order | navigation | abandoned | fail | 37 | 0 | 211.1 | 在 Demo Order 界面依次点击 最小化 与 最大化 按钮，期望窗口状态相应变化且窗口内容 Demo Order 仍可正常显示 判定要点：窗口最小化后可从任务栏恢复，最大化后… |

