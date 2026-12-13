# Backpack 离线执行与核对

第 14 项的交易入口仅接受进程内合成输运。它没有网络客户端、密钥、签名服务或实盘开关。默认启动命令不注册交易入口。`demo-empty` 和 `demo-open` 仅代表合成账户，任何模拟批准都没有真实交易权限。

原有只读行情使用 REST 快照与 `depth.1000ms.BTC_USDC` 增量归并盘口。买档接受严格升序或严格降序，卖档须严格升序。授权账户的只读余额和持仓查询与本离线入口分开。[只读配置与验证](../../../../docs/READ_ONLY_FACTS.md)

## 本机运行

在工作树根目录使用已安装的依赖。以下 macOS 命令禁止网络访问。场景通配符已覆盖这些测试。

```sh
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' mise exec -- pnpm test:backpack:offline
for round in 1 2 3 4 5; do
  /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' mise exec -- pnpm test:backpack || exit 1
done
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' \
  mise exec -- node --import tsx tests/scenarios/backpack-offline.test.ts --five-rounds
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' \
  mise exec -- node --import tsx tests/scenarios/backpack-replay.test.ts --five-rounds
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)' mise exec -- pnpm typecheck
```

[离线场景](../../../../tests/scenarios/backpack-offline.test.ts)以现有 schema 新建临时 SQLite，经 Session 命令确认系统版本、绑定、展示和订单选择，注入同步合成输运。`sqlite` 行报告每轮 100 对双源回执的实际持久化计数。独立的[原生回放](../../../../tests/scenarios/backpack-replay.test.ts)输出 `trade` 和 `round` 行。[五轮结果与计时口径](REPLAY.md)

## 角色与事务

1. [core](../../../trading/backpack-execution.ts) 调用 `submit_backpack_offline(db, item_ref, writer)`。`BackpackOfflineWriter` 指定 `network: "synthetic"`、原账户、合成市场 JSON 和同步 `send`。只处理当前有效、已独立批准的模拟 `submit_order` 待办。普通批准、撤回、无效绑定、过期事实和错误步长不授予发送资格。
2. core 在同一个 `BEGIN IMMEDIATE` 中核验原项与批准，复用 `calculate_execution` 核量并检查静态市场过滤条件。按账户从 1 递增分配 uint32 `clientId`，耗尽时拒绝发送。事务保存计算依据、不可变请求与身份、`running` OrderAttempt 和 `reconcile_order` 待办，再结束发送待办。仅本次提交成功的调用能在事务外执行一次 `send`。输运异常、无有效回包或进程强杀后只查原记录。
3. [reconciler](../../../trading/backpack-reconciliation.ts) 使用自己的 SQLite 连接。`list_pending_backpack_attempts(db, account_ref)` 列出未决身份。`reconcile_backpack_offline(db, attempt_ref, reader)` 只接受原合成账户的 [BackpackOfflineReader](offline.ts)，提供 GET `query` 和可选的 WS `updates`，拒绝带 `send` 的对象。core 离线或原绑定关闭后仍按原账户、Session 和绑定代次核对。
4. 查询在事务外进行。下单按原 `clientId` 查挂单，撤单按原 `orderId` 查询。按市场分别查订单和成交历史，每种最多 10 页，每页 100 条。在短写事务内重读身份和既有观测，归并原生证据，保存 `context_records`、`orders`、`fills`，更新 attempt 与核对进度。原提交回执只约束匹配，单凭回执不写 Order 或 Fill。查不到、读超时或证据冲突时保留未决，已有成功结果不降级。
5. 如果独立读取先核实父单，core 在写入迟到回执的同一事务内，用已持久化的证据重新核对。缺少保护终态或证据冲突时，重启后仍可从待办列表继续核对。
6. core 调用 `complete_backpack_items(db, account_ref)` 结清已核实的原批准项。`accepted` 记录受理，保护核对待办可继续排队。未终结订单和缺少成交明细的订单继续核对。父单声明止损或止盈时，每个保护条件都需要关联子单的终态证据，核对待办才可结清。

