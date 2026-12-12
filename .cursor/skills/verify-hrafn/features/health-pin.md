# health-pin

修改 HealthSetting 的期望选择。

## Sub-features

- 关闭健康置顶并查回修改回执。
- 识别重投和 revision 冲突。
- 查询实际撤顶状态并在重启后核对。

## How to get to it (user POV)

命令为 `pnpm --silent hrafn health-pin --request-id <id> --revision <n> --enabled <true|false> [--chat-id=<id> [--topic-id <id>]]`。首次配置使用 revision 0 和 `--chat-id`。配置 Telegram Topic 时同时提供 `--topic-id`。只给 Topic ID 会退出 2。

## Driving it with verify

前置条件为[已有置顶场景](../../../../tests/scenarios/core-telegram.test.ts)使用回环上的 Telegram 替身。

- **关闭置顶。** 运行 `verify health-pin` 或 `verify`。回放从 revision 1 关闭置顶，CLI 退出 0，revision 变为 2。回包暂停时状态是 `unknown`。释放回包后，替身收到针对原消息的撤顶。
- **查回和重投。** 同一次回放中，`receipt` 查回同一修改的 `event_ref`。相同请求复用回执，陈旧 revision 和同 ID 改参均退出 10，错误码分别为 `REVISION_CONFLICT` 和 `IDEMPOTENCY_CONFLICT`。
- **Topic 参数。** 运行 `verify`。只给 `--topic-id` 退出 2。加合法的 `--chat-id` 后请求到达 core，在 Telegram 关闭的隔离实例上退出 9。
- **恢复。** 回放重启 core，revision 仍为 2，期望为关闭，实际状态为 `unpinned`。

## Gotchas

用回放中的临时回环地址和合成配置驱动置顶。替身调用证明本地投递逻辑和持久状态。
