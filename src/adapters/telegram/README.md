# Telegram long poll

core 使用 `getUpdates` 接收 `message` 和 `callback_query`。chat 和实际发送者都必须在白名单内。未经授权的输入直接丢弃。它们不读健康、不写 Inbox，也无渠道回复。

General 使用唯一 General scope。论坛内没有 `is_topic_message: true` 的普通回复仍属于 General，即使 Telegram 附带大于 1 的 `message_thread_id`。带有话题标记且 ID 大于 1 的普通 Topic 按 chat 和 Topic ID 查找 Session。未映射时，授权用户首条普通文本会在同一事务内创建 Session、保存路由和收件。回复同话题内自己尚未入库的旧消息时，只接收新发的正文。已有路由则沿用原 Session。创建话题的系统事件、回复其他用户或机器人的消息、按钮都不会创建 Session。下例是内部 `trading_sessions.route_json`。回复携带原 `chat_id`，Topic 回复另带原 `message_thread_id`。

```json
{"channel":"telegram","chat_id":"-111","topic":{"kind":"topic","topic_id":"25"}}
```

General 和普通 Topic 都用自然语言对话。斜杠文本没有专用命令语义。查询服务健康可用 CLI `hrafn health` 或认证 HTTP `GET /v1/health`。Session 操作在原 Topic 说明需求，修改参数后等新版卡片，核对后点「确认」「拒绝」或「暂缓」。已记录的提案决定回复到实际点击的确认卡。卡片已删除时，结果仍可发到原 Topic。[用户操作与失败恢复](../../../docs/SESSION_CONVERSATION.md)

遇到 `SQLITE_BUSY` 时，core 退避并重试写入，后续更新等待当前输入提交。重投按 bot ID 和 update ID 去重。下一次轮询传入更大的 offset 也会确认跳过的更新。已经消费且未写入 Inbox 的消息无法靠重启、升级或改路由找回，请在原话题再发一遍正文。

Telegram 可能给普通 Topic 消息附上指向话题根的 `reply_to_message`，仍按独立文本处理。回复本机器人已送达的固定提醒或订单展示时，core 在原聊天、Topic 和 Session 中核对原消息并关联记录。General 和普通 Topic 回复自己的文字或机器人给本人的已投递回答时，Core 按原渠道、聊天、会话、发言人与消息号核对，保留原事件及问题或回答的指向。General 无法匹配时仅接收新正文。普通 Topic 跨话题、他人或无法核实的引用会被丢弃。客户端附带的 `quote` 和父消息正文不作为依据。

普通文字带有已核实的入站引用且本次 `message_id` 有效时，机器人在原聊天和话题发送最终回答，`reply_parameters.message_id` 指向这次用户文字，`allow_sending_without_reply` 为 `true`。例如用户用消息 6604 追问消息 701，最终回答回复 6604。引用原问、原答、已送达的提醒或提案卡均按此规则处理。话题根自动引用、未匹配的引用或本次缺少有效消息号时，不新增回复指针。原投递授权及重试规则保持不变。

文字追问不批准提案。点击按钮后的决定回执仍回复被点击的卡，主动提醒、收件提示和 HTTP 讨论沿用各自的投递方式。

用原 Telegram user ID 和 `<chat_id>:<update_id>` 查询原 Session 的回执及结果。未被 Run 认领时，回执可查，结果返回 404。认领后可查 `pending`、`reply`、`failed` 或 `no_reply`。收件提示最早在接收两秒后发送，届时输入须仍未认领且话题没有活跃 Run。模型处理失败时，core 按持久状态提示原发送者可用的恢复操作。已保存的正式回复沿原 Outbox 记录投递。明确限流时按退避策略重试，并重新核对发送者授权和会话路由。送达未知时，自动投递停在 `response_lost`，重启后保留该状态。

通过 [启动配置](../../bootstrap/README.md) 设置凭据和明确目标。真实群权限、机器人隐私模式、论坛 Topic 和管理员置顶行为由真实群联调核验。
