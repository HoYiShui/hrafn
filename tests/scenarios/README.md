# 本机消息场景

从仓库根目录运行 `mise exec -- pnpm test:scenarios`。场景启动独立 core、CLI 和 `127.0.0.1` Telegram HTTP 替身。SQLite 文件和凭据均在测试中生成。用例在结束时关闭进程并清理临时数据库。

- `core-http.test.ts` 通过真实子进程检查 CLI 帮助、退出码、凭据脱敏、API 禁用、授权和重投。使用原始 TCP 验证头部上限、期限和请求体边界。通过本机代理丢弃提交后的回包，再查询原回执。
- `core-telegram.test.ts` 检查 chat 和 user 白名单、General 和 Topic 路由、重投、迟到置顶、定向清理、投递超时、core 强杀和逐条投递回执。替身记录外部效果并关闭连接，用例同时核对 SQLite 中的持久状态。回归用实际 SQLite 写锁检查 offset 和回执，用不同论坛标记检查相同线程编号，并通过 CLI 和 HTTP 查回 Unicode Session。置顶回归覆盖重启、pin 和 unpin 双回包丢失、已确认 pin 后 unpin 回包丢失、无关置顶和撤顶限流后的替换顺序。

迟到置顶分别在 core 连续运行和重启后回放。pin 回包丢失且第一次 `getChat` 为空时，两例均为 `unknown`，实际 unpin 调用均为 0。运行中回放还检查同消息 ID 的其他 bot 作者和普通回执投递。重启回放保留旧版误存的空查回执。替身随后显示本 bot 的迟到置顶，两例均转为 `unpinned` 并清空未决项，各有 1 次 pin 和 1 次定向 unpin 调用。

## 05 回放记录

macOS arm64，Node.js 24.13.1，SQLite 3.51.2。前置提交 `feb2fdd` 无可启动的 HTTP 入口。每轮以最多 20 个并行请求送入 100 个授权和 100 个未授权输入。确认耗时从客户端发起请求计至解析回执，另在重启后逐条查回并核对 SQLite 行数。

| 轮次 | 持久确认 | 拒绝 | 重启查回 | 回放耗时 ms | 授权确认 p50 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 100 | 100 | 100 | 126 | 9.35 |
| 2 | 100 | 100 | 100 | 134 | 9.32 |
| 3 | 100 | 100 | 100 | 88 | 6.05 |
| 4 | 100 | 100 | 100 | 90 | 6.50 |
| 5 | 100 | 100 | 100 | 88 | 6.34 |

五轮各通过 11 个场景。回放总耗时中位数 90 ms，范围 88 至 134 ms。各轮授权确认 p50 的中位数为 6.50 ms，范围 6.05 至 9.35 ms。这些数字仅描述本机固定回放。真实 Telegram 群、模型和交易所的验收另行进行。

## 09 持续跟进

从仓库根目录运行 `mise exec -- pnpm test:watch` 和 `mise exec -- pnpm test:watch-load`。前者执行 Watch 场景和一轮负载回放，后者执行五轮独立负载回放。测试使用临时 SQLite、真实 core 子进程和回环 HTTP 替身，全部输入为合成数据。手工复查步骤见 [09 操作手册](../../docs/SESSION_WATCH.md)。

- [两段截止回放](watch-replay.test.ts) 在同一 Session 导入各截止时刻可知的合成 Mark 小时线。第一段零提醒，第二段在原 Topic 发一条提醒。改变截止后的样本不改变当时的视图。强杀 core 并重启后，在同一 Session 补讨论，核对原提醒、未来分支、Memory 和零订单项。
- [Watch 场景](watch.test.ts) 与[恢复场景](watch-recovery.test.ts) 覆盖注册失败、修订冲突、取消、替换、独立复议确认、盘口降级恢复、证据更正与反证、Memory 领取失效和 Telegram 替身限流。停机跨过多个周期时只补一次提醒，随后沿原节奏继续。复议保留原提案的暂缓状态。模型停用时仍产生固定提醒。
- 负载回放每轮导入 100 个不同的合成行情事件，触发 9 个定时观察、1 个复议 timer 和 1 个行情观察，另取消 2 项。用例核对每条 Outbox 与同一 Topic 的送达次数、重启后 HTTP 历史、暂缓状态和零订单尝试。计时取 10 个定时项的计划时刻到 Outbox 创建时刻，止于持久入队。

在 `f345c9f` 上用 macOS arm64 和 Node.js 24.13.1 完成五轮。每轮持久保存 100 个回放事件并收到 11 条预期提醒，漏发、重复与误发均为零。五轮的到期至 Outbox 中位数依次为 89、17、22、40、36 ms。50 个样本的中位数为 36 ms，范围为 17 至 89 ms。该计时包含本机扫描和 SQLite 写入，描述这一固定负载。

### Telegram 客户端退出联调与用户评阅

在 `75f872a` 基线回放两个截止时刻，均为零提醒。在联调快照 `bf51f5c` 上，第一段为零提醒。随后退出本机 Telegram 客户端，再回放第二段。core 向同一 Topic 发送了一条合成提醒。重新打开客户端后仅见这一条。强杀 core 并重启后无重复提醒。补讨论走同一 Session 的 HTTP 入口，历史核对到 9 条记录、2 条 Memory 和 2 条未来分支。联调没有真实交易。

用户仍需评阅提醒是否有用。上述 09 联调使用结构化 `/discuss` 与 HTTP `discuss` 保存观点，当时普通文本仍在 Inbox 待处理。该版本全量历史超过 1 MiB 时曾报 `API_UNAVAILABLE`。当前请按[分页说明](../../docs/SESSION_WATCH.md#分页读取长会话)逐页读取 `follow_up`、`context.records` 和 `context.links`。

### 09b 原话题对话与恢复

在授权测试群用隔离库创建一个合成 Session。core 发出一条固定提醒后，测试者在原 Topic 用客户端的“回复”引用这条提醒，询问合成代号。模型调用一次，回答与原提醒一致。核对原消息编号、保存的原文、收件与投递回执，重启后未重复投递。没有新增提案决定或订单。本次联调在早期候选上完成，用户对回复和提醒的评阅仍待记录。

按[对话与恢复手册](../../docs/SESSION_CONVERSATION.md)查询每条输入。离线回归可运行 `mise exec -- pnpm test:recovery`。其中[会话测试](../recovery/session-conversation.test.ts)核验引用来源和截断，[调度测试](../recovery/session-scheduling.test.ts)核验旧版 core 和授权超时，[澄清测试](../recovery/session-clarification.test.ts)核验跨轮重申及失败后保留的效果。
