# Outbox 投递与健康置顶

只有持有数据库实例锁的 core 执行投递。空闲时只读检查可领取的 Outbox 项。领取、远端调用和回执落库各自独立。SQLite 写锁竞争触发有界退避，core 只重试数据库操作。回执以领取代次校验。core 退出后，下次独占启动将遗留 `sending` 转为 `response_lost`。

遇到明确的限流拒绝时，core 按 Telegram 的等待时间安排重试，最多尝试三次。连接关闭、超时或无法验证响应时，未知 send 保留 `response_lost`。Telegram Bot API 缺少按客户端请求 ID 查询 send 的接口，core 保留原回执供核对。

健康选择按 revision 递增。core 启用后发送一条说明消息，保存远端消息 ID 后才安排置顶。开关或换目标会取消过时的未发送操作。迟到的旧 send 或 pin 成功只更新原回执，并安排定向 unpin。未决操作保留旧目标和版本。健康查询分别显示期望状态、已知渠道回执和未决项。

同一 chat 中有旧健康消息等待撤顶时，新 pin 等旧撤顶完成，或等到撤顶无法继续核实。core 随后通过 `getChat` 检查置顶，发现其他置顶便保留它并记录 `pin_conflict`。Telegram Bot API 的 `getChat` 只提供一个置顶，也没有原子比较并置顶接口。

旧 pin 或 unpin 的回包丢失时，core 用 `getChat` 核对持久 send 回执中的 chat 和消息 ID，并验证当前 bot 是可见置顶的作者。匹配时使用带该 `message_id` 的 `unpinChatMessage`。查询显示无置顶时，core 保存该观察结果。若查询显示另一条置顶，core 保留它并报告 `unpin_state_unverified`。健康 API 和 CLI 显示明确失败及原因，也保留仍无法核实的结果。
