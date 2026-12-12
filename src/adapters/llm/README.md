# src/adapters/llm

[Messages 客户端](messages.ts) 使用 `@anthropic-ai/sdk` 发送已持久化的非流式请求。它关闭 SDK 自动重试与日志，拒绝重定向，在关闭或超时时取消请求。断连或超时返回 `response_lost`，明确错误返回 `failed`。agent 沿用原请求和输入 checkpoint 恢复。上游可能已处理丢失回包的请求。

[回复解析](../../contracts/general.ts) 校验工具白名单、参数、调用 ID 和用量。完整模型响应保存在 `model_calls` 中。配置见[角色启动](../../bootstrap/README.md)。
