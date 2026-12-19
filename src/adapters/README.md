# src/adapters

core 提供[本机 HTTP 入口](http/README.md) 和 [Telegram 轮询](telegram/README.md)。Core 的 Model Invoker 使用 [Anthropic Messages](llm/README.md)。适配器转换和校验协议数据，由应用层提交业务变更。交易所读取和发送分别受授权约束。
