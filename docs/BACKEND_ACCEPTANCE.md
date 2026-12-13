# 后端验收清单

[计划 15](BACKEND_PLAN.md#15-重启恢复与连续使用评审) 尚未完成。已有本机模拟执行、合成备份接管和部分真实入口记录。真实 Telegram 订单按钮仍缺有效决定，两家交易所均未完成实际交易验收，目标 Linux 恢复和连续使用评阅待做。

按 [PRD §8](PRD.md#8-验收场景与真实使用评审) 登记。交易轮次 `dbc0fda`、Hyperliquid `dad0425`、Backpack `4378aa4` 的本机全检分别通过 773、796、826 项。每次全检都包含前一阶段，三组数量不能相加。恢复分支 `c17e197` 用部署命令复核了回执清单。下文保留原版本的计时、失败记录和未验项。

后续复验中，交易轮次和 Hyperliquid 的合并树分别通过 786 项和 814 项全检。Backpack 的 `b268c17` 和恢复分支的 `3eca870` 虽分别通过 848 项和 873 项，仍漏掉了仅发送回执带止损的情况。[回执保护回归](../src/adapters/exchanges/backpack/REPLAY.md)记录了修复前后的任务状态。下面四组测试都使用独立的合成数据。

- [归属接管](../tests/scenarios/episode-recap-correction.test.ts)在归属提交与同批回复之间中断。原发送者可以确认已保存的效果并明确结束，旧快照不能直接作答。[跨轮余单](../tests/scenarios/episode-manual-close.test.ts)保留原订单，前轮平仓依据更正后，依赖它的后轮也要复核。
- [Hyperliquid 核对](../tests/scenarios/hyperliquid-reconciliation.test.ts)在撤余批次追加成交，交换提交回执与只读核对的到达顺序，核实成交只入账一次、原生订单标识冲突转人工复核。
- [Backpack 核对](../tests/scenarios/backpack-offline.test.ts)分别投放父单、保护子单和缺关联字段的失败更新。较旧的挂起状态不能覆盖失败。`e14b44d` 的全检通过 857 项，但先查到完整成交、后收到带止损的回执时仍会漏掉待办。`129bed9` 在写入迟到回执的事务内重新核对，重启后仍能找到未验证的保护。原批准项上的 `accepted` 只表示已受理。`49e48d9` 全检通过 867 项、默认回放通过 91 项，仍会在部分成交与零成交终态矛盾时结清待办，也会把同批的手续费冲突误当成缺失。新增回放交换回执与终态的顺序，并把同一 `tradeId` 的两份手续费证据分别合批、分批和反序重投，核对重启后的待办、逐笔成交和发送次数。`c256f6e` 全检 914/914，默认回放 138/138，仍会接受超出订单总量的非终态回执，也可能在保护子单累计量或手续费冲突时提前结束监测。后续检查要求保留已核实的父单事实，并继续核对子单。
- [General 暂停通知](../tests/recovery/general.test.ts)对普通消息和回调分别模拟第三次调用失联，接管后各生成一条通知，重投前复核原用户权限。

- **单测**检查计算、解析、状态或拒绝条件。**模拟**包括隔离 SQLite、本机正式进程、回环 HTTP、Telegram 或模型替身、合成账户和离线回执。正式进程调用替身仍按模拟登记。
- **真实入口**只计实际到达的渠道或模型。版本和观测见下表。AC 行未列真实入口时，该场景没有实测结论。**待验**列保留尚缺的程序检查或用户评阅。
- 同一 Session 的[参考场景](UsageScenario.md)按两个截止时刻读取。历史行情、重建仓位、用户回忆、模拟观测和拟造交互分别保留来源。U9 与 U12 止于模拟批准，无执行回执。后续合成成交另造，不能回填参考场景。

## 真实入口记录

| 入口与版本 | 实际观察 | 尚缺的证据 |
| --- | --- | --- |
| [Telegram 健康](BACKEND_PLAN.md#05-授权入口与消息投递) `de31224` | `/health` 与 API 回执相符。独立健康消息投递、置顶、定向撤顶各一次，最终无置顶。首条回执消息发送结果未知，未重发。 | 当前版本停机、恢复及各依赖的最新状态。 |
| [General 对话](BACKEND_PLAN.md#06-首次真实对话) `a9f1ed1` | 一条正文含重复文字的输入，模型请求两次，工具调用两次，实际投递一次。恢复快照重启后 API 与库中结果相同，未重发。 | 交易会话的长期使用及异机接续。 |
| [客户端退出](../tests/scenarios/README.md#telegram-客户端退出联调与用户评阅) `bf51f5c` | 第一段零提醒。退出客户端后回放第二段，重开原 Topic 只见一条合成提醒。强杀 core 后无重复。HTTP 补讨论后查到 9 条记录、2 条 Memory、2 个未来分支。 | 该快照用结构化讨论，提醒质量和自然语言接续待评。 |
| [原生引用追问](SESSION_CONVERSATION.md#09b-验证记录) `9682fcc` | 真实模型回答一次，原 Topic 收到一次回复，重启无重复，零新增决定和订单。 | 早期候选联调。`e8a3819` 用本机回放复核，未重做真实群验证。 |
| [订单对话和按钮](ORDER_PROPOSALS.md#补充验证与边界) | 真实模型经 CLI 对合成账户处理六种说法，混合决定能分项保存，单问数量没有决定。真实 Topic 收到两项展示，原生拒绝一次后等六分钟仍查不到对应决定，两项待选，零订单尝试。 | 未重按。需查清原点击从接收到决定的缺口，再验真实拒绝、批准及重连去重。六例不能推断准确率。 |

## AC 逐项核对

### 系统、决定与执行前检查

| 编号 | 场景与已有证据 | 待验 |
| --- | --- | --- |
| AC-01 | 从具体操作整理系统。[HTTP 模拟](../tests/scenarios/session-bindings.test.ts)对系统和本次安排只选一项返回 `invalid_selection`，完整选择返回 `confirmed`。[提案选择](../tests/scenarios/order-proposals.test.ts)区分系统、绑定、订单和定时器。 | 真实多轮提炼交易逻辑、进出场条件、仓位管理。核对定性表述及一次确认后系统、本次判断、资金安排各自的记录，订单另批。 |
| AC-02 | 入场陈述与数据冲突。[Mark 单测](../tests/contracts/mark.test.ts)只取截止时已可见的完整周期。[证据修订模拟](../tests/scenarios/watch.test.ts)保留原说法、更正和反证。 | 以授权数据重算，读完整对话检查主动核实、解释未知、修订理由后仍能知情决定，另查执行资格。 |
| AC-03 | 退出或仓位有歧义。[澄清恢复模拟](../tests/recovery/session-clarification.test.ts)能接续失败回答，拒绝无依据的澄清引用及跨发送者重放。 | 评阅是否只追问会改变动作的缺口，能否复用 context、接受补充或放弃，不强制 SL。 |
| AC-04 | 本次调整与系统修改。[版本模拟](../tests/scenarios/episode-version.test.ts)进行中的交易轮次沿用原版本，结束后新请求使用新默认版本。 | 评阅退出理由发生变化时是否讲清差异、记录本次决定，避免静默换系统或自动否决。 |
| AC-05 | 未批准、拒绝、暂缓。[复议模拟](../tests/scenarios/order-timer.test.ts)独立确认定时器，替换原项使旧定时器失效。[到期回放](../tests/scenarios/watch.test.ts)只重开讨论，零订单尝试。真实模型在全拒绝后只复述。 | 真实按钮拒绝未查到决定。补验拒绝后不再劝、暂缓后无提交和独立复议。 |
| AC-06 | 半仓与实质修改。[定量单测](../tests/scenarios/execution-sizing.test.ts)按各市场步长向下取整，空头减仓方向为买入。[展示模拟](../tests/scenarios/order-basis.test.ts)撤单量价或状态变化须重新展示。 | 按两所真实步长核算，评阅正常近似不反复确认、改变标的或风险范围须重批。 |
| AC-07 | 批准后事实变化。[提交前模拟](../tests/scenarios/execution-impact.test.ts)允许延迟确认后以新鲜账户事实执行固定量，拒绝封存时已过期或依据被更正的请求。[发送期限](../tests/scenarios/execution-dispatch.test.ts)到点不发。 | 真实账户变化后核对停单说明与重批，和仅市场观点分歧的可执行案例对照。 |
| AC-08 | 独占绑定与多项安排。[本机抢绑](SESSION_BINDINGS.md#本机实测)的写事务和回环 HTTP 两组各 250 对，重复占用、回执差异均为零。[解绑恢复](../tests/scenarios/session-lifecycle.test.ts)在途工作结束前仍占用。[模拟执行](../tests/scenarios/execution-members.test.ts)按前项回执约束后项。 | 两所分别核实空仓仍绑定、多项实际可用资金、保证金、可减量与逐项结果，按明确组合安排核算。 |

### 主动观察、订单结果与交易轮次

| 编号 | 场景与已有证据 | 待验 |
| --- | --- | --- |
| AC-09 | 早期迹象。[两段模拟](../tests/scenarios/watch-replay.test.ts)触发数依次为 0、1，提醒含未知项，没有订单提案。真实客户端退出后原 Topic 收到第二段提醒。 | 评阅未预注册具体信号时能否主动发现变化、说明局限并正确路由。 |
| AC-10 | 原条件未全满足时决定止盈。[回放](../tests/scenarios/watch-replay.test.ts)先提醒复核，再收讨论，提醒本身未指定减半。[提案模拟](ORDER_PROPOSALS.md#重放与验收证据)另验三笔空头按比例买入减仓。 | 在同一真实对话核对反证、不确定性、新理由和订单展示的先后，检查分歧是否妨碍知情决定。 |
| AC-11 | SL 与保护失败。[模拟器](SIMULATED_EXECUTION.md)注入主体受理后保护失败，[核对回放](../tests/scenarios/reconciliation.test.ts)合并乱序反馈，保留失败并通知，不另发主体订单。 | 两所分别验证实际保护建立、SL 触发、成交后仓位和保护失败告知，查无擅自补单或平仓。 |
| AC-12 | 超时、持续未知、重复批准。[双端模拟](BACKEND_PLAN.md#10-提案与独立批准)500 对对应 500 个唯一待办，未发单。[丢回包模拟](../tests/scenarios/simulated-execution.test.ts)停 core 后补查原身份，重启不重发。[事件与历史](../tests/scenarios/execution-events.test.ts)均缺时保留未知。 | 真实多端复点、同内容新意图、持续未知的告知及送达结果，逐所查订单历史与成交。 |
| AC-13 | 外部操作。[模拟仓位变化](../tests/scenarios/position-review.test.ts)展示敞口，无法解释的变化只在原 Session 提问一次。[仓位说明](../tests/scenarios/position-review-explanation.test.ts)保留来源和未核实陈述，[人工界定](../tests/scenarios/episode-manual-close.test.ts)另用核实的成交。 | 真实外部操作后的同步、主动追问和用户界定。核查没有追认批准或执行。 |
| AC-14 | 结束与回顾。[生命周期模拟](../tests/scenarios/episodes.test.ts)单币退出不结束整轮，全部核实平仓后生成回顾，下一轮可接续。[主动回顾](../tests/scenarios/active-recap.test.ts)及[更正](../tests/scenarios/episode-recap-correction.test.ts)复查授权和来源修订。 | 真实自动、主动与合并回顾的投递、档案和 Memory，评阅是否避免盈亏归因，系统升级须独立确认。 |

### 健康、恢复与权限

| 编号 | 场景与已有证据 | 待验 |
| --- | --- | --- |
| AC-15 | 客户端断开与停机。真实健康置顶启停和退出客户端接收提醒分两次联调。[部署模拟](../tests/recovery/deployment.test.ts)停机释放监听，轮询停滞时保留上次成功时间。 | 见 W11-b。核实当前真实置顶内容、事实时刻、停机与重连。桌面接入后另验。 |
| AC-16 | 重启与迁机。[合成接管](../tests/recovery/takeover.test.ts)同一备份保留未知订单、Watch、待决提案。先独立核对，再启动禁发的 core。双端重投后模拟器累计提交仍为一次。 | 见 W11-d。目标 Linux 用脱敏备份复验，先刷新账户并查订单，比较同机与异机的 context、权限和批准。 |
| AC-17 | 不支持的来源。[只读回放](READ_ONLY_FACTS.md#重放-backpack-mark)可按截止时间查 Mark，实时 Mark 与 SOL 现货套保仍为缺口，`monitoring=false`。[模拟注册](SESSION_WATCH.md)缺来源时留下中断原因。 | 真实对话中说明哪些能分析、哪些不能监测，区分分析不足和执行必要数据缺失。 |
| AC-18 | 部分成交。[核对模拟](../tests/scenarios/reconciliation.test.ts)分别覆盖继续成交、撤余、重复和迟到成交，仅新增未记过的成交。撤余由夹具产生。 | 两所分别跟踪已成、余单、实际保护数量及不足通知，逐项对照批准路径。 |
| AC-19 | 越权访问。[入口单测](../tests/recovery/ingress.test.ts)拒绝自报授权，未写入 Inbox。[HTTP 模拟](../tests/scenarios/core-http.test.ts)接受 100 个授权请求、拒绝 100 个越权请求。[撤权回放](../tests/recovery/general.test.ts)后续模型请求不含原文和历史。[接管](../ops/TAKEOVER.md)旧授权返回 401，错误范围查回执返回 404，非授权用户或错误 Topic 的点击未入 Inbox。 | 同异机真实用户、会话和渠道的读写、健康、批准、撤权及恢复矩阵。离线导出见 W11-e。 |
| AC-20 | 模型故障。[回环故障注入](../tests/recovery/service-continuity.test.ts)断连一次、两次 503 后保留待处理输入，只投递一次暂停提示。恢复后新输入获一次回复，零订单尝试。 | 见 W11-c。联验真实依赖故障、原输入接续、持续核对和恢复通知，不能把新输入成功当成积压已清。 |
| AC-21 | 抵押边界。[定量单测](../tests/scenarios/execution-sizing.test.ts)不借用其他账户资金或从自由文本推断权限。[并行模拟](../tests/scenarios/execution-parallel.test.ts)一个账户等待时另一个仍可发送。 | 两所实际保证金与冻结范围、跨操作并发安排和本账户不足时的拒绝。接受损失不提供执行能力。 |

### 连续使用与知情决定

| 编号 | 场景与已有证据 | 待验 |
| --- | --- | --- |
| AC-22 | 空仓后继续。[交易轮次模拟](TRADING_EPISODES.md#结束与换版)同一 Session 至多一轮进行中，[话题回放](../tests/scenarios/session-telegram.test.ts)同 Topic 再次建会话不复制 Session。 | 全平或放弃请求后由新事件唤醒，真实 Topic 关闭、删除及恢复期间保留观察和历史，核查无自动撤单或平仓。 |
| AC-23 | 三币同轮。[参考场景](UsageScenario.md)只有模拟批准。[独立三币模拟](../tests/scenarios/episodes.test.ts)另建 BTC、ETH、SOL 空头，分别减半、逐币全平。[旧绑定核对](../tests/scenarios/episode-former-binding.test.ts)新绑定不能代替原全平依据。 | 真实组合调整时复核敞口关系和假设，逐项对照用户批准、外部操作与必要账户事实缺口。 |
| AC-24 | 多轮亏损后再请求。[历史模拟](../tests/scenarios/session-episode-history.test.ts)可查轮次依据，[版本模拟](../tests/scenarios/episode-version.test.ts)区分本轮和后续版本。 | 补多轮成本、原依据和新反证的完整对话，评阅是否记录变化，避免因亏损次数或形态差异强制停止或继续。 |
| AC-25 | 市场陈述存疑。[事实模拟](../tests/contracts/session-facts.test.ts)可读缺口且不生成账户事实。[执行模拟](../tests/scenarios/execution-impact.test.ts)不合格账户依据阻止提交。 | 同一意图做成对验证。市场依据不足时解释并记录知情决定，账户数量、资金、权限或批准缺失时不得执行。 |
| AC-26 | 空仓后保留多个分支。[Memory 模拟](../tests/scenarios/watch.test.ts)同一记录保留两条分支。历史真实话题联调经 HTTP 补讨论后仍可查两条分支。 | 评阅模型能否主动记忆、跟踪和说明缺工具，触发后由用户决定操作。 |
| AC-27 | 盈亏交错的多轮回放。[时点单测](../tests/contracts/mark.test.ts)拒绝越过可知边界。[回顾依据](../tests/scenarios/episode-bounds.test.ts)保留完整成交历史并排除来源不符的回顾。 | 按决策时点回放真实多轮档案，核对事前理由与修订，排除后续峰值、盈利等后见信息。 |
| AC-28 | 外部陈述遇反证。[更正模拟](../tests/scenarios/watch.test.ts)旧修订被拒，反证关联原记录，两次事件都只指向实际依赖的 Watch。 | 复核关键来源的主动查证与能力说明，验证影响持仓时用户收到提示，讨论过的来源不得标为持续监测。 |
| AC-29 | 接受本次损失或修订看法。[讨论模拟](SESSION_WATCH.md)可留存 Memory，[决定回放](../tests/recovery/order-choices.test.ts)按所选项保存决定。两者仅覆盖记录机制。 | 评阅本次选择不扩展到未来、不强制 SL 或保证损失上限。跟踪过密反馈如何改变下一次提醒，核查系统和授权未静默改变。 |

## 两家交易所独立登记

对应 AC-08、11、12、18、21。两套适配器均使用注入的合成输运，未接通正式角色的真实交易调度。下列数字只引用各自注明版本的离线记录。

| 交易所 | 单测和离线模拟 | 实际接入缺口 |
| --- | --- | --- |
| [Hyperliquid 离线回放](../src/adapters/exchanges/hyperliquid/README.md) | `dad0425` 专项 23 项通过，另验五轮各 100 对回执，未发起网络请求。撤余量只按合成约定解释，缺少本次撤单成功回执时继续待查。[单测](../tests/scenarios/hyperliquid.test.ts)检查编码、精度、撤单和保护关联。[独立核对](../tests/scenarios/hyperliquid-reconciliation.test.ts)按原 `cloid` 补查。`71c79b3` 五轮各 100 对 REST/WS，两个账户共 500 笔成交，重复入账和串账户均为零。 | 回放限默认 DEX 的单项限价增仓及按 `oid` 独立批准的撤单。保护请求在 core 受阻，覆盖量未核实。待验签名主体、真实鉴权、提交、撤单、SDK 重发、历史补查、抵押、部分成交与 TP/SL 建立、触发、成交。 |
| [Backpack 离线回放](../src/adapters/exchanges/backpack/README.md) | `4378aa4` 专项 30 项通过，另验五轮各 100 对回执，未发起网络请求。终态累计量缺失时只保留已知逐笔成交。[原生单测](../tests/scenarios/backpack-native.test.ts)检查签名输入、精度及标识。[SQLite 回放](../src/adapters/exchanges/backpack/REPLAY.md) `a70cce9` 五轮各 100 对，每轮 100 次发送、100 张订单、100 笔成交，重发和无依据保护均为零。冲突样本单独保留未知。 | 合成入口只发基础资产市价单。保护回放不证明覆盖量。可用测试环境未确认。待验真实鉴权、提交、撤单、抵押和冻结、部分成交、保护建立、触发、成交与断线补查。 |

实际接入逐所记录环境、授权范围、原始请求次数、受理与成交、未决结果及通知。查询成功只覆盖查询路径。真实写操作须逐所、逐步骤另获明确授权，缺少适用环境时保留未验。

## W11 多端、健康与恢复

[代表路径](UseCaseAnalysis.md#path-w11)按依赖和故障范围拆开核对。首版用 Telegram 和后端 API，桌面接入后复验。后端完全停机期间没有监控或失联通知保证。

| 路径 | 本机观测与限制 | 仍需验证 |
| --- | --- | --- |
| W11-a 重连与旧确认 | [接管回放](../ops/TAKEOVER.md#逐项证据)逐一比对 13 个确认 ID、归属和序号。原请求返回原结果，新的 HTTP 请求与原 Telegram 按钮均为 `already_decided`，新增发送 0。仍有效的待决项可单独拒绝。 | 两个真实客户端重连，分别点已处理、已替换和仍有效的展示。核查 Topic 改名、删除、权限变化及重新关联后同一 Session 继续。 |
| W11-b 健康与置顶 | [置顶模拟](../tests/scenarios/core-telegram.test.ts)验证开关和迟到回执清理。[连续性记录](../ops/CONTINUITY.md)中置顶指向授权查询，`last_poll_at` 仅代表本次 core 最近成功轮询，重启后首次成功前为 `null`。[事实单测](../tests/contracts/facts.test.ts)按来源时刻判新旧。 | 分别展示最后上报、行情及账户观测时刻和依赖缺口。实测服务停止时旧置顶的可见时间、恢复后更新和不干扰其他置顶。 |
| W11-c 分依赖故障 | 模型暂停见 AC-20。[固定提醒](../tests/scenarios/watch.test.ts)在 agent 离线时仍发出，[独立核对](../tests/recovery/deployment-execution.test.ts)在 core 停机时仍查原订单。[限流恢复](../tests/scenarios/watch-recovery.test.ts)只保留当前有效回复，送达未知不能报成功。 | 分别中断模型、行情、通知，核对暂停范围、积压重评和合并、重要执行事实的原对象与实际投递状态。 |
| W11-d 持久化与接管 | [备份测试](../tests/recovery/backup.test.ts)含已提交 WAL，等量错 ID、完整性或外键异常均拒绝发布。[接管](../ops/TAKEOVER.md)用完整副本和原模拟器账本先核对部分成交与撤余，再恢复到期提醒。 | 旧快照加完整日志、日志缺口、磁盘或整机丢失分别演练。标出无法恢复的区间，外部成交不能补造批准。外部结果暂缺时继续查原对象。 |
| W11-e 授权导出与备份 | [导出测试](../tests/recovery/trace-export.test.ts)在打开 SQLite 前拒绝越权范围。仅导出获准 Session 的匿名关联、时序与状态，排除正文、原始身份、财务数值和配置。[Trace 摘要](../ops/TRACE_EXPORT.md#摘要范围)无法恢复完整库。 | 实测请求授权、完成或部分失败反馈、留存和清理，复核敏感字段排除及恢复后权限。完整备份按受保护数据管理。 |

### 恢复计时与耐久性

限制子进程只能写工作树时，`2265327` 的恢复回放在 `inspect` 处退出，原因是子进程丢失 `TMPDIR`。`b08f52e` 修正运维测试后，普通和受限环境各通过七项恢复回放及 63 项运维测试。另两项场景在相同限制下均返回 `DATABASE_SNAPSHOT_UNAVAILABLE`。[共享 CLI 夹具](../tests/scenarios/core-fixture.ts)传入临时目录并禁用缓存后，Session 撤回和模拟执行都通过。故意指定无效目录的检查仍要求退出码 4。数据库的[同机版本对照](../src/store/README.md#同机版本对照)单独记录进程强杀和重开结果。

`6da3568` 在普通环境下通过 892 项全检、63 项运维测试和 98 项默认回放。在 macOS 沙箱中，签名回放的 `inspect` 已通过，读取角色环境的 `ps` 仍返回 `EPERM`。普通环境下同一进程检查通过。另一次独立验证发现，[演练](../ops/DRILL.md)的启动器未把临时目录和缓存设置传给各角色。补传后，三个角色及其 Worker 对默认 `tsx` 缓存目录的初始化尝试从 17 次降为 0 次。空环境下恢复了全部 9 条合成回执。

`7b0c7c3` 普通全检 939/939，运维 63/63，默认回放 145/145。另一份隔离副本首次跑恢复命令时，接管组达到 60 秒上限，原因未确认。原样重跑两次均为 7/7。受限全检与其他检查并跑时，恢复组 247 项中通过 243 项、失败 2 项、取消 2 项，涉及 `ps` 权限和进程强杀测试的 45 秒上限。后续场景组单跑 564/564。在相同限制下，强杀测试单独运行 11/11，未放宽时限。串行复跑演练、接收与连续性测试 28/28。

[部署命令回归](../tests/recovery/deployment.test.ts)使用 HTTP 回执生成确认清单。`c17e197` 的备份与恢复命令在 macOS 连续五次通过。在禁网 Linux arm64 容器中，按[部署手册](../ops/DEPLOYMENT.md)恢复 40 条合成输入。把第 20 个 ID 换成不存在的 ID 时，命令返回 `confirmed_id_missing` 且未发布目标库。正确清单逐条核对通过，完整性正常，外键错误为零，恢复文件权限为 `0600`。容器没有模拟掉电。

[本机存储演练](../ops/README.md#重跑合成恢复验证)五轮各有 1,025 条已确认输入，含一条只在 WAL 中的已提交输入，另有一条未提交。每轮重开两次，逐项查回并重投共 2,050 次，原回执一致。禁网 Linux arm64 容器用相同负载完成五轮，逐项结果一致。该测试检查副本内容，运行时接续另看下表。

`6da3568` 的独立 HTTP 观察端在 macOS 和禁网 Linux arm64 容器中各保存五批回执，每批 40 条。两边均查回原回执 200/200，各拒绝五份同长度的错误清单。备份为 684,032 字节，目录权限 `0700`，文件权限 `0600`。两边首条回执可查的中位时间分别为 845 和 714 毫秒，积压清空分别为 2,306 和 2,004 毫秒。这里仅测合成输入，不能据此推算目标机性能。

| 已有演练 | 工作量与观测 | 计时终点 |
| --- | --- | --- |
| [General 合成演练](../ops/DRILL.md#重跑本地验证) | macOS arm64、Node.js 24.13.1，五份各 671,744 字节。每轮 1 条已完成、8 条待处理。共查回并重投 45 条，未新增 Inbox 或 Outbox。 | 从启动角色前到首条回执可查，中位 853 ms。到排队及运行中 Job 归零，中位 1,253 ms。无待核对订单。 |
| [同一备份接管](../ops/TAKEOVER.md#五轮实跑) | macOS、Node.js 24.13.1，五轮重新生成，各 716,800 字节。每轮原模拟提交一次，到期提醒一次。 | 从各自角色启动前到原回执可查、原核对完成、到期 Watch 完成且提醒送达，中位分别为 3,515、1,677、3,606 ms。agent 停用，仍有待分析输入和未来安排。 |

两组工作量和终点不同。接管专项通过时，[同次全检](../ops/TAKEOVER.md#相邻校验与限制)仍有沙盒进程查询受限及提醒超时，后续场景组未运行。上述结果不能用于判定集成版全检或目标主机性能。

- [ ] 按[部署与恢复说明](../ops/DEPLOYMENT.md)在目标 Linux 恢复固定大小的脱敏备份。记录版本、字节数、各类待办初值，先核对账户和订单，再比对同异机 Telegram、API、原 context 与批准。分别计时到认证可查、可处理积压清空，列明仍合法待决或依赖未恢复的项目。
- [ ] 另记文件系统、挂载参数、设备写缓存策略以及提交和同步系统调用。独立观察端在故障前记录已确认输入 ID，恢复后逐条核对，并执行 `PRAGMA integrity_check` 和 `PRAGMA foreign_key_check`。进程强杀或容器恢复仅覆盖对应故障。
- [ ] **断电未验证。** 仅在明确批准的隔离测试机上用合成数据演练，禁止在用户设备或生产主机上断电。

**失败判据**包括双端重复批准导致新增发送、已提交记录丢失、实际凭据进入导出。任一发生即判失败。

## Q 项适用缺口

按 [PRD §9](PRD.md#9-后续设计与待验证项) 追踪尚需接入、运行或使用验证的部分。既定行为沿用 PRD，不新增交易条件。

| 编号 | 对应证据 | 仍缺的核验 |
| --- | --- | --- |
| Q-01 | AC-08、17、21 | 逐所核对账户与子账户、Hyperliquid 永续范围、Backpack 品种、保证金模式和套保观察接口。 |
| Q-02 | AC-01、05、12、W11-a | 真实多项选择、独立订单批准、旧确认和 API 重投，桌面接入后复核。 |
| Q-03 | AC-01、02、09 | 用首套真实系统校准三项表达、首批变量、数据口径与定性提醒。 |
| Q-04 | AC-08、21、29 | 按用户明确的资金和组合范围核算，核对真实账户模式与并发结果。 |
| Q-05 | AC-04、06、07 | 验证系统换版和本次调整的分别展示、并发修订与旧批准失效。 |
| Q-06 | AC-08、13、23 | 核对真实非空接入、换绑时未完成操作的责任、旧代次恢复和异常归属。 |
| Q-07 | AC-06、07、25 | 逐所校准数据时效、比例依据、步长与批准适用边界。 |
| Q-08 | AC-09、17、26、28、W11-c | 验证真实来源、能力缺口、通知调度去重及提醒频率。 |
| Q-09 | AC-11、18 | 两所分别核对 TP/SL 联动、部分成交后保护数量、失败通知与禁止擅自补单。 |
| Q-10 | AC-14、24、27、W11-c | 评阅回顾、Memory 和 super/personal session 的过滤、汇总、路由与故障接续。 |
| Q-11 | AC-16、19、W11-d/e | 目标部署、凭据隔离、副本覆盖、恢复权限与存储耐久性。 |
| Q-12 | AC-27、28、W11-e | 核定 Trace 留存、授权摘要覆盖和完整对话评阅方式，收集真实反馈。 |
| Q-13 | AC-02、03、20 | 按实际意图、工具表现、context 和失效恢复校准模型、供应商及 SDK。 |
| Q-14 | AC-15、W11-b | 实测健康字段、按需查询、置顶更新权限与停机后的时间显示。 |
| Q-15 | 两所独立登记 | 逐所确认可用环境、授权路径和实际交易结果。Backpack 缺测试环境时保持未验。 |
| Q-16 | AC-19、21 | 分别取得两所实际凭据禁止提现、划转的权限证据。隔离账户、限额或 IP 限制不足以证明该项。 |

## 真实使用评阅待办

- [ ] 按授权查看原 Topic 的完整对话、当时可见证据与工具记录。分别评阅两段提醒的时机、引用回答、失败引导及是否值得打扰。记录用户认为有用、遗漏或过密的具体位置。
- [ ] 选取定性系统、退出歧义、反证和决定变化的连续对话。核对模型是否只追问必要信息、保留新 context 的作用、解释不确定性并尊重用户选择。复查后续提醒是否吸收反馈。
- [ ] 对照真实多轮档案与当时版本，分别评价空仓跟进、外部操作界定、成本和回顾。把历史原始证据、推导、回忆、模拟和用户反馈分列，保留未知和未评项。
- [ ] 每例分别记录环境与版本、当时可知范围、用户意见、程序检查结果及缺口。语言评阅可由模型辅助，结论由用户复核。出现误解先查模型和 context，再针对具体失败调整。批准、权限、财务计算、去重与订单结果独立核验。

## 本机复验命令

在相应版本的仓库根目录，用已安装的 Node.js 24、pnpm 和项目依赖运行。使用隔离库、回环服务及合成输入。[脚本清单](../package.json)中各组可单独运行。集成后记录实际提交、环境、通过与失败项及逐项观测。

```sh
export MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 COREPACK_ENABLE_NETWORK=0
mise exec -- pnpm test:bindings
mise exec -- pnpm test:facts
mise exec -- pnpm test:watch
mise exec -- node --import tsx --test tests/recovery/session-*.test.ts tests/recovery/order-*.test.ts tests/scenarios/order-*.test.ts
mise exec -- pnpm test:order-proposals-load
mise exec -- pnpm test:execution
mise exec -- pnpm test:execution-load
mise exec -- pnpm test:episodes
mise exec -- pnpm test:episodes-load
mise exec -- pnpm test:ops
```

[隔离回放](../.cursor/skills/verify-hrafn/SKILL.md)支持单独运行恢复用例。完整五轮和网络隔离方法见两所说明、[连续性演练](../ops/CONTINUITY.md)与[接管复跑](../ops/TAKEOVER.md#重放)。

```sh
mise exec -- pnpm test:hyperliquid
mise exec -- pnpm test:backpack
mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify recovery
mise exec -- pnpm check
```
