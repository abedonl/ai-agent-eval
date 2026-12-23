# rag-web 功能扫描

- 类型：Web 网站
- 入口：http://127.0.0.1:8501/?t=redacted
- 登录：登录成功，当前地址 http://127.0.0.1:8501/?t=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI4MmU1ODUwZTBkMWI0ZDBhIiwiaWF0IjoxNzk1NzY3MDA3LCJleHAiOjE3OTYzNzE4MDd9.-ZYLsEM1kMViiQY0V46DLqXJyf3zhj2V9f7WVU9HrvY
- 界面：1，跳过：4
- 扫描耗时：4.8s

## 1. 408 备考 Agent
- 路径：入口
- 地址：http://127.0.0.1:8501/?t=redacted
- 字段：提问、追问，或「帮我规划复习」「我的画像」
- 按钮：退出登录、📅 我的规划执行、✏️ 重新制定规划、➕ 新建会话、● （未命名会话）、🗑、Deploy、Main menu、新会话、Send message
- 文本：Skip to main content 对话 💬 对话 备考工具 🗓️ 今日任务 👤 用户画像 📕 错题本 📝 模考 📚 题库 🏆 我的成绩 ⭐ 收藏 📊 周报 / 用量 💬 会话 账号 ✅ qadiscover · 数据绑定此账号 退出登录 🎯 当前规划 4 周 · 每天 4.0h · 考试 2026-12-19 薄弱：操作系统 📅 我的规划执行 ✏️ 重新制定规划 ➕ 新建会话 ● （未命名会话） 🗑 📊 学习总结 每周一生成上周总结、每月 1 号生成上月总结，点击日期查看 周总结 keyboard_arrow_right 📅 2026-11-16 那周 月总结 keyboard_arrow_right 📅 2026年10月 Deploy 🤖 408 备考 Agent 720 道真题（2009–2026）· 5299 个教材 chunk · 6182 

## 未纳入的入口

- stSidebarNavLink：无法进入上级页面：无法回到入口页，跳过该分支
- stBaseButton-header：上级路径不可达，跳过其后代入口
- Main menu：上级路径不可达，跳过其后代入口
- Link to heading：上级路径不可达，跳过其后代入口
