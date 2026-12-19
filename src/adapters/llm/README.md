# Anthropic Messages

[Core Model Invoker](../../bootstrap/model-invoker.ts) 校验已保存的请求与 Run 绑定，从 [Provider Registry](../../config/providers.ts) 读取当前密钥。[Adapter](messages.ts) 向 Provider 基址下的 `/v1/messages` 发出一次请求。直连和本机 Magpie 共用实现，模型 ID 原样传递。禁止跟随重定向。调用沿用绑定的超时和输出上限。

成功回复通过协议和密钥回显检查后才返回 Worker。旧版回环 Magpie 使用的 `model` 是公开客户端标识，建议为新配置使用独立的长随机值。下游错误只返回分类，不转发原文。用户可以修正凭据后重试或选择其他模型。进程中断恢复仍由 [agent](../../agent/README.md) 和原 Checkpoint 处理。
