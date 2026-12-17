# src/adapters/llm

[Messages 客户端](messages.ts) 使用 `@anthropic-ai/sdk` 发送已持久化的非流式 `POST /v1/messages` 请求。General、Session 和 Watch 的新请求仅在显式配置 `ANTHROPIC_MAX_TOKENS` 时写入 `max_tokens`，恢复时沿用已保存的字段和值。客户端关闭 SDK 自动重试与日志，拒绝重定向，在关闭或超时时取消请求。

SDK 完成异步准备后，当前请求的 `fetch` 回调同步核对授权实例。检查未通过时返回 `not_dispatched`，由 [agent](../../agent/README.md) 重新获取授权。使用[凭据引用](../../bootstrap/README.md#agent-模型凭据引用)时，回调还会核对完整请求地址，重新读取绑定到该服务的 Messages 凭据，再将密钥加到 `x-api-key`。撤销或读取失败返回 `unavailable`。服务回包若包含本次使用的密钥，按模型回复失败处理。

交给原生 `fetch` 后断连或超时返回 `response_lost`，明确错误返回 `failed`。agent 沿用原请求和输入 checkpoint 恢复。上游可能已处理丢失回包的请求。

[回复解析](../../contracts/general.ts) 校验工具白名单、参数、调用 ID 和用量。`tool_use` 可省略 `caller`，或按 SDK 0.78.0 提供 `{"type":"direct"}`。General 拒绝服务端工具和未知调用来源。`stop_reason=max_tokens` 表示截断，整批不执行，当前步骤直接失败。

`model_calls` 保存通过验证的原始回复和后续请求。签名 `thinking` 和 `redacted_thinking` 只在同一 Active Input 的工具接续中按原顺序回填到 assistant 消息。后续输入的对话历史、CLI 和 Outbox 只取用户可见正文。请按敏感数据保护数据库。配置见[角色启动](../../bootstrap/README.md)。
