# rag-web 自主发现测试汇总

- 目标类型：Web 网站
- 入口：http://127.0.0.1:8501/?t=redacted
- 登录：登录成功，当前地址 http://127.0.0.1:8501/?t=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI4MmU1ODUwZTBkMWI0ZDBhIiwiaWF0IjoxNzk1NzY3MDA3LCJleHAiOjE3OTYzNzE4MDd9.-ZYLsEM1kMViiQY0V46DLqXJyf3zhj2V9f7WVU9HrvY
- 识别界面：1，生成任务：0，achieved：0
- 未覆盖界面：1

## 覆盖矩阵

| 界面 | 路径 | 任务 | 通过 | 能力类型 |
|---|---|---:|---:|---|
| 408 备考 Agent | 入口 | 0 | 0 | — |

## 未纳入的入口

- stSidebarNavLink：无法进入上级页面：无法回到入口页，跳过该分支
- stBaseButton-header：上级路径不可达，跳过其后代入口
- Main menu：上级路径不可达，跳过其后代入口
- Link to heading：上级路径不可达，跳过其后代入口

## 任务明细

| # | 界面 | 类型 | 结果 | judge | 工具 | 错误 | 耗时(s) | 任务 |
|---:|---|---|---|---|---:|---:|---:|---|

