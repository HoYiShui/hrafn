# Telegram long poll

core 使用 `getUpdates` 接收 `message` 和 `callback_query`。chat 和实际发送者都必须在白名单内。未经授权的输入直接丢弃。它们不读健康、不写 Inbox，也无渠道回复。

General 使用唯一 General scope。论坛内没有 `is_topic_message: true` 的普通回复仍属于 General，即使 Telegram 附带大于 1 的 `message_thread_id`。带有话题标记且 ID 大于 1 的输入只按 chat 和 Topic ID 匹配一个活跃 Session 的 `trading_sessions.route_json`。路由值使用以下 JSON 形状。命令回复携带原 `chat_id`，Topic 回复另带原 `message_thread_id`。

```json
{"channel":"telegram","chat_id":"-111","topic":{"kind":"topic","topic_id":"25"}}
```

| 明确请求 | 行为 |
| --- | --- |
| `/hrafn_receipt` | 在 General 或已映射的 Topic 排队一条接收回复。回复包含 `<chat_id>:<update_id>`，用它和原 Telegram user ID 查回相同 scope 的回执。 |
| `/health` | 在 General 排队一条确定性健康摘要。 |

命令与回复入队同事务提交。core 持久接收后才在下一次轮询传入更大的 offset。遇到 `SQLITE_BUSY` 时，core 退避并重试写入，后续更新等待当前输入提交。重启后，已确认更新由 Telegram 保留消费位置，重投更新由 bot ID 和 update ID 去重。

Telegram 可能给普通 Topic 消息附上指向话题根的 `reply_to_message`。这类消息仍走普通文本或命令入口。Session 用户也可以直接回复已送达的固定提醒。core 在写入 Inbox 前核对原发送机器人、聊天、Topic、Session 和 `sent` 的提醒记录。模型使用 Outbox 保存的提醒正文。跨聊天或 Topic 的引用、其他机器人发出的消息以及发送结果未知的提醒均被丢弃。Telegram 附带的 `quote` 和父消息正文不进入模型上下文。

用原 Telegram user ID 和 `<chat_id>:<update_id>` 查询原 Session 的回执及结果。未被 Run 认领时，回执可查，结果返回 404。认领后可查 `pending`、`reply`、`failed` 或 `no_reply`。收件提示最早在接收两秒后发送，届时输入须仍未认领且话题没有活跃 Run。模型处理失败时，core 按持久状态提示原发送者可用的恢复操作。已保存的正式回复沿原 Outbox 记录投递。明确限流时按退避策略重试，并重新核对发送者授权和会话路由。送达未知时，自动投递停在 `response_lost`，重启后保留该状态。

通过 [启动配置](../../bootstrap/README.md) 设置凭据和明确目标。真实群权限、机器人隐私模式、论坛 Topic 和管理员置顶行为由真实群联调核验。
