# 本机 HTTP API

服务限定 `127.0.0.1`。`API_AUTH_TOKEN` 启用 API，并授权本实例的单人操作员。每个请求使用 `Authorization: Bearer <token>`。鉴权先于读体、查询 SQLite 和执行命令。服务拒绝重复的鉴权头。HTTP 收到的凭据不会写入 SQLite。

| 请求 | 数据与结果 |
| --- | --- |
| `POST /v1/messages?scope=general` | `Idempotency-Key` 请求头和 JSON `{"text":"…"}`。持久接收后返回 `201` 和 `event_ref`、`scope_ref`、`seq`。 |
| `GET /v1/receipts/<id>?scope=general` | 返回同一请求身份的接收回执。Telegram 回执使用 `<chat_id>:<update_id>` 和 `telegram_user_id` 查询参数。发送确定性回复的回执也返回最新 `delivery` 状态。 |
| `GET /v1/health` | 返回 Telegram 轮询状态、Outbox 计数，以及健康置顶的选择、实际回执与未决操作。 |
| `POST /v1/health/pin` | `Idempotency-Key` 和 JSON `{"expected_revision":1,"enabled":false}`。可附 `target` 指定允许的 Telegram 目标。尚无设置时使用 revision `0` 并提供目标。输入、选择 CAS、Outbox 和命令回执同事务提交。 |

`scope` 缺省为 `general`。使用 `session:<session_id>` 指定已有 TradingSession。用 UTF-8 URL 编码传入完整 ID，包括中文和其他 Unicode 字符。服务按原值精确匹配。请求 ID 必须由客户端生成。断开或超时后使用原 ID 和 scope 查回。重投需要保持原参数，异参返回 `409`。健康设置版本不符返回 `409 REVISION_CONFLICT`。`404` 同时用于找不到记录和 Telegram chat、user 或 scope 与记录不符。

`node:http` 将请求头限制为 8 KiB 并设置 2 秒头部期限。应用从解析完成的请求头起计 3 秒，JSON 请求体上限为 32 KiB。断开和截止会取消读体及尚未提交的数据库调用。提交后连接断开仍可查询回执。

[CLI](../../cli/README.md) 使用同一 API。`GET /v1/results/<id>` 按原回执身份查回 General 输入的 `event_ref` 和 `state`。状态为 `pending`、`failed`、`no_reply` 或 `reply`。`reply` 包含正文和投递状态。HTTP 的 `available` 表示可以读取。Telegram 使用与接收回执相同的聊天、更新和用户标识。

`POST /v1/general/access` 和 `POST /v1/tools` 仅在独立的回环端口上接受 `TOOL_RUNTIME_TOKEN`。外部 API 令牌不能调用[内部工具](../../tool_runtime/README.md)。前者只接受 `scope`、`run_ref` 和 `claim_generation`。core 查出当前输入，按实时渠道权限返回 `input_ref`、`allowed` 和本次启动的随机 `core_instance`。该 UUID 只标识授权来源。回包不含渠道白名单或凭据。缺失或无法核实实例时，agent 暂停派发并重新申请授权。授权后，`receipts` 包含尚未收尾批次中已成功的原工具回执。无权时该数组为空。后者按模型已保存的调用映射登记和提交工具。
