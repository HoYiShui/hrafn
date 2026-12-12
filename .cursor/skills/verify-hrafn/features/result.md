# result

按原请求身份读取处理结果。General 返回 `pending`、`failed`、`no_reply` 或 `reply`。`reply` 包含正文和投递状态。HTTP 中 `available` 表示回复可查询。Telegram 中 `sent` 表示 core 已记录发送成功。

## 调用

```sh
pnpm --silent hrafn result --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]
```

默认范围是 `general`。查询 Telegram 时使用原发送者的 `--telegram-user`，并以 `--request-id=<chat-id>:<update-id>` 传入请求 ID。Session 中可查已提交的结构化命令回复。普通 Session 文本用 `receipt` 确认收件。agent 纳入该文本后，`result` 可查 `pending`、`reply`、`failed` 或 `no_reply`。[Session 自由对话](session-conversation.md)

## 验证

- 运行 `verify`。独立 core 返回 General 的 `pending`，重启前后保持同一 `event_ref`。错误令牌退出 8，缺失请求和未纳入 Run 的普通 Session 文本查询退出 9，core 停止时退出 11。
- General 回放用真实 CLI 读取 HTTP `available`、Telegram `sent` 和 `failed`。`no_reply` 由同一个已合并 HTTP 结果接口回放确认，且没有投递。原有 `result-session` 回放通过 CLI 查回被前序文本阻止的结构化确认回复。
- 运行 `verify session-conversation`，用 CLI 查同一普通文本的 `pending` 和 `reply`。另一条普通文本返回 `failed` 和 `finish_text` 指引，同源执行后查得 `no_reply`。用原 ID 重投 `finish_text`，核对原结果和完整的保留证据引用。
- 结果正文可能包含私有数据。验证脚本仅保留合成场景的通过行。
