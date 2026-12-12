# session

创建和读取 Session，并提交观察、复议、证据和结构化讨论。

## How to get to it (user POV)

- `pnpm --silent hrafn session new --request-id <id> < create.json` 创建 Session。JSON 包含 `name`。
- `pnpm --silent hrafn session <session_ref>` 读取当前 Watch、提醒和上下文记录。
- `pnpm --silent hrafn session <session_ref> --request-id <id> < command.json` 提交结构化命令。用同一 ID 和参数重试会返回原回执。用同一 ID 改参会退出 10，错误码为 `IDEMPOTENCY_CONFLICT`。

[09 操作手册](../../../../docs/SESSION_WATCH.md)列出命令参数、触发来源和确认步骤。

## Driving it with verify

运行 `verify session` 或 `verify`。入口启动独立 core 和空库。写入和查回使用真实 CLI。只读 SQLite 用于等待后台状态及核对普通文本、Run 和订单记录。

- **读取和重投。** 创建并读取 1 个 Session。核对 4 次同 ID 重投复用原回执，3 次异参重投退出 10。读取缺失 Session 退出 9。
- **观察与触发。** 登记观察，按已有编号重试，再替换为 Mark 回放观察。到达固定截止时刻前产生 0 条提醒，到点产生 1 条。换新请求 ID 回放相同截止时刻，新增提醒数为 0。核对提醒与 Watch、系统版本、回放记录相符，最后取消观察。
- **复议与证据。** 单独确认并取消 1 项未来复议。原提案仍暂缓。保存证据、更正和独立反证，核对原记录仍可读、更正为第 2 版，并拒绝过期修订。
- **讨论与 Memory。** 回复同一条提醒，保存 2 条未来分支。查回 1 条讨论和 1 条 Memory，并核对 Memory 指向讨论、讨论指向证据修订。普通 Session 文本保持待处理，Run 和订单尝试均为 0。

## Gotchas

CLI 读取完整 Session 历史。响应超过 1 MiB 时退出 11 并返回 `API_UNAVAILABLE`。历史分页和 09b 的普通 Session 文本模型消费分别交付。
