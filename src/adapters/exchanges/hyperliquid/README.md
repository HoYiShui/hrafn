# Hyperliquid 离线执行与核对

两个入口只接受 `network='replay'` 的 Hyperliquid UUID 账户和显式注入的合成输运。运行时没有默认客户端、真实签名服务或交易开关。`build_agent_typed_data` 拒绝回放输入。共享启动器、数据库操作注册表和模型工具均未注册发送入口。

## 在工作树根目录复验

使用仓库已有的 Node.js 24 和依赖。下列命令串行运行五轮专项，每轮使用独立进程。文件库场景在工作树内建临时目录，测试结束时删除。

```sh
set -e
export MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0
unset HYPERLIQUID_REPLAY_OPENSSL
for round in 1 2 3 4 5; do
  mise exec -- node --disable-warning=ExperimentalWarning --import tsx --test --test-concurrency=1 tests/scenarios/hyperliquid*.test.ts
done
mise exec -- pnpm typecheck
```

仅重放原适配器的五种投放顺序可运行 `mise exec -- node --import tsx tests/scenarios/hyperliquid.test.ts --five-rounds`。默认使用固定 MessagePack 和 Keccak-256 向量。可选的 `HYPERLIQUID_REPLAY_OPENSSL` 指向支持 `-keccak-256` 的本机可执行文件。

## 批准与角色边界

[合成夹具](../../../../tests/scenarios/hyperliquid-fixture.ts) 调用 `record_session_command` 建立 Session、确认系统版本并绑定账户。`confirm_read_authorization` 单独登记读授权，`admit_binding_work` 校验发送生命周期的准入。

共享 [订单发布器](../../../trading/order-proposals.ts) 和模拟定量入口仅支持演示账户。只读 Hyperliquid 账户走共享发布器得到 `invalid_order_basis`。正向场景仅在夹具中用 `seal_proposal_view`、`record_proposal_decision` 和合成 Inbox 输入构造独立的订单决定与 `submit_order` 待办。展示和任务都带 `hyperliquid_replay` 标记。回放不授予真实交易权限，也不把 `simulation` 待办、账户绑定或读授权作为订单批准。

| 角色 | 入口与事务 |
| --- | --- |
| [core](../../../trading/hyperliquid-execution.ts) | `create_hyperliquid_replay_core({ db, account, asset, signer_address, run_binding_work, transport })` 只通过 `submit_approved_item(item_ref)` 提交。登记绑定生命周期后，在同一个 `BEGIN IMMEDIATE` 中重读有效批准、所选项、已封存展示、系统版本、绑定代次、未处理文本、账户证据和待办。写入计算依据、nonce、`running` 的 OrderAttempt，完成发送任务并插入核对任务。只在该次提交成功后调用一次 `transport.submit_order(request, signal)`。 |
| [独立 reconciler](../../../trading/hyperliquid-reconciliation.ts) | `create_hyperliquid_replay_reconciler({ db, account, reader })` 只需要 `reader.get_observations(query, signal)`。`reconcile_submission()` 领取到期工作，传入原 AttemptRef 可直接补查。读请求在事务外执行。写回事务复核原账户、读授权版本、领取代次、租期和最新记录。解绑后仍按原身份查询。 |
| [事实写入](../../../trading/hyperliquid-facts.ts) | 核对器在一次写事务内归并原生订单、逐笔成交、来源观测、Attempt 和任务。core 的 `complete_reconciled_items()` 在提交输运结果已入库、独立核对已确认受理或拒绝且没有人工复核请求时收尾。core 中断且没有提交回执时，独立核对仍能保存事实和完成任务，提案项保持 `executing`。 |

## 原生身份与证据

