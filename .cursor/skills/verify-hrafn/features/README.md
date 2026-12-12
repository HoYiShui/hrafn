# Hrafn 调试 CLI 功能地图

在工作树根目录按[验证入口](../SKILL.md)启动。默认运行覆盖表中的五条路径。

| 命令 | 用户能确认什么 |
| --- | --- |
| [inspect](inspect.md) | 只读检查 SQLite 中已提交的诊断状态 |
| [send](send.md) | 经回环 API 持久接收输入并处理同 ID 重投 |
| [receipt](receipt.md) | 查回同一条持久回执，包括 core 重启之后 |
| [health](health.md) | 核对 core 就绪、Telegram 状态和 Outbox 计数 |
| [health-pin](health-pin.md) | 在本机回放中验证健康置顶修改、冲突和恢复 |
