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

命令与回复入队同事务提交。core 持久接收后才在下一次轮询传入更大的 offset。遇到 `SQLITE_BUSY` 时，core 退避并重试写入，后续更新等待当前输入提交。重启后，已确认更新由 Telegram 保留消费位置，重投更新由 bot ID 和 update ID 去重。普通文字和已授权回调进入 Inbox。agent 处理 General 输入，core 将回复排入原聊天的 Outbox。Session 的模型处理尚未接入。

通过 [启动配置](../../bootstrap/README.md) 设置凭据和明确目标。真实群权限、机器人隐私模式、论坛 Topic 和管理员置顶行为由真实群联调核验。
