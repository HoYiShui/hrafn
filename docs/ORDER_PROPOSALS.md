# 10 在当前展示上独立确认订单项

## 在原 Telegram Topic 选择

[Hyperliquid 主网子账户](HL_MAINNET.md)只接受原 Telegram 卡片上的逐项批准。每笔下单和撤单都要点击对应项的确认按钮。文字回复、批量批准和 HTTP 请求均不能批准主网订单。

读订单提案的项号、账户和绑定代次、系统版本、市场、方向、数量、执行方式和保护。比例减仓的展示还包括封存的持仓计算依据。买入减空仓时，展示写作“买入减仓”。无法核实的风险影响显示为未知。

在原展示下点「确认第 1 项」「拒绝第 1 项」或「暂缓第 1 项」。选择部分项目时逐项操作，只有打算对所有项作同一决定时才用「确认全部」「拒绝全部」或「暂缓全部」。以实际显示的按钮为准。拒绝结束该项建议，暂缓只记录选择。复议时间要单独确认，复议触发时回到讨论。

要改参数，点 Telegram 的“回复”直接回复**原展示**，例如“第 2 项数量改为 0.02 BTC，其他项不变”。有疑问先回答澄清，等新展示后逐项核对并点按钮。文字“我确认”不能批准订单。要明确拒绝某项，请点该项的拒绝按钮。

若第一项和第二项已失效，第三项仍是“第 3 项”。只剩历史记录的展示没有按钮。已批准但还没开始发送时，如有「撤回第 1 项」可点它，也可点原展示对应项的拒绝按钮。撤回成功会取消原待办，不能撤销已发送的订单。已取消批准的项需要替换后才能再批准。复议绑定原暂缓项，替换其他项不影响它。原项被替换、批准或拒绝后，原复议失效。升级前没有项级信息的复议仍按提案检查。

