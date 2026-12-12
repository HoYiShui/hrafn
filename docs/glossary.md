# 术语表

本文是 hrafn 的 canonical vocabulary，映射现行领域词汇，不新增产品行为。
In code 定位实际 SQL 表、品牌类型或 DTO；映射不代表 runtime 已实现，也不虚构同名实体类。
Replaces 是旧称的迁移映射，仅排除该词的错误领域用法。已持久化名称只能随明确迁移更名。
定义依据 [DomainModel](DomainModel.md)、[Architecture](Architecture.md)、[PERSISTENCE](PERSISTENCE.md)、[SQL](../src/store/schema.sql) 与 [协议](../src/contracts/protocols.ts)。

## 领域与对话归属

### TradingSystem · 交易系统
有独立身份的交易逻辑，不随会话结束而消失；一个系统同时至多一个 active Session。
In code: `trading_systems`; `SystemRef`, `SystemContent`。
Replaces: 把系统称为策略会话、把 TradingSession 当作系统身份。

### SystemVersion · 系统版本
归属 TradingSystem 的已确认定义及适用范围；轮次固定其适用版本，升级不隐式覆盖旧轮次。
In code: `system_versions`; `SystemVersionRef`, `SystemVersionIntent`。
Replaces: 无版本身份的策略快照、以当前系统正文代替历史适用版本。

### TradingSession · 交易会话
系统的持久对话、确认及事件恢复入口，可包含多个先后结束的交易轮次；独立于 Telegram Topic，渠道路由不定义会话身份。
In code: `trading_sessions`; `SessionRef`。
Replaces: Topic ID 当会话 ID；用 Session 指单次模型调用、单个交易假设或一轮持仓生命周期。

### ConversationScope · 对话归属
运行记录共享的归属；单人实例 General 全局唯一，session scope 与真实 TradingSession 一一对应。
In code: `conversation_scopes`; `ConversationScope`, `ConversationScopeRef`。
Replaces: 为全局查询伪造 TradingSystem 或 TradingSession、用可空 Session 隐含 General。

### TradingEpisode · 交易轮次
一次完整参与经历，可含多个仓位；Session 同时至多一个 ongoing 轮次，全部仓位核实平掉后结束。
In code: `trading_episodes`; `EpisodeRef`。
Replaces: 指完整参与经历时的交易尝试、业务交易、一桩交易；按币种拆轮次或以 tradeId 充当轮次 ID。交易所原生 tradeId 字段保留原义。

## 提案、展示与确认

### Proposal · 提案
在 Session 内组织具体意图项的身份，覆盖订单、系统版本、绑定、安排与讨论定时器。
In code: `proposals`; `ProposalRef`, `ProposalDraft`。
Replaces: 把整份聊天回复或执行队列当作提案身份。

### ProposalView · 提案展示
先建立未 seal 的 draft 并装入成员，再 seal；sealed 后不可变。确认指向展示版本及所选项，不能漂移到新展示。
In code: `proposal_views`, `proposal_view_items`; `ViewRef`, `Selection`。
Replaces: 无版本的确认卡片、把所有草稿从创建起描述为已密封的不可变展示。

### ProposalItem · 提案项
具体操作意图的唯一来源；意图不可变，批准和执行进度是从属事实，替换或拆并保留旧项身份与关联。
In code: `proposal_items`; `ItemRef`, `ProposalItemDraft`。
Replaces: 复制该意图的 ExecutionOperation，以及把普通 operation、执行腿或 leg 用作该领域实体的替身；不禁外部 venue leg。

### ProposalDecision · 提案决定
持久化真实用户对确定展示和完整所选项的 approve、reject 或 defer，以及系统接受或拒绝结果；defer 不授予批准。
In code: `proposal_decisions`, `proposal_decision_items`; `DecisionRef`, `DecisionReceipt`。
Replaces: 以消息已读、投递成功或系统拒绝代替用户批准或用户拒绝。

### UserInputRef · 用户输入引用
宿主入口鉴权并持久化后才能使用的引用；品牌本身不证明认证或批准，还须核验当前输入、scope 与权限。Watch 不能批准。
In code: `inbox_events`; `UserInputRef`, `GeneralUserInputRef`。
Replaces: 以任意 input ID、历史用户消息或同 Run 成员资格冒充当前用户授权。

