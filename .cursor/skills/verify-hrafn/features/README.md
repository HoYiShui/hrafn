# Hrafn 调试 CLI 功能地图

在工作树根目录按[验证入口](../SKILL.md)启动。默认 `verify` 覆盖下表的命令和后续专项。

| 命令 | 用户能确认什么 |
| --- | --- |
| [inspect](inspect.md) | 查看已提交的诊断状态和脱敏执行计数 |
| [send](send.md) | 经回环 API 持久接收输入并处理同 ID 重投 |
| [receipt](receipt.md) | 查回同一条持久回执，包括 core 重启之后 |
| [health](health.md) | 核对 core 就绪、Telegram 状态和 Outbox 计数 |
| [health-pin](health-pin.md) | 在本机回放中验证 Topic 置顶、重投、撤顶、冲突和重启恢复 |
| [result](result.md) | 按原请求查找处理状态、回复和投递状态 |
| [facts](facts.md) | 读取或刷新 Session 行情和已授权的账户事实 |
| [account-read](account-read.md) | 查看、授予或撤销合成账户的只读事实授权 |
| [mark-at](mark-at.md) | 按截止时间离线重放 Backpack Mark |
| [session](session.md) | 核对 Watch、复议、证据和 Memory，并分页重组完整 Session 历史 |

[Session 自由对话](session-conversation.md)串起 `send`、`receipt`、`result` 和 `session`，覆盖普通文本的收件、回复与失败恢复。

[订单展示与选择](order-proposals.md)使用 `session --view` 核对展示，通过 `session --request-id` 批准指定项，并验证待办与拒绝结果在重启后仍可查回。

[模拟执行与独立核对](simulated-execution.md)使用 `inspect --execution` 查看执行计数，并比对模拟器的原始接收、订单、成交和数据库事实。

[Hyperliquid 离线核对](../../../../src/adapters/exchanges/hyperliquid/README.md)用 `verify hyperliquid` 检查回执与成交到达顺序、只读核对和账户隔离。

[交易轮次和回顾](episodes.md)核对三币成交、分批退出、原系统版本、全平后的回顾以及重启时的输入回执。
