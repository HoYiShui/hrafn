# send

通过已鉴权的回环 API 接收 General 输入。

## Sub-features

- 发送输入并取得持久回执。
- 使用原请求 ID 重投，或识别同 ID 改参冲突。

## How to get to it (user POV)

运行 `pnpm --silent hrafn send --request-id <id>`，通过标准输入提供正文。客户端从环境读取 `API_PORT` 和 `API_AUTH_TOKEN`。

## Driving it with verify

前置条件为 `verify` 已通过启动诊断。

- **发送。** 运行 `verify`。错误令牌退出 8，查回仍退出 9。授权发送退出 0，输出 `accepted`、`seq=1`。
- **重投。** 同一次运行中，相同输入重投返回相同回执。同 ID 改正文退出 10，返回 `IDEMPOTENCY_CONFLICT`。`inspect` 确认 Inbox 和唤醒 Job 各一条。

## Gotchas

重试沿用原请求 ID 和正文。回执确认 core 已持久接收，模型处理和渠道送达有各自的状态。
