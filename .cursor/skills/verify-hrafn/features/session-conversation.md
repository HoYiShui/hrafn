# Session 自由对话

用 `send` 发普通文本，用 `receipt` 确认收件，用 `result` 查处理结果。三个命令都传 `--scope "session:<session_ref>"` 和同一个 `--request-id <id>`。`session_ref` 来自 `session new`。重投沿用原 ID、范围和正文。新问题使用新 ID。[CLI 示例](../../../../docs/SESSION_CONVERSATION.md#在本机发送一条合成消息)

## 收件、回复和恢复

- `receipt` 查得到而 `result` 退出 9，可能是 agent 尚未将普通文本纳入 Run。确认 core 的 API 可用，并检查共享同一 SQLite 库、工具端口和工具令牌的 core 与 agent。agent 还需要可用的模型。仅启动 core 时仍能收件、发固定提醒和保存结构化 `/discuss`。[角色配置](../../../../src/bootstrap/README.md#进程边界)
- `pending` 表示输入已纳入 Run。稍后使用原请求身份重查。`reply` 的 `text` 可能是澄清问题。HTTP 的 `delivery.status=available` 表示 CLI 可读，Telegram 的 `sent` 表示 core 已记录送达。`response_lost` 表示送达未知。
- `failed` 时按 `notice` 核对已保存的记录。提示可结束时，用新请求 ID 向 `session <session_ref> --request-id <新ID>` 的标准输入提交 `{"kind":"finish_text","input_ref":"<event_ref>"}`。在 Telegram 中由原发送者在原 Topic 使用 `/finish <event_ref>`。`event_ref` 来自原收件回执。只有原发送者能在原渠道、原 Session 结束这条失败讨论。core 会核对已留存的效果，包括这条消息关闭的澄清。若仍有未决调用、无法核对的记录或澄清关闭依据，确认会继续受阻。成功返回 `finished` 和 `retained_refs`，后者只列本条消息新增的效果。原请求的 `result` 返回 `no_reply`。提示可放弃且没有已保存效果时，可用 `withdraw_text` 或 `/withdraw`。[恢复手册](../../../../docs/SESSION_CONVERSATION.md#处理被拒绝的确认)

## Topic 和确认

- 在已授权的 Telegram Topic 继续讨论。直接引用只接受本机器人在同一聊天、Topic 和 Session 已成功发送的固定提醒。core 依消息编号读取原提醒及依据。模型回复回到原 Topic。普通追问或回答澄清时，在原 Topic 发新消息。[Telegram 对话](../../../../docs/SESSION_CONVERSATION.md#在-telegram-继续讨论)
- 前序文本待处理或标记为 `needs_clarification` 时，同 Session 确认返回 `pending_text`。原发送者另发消息明确澄清无需修改或放弃原请求，等待 core 关闭阻塞澄清。关闭澄清只改变输入状态。核对当前展示后，用新请求 ID 或再次点击确认。重投旧确认会返回原拒绝。系统和账户绑定走各自的结构化确认。[结构化确认](../../../../docs/SESSION_BINDINGS.md#分别确认系统和绑定)
- 阶段 10 的 Session 对话工具可根据当前用户的明确确认，记录当前订单展示中指定的项。批准只登记 `submit_order` 待办，发送属于阶段 11。[订单展示与选择](order-proposals.md)

## Driving it with verify

先执行 `verify doctor`，再运行 `verify session-conversation`。默认 `verify` 也包含这项检查。入口用一次性的隔离数据库、随机请求 ID 和令牌，启动真实 core、agent 和 CLI。合成模型只监听本机回环。通过两个 Session 核对下列结果。

- 用 `send` 和 `receipt` 比对两条收件回执。agent 启动前，两个 `result` 均退出 9，返回 `NOT_FOUND`。
- 暂停合成模型回包时查得 `pending`。释放回包后查得同一原请求的 `reply`，HTTP 投递状态为 `available`。跨 Session 查回执和结果均退出 9。
- 核对两个模型上下文各自的 `context.system.name`、输入事件和正文。恢复 Session 的下一次请求中，成功的工具结果应省略 `is_error`。证据引用和修订号须与工具回执一致，同时核对输入事件、证据原文和 `unverified`。回复 Session 的模型上下文及 CLI 历史均无此证据。
- 原 `result` 返回 `failed` 及 `finish_text` 指引。跨 Session 提交被拒绝。同源提交返回 `finished` 和完整的 `retained_refs`，原 `result` 变为 `no_reply`。用原 ID 重投 `finish_text`，比对完整结果和保留的证据。
- 两条普通文本分别用原 ID 和原文重投，比对原收件回执及终态。同 ID 改正文均退出 10，返回 `IDEMPOTENCY_CONFLICT`。重投前后，持久记录有 2 条普通输入、3 次模型调用和 1 条普通文本回复。回复归属第一条输入。订单和订单尝试均为 0。

专项和默认入口均校验场景已返回实际状态与计数。场景缺失或结果不符时，入口退出 1。即使场景失败，也会检查 API 端口和工具端口是否关闭。

此检查覆盖本机 HTTP CLI。Topic 和确认的组合行为可查阅[实进程回放](../../../../tests/recovery/session-conversation.test.ts)。[澄清恢复测试](../../../../tests/recovery/session-clarification.test.ts)覆盖澄清关闭后回复失败和跨轮重申。真实模型和真实 Telegram 用户体验需单独验收。
