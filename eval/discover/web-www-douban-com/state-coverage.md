# web-www-douban-com 状态 / 路径覆盖

- 生成时间：2026-12-21T16:15:28.694Z
- 状态：0/12 通过（0%）
- 转移：0/11 通过（0%）
- 路径：0/11 通过（0%）

## 状态变体

- 没有发现同路由不同控件的状态变体

## 转移

| 来源 | 动作 | 目标 | 类型 | 关键 | 覆盖 | 说明 |
|---|---|---|---|---|---|---|
| 豆瓣 | 豆瓣同城 | 豆瓣同城 | navigation | 否 | uncovered |  |
| 豆瓣 | 豆瓣小组 | 豆瓣小组 | navigation | 否 | uncovered |  |
| 豆瓣同城 | 下载豆瓣客户端 | 下载豆瓣客户端 | navigation | 否 | uncovered |  |
| 豆瓣同城 | iPhone | iPhone | navigation | 否 | uncovered |  |
| 豆瓣同城 | Android | Android | navigation | 否 | uncovered |  |
| 豆瓣同城 | 播客 | 播客 | navigation | 否 | uncovered |  |
| 豆瓣同城 | 游戏 | 游戏 | navigation | 否 | uncovered |  |
| 豆瓣同城 | 舞台剧 | 舞台剧 | navigation | 否 | uncovered |  |
| 豆瓣同城 | 北京 | 北京 | navigation | 否 | uncovered |  |
| 豆瓣同城 | 上海 | 上海 | navigation | 否 | uncovered |  |
| 豆瓣同城 | 广州 | 广州 | navigation | 否 | uncovered |  |

## 缺口

- [medium] 豆瓣 → 豆瓣同城 的「豆瓣同城」尚未由通过的任务覆盖
- [medium] 豆瓣 → 豆瓣小组 的「豆瓣小组」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 下载豆瓣客户端 的「下载豆瓣客户端」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → iPhone 的「iPhone」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → Android 的「Android」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 播客 的「播客」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 游戏 的「游戏」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 舞台剧 的「舞台剧」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 北京 的「北京」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 上海 的「上海」尚未由通过的任务覆盖
- [medium] 豆瓣同城 → 广州 的「广州」尚未由通过的任务覆盖

## 建议任务

1. [state_transition] 在「豆瓣」点击「豆瓣同城」进入「豆瓣同城」，确认目标状态可见。（判定：目标界面「豆瓣同城」应可见）
2. [state_transition] 在「豆瓣」点击「豆瓣小组」进入「豆瓣小组」，确认目标状态可见。（判定：目标界面「豆瓣小组」应可见）
3. [state_transition] 在「豆瓣同城」点击「下载豆瓣客户端」进入「下载豆瓣客户端」，确认目标状态可见。（判定：目标界面「下载豆瓣客户端」应可见）
4. [state_transition] 在「豆瓣同城」点击「iPhone」进入「iPhone」，确认目标状态可见。（判定：目标界面「iPhone」应可见）
5. [state_transition] 在「豆瓣同城」点击「Android」进入「Android」，确认目标状态可见。（判定：目标界面「Android」应可见）
6. [state_transition] 在「豆瓣同城」点击「播客」进入「播客」，确认目标状态可见。（判定：目标界面「播客」应可见）
7. [state_transition] 在「豆瓣同城」点击「游戏」进入「游戏」，确认目标状态可见。（判定：目标界面「游戏」应可见）
8. [state_transition] 在「豆瓣同城」点击「舞台剧」进入「舞台剧」，确认目标状态可见。（判定：目标界面「舞台剧」应可见）

