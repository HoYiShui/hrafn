# receipt

按请求 ID 查询持久回执。

## Sub-features

- 查询已接收的输入或确认请求缺失。
- 在 core 重启后查回同一条记录。

## How to get to it (user POV)

运行 `pnpm --silent hrafn receipt --request-id <id>`。命令默认查询 General。

## Driving it with verify

前置条件为 `verify` 已通过启动诊断。

- **查回。** 运行 `verify`。发送前查询退出 9，返回 `NOT_FOUND`。发送后完整回执与 `send` 返回值相同。
- **恢复。** 同一次运行中，关闭 core 后查询退出 11，返回 `API_UNAVAILABLE`。使用同一隔离库重启 core，查询退出 0，完整回执仍相同。

## Gotchas

查询的 scope 必须与原请求一致。运行证据只记录回执相等的断言结果。
