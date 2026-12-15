# Hyperliquid Testnet 执行与核对

17B 沿用 Session 的账户绑定、封存展示和逐项确认。Testnet 的写入和核对默认关闭。17A 主网市场分析有独立配置。

支持默认 perpetual DEX 的绝对数量 GTC 限价增仓、reduce-only 减仓，以及对原 Session 已核实单笔挂单的另行批准撤单。减仓须与测试网仓位反向，且不得超过可减数量。保护组只支持起始仓位为零的增仓。

## 启用条件

- 通过既有 `/v1/accounts/<account_ref>/read-authorization` 授予测试网账户读取权限，再在 Session 明确批准绑定。账户读取配置使用 `HRAFN_HL_READ_REF`、`HYPERLIQUID_ACCOUNT_ADDRESS` 和 `HYPERLIQUID_NETWORK=TESTNET`。
- core 显式设置 `HRAFN_HL_TESTNET_EXECUTE=true` 和独立 `HRAFN_HL_TESTNET_GRANT`。授权 JSON 指定 `grant_ref`、`account_ref`、`account_address`、`signer_address`、`read_revision`、`starts_at_ms`、`expires_at_ms`、`market`、`max_order_usdc`、`max_total_usdc`、`max_actions` 和 `allow_cancel`。有效期上限为一小时。同账户同授权的总限额和次数按已登记的 Attempt 计算。金额是十进制字符串。
- `HRAFN_HL_TESTNET_SIGNING_KEY` 仅传给启用执行的 core，必须对应授权中的独立签名代理。core 从 Testnet 核实代理、账户抵押、持仓、默认 DEX 精度和盘口。开仓检查按订单限价与盘口卖一的较大者计算名义金额，保守使用未冻结资金。另行批准撤单消耗一次授权动作。启用 Testnet 执行的 core 不能同时启用模拟发送。
- 使用 Session 的正式提案和确认请求逐项选择。发送前在同一事务重验原展示、批准所选项、读授权版本和绑定，登记 `running` Attempt、签名 nonce 与核对待办。同一数据库内，同一 Testnet 签名代理跨账户共用 nonce 序列。签名过期时间受执行授权、签名代理有效期和事实新鲜度限制。时钟回拨使下一个 nonce 超出签名时间窗时，发送待办继续等待。登记后只发起一次请求。`response_lost` 保留到查询足以证明结果。

## 增仓的账户模式与可用保证金

增仓每轮查询 Testnet `/info` 的 `userAbstraction`，不根据余额或 `withdrawable=0` 推断模式。明确返回 `default` 或 `dexAbstraction` 时沿用 `clearinghouseState.withdrawable`，允许旧元数据省略 `collateralToken`；若该字段明确存在但不是数字 `0`，则阻断增仓并保留待办重验。`portfolioMargin`、未知值、缺失值、解析失败和读取失败均禁止增仓；不会回退到余额。减仓与撤单跳过新增的模式、spot 和 active asset 读取，仍执行原有账户、持仓、订单、盘口、代理有效期及批准校验。

`unifiedAccount` 只支持默认 perpetual DEX 中由本轮元数据核实的 BTC，且元数据必须明确返回数字 `collateralToken: 0`，对应唯一的 `USDC`、token `0` 余额行。缺失、`null`、字符串 `"0"`、其他无效值及非零 token 都阻断增仓并保留待办重验，不分配 nonce 或登记 Attempt。减仓、撤单不依赖该新增抵押证明，元数据中的抵押字段冲突也不阻断退出。读取 `spotClearinghouseState` 和 `activeAssetData`，保守额度为：

```text
min(
  USDC.total - USDC.hold,
  tokenToAvailableAfterMaintenance 中 token 0 对应的金额,
  activeAssetData.availableToTrade[0],
  activeAssetData.availableToTrade[1]
)
```

`tokenToAvailableAfterMaintenance` 按 `[token, amount]` 元组中的 token 查找，不能把数组下标当 token。所有金额必须是非负十进制字符串，且 `hold <= total`；拒绝 token 重复、USDC 身份冲突、缺少 token 0、active asset 的 user/coin 不符，以及非 Testnet origin。减法和取最小值采用 Decimal 高精度运算，不经过 JavaScript `number`。额度仍与数量乘以订单限价和卖一较大者得到的名义额比较，不用杠杆放大。若响应提供 `maxTradeSzs`，批准数量还必须不超过双侧数量上限的较小者；缺少该可选字段时没有交易所数量上限证明，原有数量精度、名义额、批准和授权限额仍须通过。

