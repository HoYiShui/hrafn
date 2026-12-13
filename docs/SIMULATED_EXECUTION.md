# 本机模拟执行与独立核对

默认配置只登记订单待办。启用模拟执行后，新展示写明会尝试向本机模拟交易所提交。切换模式后须重新生成展示并确认。升级前的待办不会因为启动发送进程而补发。每笔都需要[明确的项级批准](ORDER_PROPOSALS.md)。

## 复跑演练

在已安装锁定依赖的工作树中运行。测试创建独立的合成账户、数据库、模拟器进程和临时授权。服务只监听 `127.0.0.1`。无需 Telegram、模型或交易所账户。

```sh
mise exec -- pnpm test:execution
mise exec -- pnpm test:execution-load
mise exec -- node --import tsx --test tests/recovery/simulated-execution.test.ts
```

第一条核对数量、账户、角色、账本和 CLI。第二条每轮批准 50 个单次意图，运行五轮。模拟器受理后丢回包，先隐藏订单历史，再让独立核对进程在 core 停机期间补查。每轮逐一核对客户端标识、原绑定、去重前接收记录、订单和成交。第三条在准备提交后、发送资格提交后中断进程，并让存活的发送者跨过租约期限。代码入口见[正式进程演练](../tests/scenarios/simulated-execution.test.ts)、[强杀恢复](../tests/recovery/simulated-execution.test.ts)和[CLI 自测](../.cursor/skills/verify-hrafn/features/simulated-execution.md)。

排查清空长尾时，查看核对进程启动前仍有效的领取数 `active_claims`、最长剩余租约 `latest_lease_remaining_ms` 和已排队待办的最长剩余退避 `latest_retry_wait_ms`。旧进程退出时若有已领取但尚未写入结果的查询，后继进程在该领取的 15 秒租约到期后接续原查询。用模拟器的原始请求计数确认期间没有重发。

## 从已授权会话调试

在隔离的 HTTP 服务上绑定 `demo-open` 或 `demo-empty`。把 `SESSION_REF` 设成创建会话时返回的标识。CLI 使用本机 HTTP 授权。等价的刷新入口是 `GET /v1/sessions/<session_ref>/facts?refresh=1`。合成观测专项从空库回放半仓计算、挂单余量和重绑后的观测来源。[CLI 授权配置](../src/cli/README.md) · [合成观测专项](../tests/scenarios/execution-facts.test.ts)

```sh
mise exec -- pnpm --silent hrafn facts "$SESSION_REF" --refresh
mise exec -- pnpm --silent hrafn session "$SESSION_REF" --limit 50
```

第一条刷新当前绑定的持仓和挂单。重启时，`core_ready` 只表示服务已启动，已有绑定的首份快照可能还在路上。展示新订单前，确认 `account.status` 为 `current`，账户、`binding_ref` 和 `generation` 与当前绑定一致，且 `account.source` 带有原始引用和修订号。比例减仓也要用这份来源。

如果会话通知显示 `blocked` 和 `not_submitted`，可将 `VIEW_REF` 设为原展示的标识，查当时封存的下单依据。

```sh
mise exec -- pnpm --silent hrafn session "$SESSION_REF" --view "$VIEW_REF"
```

按 `item_ref` 在 `calculation_basis.items` 中找到对应项。若模拟下单项的 `account_observation` 为空，表示展示时缺少账户依据。在下方重启演练中，提交前已取得最新快照，内部记录的原因为 `missing_original_account_observation`。如果提交时仍查不到快照，或数量未通过步长检查，系统会先记录对应检查的失败原因。事后刷新不会补发旧批准。先刷新并核实账户，再生成新展示，请用户重新确认。可用[重启场景](../tests/scenarios/execution.test.ts)复跑首份快照延迟的情况。

读取会话通知时，将 `session --limit` 返回的 `next_cursor` 传给 `--cursor` 直至为空。明确拒单不会形成成交，人工复核记录在恢复后仍可查。

## 观察同一个隔离库

```sh
mise exec -- pnpm --silent hrafn inspect --execution --db "$HRAFN_DB_PATH"
mise exec -- pnpm --silent hrafn inspect --execution --db "$HRAFN_DB_PATH" --scope "$SCOPE_REF"
```

`SCOPE_REF` 是 ConversationScope 标识。省略 `--scope` 查看全库。`inspect` 从快照读本地已提交记录。若写入期间快照发生变化，退出码为 4，可在写入停止时再查或使用一致的备份。[CLI 手册](../src/cli/README.md)说明了快照边界。