### ClarificationRef · 阻塞澄清引用
同一 Inbox 用户输入持久化 needs_clarification 后的引用，不另建实体；关闭须核验新用户依据。协议区分无需修改的澄清、放弃请求及业务修改后的关闭；涉及修改时须核验已提交效果。
普通澄清回复可将 Outbox 与 processed 同事务入库，不必等待网络投递成功；普通 done 不能覆盖阻塞澄清，关闭也不等于批准。
In code: `inbox_events`, `outbox_messages`; `ClarificationRef`, `ClarificationClosures`, `ClarificationResolutionArgs`。
Replaces: 用普通回复、记忆保存或网络送达自动解除提案确认屏障。

## 账户、绑定与执行

### Account · 账户
由交易所、网络及真实账户或子账户标识确定的身份，更换 API key 不产生新账户；可读授权与执行批准分开，凭据配置引用不是密钥正文。
In code: `accounts`; `AccountRef`, `AccountFacts`。
Replaces: 把 Session、账户别名或一次绑定当作真实账户身份。

### AccountBinding · 账户绑定
Session 与账户的独占关系；active → closing → closed，closed_at 为空时两端均排他。解绑后才能显式新绑定，空仓不自动解绑，交接保留历史事实。
In code: `account_bindings`; `BindingRef`, `BindingIntent`。
Replaces: 原子换绑、自动抢占；以持仓为空、租约过期或清除内存指针代替解绑完成。

### Position · 持仓
交易所查询或推送的账户事实；没有本地 Position 实体表，原始持仓观测可存入 context，不建立自有持仓生命周期引擎。
In code: `context_records`; `AccountFacts` 的 `positions` 查询 DTO。
Replaces: 本地 Position 实体、Reservation 预占余额、通用操作额度；把估算余额或 ProposalItem 当成实际持仓。真实交易所冻结事实仍可记录。

### OrderAttempt · 订单提交记录
保存具体项的真实请求和提交状态；发送前持久化 operation_key，技术重试沿用同一项内子操作身份，未知结果先补查。
当前 SQL 所有行 client_order_id 均 NOT NULL，没有取消分支允许 NULL 的例外；协议取消意图引用 OrderRef，不要求 place 专属数量、方向或价格。
In code: `order_attempts`; `AttemptRef`, `OrderIntent`, `SubmissionOutcome`。
Replaces: 以新的 client ID 把技术重试包装成新业务意图；不禁合法字段 operation_key 或技术 retry_of。

### Order · 订单
交易所实际订单事实，按账户及交易所命名空间中的原生 ID 去重；外部订单可无 attempt_id，首次人工归属不追认为 hrafn 发送。
In code: `orders`; `OrderRef`, `FactAttributionReceipt`。
Replaces: 把提案、提交成功或本地请求身份当成交易所订单与成交证明；把 accepted 当成已成交。

### Fill · 成交
逐笔交易所成交事实，可先无订单关联；fills 没有 attempt_id 列，需经 order_id 关联订单并核验 attribution_source 及来源依据。
Order 与 Fill 的 origin_session_id 可由 NULL 首次人工赋属；此后不得跨 Session 迁移，同 Session 更正仍须核验资格，不能伪造 submission 来源。
In code: `fills`, `orders`; `FillRef`, `FactAttributionArgs`。
Replaces: 将累计订单快照重复相加为成交、把人工业务归属当成 hrafn 原始发送证明。

## 观察、运行与 Naming

### Watch · 观察或定时安排
统一表达普通观察 observation（无需逐条审批）和暂缓提案复议 discussion_timer（须独立确认）；到期只唤醒讨论，不批准订单。
In code: `watches`; `WatchRef`, `RegisterWatchArgs`。
Replaces: 用观察触发器或提醒到期充当用户批准、混同观察与自动交易授权。

### AgentRun · 模型运行
scope 内一次短模型工作执行权；仅 queued/running 非终态，终态为 succeeded/failed/cancelled，没有 waiting_for_user。每 scope 至多一条活跃 Run，持久会话和待决状态跨 Run 延续。
In code: `agent_runs`; `RunRef`, `RunStatus`。
Replaces: 把 Run 当 Session、以整轮重放替代未决调用恢复。

### Job · 持久工作
可领取、恢复与去重的工作身份；模型驱动、项执行和后台整理分用途，后台固定产物不取得任意交易工具权限。
In code: `jobs`; `WorkRef`, `JobStatus`, `BackgroundExecutionContext`。
Replaces: 将所有工作统称 Run、把整理任务当成实时会话用户授权。

