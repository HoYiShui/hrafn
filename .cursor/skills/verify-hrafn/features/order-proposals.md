# 读取订单展示并选择指定项

用 `pnpm --silent hrafn session <session_ref> --view <view_ref>` 读取展示。核对 `current`、`text`、`items` 的顺序和每项的 `item_ref`。旧展示仍可读取，`current` 为 `false`。

`items` 按原序列出所有成员，包含仅供回顾的项。按原序号找到本次明确选择的项，核对 `actionable_item_refs` 和最新状态。`approve.args.item_refs` 只列出当前可批准项。展示过期、有待处理文本或没有可批准项时，读回没有 `approve`。选择时取出当前展示的 `approve`，将 `args.item_refs` 改为本次明确选择的非空子集。将 JSON 传给 `pnpm --silent hrafn session <session_ref> --request-id <id>` 的标准输入。批准返回 `approved` 和 `decision_ref`，每个所选项登记一个 `submit_order` 待办。订单发送与核对属于阶段 11。[订单提案操作](../../../../docs/ORDER_PROPOSALS.md#在本机读取和选择)

## Driving it with verify

通过 `verify doctor` 后运行 `verify order-proposals`。默认 `verify` 也运行此场景。入口启动真实 core 和 CLI，使用空库、`demo-open` 合成账户和回环 HTTP。

- 确认系统版本和合成账户绑定。发布三项订单，读取第一版封存展示。替换中间项，核对新旧展示、原文、顺序及保留项的 `ItemRef`。
- 用旧展示确认保留项，收到 `stale_view`。对当前展示发送普通文本后再确认，收到 `pending_text` 和对应输入引用。两种业务拒绝都通过 JSON 返回，CLI 退出 0。确认被拒绝后待办仍为空。
- 用 `withdraw_text` 撤回未处理文本。用原 ID 重投被屏障拒绝的请求，核对原拒绝。用新 ID 批准当前展示的第一、第三项。只读 SQLite 核对所选项各有一条 `queued` 的 `submit_order` 待办。CLI 读回中间项仍为 `proposed`。订单和订单尝试均为 0。
- 停止并重启 core。用原 ID 重投批准和两种拒绝，比对完整结果。用新 ID 重复批准，收到 `already_decided`。重新读取展示并核对待办 ID 与状态仍相同。

| CLI 退出码 | 场景 |
| --- | --- |
| `2` · `INVALID_ARGUMENTS` | 展示引用格式错误，或所选项不属于该展示 |
| `9` · `NOT_FOUND` | 展示不存在，或在另一个 Session 中读取 |
| `10` · `IDEMPOTENCY_CONFLICT` | 用原请求 ID 提交另一组选择 |
| `11` · `API_UNAVAILABLE` | core 已停止时读取展示 |

专项覆盖结构化 HTTP CLI。在 Telegram 中直接回复原展示说明修改，核对新版后用按钮确认、拒绝或暂缓。文字不能批准订单。合成 Telegram Topic 的回放见[阶段 10 验收证据](../../../../docs/ORDER_PROPOSALS.md#重放与验收证据)。真实渠道和阶段 11 的发送与核对需独立验收。