快照保存模式、请求归属、本轮本地观测时间、原始元数据与 spot/active 响应及最终保守额度。登记前重读所保存的元数据，核实抵押 token、市场身份与本轮观测时间；统一账户缺少该证据不能登记增仓。未返回交易所时间的响应只保留本地观测时间，不补造交易所时间。若返回 `time`，检查其新鲜度并约束签名有效期。登记 Attempt 时从已批准意图重新判定增仓，重新解析证据、计算额度、核数量并检查时效；快照额度与重算结果不一致、缺证、跨轮混用、未来时间或超过 10 秒均拒绝，发生在 nonce 与 Attempt 登记之前。原有 `account_at`、盘口时间、现价和签名到期限制继续生效。成功登记的依据保存在 `hyperliquid:testnet:preflight` calculation 中；失败预检保持原待办重查机制，不产生 Attempt。

预检 `/info` 按每波最多 3 个并发读取执行。第一波查询模式（仅增仓）、元数据和账户；第二波查询盘口、挂单和代理；统一账户再用第三波查询 spot/active。撤单在两波基础预检后另查单笔 `orderStatus`，为这次独查留出时间。每轮失败时取消尚未完成的同波读取。保留 10 秒新鲜度与登记时严格大于 1 秒的签名余量，不以放宽期限消除延期。

仅对快照读取路径的 `ECONNRESET` 或 `UND_ERR_SOCKET` 瞬态连接中断最多重读一次，两次共用原 4 秒超时信号；重试占用原读取槽位，不增加并发。取消、超时、HTTP 错误及解析错误不重试。无跨轮缓存。独立查单、查成交和 `/exchange` 提交不使用这项重读逻辑，登记后仍只提交一次。

这些限制基于本地 SDK 的查询/active asset 字段定义与合成响应验证。本机验证没有读取真实账户；无源时间的读取无法证明交易所内部快照的原子性，多个接口之间仍可能发生状态变化。可用保证金预检也不保证交易所接受订单或保护组实际生效。

## 保护组部分成交后的撤单

本路径只开放给同时允许撤单与保护组的 Testnet 授权。每次单独展示、单独批准一个 OID。父单仅在核实部分成交且仍有余量时可撤。父单核实已终结并有成交依据后，可单独批准撤销仍活跃、原生类型和触发条件均可核实的一个止盈或止损子单。已触发并转换为限价单的子单暂不开放撤销。展示绑定原 Session、绑定、账户、读取授权版本与提交请求，以及目标角色、OID、cloid、方向、价格、原始数量、累计、余量和状态时间。旧组单展示缺少本路径的依据或警示时，须创建新展示。预检发现累计或状态时间向前变化时终止原撤单项，待原组核对更新后重新展示和批准。

按 Hyperliquid 官方说明，父单部分成交时附属 TP/SL 尚未放置。用户主动撤余会使已成交部分失去附属保护，交易所会取消所有附属 TP/SL。因保证金不足取消时，交易所按父单全成的方式处理附属 TP/SL。初始组单和父单撤余的批准展示均说明这个区别。各订单状态、最终成交、保护覆盖量和通知交付均须凭独立证据核实。[Hyperliquid 官方说明](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/take-profit-and-stop-loss-orders-tp-sl)

撤单 Attempt 保存本次提交回执，并按目标 cloid 独查撤单结果。若目标子单在撤单期间触发并成交，按实际成交的终态核对。原组继续逐单查询和记录逐笔成交。父单部分成交后以普通撤销结束、附属保护均已确认取消、且连续成交记录显示本组仍有未由保护成交平掉的数量时，向原话题通知一次组内保护短缺。撤单响应丢失后继续核对原目标，重启和重投批准都沿用原 Attempt。上述撤单和通知均为本机合成验证。

## 核对与恢复