| 观察项 | 含义 |
| --- | --- |
| `execution.jobs.submit_order` | 发送待办。已有旧待办时，队列非零也可能没有任何外部请求。 |
| `execution.order_attempts.unknown` | 回包丢失或核对结果未知的尝试数。保留原客户端标识继续查证。 |
| `execution.order_attempts.manual_review_requested` | 曾请求人工复核的尝试数。后续补查成功仍保留历史。 |
| `execution.jobs.reconcile_order` | 挂单、部分成交和缺少逐笔明细的终态仍需跟进。 |
| `execution.orders` 和 `execution.fills` | 已落库订单和逐笔成交。原始提交次数以模拟器的 `receipts` 为准。 |

## 进程和权限

[夹具](../tests/scenarios/simulator/PROTOCOL.md)的 `start()` 返回分离的 `send_access` 和 `read_access`，进程重启会换发授权。调试时由启动器将端口和临时令牌按角色分别放入环境。两个角色使用同一个隔离的 `HRAFN_DB_PATH`。不要把令牌放入请求参数、日志或持久配置。

| 角色 | 配置与行为 |
| --- | --- |
| `pnpm start:core` | 同时提供 `HRAFN_SIM_SEND_PORT`、`HRAFN_SIM_SEND_TOKEN` 后才开启。读 `/account` 并提交 `/submit`。 |
| `pnpm start:reconciler` | `HRAFN_SIM_READ_PORT` 和 `HRAFN_SIM_READ_TOKEN` 只读查询 `/events` 和 `/history`。数据库线程只接受领取核对和写入核对结果两种操作。 |
| `pnpm start:agent` | 不接收上述模拟器配置。工具列表没有发送入口。 |

配置发送端口与令牌会启用本机模拟提交。新展示会写明「确认后会核对账户并尝试提交到本机模拟交易所」。切换执行模式后，批准旧展示会返回 `binding_or_basis_changed` 并提示重新生成展示。先刷新合成账户事实，再生成订单展示并逐项确认。从仅登记待办的版本升级并启用模拟提交时也按这个顺序操作。只启用核对进程可离线补查，无需发送能力。

历史或事件查询返回 403 时，核对进程将 `read_authorization_unavailable` 写入原核对待办，登记人工复核后退出。恢复只读授权再启动核对进程即可继续查询原请求。若两路查询均暂时不可用，待办记录 `history_unknown` 并退避重查。两种情况都不应重新提交订单。

`HRAFN_SIM_FAULT` 默认 `normal`。测试可选择 `drop_reply`、`defer_acceptance`、`hide_filled_history`、`partial_fill` 或 `fail_protection`。后两种还需用 `HRAFN_SIM_FILL_QUANTITIES` 指定两个以逗号分隔的正十进制数，合计须小于订单量。

## 资金和核对边界

`demo-empty` 初始空仓，`demo-open` 初始有 1 BTC 多仓。两个账户各有 50000 USDC 可用保证金。模拟器从自身已受理的订单和成交计算持仓、冻结、可减量和可用保证金。绑定时读取，随后定期刷新，每次准备提交前重新查询。只用同一账户和绑定代次的观测。金额按十进制计算，详见[市场步长和比例计算](../src/trading/SYNTHETIC_EXECUTION.md)。

目前支持 BTC、ETH、SOL 的合成市价增减仓。只接受能核实的数量和方向。比例减仓按展示时引用的持仓和向下取整规则计算。保护条件无法完整满足时阻止发送。`fail_protection` 演练核对已受理订单报告的保护失败，只通知和补查。实际建立保护单、限价、触发、撤单提交及真实交易所写入均不在此入口。测试的撤余由夹具产生。

准备阶段保存原批准、计算和请求。只有首次将尝试从 `prepared` 提交为 `running` 并收到原事务结果的 core 才能发起一次调用。该事务同时登记核对待办。解绑关闭新调用并等待在途工作退出。晚到的结果仍归原尝试和绑定。网络调用在数据库事务外执行。

事件和历史查询按原账户、命名空间和原生标识归并。只有事件提供完整证据时也能核实结果。证据不足时保持未知并退避。第一次失败后等待 250 毫秒，随后指数退避。只有已提交的失败结果计入重试次数。领取中断不会提前触发人工复核。持续缺证据时请求人工复核并继续查询。受理、实际成交和剩余数量分开记录。累计量不与逐笔成交相加。终态和成交明细一致后结束核对。对未知请求不要重复提交。
