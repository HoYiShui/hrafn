# inspect

检查 SQLite 中已提交的诊断状态。

## Sub-features

- 查看 Inbox、AgentRun、Job 和 Outbox 的计数及近期状态。
- 按 ConversationScope ID 和条数筛选。
- 用 `--execution` 查看提交和核对 Job、订单提交记录、订单和成交的脱敏计数。

## How to get to it (user POV)

使用 `pnpm --silent hrafn inspect --db <隔离库路径> [--scope <id>] [--limit <n>] [--execution]`。

## Driving it with verify

前置条件为已按[验证入口](../SKILL.md)完成离线安装。

- **读取活跃库。** 运行 `verify`。它在独立 core 活跃的 WAL 上读取 General。退出 0，恰有 1 条 `pending` Inbox 和 1 条 `queued` Job，AgentRun 与 Outbox 都为空。结果省略正文、输入引用和 scope 引用。

- **检查快照边界。** 运行 `verify inspect`，复用 [CLI 测试](../../../../tests/cli/inspect.test.ts)。测试核对已提交记录可见、未提交记录不可见、数据库和两份 WAL sidecar 的内容及时间戳不变。缺失库退出 3，未知版本退出 6，无法安全取快照退出 4。

- **核对执行计数。** 运行 `mise exec -- pnpm test:cli`，或用 `mise exec -- node --import tsx --test tests/cli/inspect-execution.test.ts` 单独运行[执行统计测试](../../../../tests/cli/inspect-execution.test.ts)。测试在同一合成库中交叉核对两个 Session scope、General 和全库的计数，检查已提交 WAL、未提交行、来源文件不变和脱敏错误。这个测试通过默认 `pnpm test` 运行。`verify inspect` 保留原有的 14 个快照用例。

## Gotchas

`--scope` 接收库中的 ConversationScope ID。缺失库保持缺失。成交计数来自已存储的 Fill 行。