收到 `pending_text` 后，处理前序文本或阻塞澄清。失败输入按原渠道回执处理。随后重新核对当前展示，发新请求或再点一次。系统、账户绑定和复议时间各自有确认入口。[处理失败输入和澄清](SESSION_CONVERSATION.md#处理被拒绝的确认)

Testnet 订单由用户独立批准。若当前展示已投递到原 Telegram Topic 并带有按钮，按所选项点击确认。用户也可通过下方的 HTTP 请求选择当前展示的 `view_ref` 和所选项的 `item_refs`。文字回复和模型均无 Testnet 批准权限。通过 HTTP 撤回尚未发送的批准时，对该项提交 `decision=reject`。

## 在本机读取和选择

以下示例适用于已经启动并配好认证的合成 core，且 Session 已有一份订单展示。`sid` 填 `session_ref`，`view` 填展示中的 `view_ref`，并安装 `jq`。读取展示后，请核对 `current`、`text` 和清单顺序，再执行确认命令。

```sh
order10() { mise exec -- pnpm --silent hrafn "$@"; }
order10 session "$sid" --view "$view"
first=$(order10 session "$sid" --view "$view" | jq -ce '
  select(.current == true) | .items[0] as $item
  | select($item.status == "proposed" and (.actionable_item_refs | index($item.item_ref) != null))
  | .approve | .args.item_refs = [$item.item_ref]') &&
  printf '%s\n' "$first" | order10 session "$sid" --request-id "demo-first-$view"
```

读取对应 `GET /v1/sessions/<session_ref>/views/<view_ref>`。提交对应 `POST /v1/sessions/<session_ref>`，使用 `Idempotency-Key`。确认正文使用以下结构。HTTP 展示读回的 `actionable_item_refs` 和 `approve.args.item_refs` 反映当前能批准的成员，`items` 按封存顺序列出完整成员及当前状态，`text` 保留封存原文及序号。提交前按原序号填写用户明确选择的子集。示例只批准原第 1 项，在其不可选时停止。订单确认事务会重新检查身份、前序文本、展示版本、执行模式、账户绑定、比例与撤单依据，以及已被更正的封存模拟账户观测。模型上下文中的证据更正后，已授权用户仍可通过 HTTP 明确批准独立订单依据仍有效的当前展示。

```json
{"kind":"record_order_confirmation","args":{"view_ref":"<view_ref>","item_refs":["<item_ref>"],"decision":"approve"}}
```

`approve`、`reject`、`defer` 都要求非空、无重复、完全属于该版本的 `item_refs`。批准返回 `approved` 和 `decision_ref`。每个批准项登记一条以 `ItemRef` 查找意图的 `submit_order` Job。被拒绝的确认会返回 `refused`。同一请求 ID 和正文重投返回原结果。相同 ID 配不同正文返回 HTTP 409。

创建展示用 `kind: order` 和 `items`，每项遵循 `OrderIntent`。部分修改用 `kind: replace_proposal_items`，并传 `proposal_ref`、`expected_view_ref`、`retained_item_refs` 和 `replacements`。保留、替换和移除必须互斥，合计覆盖全部旧项。保留项沿用原 `ItemRef`，替换项有新 ID。旧展示仍可读取。即使保留项还在，旧版本也返回 `stale_view`。全部拒绝请从当前展示明确选择 `reject`。

Session 工具 `get_proposal_view`、`create_proposal`、`replace_proposal_items` 和 `record_order_confirmation` 使用同一套 core 业务逻辑。`record_order_confirmation` 模型工具只接受 HTTP 输入。该渠道支持的自然语言确认绑定原用户输入和宿主持久快照。Telegram 回复可关联原展示以修改参数，决定由原卡按钮提交。core 提交前复核更新的用户消息、原输入、当前展示、绑定代次和计算依据。阶段 10 的批准止于登记待办，没有模型发单工具。[入口协议](../src/contracts/order-proposals.ts) · [审批事务](../src/trading/order-proposals.ts) · [Session 工具适配](../src/tool_runtime/order-proposals.ts)

## 在原 Hrafn Desktop 会话选择

在发布订单的回复中打开「查看订单提案」。右栏保留 Core 封存的原文，左栏按原序号列出各项。选择一项的「确认」「拒绝」或「暂缓」，核对项号和动作，再点「提交选择」。已批准且尚未开始发送的项可按同样流程撤回。用「选择回执」核对 Core 记录的决定。重开窗口仍可从原回复读回已受理的回执。切换会话或重启会丢弃只在桌面选中、尚未提交的选择。

消息结果可附带 `order_view_ref`。Desktop 用它读取封存展示，并将所选 `item_ref` 连同原 `view_ref` 提交给 Core。展示读回可附带 `revocable_item_refs` 和 `decision_receipts`。旧 Core 未提供 `order_view_ref` 时，桌面照常显示回复正文。

### A11 三项原生回放

在工作树根目录运行这两条命令。回放用本机真实 Core、隔离数据库及 `demo-open` 的合成持仓。Core 通过既有结构化指令生成 A11，原生 GPUI/Ely 窗口读取同一份封存展示并派发点击事件。

```sh
(cd desktop && cargo build --locked --offline -j 2 --bin hrafn-desktop --example window --features replay-gpu)
HRAFN_ORDER_CARD_FRAMES="$(mktemp -d "${TMPDIR:-/tmp}/hrafn-order-card.XXXXXX")" \
  mise exec -- node --disable-warning=ExperimentalWarning --import tsx --test tests/scenarios/session-cutoff-replay.test.ts
```

| 操作 | Core 持久结果 |
| --- | --- |
| 只选 BTC，切换会话，再重启桌面与 Core | 0 个决定，0 条提交待办 |
| 两次点击提交 BTC 确认，再重投同一请求 | 1 个批准回执，1 条 BTC 待办 |
| 拒绝 ETH，暂缓 SOL | 3 个回执分别对应 BTC、ETH、SOL，仍只有 1 条 BTC 待办 |
| 撤回 BTC 批准 | 原 BTC 待办取消，0 次订单尝试 |
| 先选 SOL 确认，再通过 Core 启用新系统版本，最后提交旧选择 | Core 返回 `binding_or_basis_changed`，无新增批准或待办 |
| 再次启动窗口，从原回复打开回执 | 读回 4 个已受理决定，0 个可批准项，0 次订单尝试 |

输出目录含原生 Metal 帧及 `evidence.json`，其中的会话、展示、项目和决定 ID 来自同一次运行。锁屏期间 Alma 和 Hrafn 的 Computer Use 窗口均返回 ID 0，尚未验证可见桌面的系统点击。真实模型在集成环境另测。[复跑场景](../tests/scenarios/session-cutoff-replay.test.ts) · [原生点击与持久断言](../tests/scenarios/order-card-desktop.ts)

## 重放与验收证据

在仓库根目录运行。测试会为 HTTP、Telegram 和模型替身启动本机回环，为每个场景创建隔离数据库并自动清理。

```sh
mise exec -- pnpm check
mise exec -- pnpm run test:order-proposals
mise exec -- pnpm run test:order-proposals-load
mise exec -- pnpm exec node --import tsx --test tests/recovery/order-*.test.ts tests/scenarios/order-*.test.ts
mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify order-proposals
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
| 1 | 2.21 [1.62, 11.54] | 2.12 [1.30, 5.41] | 139.19 [42.00, 250.45] | 424.99 [281.84, 628.64] |
| 2 | 2.37 [1.37, 5.17] | 2.93 [1.86, 9.47] | 148.00 [40.04, 259.80] | 534.03 [294.41, 860.04] |
| 3 | 2.88 [2.07, 14.88] | 3.10 [2.07, 12.42] | 200.91 [42.06, 353.56] | 695.90 [196.98, 1028.07] |
| 4 | 3.27 [2.33, 214.83] | 4.92 [3.06, 116.03] | 441.30 [382.07, 904.12] | 1519.06 [223.63, 2240.51] |
| 5 | 3.65 [2.75, 102.92] | 5.65 [3.28, 121.79] | 496.10 [354.90, 715.09] | 1319.33 [375.88, 1964.73] |

每格为中位数 [最小值, 最大值]。事务计时从 SQLite 的 `BEGIN IMMEDIATE` 到 `COMMIT`。HTTP 端到端包含本机 HTTP 请求直到结果读回。Telegram 包含更新轮询排队和持久结果可见等待，在测试夹具内计时。两端的启动顺序、等待机制和结果分布不同，这些数字用于描述合成回放。

故障测试分别在 core 写事务提交前和提交后回包前发出 `SIGKILL`。同请求重投恢复原结果或完成原决定，新请求重复确认同项被拒绝。恢复后均只有一条批准和一条待办。原 Topic 还验证被屏障拒绝的回调跨 core 重启仍返回原结果。[运行场景](../tests/scenarios/order-proposals.test.ts) · [自然语言恢复用例](../tests/recovery/session-conversation.test.ts)

## 补充验证与边界

上表来自 `d2530ec` 的本机并发回放。另跑五轮受控顺序，每轮各让 HTTP 和 Telegram 先提交 50 对，等首端回执后再提交另一端。500 对批准、项与待办的 ID 逐一匹配。另一次强制 Telegram 先提交的五轮合计 500 对，也只有 500 次批准和 500 个唯一待办。这两组受控顺序不用于比较延迟。

- [同话题自回复](../tests/scenarios/order-topic-feedback.test.ts)和[后到暂缓](../tests/recovery/order-feedback.test.ts)在旧候选 `d824dc6` 各留下一个错误待办。修订后，原批准收到 `pending_text`，两例均无待办。后到的拒绝或暂缓若也被屏障拦住，须从当前展示重新作出选择。重投旧请求仍返回原拒绝。
- [组合决定](../tests/recovery/order-choices.test.ts)覆盖整组回滚和原话题投递。[依据与按钮](../tests/scenarios/order-basis.test.ts)核对旧代次、撤单量价和状态、原序号及无键盘展示。[复议](../tests/scenarios/order-timer.test.ts)核对只修改其他项以及替换原项。用旧候选批准一项后强杀，换新版读取同库，原文、旧回执和首条待办未改变，另一项可独立批准。
- [CLI 验收](../.cursor/skills/verify-hrafn/features/order-proposals.md)使用真实进程和隔离库。确认第一、三项后重启，两条待办身份保持不变，第二项仍待选。错误参数、跨 Session、同 ID 异参和停服分别退出 2、9、10、11。中断与终止信号分别退出 130 和 143，运行目录均已清理。
- 真实模型经 CLI 使用合成账户测试了六条提示中未出现的说法。中间一笔等日线只暂缓第二项，倒序提到三个币种时分别登记批准、拒绝、暂缓。未来才决定和只问数量均未改动。撤回已批准项取消原待办。全部拒绝后追问只复述，未增加提案、提醒或发送尝试。这六次观察不能推算自然语言准确率。

阶段 10 只接受已绑定的合成账户。一次真实 Topic 演练中，系统在 695 毫秒内送达一份两项展示，CLI 读回的成员与展示一致。一次原生拒绝操作后等待六分钟，未查到与第二项匹配的决定，最后观察到两项均待选、零订单尝试。演练已停止，未重按或重发。真实按钮链路和用户评阅仍待验证。[此前真实联调](SESSION_CONVERSATION.md)覆盖固定提醒与引用追问。

未开启模拟时，确认只登记待办。开启后，展示会说明将尝试提交到本机模拟交易所。模式切换后须重新展示、确认。旧模式下的待办不会补发。见[模拟发送和核对](SIMULATED_EXECUTION.md)。
