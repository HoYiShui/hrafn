# send

通过已鉴权的回环 API 接收 General 或 Session 输入。

## Sub-features

- 发送输入并取得持久回执。
- 使用原请求 ID 重投，或识别同 ID 改参冲突。

## How to get to it (user POV)

运行 `pnpm --silent hrafn send --request-id <id> [--scope <general|session:id>]`，通过标准输入提供正文。默认范围是 `general`。传入 `--scope "session:<id>"` 时，保留 Session ID 的空格和 Unicode 字符。客户端从环境读取 `API_PORT` 和 `API_AUTH_TOKEN`。

## Driving it with verify

前置条件为 `verify` 已通过启动诊断。

- **发送。** 运行 `verify`。错误令牌退出 8，查回仍退出 9。授权发送退出 0，输出 `accepted`、`seq=1`。
- **重投。** 同一次运行中，相同输入重投返回相同回执。同 ID 改正文退出 10，返回 `IDEMPOTENCY_CONFLICT`。`inspect` 确认 Inbox 和唤醒 Job 各一条。
- **Session 文本。** 用新请求 ID 发送，返回独立的 `event_ref` 和收件时的待处理提示。查询时使用原范围，错误范围退出 9。跨范围重用请求 ID 退出 10。`verify session-conversation` 在两个 Session 中使用原 ID 和原正文重投，核对原回执、模型调用与回复次数，另查同 ID 改正文退出 10。[Session 自由对话](session-conversation.md)

## Gotchas

重试沿用原请求 ID 和正文。回执确认 core 已持久接收，模型处理和渠道送达有各自的状态。