core 退出后，单独启动 `mise exec -- pnpm start:reconciler`。核对需要数据库路径和 `HRAFN_HL_TESTNET_READ`。其 JSON 包含 `account_ref`、`account_address` 和当前 `read_revision`。Testnet reconciler 与 core 互斥，使用 `orderStatus` 和非聚合的 `userFillsByTime`，按原绑定、cloid、OID 和成交身份核对。某次查询暂时查不到订单时，已查实的订单仍可接收去重后的逐笔成交。证据冲突时保留既有事实，并记录人工核对原因。

撤单发送前，core 按批准时的账户、Session、绑定、OID 和 cloid 核对单笔订单。展示时系统将累计成交量以十进制字符串写入撤单依据。批准绑定该值，系统不会用本机记录时间反推当时的成交量。旧展示缺少该值时仍可查阅，撤销尚未终结的订单需要重新展示并确认。目标状态和累计成交量与封存展示的依据一致时，core 执行原批准。查询失败、证据过期、目标身份不符、交易所状态时间回退或累计成交量低于已核实值时，保留待核实状态，发送次数为零。

如果核实到目标仍可撤销，但已出现或继续部分成交，原撤单项以 `cancel_basis_changed` 结束。原展示的 `items[].execution.requires_confirmation` 为 `true`。重新展示该订单并取得新的逐项确认后，才能撤销当前余量。旧确认回执仍可查回。如果独立查询确认目标已终结，系统以 `target_already_terminal` 结束该撤单项，保留订单和成交证据，发送次数同样为零。

已经发送的撤单须同时有本次提交的成功回执和独立查询中对应的 `canceled` 状态才能确认为成功。成交抢先、保证金取消等已查实的其他终态使本次撤单失败。丢失回执后查到 `canceled` 时，订单可标为已取消，本次撤单仍待复核。Testnet 的已取消快照缺少可确认的最终累计成交量，核对继续追踪逐笔成交。

成交核对每轮最多查询一页，时间窗包含两端，最长 24 小时。满页时拆分时间窗，重启后接着已保存的进度查询。缺页时重查原区间。如果单个毫秒内仍然满页，`history_complete` 保持为 `false`。连续覆盖取本轮已连续读完的范围，并且止于已知的第一个满页毫秒之前。在该范围内可核实保护子单成交。重扫开始时重新建立本轮覆盖，覆盖范围以外的保护子单成交继续暂存。这类重查只读取成交记录，绝不重发订单。

查单超时但先收到成交时，核对任务会把待确认的成交、翻页进度和证据版本一起保存。每个任务的进度最多暂存 2,000 条候选成交。超出进度容量且已归属保护子单的成交另存为 `deferred_child_fills` 证据，重启后继续核对。未归属的候选超过上限时，`history_complete` 保持为 `false`，保护状态保持为 `unknown`，并暂停发布保护失败通知。核实后，同一笔成交只入账一次。

证据冲突会回滚本轮订单、成交入账和对应通知。核对任务将已验证的目标订单快照、尚未入账的目标成交、比较结果和已保存证据的引用写入 `fill_conflict`，供人工核对。缺页或只有重复成交时也保留冲突快照。每个 Attempt 对每种人工核对原因只记录一次，最多产生一条人工核对通知。已记录 `insufficient_evidence` 的 Attempt 后续发现冲突时，仍记录 `conflict` 并冻结同一账户的新 Attempt 登记。冻结在重启后继续生效，也适用于旧版只在核对任务进度中保留的冲突。

2,000 条的限制只适用于待确认的成交。冲突档案按完整成交事实和目标订单快照去重，同一成交编号的不同版本都会保留，累计条数没有硬上限。档案省略快照内嵌的订单数据，以及未核实归属或属于其他订单的成交。请按账户敏感数据保护数据库和备份。脱敏 Trace 仅导出记录类型、时间和关联等元数据，不包含待确认成交或冲突档案正文。

结果未知或存在冲突时，核对任务按失败次数退避，从 0.5 秒起，最长 30 秒。父单结果已知但历史仍待核实时，下次核对安排在 1 秒后。这些间隔从写入进度时开始计算，网络等待和其他任务可能使实际间隔更长。冲突不会因重查而自动解除。

