# src/tool_runtime

Telegram General 使用全局范围，可以直接问“服务和投递正常吗？”。core 的 [General 工具](general.ts) 中，`get_health_status` 返回健康摘要和数据接入状态，`record_general_input_processing` 保存一条回复或有依据的静默决定。General 没有批准或交易发送入口。

Telegram 普通 Topic 通过 `get_session_options` 查询绑定和草案等信息，通过 `present_session_proposal` 展示系统、绑定、复议、观察或事实归因的确认卡。用户用自然语言修改参数，在原 Topic 用按钮决定。下述 `register_watch`、`cancel_watch`、`record_order_confirmation` 模型工具要求 HTTP 输入。Telegram 的观察和订单决定分别由[表单](telegram-forms.ts)和[原展示按钮](session.ts)处理。

`build_session_context` 查询本 Session。`record_evidence` 保存当前输入中的未核实陈述，返回 `record_ref` 和 `revision`。`record_memory.sources` 引用尚未被替代的可读 ContextRecord。`register_watch` 申请普通观察，可选的 `basis` 只接受本 Session 未被替代的证据或更正记录。`cancel_watch` 取消普通观察。`record_input_processing` 保存完成依据或阻塞澄清。`record_clarification_resolution` 支持无需变更的澄清和放弃请求。[Session 工具](../contracts/conversation.ts) · [恢复与执行边界](../../docs/SESSION_CONVERSATION.md#工具与执行边界)

Session 用 `get_proposal_view` 读取封存的展示。`create_proposal`、`replace_proposal_items` 和 `record_order_confirmation` 用于当前用户输入，并作为批次末位工具结束该输入。core 将选中项的批准、待办、输入处理与回执一并提交。订单发送不在工具注册表中。[提案与独立批准](../../docs/ORDER_PROPOSALS.md)

[内部 HTTP 入口](../adapters/http/tools.ts) 先鉴权，再按原模型步骤和 Active Input 校验整批映射。登记调用后，core 在提交事务中复验代次、权限与参数，一起保存输入处理依据、必要的 Outbox 消息和工具结果。相同输入的重复完成调用使用原结果，异参冲突。

Session 的 `record_input_processing` 应排在其他工具之后。同批有先前调用失败，或后面仍有其他工具时，core 保存拒绝回执，保持输入待处理。agent 仍按原顺序收齐各调用结果，下一轮可重试失败操作或说明未完成的部分。相同参数的重复完成调用仍可复用成功回执。

工具请求限时 4 秒。agent 在租约无法覆盖下一次请求及 1 秒数据库等待时，先续租并重新核对当前批次。丢回包或重启后，core 根据原 ToolCallRef、参数、业务键和当前授权查回成功结果。agent 跳过已完成的调用，只用原身份接续尚未完成的调用。整批结束后，agent 在独立事务中复验领取并追加一次结果 checkpoint。

General 工具请求返回 400 或 403 时，agent 在事务内重读整批持久状态。整批已完成时照常收尾，仍有未完成调用时结束失败的 Run。已经提交的输入处理依据、工具成功结果和 Outbox 消息保持不变。
