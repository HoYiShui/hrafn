# inspect

检查 SQLite 中已提交的诊断状态。

## Sub-features

- 查看 Inbox、AgentRun、Job 和 Outbox 的计数及近期状态。
- 按 ConversationScope ID 和条数筛选。
- 用 `--execution` 查看提交和核对 Job、订单提交记录、订单和成交的脱敏计数。
- 按时间、事件 ID 或请求 ID 查找同一 ConversationScope 内的 Run。
- 查看 Run 保存的模型请求结构、工具调用、`no_reply` 原因和 Outbox 结果。
- 查看 Session 当前的输入级失败和命令保存的 `replayed` 结果。
- 查看 Watch 的注册状态、行情检查回执、触发证据，以及触发和证据更正提醒的投递状态。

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

- **检查详情和快照边界。** 运行 `mise exec -- .cursor/skills/verify-hrafn/verify inspect`。入口逐项核对 19 条 CLI 回放和 12 条行情 Watch 回放的名称与结果。CLI 回放检查 Run 归属、模型请求、工具结果、Watch 证据、Outbox 回执、脱敏和限额。单条 Session 文本回放检查 `max_tokens` 导致 Run 失败时两条 CLI 的输入结果。双输入用例检查排队 Run 的输入级失败、错误关联过滤、撤回和结束后的结果。快照用例检查已提交记录可见、未提交记录不可见，以及数据库和两份 WAL sidecar 的内容及时间戳。缺失库退出 3，未知版本退出 6，无法安全取快照退出 4。参见 [CLI 测试](../../../../tests/cli/inspect.test.ts)和[行情 Watch 专项](#行情-watch-专项)。

- **核对执行计数。** 运行默认 `verify` 或 `verify simulated-execution`。两者都检查活跃 core 的空库，并回放两个 [执行统计测试](../../../../tests/cli/inspect-execution.test.ts)。回放核对两个 Session scope、General 和全库的计数，检查已提交 WAL、未提交行、源文件不变和脱敏错误。见[模拟执行专项](simulated-execution.md#运行专项)。

## Gotchas

`--scope` 接收库中的 ConversationScope ID。缺失库保持缺失。成交计数来自已存储的 Fill 行。

`model_call_recorded` 表示已保存模型请求。运行中或丢失响应的请求可能无法判断服务商是否收到。`request.tools` 列出当次请求保存的工具名称，`tool_calls` 列出持久化的工具调用及状态。两处均识别 `get_market_snapshot`、`get_candles`、`list_watches`、`search_context`、`list_episodes` 和 `get_episode`。采样事实以 Watch 检查回执为准。Outbox 的 `api_available` 表示 HTTP 结果可取。`response_lost` 表示外部投递结果未知。

用 `inspect run` 或 `inspect scope --event` 查看输入结果。`pending` 的 Session 输入有同一 Run 中对应的失败 Checkpoint 时，`outcome` 为 `failed`。待处理用户文本关联的 Run 已失败时，也可从 Run 得到 `failed` 结果。`failure_reason` 仅显示 `step_limit`、`model_failure`、`model_unavailable` 或 `access_denied`，其他值显示 `null`。`max_tokens` 出现在对应模型调用的 `error_kind`，其输入级原因是 `model_failure`。

Run 保持 `queued` 且 `error_kind` 为 `null` 时，其他待处理输入的 `outcome` 仍为 `null`。撤回或结束输入后，`processing_kind` 分别显示 `withdrawn_text` 或 `finished_text`，`outcome` 为 `no_reply`，`failure_reason` 为 `null`。

合成 Mark 回放成功后，用 `inspect scope <id> --db <path> --event <event_ref>` 查看保存的命令结果。`lookup.event.outcome` 为 `replayed`，输出仅包含诊断字段，省略回放快照和回复正文。

证据更正或新增独立反证后，`deliveries` 会列出同一 ConversationScope 中明确关联该 Watch ID 的固定提醒。关联依据是 Inbox 事件保存的 `dependents`，提醒以 `purpose: "follow_up"` 显示。`triggers` 和 `trigger_state` 仍只反映 Watch 自身的触发。

行情 Watch 的 `market_checks` 按查询时间倒序列出 `context_records` 中属于当前 Session、Watch 和固定版本的回执。`sample.state` 为 `fresh` 时，可核对来源时间和观测时间。为 `missing` 时，可看回执记录的缺样原因。采样时钟回拨时，`checked_at_ms` 可能早于已选的 `slot_ms`。诊断保留符合采样周期和注册时间的 `missed_slot` 缺样，评估为 `unknown`。`skipped_slots` 超过自注册以来可跳过的槽数时，回执显示 `unknown`。提前于所选槽的整批检查无法触发，关联的 `input` 为空，批次没有投递证据。`disposition` 区分 `baseline`、`no_crossing`、`cooldown`、`triggered` 和 `unknown`。回执超出 1 MiB 时，行的 `state` 为 `size_limit`，采样和评估为 `unknown`。返回的行中缺少可用回执时，`sample_history` 为 `unknown`。固定提醒的 `sample_history` 为 `unknown`。

首批 `core:market-watch` Inbox 的 ConversationScope、slot、收件时间和检查内容须与不可变回执匹配，且整批须包含至少一项触发。`recheck:` 输入须具有较大的同 scope Inbox 序号，且前一条输入须已失效或其关联回复已取消。重评沿用请求时间，`received_at` 可能早于前一次回复的写入时间。重评沿用同一 ConversationScope、slot 和目标，按原顺序复制前一批的真子集，并至少保留一项触发。每批验证一次这段关系，各回执只沿仍保留该检查的重评继续关联。每行的 `input` 显示仍包含该回执的最近一次可核实处理。缺少有效关联时，`input` 为空。Inbox 超出 1 MiB 时无法建立关联。

`check_count` 是该次合并输入的检查条数。`run_state: not_run` 表示输入尚未纳入 Run。已关联 Run 的 `no_reply` 表示 Session 已保存静默及原因。`deliveries` 保留各次处理记录指向的同 scope、同目标 `watch-reply:` Outbox，包括旧批次的 `cancelled`、`response_lost` 和 `sent`。未触发的同批项也可看到首批共同回复。用各自的 `disposition` 判断哪项触发。

同一 Watch 的同一 slot 在 `triggers` 中只出现一次。`not_triggered` 表示触发代次为零。`trigger_record_missing` 表示注册状态记有触发，诊断缺少最新触发 slot 对应的可用回执或 Inbox。`market_watch_state` 保存调度使用的最近采样 slot、盘口基线和上次触发的交易所时间。诊断从回执显示采样历史，并用注册状态中保存的触发 slot 核对 `trigger_state`。

## 行情 Watch 专项

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 node --import tsx --test --test-concurrency=1 tests/scenarios/market-inspect.test.ts
```

用临时 SQLite 库和合成行情复验采样、穿越、冷却、断流和按 slot 合并。检查采样时钟从已选的 12:01 槽回拨到 12:00:59 时，盘口和 K 线回执都保留 `missed_slot`。检查查询截止时间、采样状态、跳槽数或评估不符的倒序回执显示 `unknown`。补入匹配的 Inbox 和回复后，倒序回执依然没有输入和投递关联。纯 baseline 批次补入匹配的 Inbox 和回复后仍无输入或投递关联，正常混批中的未触发检查仍保留共同投递。使用已落库的 HTTP 回复验证同 scope 和跨 scope 的普通消息在市场候选分支均为零次求值。同槽多次重评只显示一次触发，旧投递状态和未触发项的同批回复可以查询。跨 scope、乱序、超限或重新加入已移除检查的链无法关联其他输入的投递。其他断言覆盖未纳入 Run、静默、六个工具的请求与调用投影、脱敏及限额。参见[行情诊断场景](../../../../tests/scenarios/market-inspect.test.ts)。
