# health-pin

修改 HealthSetting 的期望选择。

## Sub-features

- 检查未启用 Telegram 时返回的错误。
- 在指定的 Telegram Topic 开启健康置顶。
- 关闭健康置顶并查回修改回执。
- 识别重投和 revision 冲突。
- 查询实际撤顶状态并在重启后核对。

## How to get to it (user POV)

命令为 `pnpm --silent hrafn health-pin --request-id <id> --revision <n> --enabled <true|false> [--chat-id=<id> [--topic-id <id>]]`。首次配置使用 revision 0 和 `--chat-id`。配置 Telegram Topic 时同时提供 `--topic-id`。只给 Topic ID 会退出 2。

## Driving it with verify

运行 `verify health-pin` 或 `verify`。[已有置顶回放](../../../../tests/scenarios/core-telegram.test.ts)和[Topic 置顶回放](../health-pin-topic.test.mjs)都使用回环上的 Telegram 替身。

- **Telegram 未启用。** 在独立 core 上向合成 chat 提交 revision 0 的开启请求。CLI 退出 9，错误码为 `NOT_FOUND`。`health` 仍报告没有置顶设置且 Outbox 为空。
- **开启 Topic 置顶。** 首次提交 revision 0，同时提供 `--chat-id` 和 `--topic-id`。CLI 退出 0，回执返回 revision 2。替身收到一条带有指定 `chat_id` 和 `message_thread_id` 的消息，并对该消息置顶。
- **拒绝缺少 chat 的 Topic 参数。** 使用当前的非零 revision，只提供 `--topic-id`。CLI 退出 2，错误码为 `INVALID_ARGUMENTS`。
- **查回和重投。** `receipt` 查回同一修改的 `event_ref`。重投开启和关闭请求均复用回执，替身各收到一次置顶和撤顶。在已有回放中，陈旧 revision 和同 ID 改参均退出 10，错误码分别为 `REVISION_CONFLICT` 和 `IDEMPOTENCY_CONFLICT`。
- **撤顶和恢复。** Topic 回放关闭置顶后，替身收到针对原消息的撤顶。重启 core 后，revision 为 3，期望为关闭，实际状态为 `unpinned`。已有回放从 revision 1 关闭置顶，回包暂停时状态为 `unknown`，释放回包后撤顶，重启后保持 revision 2 和 `unpinned`。

## Gotchas

用回放中的临时回环地址和合成配置驱动置顶。替身调用证明本地投递逻辑和持久状态。