### Checkpoint · 检查点
Run 或后台 Job 所属步骤的只追加恢复记录；模型请求固定输入检查点，恢复沿原调用与结果继续。
In code: `checkpoints`, `model_calls`; `CheckpointRef`, `ModelInputBinding`。
Replaces: 用最新聊天快照替换原模型输入绑定、把检查点当成业务权威实体。

### Active Input · 当前输入
宿主在模型请求边界选定的输入，保存在检查点；整批工具结束前不换绑。可见集合不等于授权，无 active 不产生当前用户依据。
In code: `checkpoints`, `inbox_events`, `model_calls`; `SessionInputCheckpoint`, `GeneralInputCheckpoint`。
Replaces: 让模型任挑历史 input ID、把同 Run 可见输入全部视为当前批准来源。

### ToolRuntime 与 ToolCall · 工具网关与调用记录
ToolRuntime 是 core 内承载白名单查询和受限业务写命令的网关，严禁注册 `trading.submit_approved_item`；ToolCall 记录一次技术调用及其结果。
模型回复的 tool_use_id、宿主分配的 ToolCallRef 与 core 核验或推导的业务 idempotency_key 分开；别名通过 canonical_call_id 复用原结果，禁止别名链和异参复用。
In code: `tool_calls`; `ToolCallRef`, `ToolRuntimeRequest`。
Replaces: 用模型工具调用 ID 代替业务幂等键、把工具网关当作交易发送入口。

### ContextRecord 与 ContextLink · 上下文记录与关联边
证据、更正、Memory、Recap、观测等记录及其关联边只追加。修订以新记录的 supersedes_id 指向原记录，新 revision 为原值加 1，不 UPDATE 原事实。
独立反证使用 contradicts，不抢占替代链；depends_on 方向固定为“证据 → 依赖它的业务对象”，由 core 核验真实依赖。
In code: `context_records`, `context_links`; `ContextRecordRef`, `SourceVersion`, `EvidenceArgs`。
Replaces: 覆盖旧证据正文、把反证等同原记录更正、任意跨 scope 连边。

### Outbox 与 HealthSetting · 出站交付与健康置顶
Outbox 保存面向外部渠道的消息投递及受管消息的 send/pin/edit/unpin 操作；response_lost 表示结果未知，不自动重入 queued 或盲目重发。
HealthSetting 是 id = 1 的单例专表，保存期望选择，与 Outbox 实际渠道状态分离；迟到回执不能覆盖当前选择。
In code: `outbox_messages`, `health_settings`; `MessageRef`, `HealthStatus`, `HealthSettingCommand`。
Replaces: 用任务转运 outbox_jobs 指代消息 Outbox、为健康置顶建立通用配置中心。

### TimestampMs 与 DecimalString · 时间与金融数值
SQL 时间列统一用 *_at，值为 UTC 毫秒 INTEGER；TS DTO 时间字段用 *_ms（如 observed_at_ms、due_at_ms），类型为 TimestampMs，展示时区另存。
金融金额、价格、数量、比例采用 DecimalString 与金融 TEXT 列，JSON 内的金融数值同样使用十进制字符串。
禁止先转 JavaScript number 再转回字符串而损失金融精度；非金融 token count 与 timestamps 可用 number，仍须边界校验安全整数及范围。
In code: 全库 `*_at` 时间列；`orders`、`fills`、`model_calls` 等表的金融 TEXT 列及业务 JSON 中的金融字段；`TimestampMs`, `DecimalString`, `Quantity`。
Replaces: 无单位时间、以浮点 number 或 SQL REAL 承载精确金融值；不全局禁止 number。

### Revision 与 ClaimGeneration · 内容修订与领取代次
Order、Fill、OrderAttempt、Watch 的 revision 初值为 1，每次条件更新必须加 1 且恰好影响一行；不把该规则泛化到所有 revision 列。
claim_generation 表示执行权代次，拒绝旧领取者写入或重放；未领取数据库记录可为 0，有效协议品牌至少为 1，不替代内容 revision。
In code: `orders`, `fills`, `order_attempts`, `watches`, `agent_runs`, `jobs`; `Revision`, `ClaimGeneration`。
Replaces: 将内容修订号、领取代次、绑定代次或 Watch 触发序号混称同一 version；schema_version 表示数据格式版本，保留独立含义。
