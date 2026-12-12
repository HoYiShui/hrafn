# Outbox 投递与健康置顶

只有持有数据库实例锁的 core 执行投递。一次领取、远端调用、回执落库分开。回执以领取代次校验。core 退出后，下次独占启动将遗留 `sending` 转为 `response_lost`。

明确未发送的限流最多尝试三次。连接关闭、超时或无法确认成功的响应保留 `response_lost`，不进入自动重试队列。Telegram Bot API 缺少按客户端发送身份查询的通用接口，core 无法自动判定未知 send 的结果。健康查询和 Telegram 回执查询保留这些状态供核对。

健康选择按 revision 递增。core 启用后发送一条说明消息，保存远端消息 ID 后才安排置顶。开关或换目标会取消过时的未发送操作。迟到的旧 send 或 pin 成功只更新原回执，并安排定向 unpin。未决操作保留旧目标和版本。健康查询分别显示期望状态、已知渠道回执和未决项。

core 只对本功能成功发送的消息操作。置顶前读取 `getChat`，发现其他置顶便保留当前置顶并记录 `pin_conflict`。Bot API 的 `getChat` 只提供最近的置顶，没有原子比较并置顶接口。core 使用 `pinChatMessage` 添加自己的消息，清理时使用带 `message_id` 的 `unpinChatMessage`。
