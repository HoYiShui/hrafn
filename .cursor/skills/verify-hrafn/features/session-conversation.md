# Session 自由对话

用 `send` 发普通文本，用 `receipt` 确认收件，用 `result` 查处理结果。三个命令都传 `--scope "session:<session_ref>"` 和同一个 `--request-id <id>`。`session_ref` 来自 `session new`。重投沿用原 ID、范围和正文。新问题使用新 ID。[CLI 示例](../../../../docs/SESSION_CONVERSATION.md#在本机发送一条合成消息)

## 收件、回复和恢复

- `receipt` 查得到而 `result` 退出 9，可能是 agent 尚未将普通文本纳入 Run。确认 core 的 API 可用，并检查共享同一 SQLite 库、工具端口和工具令牌的 core 与 agent。agent 还需要可用的模型。仅启动 core 时仍能收件、发固定提醒和保存结构化 `/discuss`。[角色配置](../../../../src/bootstrap/README.md#进程边界)
- `pending` 表示输入已纳入 Run。稍后使用原请求身份重查。`reply` 的 `text` 可能是澄清问题。HTTP 的 `delivery.status=available` 表示 CLI 可读，Telegram 的 `sent` 表示 core 已记录送达。`response_lost` 表示送达未知。
- `failed` 时按 `notice` 核对已保存的记录。提示可结束时，用新请求 ID 向 `session <session_ref> --request-id <新ID>` 的标准输入提交 `{"kind":"finish_text","input_ref":"<event_ref>"}`。在 Telegram 中由原发送者在原 Topic 使用 `/finish <event_ref>`。`event_ref` 来自原收件回执。仅原发送者在原渠道、原 Session 可以结束已留存效果且没有未决调用或关联澄清的失败讨论。成功返回 `finished` 和 `retained_refs`，原请求的 `result` 返回 `no_reply`。提示可放弃且没有已保存效果时，可用 `withdraw_text` 或 `/withdraw`。[恢复手册](../../../../docs/SESSION_CONVERSATION.md#处理被拒绝的确认)

## Topic 和确认

- 在已授权的 Telegram Topic 继续讨论。直接引用只接受本机器人在同一聊天、Topic 和 Session 已成功发送的固定提醒。core 依消息编号读取原提醒及依据。模型回复回到原 Topic。普通追问或回答澄清时，在原 Topic 发新消息。[Telegram 对话](../../../../docs/SESSION_CONVERSATION.md#在-telegram-继续讨论)
- 前序文本待处理或标记为 `needs_clarification` 时，同 Session 确认返回 `pending_text`。原发送者另发消息明确澄清无需修改或放弃原请求，等待 core 关闭阻塞澄清。关闭澄清只改变输入状态。核对当前展示后，用新请求 ID 或再次点击确认。重投旧确认会返回原拒绝。系统和账户绑定走各自的结构化确认。订单提案和独立批准依赖 10，Session 对话工具无法批准或发送订单。[结构化确认](../../../../docs/SESSION_BINDINGS.md#分别确认系统和绑定)

## Driving it with verify

先执行 `verify doctor`，再运行 `verify session-conversation`。默认 `verify` 也包含这项检查。入口用一次性的隔离数据库、随机请求 ID 和令牌，启动真实 core、agent 和 CLI。合成模型只监听本机回环。通过两个 Session 核对下列结果。

- 用真实 `send` 和 `receipt` 比对收件回执。agent 启动前，两个 `result` 均退出 9，返回 `NOT_FOUND`。
- 暂停合成模型回包时查得 `pending`。释放回包后查得同一原请求的 `reply`，HTTP 结果为 `available`。跨 Session 查收件及结果均退出 9。
- 模型为另一条消息保存一条未核实证据，后续回包触发失败。原 `result` 返回 `failed` 及 `finish_text` 指引。跨 Session 提交被拒绝。同源提交保留证据并使原结果变为 `no_reply`，原回执可重查。
- 检查两个模型上下文、已存证据和各自的回复归属。订单和订单尝试均为 0。输出仅含状态和计数。结束时核对进程、回环端口和临时目录均已清理。

此检查覆盖本机 HTTP CLI。Topic、澄清和确认的组合行为可查阅仓库的[实进程回放](../../../../tests/recovery/session-conversation.test.ts)。真实模型和真实 Telegram 用户体验需单独验收。
