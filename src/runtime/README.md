# Runtime

## 消息持久接收

`record_inbound_event(db, grant, event)` 接受可信调用方传入的 `IngressAuthorization`。调用方先认证来源并解析 principal 和 ConversationScope，再单独传入原始 `payload_json`、事件类型和 `source_event_id`。用户消息和回调需要用户 principal，其余输入需要服务 principal。HTTP 和 Telegram 入口在计划 05 接入。

数据库 Worker 在一个 `BEGIN IMMEDIATE` 内按 `(source, source_event_id)` 去重，为新事件分配 scope 内的 `seq`，保存 pending Inbox，并按 `(scope_id, research)` 创建或复用活跃的 `session_driver`。普通输入与内部研究代码生成各自最多一个活跃 Run。两者仍共用原会话、访问控制和模型选择。只有 `study_analyses` 绑定的事件进入研究队列，用户消息正文不能选择队列。Inbox 初始 Run 关联为空。旧 Job 结束后，新事件以自身的 `event_ref` 生成新 Job 的去重键。Worker 提交后才返回 `accepted`、`event_ref` 和 `seq`。

同一来源事件的重投需要匹配原 scope、principal、事件类型和 JSON 内容。JSON 对象键顺序和空白无关，数组保留顺序，数字按原始 token 比较。畸形文本和任意层重复键返回 `invalid_payload`，含解码后相同的转义键。有效但异参的重投返回 `conflict`。

回执丢失时，用 `get_inbound_receipt(db, grant, source_event_id)` 按原来源事件身份查回。查询匹配已授权的来源、scope 和 principal。

## Run 认领与恢复

[run_lifecycle.ts](run_lifecycle.ts) 提供持久扫描、认领、续租和收尾。`claim_scope_work` 接管过期 Run 时保留 `run_ref` 并递增领取代次。`finalize_run_if_idle` 在同一写事务中复验领取、工具结果和 checkpoint，重查 Inbox，再决定继续或同时结束 Run 与 Job。

[模型步骤](../agent/loop.ts) 通过数据库 Worker 保存输入绑定并恢复原调用。General 和 [Session](../../docs/SESSION_CONVERSATION.md) 均通过 Core 调用 [Messages 客户端](../adapters/llm/README.md) 和 core 的 [ToolRuntime](../tool_runtime/README.md)。各自的验收范围见[后端实施计划](../../docs/BACKEND_PLAN.md)。调用顺序与双进程重放命令见[恢复验收](../../tests/recovery/README.md)。
