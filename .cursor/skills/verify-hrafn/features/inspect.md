# inspect

检查 SQLite 中已提交的诊断状态。

## Sub-features

- 查看 Inbox、AgentRun、Job 和 Outbox 的计数及近期状态。
- 按 ConversationScope ID 和条数筛选。
- 用 `--execution` 查看提交和核对 Job、订单提交记录、订单和成交的脱敏计数。
- 按时间、事件 ID 或请求 ID 查找同一 ConversationScope 内的 Run。
- 查看 Run 保存的模型请求结构、工具调用、`no_reply` 原因和 Outbox 结果。
- 查看 Session 当前的输入级失败和命令保存的 `replayed` 结果。
- 查看 Watch 的注册状态、触发证据，以及触发和证据更正提醒的 Outbox 状态。

## How to get to it (user POV)

```sh
pnpm --silent hrafn inspect --db <path> [--scope <id>] [--limit <n>] [--execution]
pnpm --silent hrafn inspect scope <id> --db <path> [--since-ms <ms>] [--until-ms <ms>] [--limit <n>]
pnpm --silent hrafn inspect scope <id> --db <path> --event <event_ref>
pnpm --silent hrafn inspect scope <id> --db <path> --request <source_event_id> [--source <source>]
pnpm --silent hrafn inspect run <run_ref> --db <path> [--limit <n>]
pnpm --silent hrafn inspect watch <watch_ref> --db <path> [--limit <n>]
```

时间边界为 UTC 毫秒，包含端点。时间线按 Inbox 接收时间和 Run 事件发生时间选记录，并列出执行区间与窗口重叠的 Run。`--event` 匹配内部 Inbox 或 Run 事件 ID。HTTP 查询的 `--request` 值为请求的幂等键。同一个 ID 可来自多个 Inbox source，结果为 `ambiguous` 时用 `--source` 指定确切来源，例如 `http`。

`lookup.state` 为 `not_found` 表示在指定 scope 和时间内缺少该记录。已存在的 Inbox 记录用 `run_state` 区分尚未纳入 Run 的 `not_run`、关联 Run 缺失的 `run_record_missing` 和 `linked`。归属查找依赖持久化关联。找到 Run 后用其 `run_ref` 查看详情。

详情输出为一行 JSON。每组行数由 `--limit` 控制，默认 20，上限 100，出现额外行时 `truncated` 为 `true`。模型请求和工具 JSON 超过 1 MiB 时对应投影返回 `size_limit`。敏感正文、账户和路由标识、密钥及模型自由文本均省略。错误仍在 stderr 输出机器 JSON，Scope 缺失退出 5，Run 和 Watch 缺失退出 9，分别用 `RUN_NOT_FOUND` 和 `WATCH_NOT_FOUND` 区分。

## Driving it with verify

前置条件为已按[验证入口](../SKILL.md)完成离线安装。

- **读取活跃库。** 运行 `verify`。它在独立 core 活跃的 WAL 上读取 General。退出 0，恰有 1 条 `pending` Inbox 和 1 条 `queued` Job，AgentRun 与 Outbox 都为空。结果省略正文、输入引用和 scope 引用。

- **检查详情和快照边界。** 运行 `mise exec -- .cursor/skills/verify-hrafn/verify inspect`。[CLI 测试](../../../../tests/cli/inspect.test.ts)用合成库核对 Run 归属、逐次模型请求、工具结果、Watch 证据、Outbox 回执、脱敏及限额。双输入用例核对 `max_tokens` 后的输入级失败、错误关联过滤、撤回和结束后的结果，以及原文脱敏。快照用例核对已提交记录可见、未提交记录不可见、数据库和两份 WAL sidecar 的内容及时间戳不变。缺失库退出 3，未知版本退出 6，无法安全取快照退出 4。

- **核对执行计数。** 运行默认 `verify` 或 `verify simulated-execution`。两者都检查活跃 core 的空库，并回放两个 [执行统计测试](../../../../tests/cli/inspect-execution.test.ts)。回放核对两个 Session scope、General 和全库的计数，检查已提交 WAL、未提交行、源文件不变和脱敏错误。见[模拟执行专项](simulated-execution.md#运行专项)。

## Gotchas

`--scope` 接收库中的 ConversationScope ID。缺失库保持缺失。成交计数来自已存储的 Fill 行。

`model_call_recorded` 表示已保存模型请求。运行中或丢失响应的请求可能无法判断服务商是否收到。Outbox 的 `api_available` 表示 HTTP 结果可取。`response_lost` 表示外部投递结果未知。

用 `inspect run` 或 `inspect scope --event` 查看输入结果。仍为 `pending` 的 Session 输入如果有同一 Run 中对应的失败 Checkpoint，`outcome` 为 `failed`。`failure_reason` 仅显示 `step_limit`、`model_failure` 或 `model_unavailable`，其他值显示 `null`。`max_tokens` 出现在对应模型调用的 `error_kind`，其输入级原因是 `model_failure`。

同一 Run 中其他待处理输入的 `outcome` 仍为 `null`。Run 可保持 `queued`，其 `error_kind` 为 `null`。撤回或结束输入后，`processing_kind` 分别显示 `withdrawn_text` 或 `finished_text`，`outcome` 为 `no_reply`，`failure_reason` 为 `null`。

合成 Mark 回放成功后，用 `inspect scope <id> --db <path> --event <event_ref>` 查看保存的命令结果。`lookup.event.outcome` 为 `replayed`，输出仅包含诊断字段，省略回放快照和回复正文。

Watch 的 `trigger_state` 跟踪最新一次触发记录。`not_triggered` 表示触发代次为零。`trigger_record_missing` 表示触发代次已推进但缺少对应事件。`sample_history` 为 `unknown`。触发事件里保存的观测时间和证据可以核对，未持久化的采样和评估结果仍为未知。

证据更正或新增独立反证后，`deliveries` 会列出同一 ConversationScope 中明确关联该 Watch ID 的固定提醒。关联依据是 Inbox 事件保存的 `dependents`，提醒以 `purpose: "follow_up"` 显示。`triggers` 和 `trigger_state` 仍只反映 Watch 自身的触发。
