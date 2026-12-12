# health-pin

修改 HealthSetting 的期望选择。

## Sub-features

- 关闭健康置顶并查回修改回执。
- 识别重投和 revision 冲突。
- 查询实际撤顶状态并在重启后核对。

## How to get to it (user POV)

命令为 `pnpm --silent hrafn health-pin --request-id <id> --revision <n> --enabled <true|false>`。首次配置使用 revision 0 并指定 `--chat-id`。

## Driving it with verify

前置条件为[已有置顶场景](../../../../tests/scenarios/core-telegram.test.ts)使用回环上的 Telegram 替身。

- **关闭置顶。** 运行 `verify health-pin` 或 `verify`。回放从 revision 1 关闭置顶，CLI 退出 0，revision 变为 2。回包暂停时状态是 `unknown`。释放回包后，替身收到针对原消息的撤顶。
- **查回和重投。** 同一次回放中，`receipt` 查回同一修改。相同请求复用回执，陈旧 revision 和同 ID 改参均退出 10，错误码分别为 `REVISION_CONFLICT` 和 `IDEMPOTENCY_CONFLICT`。
- **恢复。** 回放重启 core，revision 仍为 2，期望为关闭，实际状态为 `unpinned`。

## Gotchas

用回放中的临时回环地址和合成配置驱动置顶。替身调用证明本地投递逻辑和持久状态。