- [动作](actions.ts)按交易所、网络、账户地址、不可变 ItemRef、`operation_key` 和角色派生 `cloid`。`place` 与 `cancel` 分别对应独立批准。撤单在原绑定下重读目标 Order 的身份、快照和 revision。原生 `cancel` 使用目标 `oid`，本地取消 Attempt 单独保存客户端标识。
- [nonce](nonce.ts)使用现有 `signer_nonces`，按交易所、回放网络和小写签名人地址原子递增。共用签名人的账户共用序列。事务回滚不消耗 nonce。请求保存无损 action JSON、签名人、nonce 和 `expiresAfter`。[编码器](signing.ts)在构造请求和进入输运前校验时间窗。
- [提交回执](receipts.ts)只提供逐项报告。已持久化的 Attempt 禁止重发。提交报告与独立查实的订单 ID 冲突时，保留回执、订单和逐笔成交，请求一次人工复核并将核对任务留在队列。回执后到时，如任务已完成，则重新排队。迟到的输运失败保留为回执，已核实的结果继续有效。
- 撤单需要本次 `success` 和目标 `canceled` 两份证据。核对 `canceled` 时，同一事务按原订单及原提交记录归并订单观测和逐笔成交。缺少撤单回执时，撤单归因仍为未知。原订单后续只查历史即可使用已入库的成交核对终态。冲突的成交批次保留归并前的订单和成交，请求人工复核。
- [观测解析](observations.ts)按可信查询或单账户订阅绑定来源，`userFills` 额外核对 `user`。原生 `uint64` 以十进制字符串保存。`context_records` 保存规范化的回执与观测、来源和时间。早到的成交在查实订单前只保留账户级证据。
- [归并](reconciliation.ts)使用账户、`perp` 命名空间及原生 `oid` 或 `coin:time:tid` 去重。核对原生身份、方向、价格、数量、费用与来源哈希。累计快照和提交汇总均不生成 Fill。终态已知但逐笔不足时继续核对。合成回放将撤单时的正数 `sz` 定义为最终未成交量。逐笔合计须等于 `origSz - sz`，`sz` 为零时保留待查。这个约定只用于回放，真实环境的撤余语义待核实。

## 支持范围和缺口

- 回放发送支持默认 DEX 的单项、独立、绝对 `base` 数量限价增仓和按原生 `oid` 单独批准的撤单。增仓要求新鲜、未冻结、空仓且无挂单的合成快照，按限价乘数量核实 USDC 可用额。金融值使用十进制字符串与 `Finance`。数量最多 `szDecimals` 位小数，非整数价格最多五位有效数字且小数位不超过 `6 - szDecimals`。越界直接拒绝。
- 现有保护意图缺少子单独立限价。core 阻止带保护的请求。适配器单测覆盖显式限价的 `normalTpsl`、部分成交、触发、子单撤销及 `cancelByCloid`，仓位覆盖保持 `unverified`。市价、FOK、比例单、减仓、组合、改价和非默认 DEX 均未接通。
- 真实路径缺少通用订单批准与定量入口、交易授权、签名人资格、可信元数据与输运。没有接入共享角色调度或通知。真实鉴权、SDK 隐式重发、历史分页、断线补查、下单、撤单、保护建立与触发、成交、抵押边界均未验证。回放仅验证合成输运的调用次数。文件库重开与租约接管不证明断电耐久性。

[现有只读事实契约](../../../../docs/READ_ONLY_FACTS.md) · [订单和成交查询](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint.md) · [交易动作](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint.md) · [精度](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size.md) · [签名](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/signing.md) · [nonce](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets.md) · [保护单](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/take-profit-and-stop-loss-orders-tp-sl.md)

## 本机合成证据

#28 复审在修复前复现 6 项失败。修复后五轮专项各通过 28 项，无跳过或取消。`verify hyperliquid` 通过 14 条核对场景，其中两种回执时序都用 `inspect --execution` 核对持久化计数。

以下计时采自 `71c79b3`，Node.js 24.13.1。该版本每轮通过 22 项，无跳过或取消。该版本的 `pnpm typecheck` 通过。

| 探针 | 五轮毫秒 | 中位数 | 范围 |
| --- | --- | ---: | --- |
| [独立核对](../../../../tests/scenarios/hyperliquid-reconciliation.test.ts)，每轮 100 对 | 25.690、18.215、21.294、19.396、18.468 | 19.396 | 18.215 至 25.690 |
| [原适配器](../../../../tests/scenarios/hyperliquid.test.ts)，每轮 120 对 | 38.639、35.664、40.880、31.977、45.864 | 38.639 | 31.977 至 45.864 |

独立核对探针每轮使用两个共用签名人的账户，每个账户 50 对 REST 与 WS 成交。两账户复用相同的原生编号。一边 REST 先到，另一边 WS 先到。计时含两次领取、合成响应编码、解析和内存 SQLite 写回，排除建库、发送与最终断言。五轮逐笔核实 10 张订单与 500 笔成交，重复入账和串账户均为 0。重启和丢回包场景另验额外发送为 0。

原适配器探针每轮逐次投放 240 条回执，计时含逐次编码、解析与 SQLite 事务。五轮共写入 600 笔、跳过 600 条重复，重算、跨账户和保护误报均为 0。两组样本的批量与事务次数不同，仅记录本机耗时。
