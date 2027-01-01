# 09b 在同一 Session 对话和恢复

## 在 Telegram 继续讨论

在聊天和发送者都已获授权、机器人能收到普通消息的论坛里，新建一个普通 Topic，直接发“我想观察 BTC 回撤，先帮我看看最近的走势”。core 会自动创建 Session、保存路由并把这句话作为第一条输入。后续消息沿用同一 Session。无需预配路由或输入斜杠命令。General 用于全局对话，可以问“服务和消息投递正常吗？”，不能在那里确认某个 Session 的操作。

**第一句就能开聊。** 只创建 Topic 不会开新 Session。也可以回复同一话题中自己先前发的消息，Hrafn 只读取这次新写的正文。若旧版已经消费更新却没有写入 Inbox，升级后无法取回原文，请在原 Topic 再发一次问题。若已有回执或只是不确定回复是否送达，先[核对结果](#看结果决定下一步)，避免重复提交。

直接说“把这个会话绑定到 demo-open”。信息不足时在原 Topic 补充。收到确认卡后，核对对象、参数和影响，再点「确认」「拒绝」或「暂缓」。需要改参数就发新消息说“刚才的账户改为 demo-empty”，等新版卡片，核对后再点。卡片已过期或状态有变时请让机器人重新核对并出卡。文字“同意”不能批准。按钮停止转圈只说明点击得到了响应，实际结果看后续回执。

收到本机器人在同一 Topic 和 Session 成功发送的固定提醒后，可点“回复”问“这次复查依据是什么？”。修改订单时直接回复[原订单展示](ORDER_PROPOSALS.md#在原-telegram-topic-选择)。core 按消息编号查找原记录，忽略客户端引文。回复可核实的普通回答或自己先前的普通消息时只接收新正文，请写清要改哪一项。跨话题引用、回复他人或无法核实的旧消息可能被丢弃，此时请独立发问。

对话需要 core 和 agent。只有 core 在线时仍可收件和发送固定提醒。要绕过模型保存结构化讨论，可用 [HTTP 或 CLI](SESSION_WATCH.md#在-topic-操作) 提交，不会解除已有文本对确认的限制。

## 在本机发送一条合成消息

按[角色配置](../src/bootstrap/README.md#进程边界)启动使用隔离库和本机模型服务的 core、agent。在仓库根目录运行，客户端沿用 core 的 `API_PORT` 和 `API_AUTH_TOKEN`。示例需要 `jq`。

```sh
chat09b() { mise exec -- pnpm --silent hrafn "$@"; }
sid=$(printf '%s' '{"name":"回撤观察"}' | chat09b session new --request-id demo-create-09b | jq -er .session_ref)
printf '%s' '收盘还没确认，复查时应该记录什么？' | chat09b send --scope "session:$sid" --request-id demo-ask-09b
chat09b receipt --scope "session:$sid" --request-id demo-ask-09b
chat09b result --scope "session:$sid" --request-id demo-ask-09b
```

`send` 返回 `accepted`、`event_ref` 和 `seq`。`notice` 描述收件时的状态。断线后先用 `receipt` 查收件，再用 `result` 查处理结果。重投用原请求 ID、scope 和正文。新问题换新 ID。`session:` 后填创建时的 `session_ref`，不要填 `scope_ref` 或 Topic 编号。

[HTTP](../src/adapters/http/README.md) 对应 `POST /v1/messages`、`GET /v1/receipts/<请求ID>` 和 `GET /v1/results/<请求ID>`，都带 `?scope=session:<session_ref>`。查 Telegram 输入时用原消息的 `--request-id=<chat_id>:<update_id>` 和 `--telegram-user <原用户ID>`，HTTP 追加 `&telegram_user_id=<原用户ID>`。

## 看结果决定下一步

| `result` 返回 | 下一步 |
| --- | --- |
| HTTP `404`，CLI `NOT_FOUND`，退出码 `9` | 先核对 `receipt` 和查询身份。已收件的普通文本在 agent 纳入 Run 前也会返回 404。检查 agent 和工具服务，稍后重查原请求。 |
| `pending` | 已纳入 Run。稍后重查。连续消息可一起读，按 `seq` 处理，晚到的消息在后续模型请求中纳入。若前一条失败，先处理那条。 |
| `reply` | 读 `text` 和 `delivery.status`。HTTP `available` 表示可读。Telegram `sent` 表示发送成功，`response_lost` 表示送达未知，勿盲目重发。回复可能是澄清问题。 |
| `failed` | 读 `notice`，按下文核对原输入和已保存的记录。失败不解除确认限制。 |
| `no_reply` | 这条输入已处理，无回复正文。主动放弃或结束讨论后，原请求也返回此状态。 |

升级须停止所有旧角色，按[凭据迁移说明](../src/bootstrap/README.md#从旧配置迁移)恢复模型配置。恢复保留原请求，失败后用 `result` 查提示，按下表核对已保存的效果。

## 处理被拒绝的确认

同一 Session 内只要还有更早的文本未处理完，确认就会因 `pending_text` 被拒绝。重启和超时都不能跳过它。请原发送者在原渠道、原 Session 处理。HTTP 操作员不能代 Telegram 用户处理。

| 原输入的情况 | Telegram 提示下的按钮 | HTTP 命令正文 | 成功回执 |
| --- | --- | --- | --- |
| 误发且尚未纳入 Run，或失败后提示可放弃 | 「确认放弃这条消息」 | `{"kind":"withdraw_text","input_ref":"<event_ref>"}` | `withdrawn` |
| 回复失败，提示已有记录或已关闭澄清，核对后决定保留 | 「保留记录并结束本次处理」 | `{"kind":"finish_text","input_ref":"<event_ref>"}` | `finished`，`retained_refs` 列出保留的记录 |

Telegram 只点对应提示下实际出现的按钮。尚在处理时先等回复。放弃后如需继续，请重新发消息。保留记录并结束处理不会撤销已保存的效果，也不会自动批准先前被拒绝的操作。

HTTP 和 CLI 的 `input_ref` 填原收件回执的 `event_ref`。HTTP 用新的 `Idempotency-Key` 提交到 `POST /v1/sessions/<session_ref>`，或把 JSON 送入 `chat09b session "$sid" --request-id <新请求ID>`。用 `chat09b session "$sid"` 核对已保存的证据、Memory 和观察，勿重复提交。仍有未决调用或无法核对的关闭记录时，处理失败的文本继续阻止确认。收到 `not_withdrawable` 或 `not_finishable` 后重查原结果。

普通追问可随回复完成。阻塞澄清 `needs_clarification` 会继续阻止确认。原发送者须发新消息明确说明无需修改或放弃原请求，等 core 记录澄清已关闭。关闭澄清不会修改、取消或批准提案。

以下字段和请求示例用于 HTTP 和 CLI 排查。Telegram 用户按上表处理。

如果这条消息关闭了澄清，随后处理失败，按 `notice` 对这条消息的 `input_ref` 提交 `finish_text`。core 会核对成功工具回执和关闭依据。`retained_refs` 只列这条消息新增的效果。重申以前的关闭决定会保留原处理人和原回执。若这次没有新增效果，按提示使用 `withdraw_text`。

如果已保存归属更正，但原模型回复因快照失效而中止，按 `notice` 使用 `finish_text`。core 会核对原工具回执、当前订单或成交、对应观测和读取授权。结束成功后，`retained_refs` 包含保留的归属记录。需要解绑时，请重新确认。

如果 `record_evidence` 已保存一条新证据，而本轮模型引用的另一条旧证据随后被更正，恢复原批次时可能出现 `access_denied`。先查这条输入的 `notice`。若提示可保留已保存的记录，原发送者核对后可在原渠道使用 `finish_text`，再检查 `retained_refs`。需要继续讨论时，发一条新消息并引用更正后的证据。

处理失败输入后，逐条用原请求 ID 查同批消息的 `result`。仍为 `pending` 的消息会继续处理。若权限变化导致整批 `failed`，恢复权限不会自动重放这些消息。每条失败消息都要由原发送者在原渠道按各自的 `notice` 处理，包括未被撤权的发送者。未处理完的前序文本仍会阻止确认。

全部前序文本处理完后，重新核对展示，换新请求 ID 或再次点击确认。重投旧请求始终返回原拒绝。

## 工具与执行边界

模型可引用本 Session 的系统版本、观察、证据、历史讨论和 Memory。核对记录引用时，用 `chat09b session "$sid"` 查看 `context.records` 和 `context.links`，对照 `record_ref` 和 `revision`。Watch 的 `basis` 可省略，填写时须引用当前的证据或更正记录。Memory 的 `sources` 须引用可读且未被替代的 ContextRecord。若素材只在当前消息里，先用 `record_evidence` 保存为未核实证据，再用其成功回执中的 `record_ref` 和 `revision` 保存 Memory。[Session 工具](../src/tool_runtime/README.md)

core 按当前输入中每段完全相同的 Memory 内容核对最后一次提交。重复回执须指向当前仍可用的原始写入。依据被更正、权限失效或版本变化时，曾写入的记录也可能无法核实。`context.memory_save_failed` 提醒模型用准确的当前来源重试。

仍有未核实项时，core 输出保存失败、曾写入但当前无法核实、以及同批其他已核实保存的数量。回复也保留可核对的证据、普通观察登记和取消，以及仍适用的查询摘要。自由回答需要分开提问，待确认事项继续阻止确认。旧批次里的 `memory_failure_acknowledged` 仅用于恢复解析。该状态下模型不能用提案或订单决定直接结束输入。前序工具失败时，同批的完成调用仍会拒绝；后续输入可独立处理。

升级后，旧回复所依赖的历史若仅缺少当时失败的 Memory 保存标记，core 可从已提交的提案展示或提案决定生成结果摘要。摘要仅在本轮自身有保存失败时报告本轮失败。生成时沿原输入递归核对历史主体、渠道、授权、证据及其他依赖，并检查展示版本和订单依据。若 Telegram 实际送达替代正文，`/v1/results` 在当前访问授权内按投递回执返回当时的正文。当前可选项以独立展示接口为准，Telegram 按钮仍要求已送达的原展示。新模型请求继续隐藏失效的旧回复正文，持久记录保留原文及投递回执。摘要中的批准只表示提案决定已接受。

新模型请求的 `context.watch_registrations` 最多列出当前输入最近 32 条成功提交的普通观察注册回执。即使旧查询结果失效，agent 也能从持久 ToolCall 和适用的 Watch 读取这条写入事实。已取消或已替换的 Watch 不进入新回执列表。续跑时 core 重新检查原输入的权限和回执适用性，也检查仅出现在 `register_watch` 工具结果中的回执。续跑同一取消批次时，历史回执仍须归属原注册输入。只有归属本轮取消输入和同一模型调用的成功取消回执可解释批次内的状态变化。外部取消仍会使依赖该注册回执的旧内容失效。回执中的 `pending` 表示注册申请已保存，实际监测状态取决于 Watch 状态和行情来源。有已确认的系统版本时可申请一次定时复查，取消普通观察须核对当前修订号。

同一批次的取消使旧快照失效时，若该批次仍可核对，重建请求会带上取消回执。该批次的 `register_watch` 若因快照失效而被拒，`context.watch_registration_failures` 只记录调用 ID 和 `item_not_applicable`。模型可根据当前输入和新快照重试。若两次模型调用各取消一条 Watch，且两次调用都依赖已失效的旧确认，最终请求可能只带第二条取消回执。已提交的两次取消仍然生效。

模型只读取同一发送者在原渠道和原 Session 更早留下的待澄清原文、追问和引用。Telegram 输入还须匹配原 Topic。固定提醒和行情观察的 Watch 输入没有用户身份，模型收到的澄清列表为空。续跑和读取已保存的工具结果时，core 按原活动输入重新核对澄清来源。待澄清输入仍按原规则阻止确认。

core 重新检查 Watch 的适用性。Watch 保留触发来源，不重复发送固定提醒，不能冒充用户、关闭澄清或批准操作。系统和绑定仍走[结构化确认](SESSION_BINDINGS.md#分别确认系统和绑定)。阶段 10 允许对话工具呈现订单提案并记录当前用户的明确选择。批准止于登记待办。[提案与独立批准](ORDER_PROPOSALS.md)

General、Session 和 Watch 的新 Run 在领取时固定[模型选择和参数](../src/cli/README.md#select-a-messages-model)。恢复已保存的请求时保留原字段和值。每轮内层循环最多 100 个普通模型步骤，可自动接续 10 次。普通工具回填不消耗接续次数。切换输入、插话和接管保留已消耗的预算。同一 Run 内成功的 FRASER 后续页按快照与起点去重，最多额外 24 步，仅归读取该页的输入。已绑定且尚无模型步骤的独立跟随输入，在前一项耗尽并经用户撤回或结束后首次接管时记录一次 `turn_recovered`，保留原 Run 和输入绑定。此时 `turn_ref` 仍是原 Run，两个 `reply_ref` 分别指向两条输入。新任务重新计算普通步数、接续和失败次数，整个 Run 的 FRASER 额度保持不变。

临时请求失败先重试两次，随后按轮次退避。轮次退避从 1 秒开始逐次翻倍，取该值与 `Retry-After` 中较大者，最长 30 秒。连续 6 次或累计 24 次轮次失败后停止。只有完整持久化的真实工具进展清除连续失败计数。空流间隔 500 毫秒，第三次停止。不可恢复错误和主动停止均不自动恢复。面向用户的回复正文上限仍是 4096 字符。收到 `stop_reason=max_tokens` 时，文字从已收到的前缀续答，截断的工具批次仅作反馈，未执行的调用不生成虚假回执。连续参数截断最多续两次，连续行动承诺最多提醒四次。固定提醒由 core 投递，普通观察可用 `no_reply` 结束。

## 09b 验证记录

`e8a3819` 合入对话功能。`845cbc8` 增加[离线自测](../.cursor/skills/verify-hrafn/features/session-conversation.md)。在工作树根目录运行以下命令，使用回环服务与独立临时库。

```sh
mise exec -- .cursor/skills/verify-hrafn/verify doctor
mise exec -- .cursor/skills/verify-hrafn/verify session-conversation
mise exec -- node --disable-warning=ExperimentalWarning --import tsx --test tests/recovery/session-*.test.ts
```

两条合成输入分别走正常回复和保存证据后回复截断。三次模型调用只生成一条普通回复。第二条输入由原发送者结束后保留一条证据，重投返回相同记录。`e8a3819` 上的 50 项 Session 恢复测试全部通过。另在仅启动 core 的[话题回放](../tests/scenarios/watch-replay.test.ts)中核对固定提醒和 `/discuss`。发送结果未知时保留 `response_lost`，重启后没有补发。

以下是本机独立故障实验。每轮让第一条 Session 的模型请求等待，同时发送第二条 Session 输入与一条 General 输入。从发送这两条消息前计时，直到从独立数据库连接观察到两条都已处理。再释放第一条请求，核对三份回复和收件回执，强杀并重启两个角色，按原请求身份重投。

| 版本 | 交替轮数 | 完成输入 | 另两条处理耗时中位数 | 范围 |
| --- | ---: | ---: | ---: | ---: |
| `9682fcc` | 7 | 21/21 | 90 ms | 69–127 ms |
| `5e6c9db`，与 `e8a3819` 同树 | 7 | 21/21 | 68 ms | 66–94 ms |

两组范围重叠，无法据此认定速度变化。另一组五轮在释放首条请求时直接断开模型连接。15 条输入全部完成。从首次提交到首条输入恢复的中位数为 698 ms，范围为 684–726 ms。另两条都在断连前完成。跨会话查询未读到结果，重投没有重复回复，订单待办和发送尝试均为零。

另在 `e8a3819` 上模拟工具回包丢失。代理先确认 `record_evidence` 的成功回执已入库，再断开连接。强制终止下表指定的进程并恢复，等原输入处理完成，再同时重启 core 和 agent，以原请求 ID 重投。每例均核对原输入、检查点和同一工具引用。两次模型调用共保存一条证据、一份回复，另一 Session 没有新增上下文记录，订单尝试为零。

| 首次重启的进程 | 通过次数 | 整例耗时中位数 | 范围 |
| --- | ---: | ---: | ---: |
| agent | 5/5 | 11.066 s | 10.802–11.449 s |
| core | 5/5 | 3.316 s | 3.174–3.991 s |
| core 和 agent | 5/5 | 10.767 s | 10.696–11.294 s |

整例耗时包含环境启动、故障注入、两次重启及重投后的观察等待，无法单独推算服务恢复时延。

真实联调只用早期候选 `9682fcc`，在获授权的话题中原生回复一次合成提醒。问题不含答案，模型调用一次，话题收到一次正确回复。重启后未重复投递，没有新增决定或订单。最终版使用本机回放复核。提醒是否有用、对话是否自然仍待用户评阅。