撤单需要单独的取消提案和批准。目标是同一绑定下有近期观测的原生余单。DELETE 只传市场和原生 `orderId`。撤单 attempt 的本地 `client_order_id` 使用 `cancel:<item_ref>`，不占用下单的原生 `clientId`。`202` 仅表示受理。超时、404 和空历史不能证明撤销成功。独立读到原目标 `Cancelled` 后记录撤单结果，原订单保留原下单归属和已成交量。

## 原生证据

- [native.ts](native.ts) 保留 int64 `tradeId`、微秒时间和十进制字符串，按原生类型分别解析 REST 与 WS。缺失字段保留 `null`。SQL 的成交时间来自 WS 引擎时间或成交历史时间，缺时间不补造 Fill。
- [requests.ts](requests.ts) 构建下单、撤单和查询描述，按键排序生成签名输入，保留实际十进制字符串。默认时间窗为 5,000 ms，上限 600,000 ms。价格、数量、步长和边界使用 BigInt 校验。[签名输入](https://docs.backpack.exchange/#section/Authentication/Signing-requests) · [市场过滤条件](https://docs.backpack.exchange/#tag/Markets/operation/get_market)
- [reconciliation.ts](reconciliation.ts) 按账户、市场、原生订单 ID 和 `tradeId` 去重。订单命名空间为 `backpack:<symbol>`，成交命名空间再包含原生订单 ID。累计快照和逐笔合计取较大值，核对每条终态数量。旧快照不覆盖新终态。矛盾状态、方向、价格和数量保留核对证据。[单订单查询](https://docs.backpack.exchange/#tag/Order/operation/get_order) · [订单历史](https://docs.backpack.exchange/#tag/History/operation/get_order_history) · [成交历史](https://docs.backpack.exchange/#tag/History/operation/get_fills)
- 非终态提交回执的累计量可以低于或等于独立核实的终态累计量。`PartiallyFilled` 即使缺少累计量，也要求终态累计量为正。两份证据报告同一终态且都提供累计量时，累计量必须相等。`Filled` 的终态累计量必须等于订单总量。无论回执先到还是后到，累计量矛盾都会保留核对待办和已有事实。
- 同一 `tradeId` 的重复观测可以补充缺失的手续费或币种。如果两份观测的非空手续费或币种不同，保留两份证据和核对待办。已经持久化的 Order 和 Fill 保持原值。
- 关联订单、无 `clientId` 的观测，以及未匹配当前 `clientId` 的成交和 WS 更新，按账户、市场和原生订单 ID 去重暂存。带独立 `clientId` 的子单成交也能先于关联证据到达并跨重启保留。一旦核实父子关联，按子单原生 ID 回并观测。父单 `Cancelled` 和 `Expired` 缺少终态累计量时，逐笔记录照常保留，原订单继续核对。终态累计量与去重后的逐笔合计一致时结束数量核对。
- 保护关联要求同账户同市场、明确父单、反向 `reduceOnly` 和匹配的触发条件。`triggerPlaced` 与 `TriggerPending` 共同证明挂起。已有子单成交或同一时刻触发量矛盾时不报告 `armed`。触发量只取明确的 `Y`，`coverage_quantity` 保持未知。[WS 订单更新](https://docs.backpack.exchange/#tag/Streams/Private/Order-update)
- `protection.requires_monitoring` 分别核对止盈和止损。有成交迹象时，子单终态须有一致的数量和完整的逐笔成交。无成交迹象的子单仍可凭撤销、过期或触发失败终态结清。数量、成交或手续费有矛盾、仍缺必要证据时，保留子单状态、原始观测及已核实的父单与成交，核对待办继续排队。

## 不可用与未验证范围

- core 沿用合成市场的 BTC、ETH、SOL 基础资产市价单规则，映射到 `*_USDC_PERP`。限价、触发、附带保护、批量单和报价数量不开放发送。请求描述与保护回放不授予下单权限。
- 仓库记录只确认生产环境，未确认可用沙箱。本专项没有验证真实鉴权、签名、提交、撤单、抵押与冻结、动态价格带、保护数量与联动、成交、断线补查、历史保留期或交易所幂等保证。超过历史查询窗口的缺口保持未知。[环境与鉴权](https://docs.backpack.exchange/#section/Authentication)
- 此入口只处理独立合成数据。共享启动注册、持续调度、真实凭据和交易授权均未接入。现有模拟器的轮次归属规则保持原样，本专项不认定 Backpack 已接入轮次回顾。
