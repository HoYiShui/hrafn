# Outbox 投递与健康置顶

只有持有数据库实例锁的 core 执行投递。空闲时只读检查可领取的 Outbox 项。领取、远端调用和回执落库各自独立。SQLite 写锁竞争触发有界退避，core 只重试数据库操作。回执以领取代次校验。core 退出后，下次独占启动将遗留 `sending` 转为 `response_lost`。

遇到明确的限流拒绝时，core 按 Telegram 的等待时间安排重试，最多尝试三次。连接关闭、超时或无法验证响应时，未知 send 保留 `response_lost`。Telegram Bot API 缺少按客户端请求 ID 查询 send 的接口，core 保留原回执供核对。

Session 的 Telegram 用户回执在首次发送及每次重试前核对原 Inbox 的机器人、用户及目标，以及当前 Session 路由。聊天也必须在当前白名单中。身份、路由或绑定状态失效时取消投递，原 Inbox 和 Outbox 正文保留。解绑完成等没有发起人的系统通知按自身目标投递。[撤权后重启](../../docs/SESSION_BINDINGS.md#撤权后重启)

健康选择按 revision 递增。core 启用后发送一条说明消息，保存远端消息 ID 后才安排置顶。停用或换目标会取消过时且尚未发送的操作。旧 pin 确认成功后，core 为原消息安排定向 unpin。健康 API 和 CLI 显示期望状态、已知渠道回执、未决项和失败原因。

pin 回包丢失后，原 Outbox 项保留旧目标和 `response_lost`。core 在运行中和重启后通过 `getChat` 核对。首次等待 1 秒，后续空查或查到无关置顶时以 1 秒起步指数退避至 60 秒。Telegram 限流等待时间最多取 24 小时。核对期间，实际状态为 `unknown`，普通投递和新 pin 可继续调度。旧版在 pin 未决时保存的空观察回执仍保留，core 继续核对原 pin。

只有查到相同 chat、相同消息 ID，且验证作者为当前 bot，core 才确认未决 pin 并允许对过时消息发送带该 ID 的 `unpinChatMessage`。撤顶前再核对所有权。已确认 pin 后丢失 unpin 回包时，空查询可确认 `unpinned`。查到无关置顶时，core 保留它并显示 `unpin_state_unverified`。

同一 chat 中有已确认的旧 pin 等待撤顶时，新 pin 等旧撤顶完成或达到重试上限。尝试新 pin 前，core 通过 `getChat` 检查可见置顶。同一 chat 的旧健康置顶若同时匹配当前 bot 作者和 Outbox 的待清理消息，新 pin 延后检查，普通消息继续投递。其他置顶保留原样，新 pin 记录 `pin_conflict`。重启时，core 对可能被旧未决 pin 阻塞的当前旧版死信重新检查一次。Telegram Bot API 的 `getChat` 只提供一个置顶，且缺少原子比较并置顶接口。
