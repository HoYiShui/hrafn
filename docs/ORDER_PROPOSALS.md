# 10 在当前展示上独立确认订单项

## 在原 Telegram Topic 选择

读订单提案的项号、账户和绑定代次、系统版本、市场、方向、数量、执行方式和保护。比例减仓的展示还包括封存的持仓计算依据。买入减空仓时，展示写作“买入减仓”。无法核实的风险影响显示为未知。

用展示下方对应项号的按钮批准单项。多选时，回复**原展示**并发送 `/choose approve 1,3`。拒绝第一项用 `/choose reject 1`。暂缓第二项用 `/choose defer 2`。拒绝结束该项的建议。暂缓只记录选择，复议时间要单独确认，复议触发时回到讨论。

也可以回复原展示说“第一项按展示的市价减仓，我确认”，有多个项时请写明项号。普通回复、条件句、改参和历史引用仍需要模型理解上下文。只有当前输入明确确认的项可登记批准。说“第二项得改改”时，等澄清解决并读取新展示，再明确选择。

收到 `pending_text` 后，处理前序文本或阻塞澄清。失败输入按原渠道回执处理。随后重新核对当前展示，发新请求或再点一次。系统、账户绑定和复议时间各自有确认入口。[处理失败输入和澄清](SESSION_CONVERSATION.md#处理被拒绝的确认)

## 在本机读取和选择

以下示例适用于已经启动并配好认证的合成 core，且 Session 已有一份订单展示。`sid` 填 `session_ref`，`view` 填展示中的 `view_ref`，并安装 `jq`。读取展示后，请核对 `current`、`text` 和清单顺序，再执行确认命令。

```sh
order10() { mise exec -- pnpm --silent hrafn "$@"; }
order10 session "$sid" --view "$view"
order10 session "$sid" --view "$view" \
  | jq -e 'select(.current == true) | .approve | .args.item_refs |= .[0:1]' \
  | order10 session "$sid" --request-id demo-order-10-first
```

读取对应 `GET /v1/sessions/<session_ref>/views/<view_ref>`。提交对应 `POST /v1/sessions/<session_ref>`，使用 `Idempotency-Key`。确认正文使用以下结构。`.approve.args.item_refs` 是原展示的全清单，提交前按本次决定填写确切子集。

```json
{"kind":"record_order_confirmation","args":{"view_ref":"<view_ref>","item_refs":["<item_ref>"],"decision":"approve"}}
```

`approve`、`reject`、`defer` 都要求非空、无重复、完全属于该版本的 `item_refs`。批准返回 `approved` 和 `decision_ref`。每个批准项登记一条以 `ItemRef` 查找意图的 `submit_order` Job。被拒绝的确认会返回 `refused`。同一请求 ID 和正文重投返回原结果。相同 ID 配不同正文返回 HTTP 409。

创建展示用 `kind: order` 和 `items`，每项遵循 `OrderIntent`。部分修改用 `kind: replace_proposal_items`，并传 `proposal_ref`、`expected_view_ref`、`retained_item_refs` 和 `replacements`。保留、替换和移除必须互斥，合计覆盖全部旧项。保留项沿用原 `ItemRef`，替换项有新 ID。旧展示仍可读取。即使保留项还在，旧版本也返回 `stale_view`。全部拒绝请从当前展示明确选择 `reject`。

Session 工具 `get_proposal_view`、`create_proposal`、`replace_proposal_items` 和 `record_order_confirmation` 使用同一套 core 业务逻辑。自然语言确认绑定原用户输入和宿主持久快照。回复消息携带可信的原展示。core 提交前复核更新的用户消息、原输入、当前展示、绑定代次和计算依据。阶段 10 的批准止于登记待办，没有模型发单工具。[入口协议](../src/contracts/order-proposals.ts) · [审批事务](../src/trading/order-proposals.ts) · [Session 工具适配](../src/tool_runtime/order-proposals.ts)

## 重放与验收证据

在仓库根目录运行。测试会为 HTTP、Telegram 和模型替身启动本机回环，为每个场景创建隔离数据库并自动清理。

```sh
mise exec -- pnpm check
mise exec -- pnpm run test:order-proposals
mise exec -- pnpm run test:order-proposals-load
mise exec -- pnpm exec node --import tsx --test tests/recovery/session-conversation.test.ts
```

| 回归 | 修改前观察 | 修改后断言 |
| --- | --- | --- |
| HTTP 订单展示 | 09b 基线拒绝订单操作，HTTP 400 | 保存展示原文。保留 BTC 身份的 V2 创建后，旧版拒绝，只有新选择可批准。 |
| 当前自然语言批准 | 旧宿主未完成订单确认路径，指定回归轮询超时 | 同批撤回及模型请求发出后的晚到文本均留下零待办。新输入仅批准所选项。模型失败后仍有文本屏障，放弃失败输入后须发起新确认。 |
| 工具批次内的订单写入 | 非末位批准曾登记 1 条待办 | 非末位批准留下 0 条待办。末位批准同时完成原输入并保存回执。 |
| 比例计算与暂缓 | 初版误接收零值、将来时间、无效时间和不完整计算依据。已批准项的暂缓用例也失败。 | 四类依据都拒绝。有效的三笔空仓按比例展示买入减仓。暂缓取消旧待办，并要求替换后再批准。 |

五轮各 100 对 HTTP 请求与原生 Telegram 回调竞争相同的指定项。实测共 500 次有效批准、500 个唯一待办、500 个精确匹配的所选 `ItemRef`，另有 500 次预期拒绝。未选项保持 `proposed`，订单和提交尝试均为 0。单独的原 Topic 用例也验证 Telegram 成功批准。负载样本中 HTTP 先进入 core，Telegram 观察的是已决定拒绝。

| 轮次 | HTTP 事务 ms | Telegram 事务 ms | HTTP 端到端 ms | Telegram 端到端 ms |
| --- | --- | --- | --- | --- |
| 1 | 1.09 [0.80, 8.56] | 1.06 [0.80, 14.75] | 79.29 [23.45, 140.05] | 266.90 [149.07, 398.07] |
| 2 | 0.99 [0.82, 3.75] | 1.11 [0.73, 5.24] | 71.71 [19.08, 124.55] | 214.31 [50.13, 367.57] |
| 3 | 1.39 [1.08, 5.90] | 1.46 [1.21, 10.74] | 90.78 [17.37, 172.21] | 319.56 [189.58, 491.45] |
| 4 | 1.78 [1.45, 11.44] | 2.06 [1.53, 99.80] | 165.58 [72.78, 279.88] | 393.63 [253.93, 718.33] |
| 5 | 1.95 [1.73, 24.13] | 2.37 [1.61, 25.51] | 216.86 [99.18, 331.72] | 493.25 [126.51, 788.45] |

每格为中位数 [最小值, 最大值]。事务计时从 SQLite 的 `BEGIN IMMEDIATE` 到 `COMMIT`。HTTP 端到端包含本机 HTTP 请求直到结果读回。Telegram 包含更新轮询排队和持久结果可见等待，在测试夹具内计时。两端的启动顺序、等待机制和结果分布不同，这些数字用于描述合成回放。

故障测试分别在 core 写事务提交前和提交后回包前发出 `SIGKILL`。同请求重投恢复原结果或完成原决定，新请求重复确认同项被拒绝。恢复后均只有一条批准和一条待办。原 Topic 还验证被屏障拒绝的回调跨 core 重启仍返回原结果。[运行场景](../tests/scenarios/order-proposals.test.ts) · [自然语言恢复用例](../tests/recovery/session-conversation.test.ts)

阶段 10 的订单确认路径只接受已绑定的合成账户。真实模型的口语解析质量、真实 Telegram 渠道、用户评阅、CLI 独立验收和阶段 11 的发送与核对仍待验证。
