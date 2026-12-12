# src/tool_runtime

core 的 [General 工具](general.ts) 仅提供 `get_health_status` 和 `record_general_input_processing`。前者返回健康摘要和数据接入状态。后者保存一条回复或有依据的静默决定。没有批准或交易发送入口。

[内部 HTTP 入口](../adapters/http/tools.ts) 先鉴权，再按原模型步骤和 Active Input 校验整批映射。登记调用后，core 在提交事务中复验代次、权限与参数，一起保存输入处理依据、必要的 Outbox 消息和工具结果。丢回包时沿用原 ToolCallRef。相同输入的重复完成调用使用原结果，异参冲突。agent 在整批调用结束后另行追加结果 checkpoint。