升级后，已运行且缺少证据版本的未决任务可能丢过成交证据。系统用持久化的核对尝试次数、游标和未完成的执行摘要识别这类任务。旧版处理缺页或满页二分时，游标起点可能保持原值。父单先核实、子单仍超时时，旧版也可能留下零次重试和空进度。识别到证据缺口后，`history_complete` 保持为 `false`，系统请求人工核对并暂停发布保护失败通知。新版任务可以凭完整读取的空页继续核对。升级只处理未决任务，已结案任务保持原记录。

原展示可从 `GET /v1/sessions/<session_ref>/views/<view_ref>` 查回。Testnet 执行摘要列出各角色已核实的 OID、订单状态与逐笔成交数量。`history_complete` 表示相关历史是否已核齐。`mise exec -- pnpm hrafn inspect --db <path> --execution` 可检查 Attempt、Orders、Fills 与待核对数量。对已登记但结果未知的请求，重启 core 后先核对，重投原批准只返回原回执。

### 核对通知

Telegram 投递默认关闭。需要投递时，在 Testnet reconciler 设置 `HRAFN_HL_TESTNET_NOTIFY=true`，并提供原 Session 使用的 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_ALLOWED_CHAT_IDS` 和 `TELEGRAM_ALLOWED_USER_IDS`。已启用 Testnet 执行的 core 也可使用同一开关。reconciler 可在 core 和 agent 离线、没有行情更新时投递。通知只发往原 Session 的 Telegram Topic。每次发送前检查原绑定、当前读取授权版本、原机器人、用户和聊天许可。

通知涵盖新核实的逐笔成交、交易所报告的保证金取消、已核实的止盈或止损子单拒绝，以及需要人工核对的未知结果。撤单预检和独立核对都可以先发现保证金取消。两条路径按原下单尝试和订单去重，只产生一条异常通知。保护覆盖量和最终累计成交量在证据不足时仍为未知。重复核对和重启按同一事实去重。发送结果未知显示为 `response_lost`，系统不会自动补发。关闭投递期间新增的 Telegram 通知显示为 `cancelled`。启用投递后从新核实的事实开始。

使用 `mise exec -- pnpm --silent hrafn session <session_ref>` 或 `GET /v1/sessions/<session_ref>` 查看 `execution_notifications`。`delivery` 为 `available` 表示 HTTP Session 的通知可在历史中读取。Telegram Session 显示 Outbox 投递状态。账户读取授权版本变更后，该版本的通知从 Session 历史中隐藏。

### TP/SL

`allow_protection` 默认为省略或关闭。启用后，每个子单需要明确的 `limit_price`、由 `mark` 触发的 `trigger_price` 和与父单一致的绝对数量。展示逐项列出触发价和子单限价。提交前使用测试网 mark 检查触发方向，并对父单和子单核对精度和额度。

`max_order_usdc` 逐腿检查。父单按数量乘订单限价与盘口卖一的较大者计算。每个子单按数量乘子单限价计算。`max_total_usdc` 累加同账户、同一 `grant_ref` 下全部已登记订单腿的名义额，包括本次拟发的父单和子单。历史 Attempt 按保存的父单名义额和子单数量、限价计算。结果未知的 Attempt 继续计入，撤单只消耗一次授权动作。

父单、止盈和止损各有独立 cloid。系统用交易所明确回传的 cloid 或独立查询核实 OID 的归属。数组位置只能说明报告的排列顺序。组内同一个 OID 被两笔订单认领时，系统回滚本轮订单、成交和通知，转交人工核对。子单可先入库，之后即使当轮未再次查到子单，父单入库也会补上关联。

Testnet 的限价保护子单触发后沿用原 OID 和 cloid。`orderStatus` 可直接返回 `filled`，也可先返回 `triggered`。只有核实原品种、方向、限价、数量和 `reduceOnly`，且 `orderType` 与已批准的止盈或止损角色一致时，系统才采信触发形态。该形态要求 `isTrigger=false`、`triggerPx="0"`、`triggerCondition="Triggered"`、`tif="Gtc"`、`isPositionTpsl=false`，且 `children` 为空。

同一子单的触发形态必须有相同的 `timestamp`。旧形态 `isTrigger=true` 报告 `triggered` 时，其 `statusTimestamp` 不得晚于任何一条已采信的触发形态的状态时间。核对用触发形态的 `timestamp` 和全部旧形态 `triggered` 的状态时间中的最晚值作为成交时间下限，允许同毫秒成交。旧形态 `open` 的状态时间以触发形态的创建时间为上限。累计量大于零的旧形态 `open` 与触发形态冲突，即使两者时间相同。旧形态的原始 `timestamp` 必须不晚于触发形态的创建时间，并与已保存的原始创建时间一致。系统保留通过形态和时序检查的迟到快照，继续用最新的可采信快照显示订单状态。

父单明确拒绝且零成交时，已核实的子单触发或成交与父单证据冲突。子单触发或成交早于父单创建也会触发冲突。发生冲突时，`history_complete` 保持为 `false`，核对任务回滚本轮订单、成交和相关通知，并请求人工核对。

止盈和止损子单共享同一父单的逐笔成交量。核对按交易所时间累计两腿的已入账成交和本轮可采信成交，每个时点只计入同时或更早的父单成交。已入账成交优先占用该数量，新增成交按时间核对。同一毫秒的新增成交须等分页连续覆盖该毫秒且全部核实后才一起入账。缺页、满页二分或单毫秒满页留下的未覆盖批次继续暂存，已核实的父单成交仍可入账。已有可信 OID 映射的子单若查单超时，该子单有待核成交的毫秒整批暂存。核对其他时点时，仍须为较早待核成交和较晚已入账成交预留数量。等待期间保留已入账摘要，历史仍未核齐。

`siblingFilledCanceled` 快照沿用兄弟单的原触发形态。该快照缺少最终累计成交量，`history_complete` 保持为 `false`，保护状态保持为 `unknown`。执行摘要只统计已核实的逐笔成交。单凭兄弟单取消状态不会发出保护失败或人工核对通知。

每轮核对保护组时，系统用同一订单的去重逐笔成交检查全部已采信的累计快照，包括父单的迟到快照和重启前保存的快照。每条快照的累计量须容纳严格早于该快照的逐笔成交。对于任一更早的快照，它的累计量加上严格位于两条快照之间的逐笔成交，也须落在当前快照的累计量以内。同一毫秒的快照和逐笔成交可能重叠。核对允许同毫秒成交补足快照缺口。即使缺页、子单尚未查齐或尚无子单拒绝，系统也检查这些约束。

最终成交下限取逐笔成交总量，以及每条快照的累计量加上严格晚于该快照的逐笔成交量中的最大值。父单下限超过其委托量或已知最终成交量、任一子单下限超过其委托量，或两腿下限合计超过父单委托量或已知最终成交量时，系统保存冲突证据，回滚本轮写入并请求人工核对。已入账成交和此前已核实的订单状态仍保留。

核实组内各 OID 的归属后，系统按每个子单的拒绝时刻分别核对。成交分页须从查询起点连续读到拒绝所在的毫秒。只有读完未满页的区间才会推进这段连续范围。满页二分与缺页重试期间，已连续读完的范围以保存的游标起点前一毫秒为止。若组内任一订单在拒绝时刻及之前的累计快照缺少逐笔成交明细，或仍有该时刻及之前的子单成交待核，系统按原 Session 的通知规则生成 `order_update`，提示保护可能不足。拒绝时刻之后的页仍在重试时，也可以发出这条提示。此时保留父单已核实的结果，继续通知新核实的成交，`history_complete` 为 `false`。

正式通知 `protection_failed` 要等本次分页范围全部读完。拒绝时刻及之前的累计快照须有足量的逐笔成交明细，该时段的子单成交也须全部核实。全组 OID 归属和子单拒绝已经核实时，父单查单超时仍可发布符合这些条件的通知。订单归属未核实、证据冲突、旧版证据缺失、候选证据截断或单毫秒满页时，两种通知都暂缓。同组中只要有一个子单的拒绝已核实，保护状态就显示 `insufficient`，否则保持 `unknown`。每个子单最多产生一条风险提示和一条正式通知。按交易所的快照时间或成交时间判断缺口。快照时间晚于拒绝时刻的累计量不用于倒推此前的缺口。已有正式通知的子单省略风险提示。

Telegram 发送或重试前会再次检查风险提示。同一子单已有正式通知时，系统取消仍在排队的旧提示，另一子单的提示不受影响。如果本次提交的证据发生冲突，系统取消这次提交下待发的风险提示，转交人工核对。已经发送的通知和结果未知的投递记录保留原状。

保护组的撤销、触发后实际覆盖量和兄弟单状态需要独立验证。当前用户入口仅接受单笔挂单撤单。

## 本机验证

使用隔离 SQLite、合成账户和本机替身。仓库验证不接触外部交易所。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
mise exec -- node --import tsx --test --test-concurrency=1 \
  tests/scenarios/hyperliquid-testnet*.test.ts tests/scenarios/hyperliquid-nonce.test.ts
mise exec -- node --import tsx --test --test-concurrency=1 \
  --test-name-pattern='MessagePack|per-leg reports' tests/scenarios/hyperliquid.test.ts
mise exec -- pnpm typecheck
```

