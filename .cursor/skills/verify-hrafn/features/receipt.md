# receipt

按请求 ID 查询持久回执。

## Sub-features

- 查询已接收的输入或确认请求缺失。
- 在 core 重启后查回同一条记录。

## How to get to it (user POV)

运行 `pnpm --silent hrafn receipt --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]`。默认范围是 `general`。Session 查询使用原范围。查询 Telegram 时，传入原发送者的 `--telegram-user`，并以 `--request-id=<chat-id>:<update-id>` 传入请求 ID。查询 `health-pin` 的修改回执使用原请求 ID 和默认范围。

## Driving it with verify

前置条件为 `verify` 已通过启动诊断。

- **查回。** 运行 `verify`。发送前查询退出 9，返回 `NOT_FOUND`。发送后 General 的完整回执与 `send` 返回值相同。
- **恢复。** 同一次运行中，关闭 core 后查询退出 11，返回 `API_UNAVAILABLE`。使用同一隔离库重启 core，General 和 Session 的查询均退出 0，分别返回原持久回执。Session 文本的待处理提示只随发送回包返回。
- **Telegram Topic。** 本机回放用实际 CLI 按原发送者、请求 ID 和含 Unicode 及空格的 Session ID 查回。配套 API 断言错误用户或范围得到 404。

## Gotchas

查询的 scope 必须与原请求一致。运行证据只记录回执相等的断言结果。
