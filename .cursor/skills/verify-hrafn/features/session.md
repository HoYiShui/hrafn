# session

创建和读取 Session，并提交观察、复议、证据和结构化讨论。

## How to get to it (user POV)

- `pnpm --silent hrafn session new --request-id <id> < create.json` 创建 Session。JSON 包含 `name`。
- `pnpm --silent hrafn session <session_ref>` 读取全量历史，受 1 MiB 响应上限约束。
- `pnpm --silent hrafn session <session_ref> --limit 50` 开始分页。`--limit` 接受整数 `1` 至 `100`，限制该页所有集合的记录总数。1 MiB 上限可能让一页提前结束。
- `pnpm --silent hrafn session <session_ref> --limit 50 --cursor <next_cursor>` 接续同一个 Session。处理当前页后保存 `next_cursor`，遇到 `null` 时结束。请求失败时，用请求该页的原游标重试。按顺序追加 `versions`、`bindings`、`events`、`watches`、`context.records`、`context.links`、`follow_up`、`episodes`、`orders` 和 `fills`。有 `execution_notifications` 时也要追加。回顾按 `episode_ref` 关联，见[交易轮次和回顾](episodes.md)。
- `pnpm --silent hrafn session <session_ref> --view <view_ref>` 读取订单展示和可选项。核对 `current` 后按本次决定提交明确的项。[订单展示与选择](order-proposals.md)
- `pnpm --silent hrafn session <session_ref> --request-id <id> < command.json` 提交结构化命令。用同一 ID 和参数重试会返回原回执。用同一 ID 改参会退出 10，错误码为 `IDEMPOTENCY_CONFLICT`。

[09 操作手册](../../../../docs/SESSION_WATCH.md#分页读取长会话)给出分页示例。

## Driving it with verify

运行 `verify session` 或 `verify`。入口启动独立 core 和空库。写入和查回使用真实 CLI。只读 SQLite 用于等待后台状态及核对普通文本、Run 和订单记录。

- **读取和重投。** 创建 2 个 Session，在主场景 Session 核对 4 次同 ID 重投复用原回执、3 次异参重投退出 10。读取缺失 Session 退出 9。
- **观察与触发。** 登记观察，按已有编号重试，再替换为 Mark 回放观察。到达固定截止时刻前产生 0 条提醒，到点产生 1 条。换新请求 ID 回放相同截止时刻，新增提醒数为 0。核对提醒与 Watch、系统版本、回放记录相符，最后取消观察。
- **复议与证据。** 单独确认并取消 1 项未来复议。原提案仍暂缓。保存证据、更正和独立反证，核对原记录仍可读、更正为第 2 版，并拒绝过期修订。
- **讨论与 Memory。** 回复同一条提醒，保存 2 条未来分支。查回 1 条讨论和 1 条 Memory，并核对 Memory 指向讨论、讨论指向证据修订。按各自的 `scope_id` 核对两个 Session 各有 1 条普通文本待处理。Run 和订单尝试均为 0。普通文本的模型处理见 [Session 自由对话自测](session-conversation.md)。
- **分页。** 确认合成账户绑定，核对七个已有数据的集合。轮次、订单和成交在这个场景中为空，非空场景见[交易轮次和回顾](episodes.md)。逐页核对总记录数上限，将各集合按序拼回并与全量 CLI 响应逐字段比较。核对同游标重试、跨 Session 拒绝、非法 `--limit` 和游标缺少 `--limit`。取消 Watch 后，旧游标看得到状态更新，取消事件只在新一轮可见。

## 退出码与恢复

| 错误码 | 退出码 | 恢复方式 |
| --- | --- | --- |
| `RESPONSE_TOO_LARGE` | `12` | 全量响应超过 1 MiB 时，用 `--limit 50` 开始分页。 |
| `SESSION_HISTORY_ITEM_TOO_LARGE` | `12` | 保留原游标，尝试增大 `--limit` 至多 100。也可把已鉴权的 HTTP 全量 GET 响应流式保存到文件。 |
| `INVALID_CURSOR` | `2` | 游标只适用于原 Session。核对 Session 引用，或省略 `--cursor` 从第一页重新读取。 |
| `INVALID_ARGUMENTS` 或 `INVALID_QUERY` | `2` | 核对参数。`--cursor` 必须与 `--limit` 一起提供。 |
| `NOT_FOUND` | `9` | 核对 Session 引用。 |
| `API_UNAVAILABLE` | `11` | 核对 core 和连接，恢复后用原游标重试。 |

第一页冻结各集合的读取上界。每页读取当时已提交的值，已有记录的状态、Session 元数据和旧证据的 `successor_ref` 可能变化。省略 `--cursor` 开始新一轮，读取新追加的记录。core 使用同一数据库和同一 API 凭据重启后可接续原游标。恢复备份、更换数据库或轮换 API 凭据后，从第一页重新读。

真实超过 1 MiB 的响应、退出码 12 和 core 重启后的接续由独立进程专项覆盖。可用 `mise exec -- pnpm exec node --import tsx --test tests/scenarios/session-history.test.ts` 回放。[Session 历史专项](../../../../tests/scenarios/session-history.test.ts)