2026-12-14 统一账户预检修复使用基线 `e82f7d7`、本机缓存 Python SDK 0.24.1 的查询和 active asset 类型定义，以及完全合成的 HTTP 响应。独立红测提交 `5a21fd6`：首次定向运行 51 项，13 通过、38 失败；另行确认缺少抵押依据仍可登记 `dispatch`。修复后同组 51/51 通过；扩充减仓、撤单和超时覆盖后，上述单并发 Testnet/nonce 命令 158/158 通过、无跳过。随后补充的源时间收紧签名到期断言单独重跑通过，`mise exec -- pnpm typecheck` 通过。本次按任务限定未运行 `pnpm check` 或通用签名测试命令，未读取 `.env`、未连接真实网络或账户。

2026-12-14 在基线 `53dc332` 上增量修复抵押元数据与串行预检延期。先添加合成回归、保持生产代码不变，以下命令得到 31 项中 6 通过、25 失败：缺失、无效或非零抵押 token 错误发送订单；减仓每读 1900ms、撤单及传统增仓每读 1550ms、统一增仓每读 1900ms 均延期。

```sh
mise exec -- node --import tsx --test --test-concurrency=1 \
  --test-name-pattern='metadata|bounded preflight|bounded concurrency' \
  tests/scenarios/hyperliquid-testnet-collateral.test.ts \
  tests/scenarios/hyperliquid-testnet-approval-preflight.test.ts
```

