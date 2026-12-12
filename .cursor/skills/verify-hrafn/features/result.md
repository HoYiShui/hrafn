# result

按原请求身份读取处理结果。General 返回 `pending`、`failed`、`no_reply` 或 `reply`。`reply` 包含正文和投递状态。HTTP 中 `available` 表示回复可查询。Telegram 中 `sent` 表示 core 已记录发送成功。

## 调用

```sh
pnpm --silent hrafn result --request-id <id> [--scope <general|session:id>] [--telegram-user <id>]
```

默认范围是 `general`。查询 Telegram 时使用原发送者的 `--telegram-user`，并以 `--request-id=<chat-id>:<update-id>` 传入请求 ID。Session 中可查已提交的结构化命令回复。普通 Session 文本的接收记录用 `receipt` 查找。

## 验证

- 运行 `verify`。独立 core 返回 General 的 `pending`，重启前后保持同一 `event_ref`。错误令牌退出 8，缺失请求和普通 Session 文本的结果查询退出 9，core 停止时退出 11。
- General 回放用真实 CLI 读取 HTTP `available`、Telegram `sent` 和 `failed`。`no_reply` 由同一个已合并 HTTP 结果接口回放确认，且没有投递。Session 回放通过 CLI 查回被前序文本阻止的结构化确认回复。
- 结果正文可能包含私有数据。验证脚本仅保留合成场景的通过行。