修复后的四项慢读回归均只登记并发送一次，读取峰值为 2～3，原 10 秒时效与大于 1 秒余量断言均通过。无效统一抵押元数据保持 approved 项和 queued 待办、推进重验时间，nonce、Attempt 与发送均为零。传统模式缺字段继续使用 withdrawable，明确冲突被拒绝；减仓与撤单不依赖新增抵押。首次两文件运行 87/89 通过，另外两项是原串行重试测试的总请求计数和超时注入假设；改为逐请求断言并增加失败时取消同波读取的回归后，抵押专项 63/63 通过。最终上述单并发 Testnet/nonce 专项 189/189 通过，零失败、零跳过，typecheck 与 `git diff --check` 通过。按任务限定免全检，未运行 `pnpm check`；所有响应均来自合成替身，未调用真实交易接口。

测试网鉴权、实际下单、撤单、成交和保护行为均需分别取得授权并记录证据。

## 授权测试网实测

以上两轮是开发期间的合成专项。后续发布时，`417fa79` 对应的合并树通过 1,298 项全检。独立的测试网演练完成了统一账户预检、挂撤和做多后减仓，重启后重放原确认没有新增提交。两笔成交都能从 HTTP 历史读取。另一个新展示在拒绝后重启并重投原决定，未创建提交任务或签名序号。

旧版保护组在交易所发生止盈成交和兄弟单自动撤销，本地却转入人工核对并漏记平仓。修复后测试了五组保护单。前四组止损成交，最后一组止盈成交，交易所均自动撤销另一张保护单。开仓及平仓共十笔成交全部入账，原话题收到十条成交通知，每笔一次。尚未在测试网观察到部分成交或子单拒绝，仍需核对这两种情况下的保护数量和失败告警。发生分歧时应先停止新提交，独立核对原订单、成交、持仓和未结挂单。账户已平不能证明本地核对或通知成功。各轮结果与未验范围见[内测台账](BACKEND_ACCEPTANCE.md#个人内测验收)。测试网授权不包含主网交易。
