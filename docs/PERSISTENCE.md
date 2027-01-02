# hrafn 持久化与核心协议

版本：0.1.3\
日期：2026-12-12

基线：[PRD v0.16](PRD.md)、[DomainModel v0.2](DomainModel.md)、[Architecture v0.7.3](Architecture.md)。交付为 [schema.sql](../src/store/schema.sql)、[protocols.ts](../src/contracts/protocols.ts) 与本文。init 已迁移事实源并建立角色入口骨架，未实现 ORM、Repository 或业务服务。运行协议以 Architecture 为准，TechStack 0.14 已同步短 Run 与跨 Run 待决状态。

生产参考为 `agent-harness-backend/src/harness/db/models.py`：保留 Run—Step—ModelCall/ToolCall、独立 checkpoint、调用先落盘和按原结果接续；不迁入组织隔离、审计平台和 Eval/Prompt/Policy/Release/Training 表。参考文件已完整读取，参考服务未运行。

## 1. 取舍与调用方式

### 1.1 继承运行结构，收敛外围记录

保留独立 `agent_steps`、`model_calls`、`checkpoints`。模型用量、延迟和调用错误放 `model_calls`，无需 `usage_records`。大 checkpoint 与频繁续租的 Run 分开，并只追加；恢复时保留原模型回复、工具调用映射和原工具结果，不重跑整个输入。SQLite 的实际页级写放大量仍取决于页面及溢出页布局，不能仅从“更新一行”推导每次必重写全部 JSON。

`run_events` 保存带递增 sequence 的粗粒模型执行事件，事件类型受 CHECK 限制；没有逐 token delta 类型。即使传入普通 JSON，也不得把 token 分片伪装成块完成事件反复提交。原始模型响应保存在调用记录，事件引用它，不复制完整响应。此流用于 Run 进度接续，业务权威记录仍在各自表中，不把它升级为全库 Event Sourcing。

`jobs` 合并任务队列、重试和死信，`dead_letter` 是任务状态。SQLite 本身就是持久队列，不再增加任务 outbox 转运。`outbox_messages` 与 `watches` 各自持有到期及重试进度，扫描器直接消费；模型执行、具体项执行及独立整理仍使用 Job。

### 1.2 表数是软目标，关系不能假装成正文

持久化目录包含 51 张表。`workspace_operations` 按 Session 和操作员追加已完成的标注修订，历史讨论和生效条件保留各自的原始记录。Core 在数据库旁的 `.briefings.json` 文件中另存本人简报的时段、游标及去重摘要，恢复时同时保留该文件。简报正文由当前授权范围内的事实重新生成。`market_watch_state` 保存行情 Watch 的内部采样状态。配置管理使用 `preferences` 保存作用域显式值及版本，`preference_requests` 保存写入去重回执，`preference_changes` 保存实际提交的偏好变更。`model_config_changes` 保留历史记录，Core 同步提交 `model_config_updates` 中的全局选择和 `session_model_config_changes` 中的 Session 覆盖或清除，`run_model_bindings` 保存 Run 的固定配置及调用参数。已登记引用和非敏感连接元数据进入 SQLite，密钥留在 Core 私有 JSON 文件。新增 conversation_scopes 与专用 health_settings，分别承载 General 运行归属和持久健康选择。没有为达到 24 张而合并 `proposal_view_items`、`proposal_decisions`、`proposal_decision_items` 和 `context_links`。它们分别保护展示成员、独立确认事实、具体选择范围与可查询来源依赖。JSON 触发器也可校验选择集合，但要同时证明类型、成员、重复、修改与删除的行为；保留关系表及复合外键更直接。

比较过两种完整候选：紧凑候选合并步骤、checkpoint、模型调用，并合并提案与展示；关系优先候选另拆授权、版本适用、归属、投递尝试和工具效果。前者丢掉本轮明确希望保留的运行边界，后者超过首版必要规模。本稿保留运行骨架，采用紧凑候选的低频内容合并和工具结果自引用，保留关系候选的展示成员及确认事实。独立复核推荐增加确认选择关系表，已采纳；还据此补明稳定提交子步骤键、禁止工具结果别名链，以及成交可以独立于原订单归入后续轮次。

| 合并点 | 本稿裁决与边界 |
| --- | --- |
| Inbox 与阻塞性澄清 | 同表。接收、纳入、语义完成分别表达；原输入归属不因关闭澄清而迁入新 Run。保留问题、相关操作、解决输入及依据，不靠删除字段抹掉历史 |
| 提案项与执行进度 | 同表。意图不可变，进度可更新；旧项通过 `superseded_by_view_id` 指向同提案的新展示，具体 split/merge 保存在该展示的 replacement_map_json 并在边界校验。单个 superseded_by_item_id 无法表达一项拆多项，所以采用这个关联。实际请求独立放 attempt，不复制 ExecutionOperation；未改 ItemRef 继续复用 |
| 订单/成交与轮次归属 | 直接记录可空 episode_id、归属来源与依据。外部未知归属可以为空；人工更正保留新用户依据，发送来源不随更正改变 |
| 证据、Memory、Recap、观测 | 合入 `context_records`，kind 区分内容及权限；更正追加版本。必要来源和依赖边放 `context_links`，不把该表扩为任意审计日志 |
| 展示与决定 | `proposal_views` 保存不可变内容，`proposal_view_items` 保存成员；`proposal_decisions` 保存每次接受或拒绝。一个用户消息可产生多个明确命令，不对 input_id 做过宽的唯一约束 |
| 消息与渠道 | Inbox、Outbox、模型调用共同保留 transcript。Outbox 保存固定投递目标及渠道回执，当前路由配置不改写历史目标；不另建第二份消息正文权威表 |

正文、Watch 条件、计算及近似口径、模型请求/回复、checkpoint、脱敏回执进入版本化 JSON。用于排他、来源身份、关联、调度、排序和并发条件更新的字段独立建列。JSON 合法性检查不代替运行时语义校验，金额、数量、价格、比例在 JSON 中也必须是字符串。

### 1.3 身份与恢复

- Session Run 的执行权由 `agent_runs` 的领取代次与租约判定。驱动该 Run 的 Job 是调度片段，不维护第二份有效租约。后台整理与 core 执行 Job 使用自己的 Job 领取代次。
- 后台整理不创建 Session Run。步骤与 checkpoint 明确属于 Run 或独立整理 Job，二者互斥；不能让执行订单的 Job 冒充整理 Job。
- ToolCallRef 是技术调用身份，业务幂等键识别已经明确的操作。业务键由 core 按工具、账户/Session 与业务对象生成，不由模型任意指定。宿主选择的 `input_ref` 独立落入 `tool_calls.input_id`，以外键和触发器证明它等于该工具所属模型调用的不可变 checkpoint active input，且已纳入同 Run；需要用户依据的命令不能使用 Watch，且原输入关联不可改写。
- `tool_calls` 的原调用拥有唯一业务键及成功结果，其他技术调用可以引用同一原调用。只读调用的业务键为空；新技术调用仍保留自己的步骤和身份。参数先由可信宿主规范化再计算摘要并存储；复用还检查规范化原文、工具和实际业务范围，不接受模型自报摘要作为等参证明。没有别名链。
- 交易发送只使用 `order_attempts`。客户端标识在发送前保存，恢复不换标识；唯一约束不等于交易所承诺终态后的强幂等。
- `signer_nonces` 按真实签名者及网络共享，不按 Account 各自计数。分配单调与网络抵达顺序是两回事；重启后还须核验交易所窗口和本机时间。

### 1.4 关闭澄清作为业务命令的一部分

调用方先选择明确的旧项、新草案和要解决的澄清引用；宿主追加当前合格用户输入及执行身份。`replace_proposal_items` 可携带 `resolves_clarification_refs`。core 在同一 BEGIN IMMEDIATE 中校验领取、输入、范围和业务版本，保存替换效果、必要消息、澄清关闭依据、原输入进度及工具成功结果。

任一澄清不存在、跨 Session、缺少必要修改效果或与既有关闭依据冲突，整笔事务回滚。沿同一 ToolCallRef 重试返回原结果。确认工具不接受这个选项，不能先清除屏障再自行批准订单。没有业务修改的澄清或放弃使用 `record_clarification_resolution`；如果实际需要修改/取消，则必须关联已保存的相应效果。旧 Run 和旧 checkpoint 保持不变。

普通含糊问题可以在保存回复及处理事实后完成；尚未解析的前序文本仍挡确认。已有阻塞性澄清只能通过明确关闭路径解除，不能被普通 `processed` 写入覆盖。按钮拒绝结果持久化，同一回调后来重投仍返回原拒绝，新的主动点击才重新核验。

### 1.5 本轮接口补齐

提案采用 SQL 已有的六种 kind，account_bind 与 account_unbind 分开载荷。arrangement 记录本次判断、资金、风控及明确适用范围。record_system_confirmation 原子确认所选系统版本与本次安排，允许仅安排；拒绝混入订单、绑定和 timer，所报 kind 必须与持久项一致。

后台 Job 授权保存在既有 payload_json：recap 对应 recap；context_compaction 对应 summary、memory、message_summary。core 预先固定来源、版本、目标操作及产物 kind，提交时逐项比对，模型不能改变授权。message_summary 的目标为新 Outbox，稳定身份由 core 分配。

register_watch 接受 observation 草案，必含系统版本、范围与条件；core 分配并保存 WatchRef 后注册。既有 ref 入口仍核验用途，讨论 timer 必须来自原批准项。结果返回 ref 和注册状态。enqueue_message 只接消息草稿，core 按稳定调用或业务身份分配 MessageRef；原调用重试复用，异参冲突，不覆盖既有消息。

get_account_facts 返回带时间与来源的账户快照 DTO，含余额、持仓、挂单及保证金，财务值均为十进制字符串。known 空集合、partial 与 unknown 明确区分，不新增 Position 表。真实查询 adapter 尚未验证。

W06-b 的 record_fact_attribution 通过 core 写入：宿主提供当前真实 UserInput，参数含 Order 或 Fill 引用、目标已有 Episode、待定或 new_episode、更正依据和 expected_revision。core 保存用户归属依据并条件更新 revision；跨 Session 拒绝，不追认批准，不改交易所原始身份或 hrafn 原发送 Session。工具被纳入 UserGroundedToolName 与 SQL 宿主非空、用户来源检查；其余语义仍由待实现的 core 事务验证。

### 1.6 General 归属取舍与本轮边界

`conversation_scopes` 为每个 General 对话和每个真实 Session 分配独立身份。`personal_main_conversation` 指向当前 Personal 主会话。归档或恢复只变更指针，旧数据库原有的 General 身份继续有效。Inbox、Run、Job、Outbox 统一引用 scope_id；Step/checkpoint 通过 Run 继承，不复制 scope 字段。备选是在每张运行表重复 general/session 判别及可空 Session FK，但这要求每条链维护相同分支、NULL 配对与额外触发器。独立身份多一张轻表，却使运行链同 scope 直接由非空外键及复合外键约束。交易确认仍引用真实 Session，通过 Inbox→scope→Session 核验用户依据；General 不能冒充交易输入。

General 承接全局系统讨论、账户查询和健康查询。需要模型时同样持久化 Inbox、Run、step、checkpoint 和回复，不创建 TradingSystem/TradingSession。普通查询不创建交易 Session。具体系统讨论由 core 明确路由到已有真实 Session，保留原来源并在该 Session 产生独立可追溯输入；General 输入不能直接作为确认/绑定/归属依据。Session 内原 seq 屏障不变，General 自有 seq。

健康置顶使用极小专表保存持久选择、目标、revision 和当前采用的 send 引用；未完成操作保存在 Outbox，Outbox 保存每个操作的固定目标、受管 remote message 身份与自身回执。环境变量仅在首次初始化提供默认，重启不得覆盖用户选择。期望状态与渠道实际状态分离，未知结果保持未决；禁用后迟到成功只能登记原操作回执，不能重新启用。恢复扫描专表及 Outbox，与交易轮次无关；只对本功能登记的消息 pin/edit/unpin，绝不 unpinAll。首版通过认证 core 客户端命令设置，不提供自然语言模型设置工具。

W04 使用受限 `record_evidence` 领域命令，证据与更正判别载荷包含来源、三种时间及未知原因、市场口径、核实边界、支持/反驳目标和业务依赖。core 核验可读引用及本 Session 写权；模型不得选择跨 Session 写入目标。单笔 BEGIN IMMEDIATE 保存 Context、typed links、由 core 根据既有依赖计算出的受影响 Session Inbox/必要通知及工具结果。稳定业务键由宿主的原意图身份确定，技术重试/别名重放同一结果，不以文本摘要当新业务身份；异参冲突。替代要求 expected_revision 和无后继 CAS，独立反证不抢占替代链。未知通知投递不算已通知。Memory 仍只负责跨输入可复用记忆，不代替证据更正，也不引入风险 DSL 或评分平台。

W06-b 在归属命令中增加 `new_episode`，不提供自由 create_episode 工具。core 以当前真实用户输入、原事实 revision、适用版本及起始事实验证真实参与；原轮次必须已凭事实结束，并核验唯一 ongoing。仍有持仓或结束事实未知时拒绝新轮，不能凭用户一句话结束旧轮。BEGIN IMMEDIATE 内分配 EpisodeRef，保存 Episode、用户依据、事实归属及成功结果；revision 冲突整笔回滚，同业务调用重试返回原 EpisodeRef。保留交易所原始事实和发送 Session，不补批准、不伪造 Position。真实参与、结束判断与授权属于待实现 core 语义；SQL 负责关联、唯一性、revision 与回执存储。

`record_evidence` 全体调用必须持久化宿主 `input_ref: InputRef` 到 tool_calls.input_id；SQL tools_validate_host_input 的 required durable input 列表包含它，user-only 列表不包含它。该模型调用绑定的 active Watch 输入可核实并保存证据，不能用于交易批准。来源 `{kind:'current_input'}` 不含模型指定 ID，由 core 解析当前宿主输入，将原始来源类型、原话和可知/未知边界保存到 Context 内容，保留持久 Inbox 引用以追溯；不要求首次用户陈述已有 publication/Context，也不得把 Watch 改称用户陈述。来源解析与内容保存属于待实现 core 语义，本轮 SQL 约束真实输入的同 Run 纳入关系及模型调用的固定 active 绑定。后台整理仍按 Job 授权走 `BackgroundProduct`。

证据的映射固定：普通 evidence 允许 assessments 为空，不对无关或未知关系强造判断；counterevidence 仍要求 against 并自动生成 contradicts。`evidence/correction` 写 context_records.kind；来源 Context 引用生成 derived_from 边；assessments 生成 supports/contradicts；dependents 生成 source_record_id=证据、relation=depends_on、target=依赖该证据的业务对象。此处 depends_on 的查询方向特意固定为“证据 → 使用者”，不是让调用者选择边方向。core 必须核验目标的实际依赖和读取权限，再按持久目标的 Session 推导待办，不能把模型提交的引用直接当作跨 Session 通知授权。替代只允许本 Session 的 evidence/correction，写 supersedes_id 与 revision+1；独立反证创建新身份，自动生成指向 against 的 contradicts 边，不占 supersedes 唯一后继。父记录与引用不会自动赋予写权。

健康命令的稳定身份为已认证 General 输入 ID 加命令种类；原参数和 CanonicalResult 保存于该 Inbox.processing_json，与设置 CAS 和 Outbox 同事务提交。重试先查原输入回执，重新鉴权后返回原结果，参数不同冲突；不能因后续设置 revision 已变而重新执行旧命令。确定性客户端命令不需要创建模型 Run；如果输入已纳入 General Run，工具完成入口须读已有回执，不能覆盖命令结果。DDL 检查来源/归属、revision 步进和受管消息，但“当前合格输入”、回执复用及整笔事务调用仍由 core 实现。

Outbox 保存固定 target_snapshot_json（channel/chat_id/topic）、operation、health_revision、managed_send_id 与 remote_message_id；send 的渠道身份另存 result_remote_message_id。只有本功能成功 send 的回执能成为 pin/edit/unpin 的目标，view_id 与健康操作互斥。实际状态按各 remote message 的操作回执查询，旧目标的未完成清理仍须呈现。响应未知不标已通知/已禁用；Outbox 不确定状态不自动回 queued。core 在发送前重验当前 revision/启用/目标，取消未发送的过期 publish；在途旧 send/pin 迟到成功后按当前 revision 排队定向 unpin。采用新的 managed_send_id 使用 `WHERE revision=:expected AND desired_enabled=1`，检查影响一行；SQL 触发器还要求该 send 属于当前 revision 和固定目标。每个受管消息的网络操作由既有 core 顺序推进，未知在途操作先核对。恢复必须扫描全部未决 health_revision，而非只看当前 revision；不依赖 Episode 或 Run 存活。上述发送、核对与补偿调度没有在本轮实现。

### 1.7 写入顺序和不可变边界

系统首次建立时可以先保存 draft 系统及 default_version_id 为空的 Session，再保存系统版本提案、展示、用户决定与具体批准项，最后创建已批准 SystemVersion 并设置 Session 默认版本。账户选择及绑定可以发生在首个系统版本确认前；不要求先伪造版本或 Episode。

展示在同一事务内按“内容 → 成员 → sealed_at → Outbox”组装。seal 只能从空变为时间戳一次；已封存后不可增加成员，也不能撤销 seal。确认决定同时插入完整 `proposal_decision_items`：固定 selection_count、首成员锚点及延迟外键使 COMMIT 必须包含完整非空选择；不能事后扩大批准范围。无效展示/成员等无法建立合法决策关系的入口拒绝保存在 Inbox 的 processing_json，重复来源事件仍返回原拒绝，不强行插入违反外键的决定。

Context 修订不修改旧行。事务核验目标 revision 且目标没有后继，再追加 revision+1 的唯一 supersedes 记录；竞争修订会冲突。独立反证使用 parent 或 contradicts 关联，不冒充第二个有效替代。这样 expected_revision 对只追加记录也有实际并发意义。

Outbox 的 response_lost 表示未知送达，清除领取但不当作完成，也不进入 queued 自动发送扫描。查询渠道回执或明确处理后再推进；重复投递可能性不能由本地幂等键消除。订单未知结果同样只能核对原 attempt，不能换客户端标识再发。

### 1.8 Neon 修复：输入、删项、Watch 与后台边界

**输入完成与澄清屏障。** `done.outcome` 有 reply、business_effect、no_reply 三条路径。no_reply 保存 `no_action_required` 或 `already_addressed` 及可核验解释；不为了写入完成标记强发消息。General 完成接口同样允许有依据静默，回执的 message_refs 可以为空。`InputCompletionEffect` 可引用 Proposal、Evidence/Correction、Memory、Watch 或归属结果；core 读取原始或 canonical 成功工具结果，确认对应产物已持久生效、范围正确且关联当前 active input，不能只相信模型提供的 ref。失败、超时、单纯读取不算业务完成。`abandoned_after_business_change` 继续只接受窄 `BusinessEffectProof`：必须证明原澄清所要求的 Proposal 修改或取消已经生效，保存 Memory 不能解除取消订单屏障。所有普通 done 分支都不能覆盖 needs_clarification。

**只删除部分提案项。** `ReplacementGroup` 判别 remove/replace；每组有非空 old_item_refs，replace 还需非空 new_items，remove 不带新草案。replacements 至少一个操作。core 在 BEGIN IMMEDIATE 中核验 expected_view_ref 是当前 sealed view，组间与 retained_item_refs 无交叠、无重复，并恰好覆盖可修改旧展示的合法成员。未改项沿用原 ItemRef；新项使用新 ID；最终成员是 retained 加替换新项且必须非空。新展示的 replacement_map_json 固定保存 `{kind, old_item_refs, new_item_refs}`，remove 的 new_item_refs 为空。被删除的未发送旧项置 superseded 并保存 superseded_by_view_id，删除 ETH/SOL 可以保留 BTC 原 ID。split/merge 和批准完整 next_ordinal 链不变。已发送请求保留 attempt、批准与核对状态；展示删除不意味着交易所撤单，未知请求先核对，真实撤单仍走独立批准的取消意图。全部删除不走空展示：用户明确拒绝/撤回全部未发送项时，使用既有对应 kind 的 confirmation `reject` 命令记录当前非空选择；系统发现不适用而停止执行不伪造用户 reject，也不以 remove-all 静默完成。

**批量可见、单个 active。** checkpoints 仍为唯一续接状态，不加表或 Session current-input 指针。`SessionInputCheckpoint`/`GeneralInputCheckpoint` 的 state_json 固定为 `{version:1, kind:'run_input', visible_input_refs:[...], active_input_ref:ref|null}`，身份和 scope 从 checkpoint owner 继承，TS 输入品牌隔离。visible 保留 seq 顺序和各原消息身份；模型上下文显示每条 ref 和宿主选定的只读 active 标记，工具 args 不接受 input_ref。宿主按 seq 处理用户文本，不能选择后面的批准绕过前面的修改；pending Watch 不产生前序文本屏障。

保存顺序为：先恢复原回复的全部工具结果 → 在 BEGIN IMMEDIATE 复验领取、保存 input-boundary step 与 checkpoint、更新本批 Inbox 的纳入关联 → 保存 model step 与 `model_calls.input_checkpoint_id`（指向该不可变 checkpoint）→ COMMIT → 发模型请求。checkpoint 可先插入再更新 Inbox，模型调用行必须在纳入完成后插入；SQL 在这一步验证同 Run、可见集合、seq、唯一性、active 是 pending 及前序用户输入。所有已纳入且 pending 的输入必须在 visible 中，历史处理结果保留在续接上下文。模型回复及 ToolCallRef/host_call_id 全批映射先持久化，再注册工具；每条 Run `tool_calls.model_call_id` 固定指向该成功模型调用，input_id 必须等于它的 active。无 active 时可以只读，不能拿同 Run 历史输入制造批准、完成或 General 消息。

只有当前 active 已完成或已持久 needs_clarification，并且原回复**全部工具**结果及结果 checkpoint 已保存，宿主才在下一模型请求边界切换 active；needs_clarification 仍挡后续确认。一个回复中即使第一个工具完成了输入，也不能把后续工具改绑第二条输入。新批次/新 checkpoint 不改变旧调用绑定；未答工具沿原 model_call、ToolCallRef、input_id 查回，新的 claim 可接续，旧 Run 不整段重跑。SQL 拒绝未决已登记工具期间的新模型调用、旧模型的新调用登记和绑定 UPDATE；原回复中尚未登记工具是否已全部处理、claim 真伪及工具映射仍须 core/harness 检查。

模型必须看到边界前已到的新反馈；有界批次容纳不下时，未读用户文本保留待办并禁止旧意图获得新的批准。若一批先有“批准”后有“取消”，两条都展示给模型，按 seq 记录各输入处理，但不能机械执行已被后文撤回的批准。core 在确认提交前复查新到/未读用户文本与展示适用性；模型请求发出后才到的修改不能重绑原工具，应拒绝过期批准、保存拒绝结果，在下一边界读新反馈。SQL 可见集合检查只覆盖已纳入记录，不声称已实现语义撤回判断或完整网关。General 使用相同边界与恢复原则，自有 scope 和 GeneralInputRef，不获得 Session 能力。

**Watch 生命周期。** 普通 observation 通过 `cancel_watch`/`replace_watch` 接受当前 InputRef（用户或 Watch）、当前 Session scope 与 expected_revision，无逐项批准。core 核验持久 kind=observation、范围及有效 revision。替换在同一 BEGIN IMMEDIATE 中将旧项 superseded、分配并保存新稳定 WatchRef、在新 Watch.registration_json 保存注册待办并置 pending、保存工具回执；旧 intent/scope/version 不可改。回执关联 previous_watch_ref 与新 ref，重试复用；实际注册在事务外执行并 CAS 保存回执。取消保存 cancelled 与 finished_at，停止后续注册/触发，revision 冲突整笔回滚。范围退出或旧版本无效时，core 调用内部 `invalidate_watch_if_inapplicable`，不请求 LLM、不伪造用户输入；迟到的旧 generation 事件消费为不适用，不触发文本屏障。讨论 timer 取消使用独立 `cancel_discussion_timer` 和当前真实 UserInput；修改时刻必须产生新 timer 提案并重新批准，普通 replace_watch 不能接收 timer，既有 ref 注册也不能改变已批准时刻。不新增调度平台，扫描仍使用 watches 自身字段。

**后台 owner。** `BackgroundResultRequest` 显式携带固定 tool_name=`submit_background_result`，payload `BackgroundProduct` 原样映射为 tool_calls.args_json。独立 Job owner 只允许此名、空 input_id/model_call_id；Run owner 不允许冒用它，未知名也不能借后台 owner 存入。jobs.kind 不增值：recap→recap，context_compaction→summary/memory/message_summary。payload_json 中 product_kind 必须匹配，固定授权 payload 不可更新，结果 kind 必须匹配授权。SQL 保护调用记录的 owner/用途一致性；source/target/版本授权比对、原子产物保存和实际工具网关仍待实现。仅插入 tool_calls 不等于获得业务效果，也不宣称修复了尚不存在的网关运行代码。

**origin_session_id。** hrafn 提交订单的该列表示原发送 Session，不可随归属修正改变；Fill 沿原发送事实保存该区别。外部事实初始 NULL，首次 human review 核验当前真实用户、事实 revision、账户读取权和目标 Session/Episode 后，可赋 S1，表示确定业务归属，不追认为 hrafn 发送。attempt_id（外部订单仍为空）、attribution_source=user、原始观察及交易所身份持续区分事实来源。已有 S1 的更正只允许同 S1 内修正 Episode 或置 unresolved，并保存新用户依据与 revision；不清空 S1 以便再填 S2，也不支持旧 S1 单搬到 S2。未确定 Session 时仍留 NULL。本轮只澄清现有字段含义，不拆列/表，不声称命名造成来源丢失；跨 Session 禁止和首次赋值资格仍由 core 语义校验。

## 2. 表清单与读写矩阵

`R` 为应用允许读取，`W` 为允许写指定职责内的字段；`—` 表示该角色不使用此存储入口。下表不是 SQLite GRANT：三个角色打开同一文件时，数据库本身不提供表级角色授权。工具网关、模块装配、受限存储入口和事务条件共同落实角色边界。agent 不持交易所凭据，配置引用也不注入模型。

| 表 | 职责与核心唯一性 | core | agent | reconciler |
| --- | --- | --- | --- | --- |
| conversation_scopes | General 对话各有独立身份，真实 Session 至多有一个 scope，运行归属不可变 | RW | R | R |
| personal_main_conversation | 当前 Personal 主会话的 General scope 指针 | RW | R | · |
| side_chats | 原会话、独立旁聊 scope 和原文序号上界的绑定 | RW | R | · |
| workspace_operations | Session 与操作员内按 op_id 去重，工作区位置和每个标注的修订分别唯一，删除保留版本 | RW | — | — |
| health_settings | 单例健康期望选择、revision、用户依据与受管 send 引用；实际投递在 Outbox | RW | R | — |
| preferences | 全局或 Session 的显式偏好及写入版本；NULL 表示继承 | RW | R（首个模型请求） | — |
| preference_requests | 全库唯一请求 ID、操作摘要与原回执版本 | RW | — | — |
| preference_changes | 按作用域及版本只追加的变更，关联原请求回执，记录确认的操作与显式值 | R/W（追加） | — | — |
| trading_systems | 系统稳定身份；版本不代替系统身份 | RW | R | R |
| system_versions | 不可变系统版本；系统内版本序号唯一 | RW | R | R |
| trading_sessions | 系统内至多一个 active Session；保存当前路由和默认适用版本 | RW | R | R |
| trading_episodes | Session 内至多一个 ongoing；固定版本和结束依据 | RW | R | R |
| accounts | 交易所、网络、真实账户/子账户身份唯一；配置引用不是密钥 | RW | R（受限视图） | R（核对授权） |
| account_bindings | closed_at 为空时 account 与 Session 分别唯一，closing 仍占用；账户内绑定代次唯一 | RW | R | R |
| proposals | Session 的提案组织身份，区分订单、系统、绑定与 timer 用途 | RW | R | R |
| proposal_items | 唯一业务意图、批准、执行进度及替代关联 | RW | R | R |
| proposal_views | 提案内展示版本唯一；内容和计算基准不可变 | RW | R | — |
| proposal_view_items | 展示—项成员及位置唯一；同提案/Session 关系 | RW | R | — |
| proposal_decisions | 稳定请求/命令身份唯一；不可变接受、拒绝及原回执 | RW | R | R |
| proposal_decision_items | 决策—所选项唯一；复合 FK 指向原展示成员，具体批准引用该成员 | RW | R | R |
| order_attempts | account/client_order_id 唯一；项的提交子步骤、真实请求与未知状态 | RW | R | RW（核对字段） |
| orders | 账户及交易所规定命名空间内原订单身份唯一 | RW | R | RW（事实归并） |
| fills | 账户及交易所规定命名空间内原成交身份唯一；订单可后关联 | RW | R | RW（事实归并） |
| watches | 跟进意图、版本、注册状态、触发序号及自身扫描时间 | RW | R | R |
| market_studies | 选区研究按原输入和修订号保存任务、进度与完整取样证据，终态不可覆盖 | RW | — | — |
| research_skill_versions | 本机研究方法按版本追加，摘要和正文均为空表示禁用。历史工具调用保留当次加载的版本和正文 | RW | — | — |
| study_analyses | 自定义分析绑定原研究版本、问题、原会话回执、证据摘要、代码和执行结果，取消或结束后保留记录 | RW | — | — |
| market_watch_state | 行情 Watch 的最近采样 slot、盘口基线和上次触发的交易所时间 | RW | — | — |
| context_records | 版本化证据、关键观测与整理产物；来源身份和修订关系 | RW | R | RW（观测范围） |
| context_links | 有类型的来源、目标和依赖边；同一边不重复 | RW | R | RW（观测关联） |
| inbox_events | source/source_event_id 与 scope/seq 唯一；输入、进度、澄清 | RW | RW（仅纳入标记） | W（事实事件插入） |
| agent_runs | 每 scope 至多 queued/running 一条；模型工作执行权 | RW（调度/回收） | RW（领取/推进） | R |
| jobs | 持久工作身份去重；队列、恢复、死信；scope 驱动片段活跃唯一 | RW | RW（自己的领取/结果） | RW（核对任务领取及后续待办） |
| agent_steps | Run 或后台 Job 内步骤序号唯一 | R | RW | — |
| checkpoints | owner 内序号唯一，只追加；与步骤 owner 一致 | R | W/R | — |
| model_calls | 实际模型请求、响应、用量与耗时 | R | RW | — |
| model_config_changes | 历史首版和停用标记 | R | R | — |
| model_config_updates | 全局 Messages 模型选择、去重回执和非敏感连接元数据 | RW | R | — |
| session_model_config_changes | Session 的 Messages 模型覆盖、清除和去重回执 | RW | R | — |
| telegram_config_changes | 实例的 Bot 配置版本、白名单、Topic 路由变更与采用结果。凭据只保存引用 | RW（确认与采用） | — | — |
| run_model_bindings | Run 首次认领时固定的模型配置和凭据引用 | R | RW | — |
| exchange_connections | 交易所、网络与主钱包唯一，保存期望版本与实际采用版本 | RW | R（归属权限核验） | — |
| exchange_connection_accounts | 账户的连接、主/子角色、别名和已核实成员状态 | RW | R（归属权限核验） | — |
| exchange_connection_changes | 连接确认、幂等请求和采用结果 | RW | — | — |
| model_providers | 升级前的 Provider 目录，仅保留历史 | — | — | — |
| model_provider_requests | 旧版 Provider 变更与测试回执 | R | — | — |
| provider_test_requests | 用户主动测试 Provider 的去重回执 | RW | — | — |
| tool_calls | 稳定调用 ID 与可空业务幂等键；跨调用复用同一结果 | RW | R | — |
| run_events | 每 Run 递增 sequence 唯一；只写粗粒度执行事件 | R | W/R | — |
| outbox_messages | 业务消息身份唯一；自身投递领取、重试和未知回执 | RW | R | W（固定事实通知） |
| signer_nonces | 网络及共享签名者身份唯一；原子分配进度 | RW | — | — |

core 在一个写事务中提交显式值、请求回执和变更记录。变更记录保存期望版本、新版本、变更字段此前的显式值及写入后的显式快照。清除保存 `NULL`，仍推进作用域版本。已识别的旧库启动时新增空表，保留原值和去重回执。旧回执只有摘要和版本，无法反推当时的作用域或变更字段；旧库的首次新写入会保留被替换值。

AgentRun 首次保存 Anthropic 模型请求时，在同一写事务中读取该 Run 作用域的生效偏好，并将作用域版本和全局版本写入 `preference_adoption` Checkpoint。如有需要，将回复语言和显示时区写入同一步骤的 `model_preferences` Checkpoint。后续组装只读取首个模型步骤的 `model_preferences`；没有值 Checkpoint 时沿用原提示词规则。旧请求按已保存的 `request_json` 恢复。没有版本 Checkpoint 的旧 Run 无法证实采用的版本。

reconciler 是“核心业务效果统一由 core 写”的必要例外：它在 core 离线时仍须直接记录观测、查明 attempt、归并 Order/Fill、写入必要 Inbox/Outbox/后续任务。它不能借此批准、发单、修改提案、换绑定或关闭澄清。共享事实使用同一归并契约，只更新所属字段并核验 revision；不能把旧整行快照覆盖回数据库。

跨进程共享写集中在三组：Run/Job 的领取与回收核验当前代次；Inbox 将接收、纳入和语义完成分给不同入口；Order/Fill/Attempt 归并按 revision 条件更新且每次递增。Order/Fill/Attempt/Watch 的 revision 初值统一为 1，首次条件更新使用 expected=1，成功后为 2；触发器要求每次加 1，调用方还必须检查条件更新恰好影响一行。core 与 reconciler 插入 Context/Outbox 时使用稳定业务身份，投递领取及回执只由 core 更新。agent 对 jobs 的写入仅是自有模型任务的运行进度，不借此取得业务写入权限。运行驱动 Job 的 dedupe_key 标识本次唤醒片段，而非永久以 scope 引用单独作键；活跃唯一索引收敛当前片段，终态之后的新输入可创建新片段。

原本无法关联的成交可以先保存；缺少真实订单身份时不虚构订单。若缺少可可靠去重的成交身份，只保留来源观测，等待取得足够身份后再归并为 Fill。历史查询窗口不足保留缺口，不能由本地唯一键推断外部请求没有发生。

## 3. 本地事务核对

以下均为一个进程、一个 SQLite 连接上的短 BEGIN IMMEDIATE。列出的表是同一业务结果的不同必要事实，不是向另一个队列复制同一权威状态。网络、模型、渠道发送在事务外；有外部调用的流程分别提交发送前意图和发送后结果。

| Architecture §3.4 事务 | 执行角色 | 同事务触碰的表及条件 |
| --- | --- | --- |
| 接收输入 | core；事实事件可由 reconciler | inbox_events 去重并分配 scope seq；jobs 创建或合并 scope 唤醒待办；提交后才确认来源接收 |
| 认领 scope 工作 | agent | jobs、agent_runs；在唯一索引保护下创建/恢复原 Run，领取代次递增；不逐条预分派输入 |
| 纳入模型输入 | agent | agent_runs 复验领取；agent_steps/checkpoints 保存 visible/active，inbox_events 更新纳入标记，model_calls 固定 input_checkpoint_id；同事务提交后才请求模型 |
| 完成输入或关闭阻塞澄清 | core ToolRuntime | tool_calls、inbox_events、必要 outbox_messages 与相应业务表；引用当前真实用户输入和已提交效果 |
| 引用工具结果推进步骤 | agent | 读取 tool_calls，更新 agent_steps、追加 checkpoints 和粗粒 run_events；不与 core 的 HTTP 前端事务合并 |
| Run 正常收尾 | agent | agent_runs、jobs、必要 run_events；同事务重查 Inbox 可处理输入。无需 scope.current_run_id 镜像，唯一索引表达活跃归属 |
| 发布/替换提案 | core | proposals、proposal_items、proposal_views、proposal_view_items、outbox_messages、tool_calls；可同时关闭明确引用的 inbox 澄清；旧已发 attempt 保留 |
| 本地写工具 | core | tool_calls 加该命令业务表/输入依据/必要 Outbox；事务内再次核验有效 claim、权限、版本和参数一致性 |
| 确认只读授权 | core | accounts 内核对预期授权版本，首次授权登记已配置的账户身份。撤销与再授权递增版本。 |
| 存储只读账户观察 | core | context_records；事务内复核活动 Session、绑定代次和授权版本，观察记录同时保存绑定和授权版本。 |
| 绑定生效 | core | account_bindings、proposal_decisions/相关项、必要 Outbox；双向唯一约束不依赖先查结果 |
| 解绑受理/完成 | core | account_bindings、对应输入/决定/项、Outbox；受理置 closing 仍占用，完成前确认旧本地发送已退出，再结束关系 |
| 确认具体订单 | core | proposal_decisions、proposal_decision_items、proposal_items、jobs、必要 outbox_messages；同事务核对展示与前序屏障。系统屏障拒绝只存请求决定/回执，不建执行 Job，也不将提案记为用户拒绝 |
| 保存模型回复 | agent | model_calls、agent_steps、checkpoints、粗粒 run_events；保存原回复及 ToolCallRef 映射后才能调用工具 |
| 保存工具/提交结果 | core | tool_calls 或 order_attempts；按结果写事实表、Inbox/Outbox/必要工作。交易 attempt 不复制为 tool_calls |
| 回填未决结果 | reconciler；core 可归并即时回执 | order_attempts、context_records/links、orders、fills、Inbox/Outbox/必要 jobs；按版本和已知状态条件更新，不补发交易 |
| 记录人工复核 | core；reconciler 可请求复核 | 原未决对象的 manual_review_requested_at、来源记录、Inbox/Outbox；人工决定另有真实用户输入，限频不抹掉原事实 |
| timer 到期 | core | watches 有效版本及触发序号、唯一 inbox_events、Session jobs；不为扫描本身建立第二份 timer Job |
| 归并交易事实 | core 或 reconciler | context_records/links、orders、fills、order_attempts、Inbox/Outbox/必要 jobs；累计快照不与逐笔成交相加 |
| 结束轮次 | core | trading_episodes、结束依据记录、唯一 recap Job；后台整理步骤归 Job，下一轮不等待 recap |
| 证据与更正 | core | context_records、context_links、tool_calls、受影响 scope 的 Inbox/必要 Outbox/唤醒 Job；替代核验 revision 与无后继 |
| 用户界定新轮次 | core | trading_episodes、用户 attribution Context、Order/Fill revision CAS、tool_calls 成功结果；任何冲突整笔回滚 |
| 健康设置 | core | health_settings revision CAS、真实 General Inbox 处理依据/原命令回执、必要 outbox_messages；重复输入复用，异参冲突 |
| 取得渠道回执 | core | outbox_messages 自身投递状态及回执；当前健康 send 采用另核验 health_settings revision，迟到回执不能改期望选择；不触碰批准或再次执行订单 |

取得发送资格另有明确边界：core 先登记该 Account/绑定代次的完整执行生命周期，再核验有效批准、绑定仍开放及必要交易所事实，保存原 attempt 后才发送。解绑与登记协调；单凭数据库 lease 过期不能认定旧 core 退出，DDL 也不能撤回已经发出的网络请求。

后台整理结果事务使用 Job 身份：读取 jobs 的固定用途、授权来源、claim 与目标 revision，写 context_records/links、必要 Outbox 和 tool_calls 成功结果。后台入口只接固定产物，不提供任意工具名。来源或目标已改变时明确冲突，不能覆盖实时会话或通过整理获得交易批准。

## 4. 物理规范与实现边界

schema.sql 是尚未部署的空数据库初始定义；不使用 IF NOT EXISTS 掩盖不兼容版本。本轮直接修订设计，不提供迁移实现；将来部署后的版本升级另做迁移。每个连接在事务外设置并读回 WAL、FULL、foreign_keys、busy_timeout 和 recursive_triggers=ON。最后一项保证 INSERT OR REPLACE 的隐式删除也执行不可变保护；正常业务仍只用明确 INSERT 或带条件 UPDATE，不用 REPLACE 充当 upsert。删除保护还须覆盖工具结果及提交身份，不能先删除原行再复用业务键。初始 busy_timeout 为 5000 ms，是可配置的等待上限，不是正确性、性能或交易时效承诺；争用返回后重读并有界重试整笔本地事务，不能自动重发外部交易。

所有表 STRICT，所有时间为 UTC 毫秒 INTEGER，状态受 CHECK 约束。SQL NULL 的三值逻辑必须显式处理；含空值的复合外键可能跳过检查，owner 二选一关系需分别建立有效 FK。金额/价格/数量/比例使用 TEXT；STRICT 不会证明字符串一定是合法十进制，也不能修复已经通过 JavaScript number 丢失的精度。外部 JSON 和 SQL 绑定前应拒绝不合格输入，经边界 parser 产生品牌类型。

SQLite 中没有 SELECT FOR UPDATE/SKIP LOCKED；竞争以 BEGIN IMMEDIATE、部分唯一索引、条件更新及受影响行数判断。普通约束失败或 RAISE(ABORT) 通常只撤销当前语句，COMMIT 的延迟外键失败也不代表连接已退出事务；事务宿主必须显式 ROLLBACK，不能捕获错误后继续提交前半部分。core/agent/reconciler 对共享表只使用自己拥有的列，不做整行盲写。凭据内容不落本库；配置引用、源记录及原始回执必须脱敏，不能携带认证头。

`src/contracts/protocols.ts` 仅包含类型与解析函数声明，没有运行时 parser 或 handler。init 的 Zod parser 单独位于 `src/bootstrap/options.ts`，仅校验角色启动参数，不实现 `parse_timestamp` 等业务声明。严格类型检查证明接口组合可用，不能代替对外部 JSON、真实身份和业务权限的校验；这些仍须在实现边界兑现。需要用户依据的信封、普通 Watch 输入处理和后台固定产物分别建模；真实发单接口独立于 ToolName 联合。

当前用本机 Node.js 的 node:sqlite 验证 DDL，不因此选定生产同步驱动或允许阻塞 agent 事件循环。本次工具链固定为 Node.js 24.13.1，未验证 Node.js 22。本轮 SQL 验证不证明真实交易所、模型、渠道接口及断电耐久性成立。

## 5. 验证记录

init 迁移复验：SQL 唯一位置为 `src/store/schema.sql`，声明协议唯一位置为 `src/contracts/protocols.ts`。两者字节未改，SHA 仍分别为 `193f5f19da5bd86e0d4af2ec61abd27b53c6e14af0fd648d91a19d777649951c` 与 `13d620865a598f97223db9c17780233c2cf558c5fdff545e858ded3369218e61`。下述 37 项基线记录仍有效，测试与 helper 迁到 `tests/db/`，只调整文件加载路径；类型正负例留在 `tests/contracts/` 并改为导入新源。

本次 `mise exec -- pnpm check` 的严格类型检查、原 SQL 37/37、新 bootstrap 6/6 均通过，0 失败、0 跳过。bootstrap 的独立检查覆盖全部 15 种合法角色排列、18 组非法参数及帮助输出：帮助以 0 退出，非法参数被拒绝，合法组合在任何角色启动前整体报 `bootstrap not implemented` 并以 1 退出，测试工作目录没有生成数据库或其他文件。入口只有参数解析与输出，不导入角色实现、数据库或网络 adapter。Zod 固定为 4.6.7，唯一已实现 parser 是启动参数边界；业务 parser、生产驱动、角色服务和恢复场景仍未实现。这些结果不扩大以下历史验证的业务含义。

### 5.1 当前 v0.1.3 Neon 补丁

2026-12-12 在原未提交工作区上修订；HEAD 保持 `3906b6d29e750451ae2db0db66b3fafb64193a9b`，未提交、未推送。开始时确认 v0.1.2 SQL SHA 为 `a1973f7beb6603b035e568e58eb69206ff7966a29256ff301a28ad7638423705`、TS SHA 为 `91cf1f535ea4ca93e468ab4a5ace26ba359b007c46e9000517bf5f47ceac1ef1`，30 表、103 触发器、21 个正式 SQL 测试。未安装新依赖或创建业务 handler、ORM、服务。

复用 `mise exec -- pnpm check`，Node 24.13.1 / pnpm 10.29.2 / TypeScript 5.9.3 / tsx 4.23.15：严格类型检查通过，真实 SQLite **37/37 测试通过，0 失败、0 跳过**。原 21 项保留并适配新的模型绑定，新增 16 项；旧 164 次脚本没有重跑，不计入本轮结果。`git diff --check` 通过，正式测试保留，文件数据库测试通过 finally/测试清理删除自己的临时目录。

| 当前检查 | 实际范围与限制 |
| --- | --- |
| 声明协议与类型正负例 | [neon.typecheck.ts](../tests/contracts/neon.typecheck.ts) 覆盖 Session/General silent、四类非提案完成效果、Memory 不可解除提案屏障、remove/replace/split/merge、active/模型绑定品牌和无 active 拒绝、Watch/timer 权限及后台固定入口；原类型用例继续编译。TypeScript AST 检查 protocols.ts 仅含 type/interface/declare，非声明语句为 0 |
| active 输入存储与恢复（6 项） | [neon-active.test.ts](../tests/db/neon-active.test.ts)：独立 boundary/model/tool 三个步骤按三个事务提交、模型 running→succeeded 及原输入绑定可行；模型前需合法 checkpoint、可见集合/去重/seq、两条用户文本 active 顺序、同 Run 错绑拒绝、整批工具保持原 active、未决工具阻止新模型、普通完成不能覆盖澄清、无 active 只能只读、旧模型不能新增调用。文件重开后沿原调用和 input 恢复，新 claim 不改原绑定；不是实际 harness 行为实现 |
| 删项与 Watch（4 项） | [neon-lifecycle.test.ts](../tests/db/neon-lifecycle.test.ts)：真实事务删 ETH/SOL、保留 BTC 原 ID 和 map，当前 view CAS 与空 seal 拒绝，不产生用户 reject；Watch 替换/取消、注册待办/回执、revision 冲突回滚和旧意图不可改；自动失效无假用户/Run；timer 独立批准与已批准意图保护 |
| 后台 owner（5 项） | recap、summary、memory、message_summary 各自合法产物与成功回执可存；后台 owner 的 create_proposal/register_watch/record_memory/enqueue_message、未知工具、Run 冒用固定入口均被拒绝；Job 用途/产物错配和修改固定授权被拒绝。仅证明记录约束，未实现网关 |
| 外部事实首次归属（1 项） | 外部 Order/Fill 初始 NULL，经用户依据赋 S1 后保留原生身份、外部订单 attempt_id=NULL 和 attribution_source=user；未新增跨 Session 迁移入口 |
| 原 21 项回归 | General 运行/权限、证据及唯一替代链、归属 CAS 回滚与结果复用、健康选择/逐操作投递、完整 next_ordinal 链、删除和 REPLACE 保护、原提案枚举/输入约束均通过；旧证据样例改为不同模型边界明确选定 user/Watch，不再自由混用同 Run 输入 |
| 物理检查 | SQLite 3.51.2，30 张 STRICT 表、107 触发器、30 个 BEFORE DELETE 保护；无 REAL，财务列 TEXT、时间 INTEGER。表名与本文矩阵一致；文件重开测试实际读回 WAL/FULL/FK/recursive_triggers，integrity_check=ok，foreign_key_check 空 |

当前 SQL SHA256：`193f5f19da5bd86e0d4af2ec61abd27b53c6e14af0fd648d91a19d777649951c`。当前声明协议 SHA256：`13d620865a598f97223db9c17780233c2cf558c5fdff545e858ded3369218e61`。相较基线只增加模型调用 checkpoint FK、工具调用 model FK 两列和 4 个触发器，另扩充现有绑定与身份保护；表数、STRICT、财务/时间类型、完整选择链及每表删除保护保留。DDL 仍为空库初始设计，不提供部署迁移。

尚未实现/验证：运行时 parser 和鉴权、真实 host/claim/整批工具映射、模型上下文实际注入及后来撤回意图的语义复验、完成效果与澄清事项对应、Proposal 集合覆盖及已发送效果判定、Watch 注册/取消/旧事件消费和 timer 新批准执行、后台来源/目标授权与真正网关、首次人工归属及同 Session 更正资格，以及真实模型/渠道/交易所、进程强杀和断电恢复。本轮测试没有用假 handler 把这些 runtime 边界冒充为已完成。SQL 触发器也不构成 SQLite 角色安全沙箱。

### 5.2 历史 v0.1.2 补丁

以下 21 项与该节旧 SQL/TS SHA 绑定，只作为历史记录；当前验证见 §5.1。

2026-12-12 在用户已有未提交工作区上完成本轮设计补丁，基线 HEAD 为 `3906b6d29e750451ae2db0db66b3fafb64193a9b`，未提交、未推送。使用固定 Node 24.13.1 / pnpm 10.29.2 / TypeScript 5.9.3 / tsx 4.23.15 运行 `mise exec -- pnpm check`：严格类型检查通过，SQL 测试 **21/21 通过**（已有 20 项，定向复核修正新增 1 项）。`git diff --check` 通过。未重新安装依赖，不把上一轮 offline install 或历史 164 次检查算作本轮结果。

| 本轮检查 | 实际范围与结果 |
| --- | --- |
| 类型正负例 | 原六类提案/Watch/消息/账户/后台/人工归属用例保留；新增 evidence/correction、替代 CAS/独立反证、typed 依赖、新轮次请求与 core 分配回执、General 能力和输入品牌隔离、健康设置用户依据与固定消息操作；tsc 全部通过 |
| DDL 清单 | 30 张表全部 STRICT，无 REAL；实际表名与本文 30 行读写矩阵逐一相等；每表存在 BEFORE DELETE 保护。时间列（`*_at`）为 INTEGER，独立 price/quantity/filled_quantity/fee/cost 列为 TEXT |
| General 运行链 | 无 TradingSystem/TradingSession 时持久输入、Run、step、checkpoint、driver 和 Outbox；每 scope 活跃 Run 与输入 seq 唯一；跨 scope 输入/Run/checkpoint/Job 混配被拒绝 |
| General 权限 | 允许查询与回复；交易工具调用、借 General 用户输入建立 Session 决定、将 Session 展示送入 General 均被拒绝。类型同时拒绝 General host/input 冒充 Session 用户依据 |
| 证据与更正 | typed 边目标 FK/单目标/去重、唯一替代后继与 revision、独立反证、稳定工具别名查回原记录/异参拒绝；没有执行真实来源核实或跨 Session 通知 handler |
| 新轮次 | 真实 SQLite 事务中创建 Episode/归属依据，事实 revision CAS 不匹配时显式 ROLLBACK，无半成品；成功存回执，技术别名读回同 EpisodeRef；ongoing 唯一、原 fill 身份与 Session 保留。不是业务 handler 或真实参与判定测试 |
| 健康设置与交付 | 启停 CAS、拒绝非 General 用户依据、发送/置顶/更新各自回执、固定受管消息 unpin、禁用后旧 send 迟到不能采用或重启启用、旧 revision CAS 影响 0 行；未知交付仍保留 response_lost |
| 回归保护 | 不完整 next_ordinal 选择链在 COMMIT 失败并回滚；no_delete 与 REPLACE 删除保护实际触发；原 10 个 SQL 用例通过 |
| 文件重开 | 临时文件数据库重开后保留禁用选择与旧待交付操作；实际读回 WAL、FULL、FK、recursive_triggers，SQLite 3.51.2，integrity_check=ok、foreign_key_check 空；临时目录自动清理 |

最终 SQL SHA256：`a1973f7beb6603b035e568e58eb69206ff7966a29256ff301a28ad7638423705`。声明协议 SHA256：`91cf1f535ea4ca93e468ab4a5ace26ba359b007c46e9000517bf5f47ceac1ef1`。实际加载 DDL 后查询 sqlite_schema：30 张表、103 个触发器，数量不变；其中 30 个 BEFORE DELETE 保护，next_ordinal 完整选择链保留。

Important 定向修正：新增首次用户陈述与 Watch 两种 current_input 合法类型例，允许空 assessments；缺宿主 input、模型指定来源 input ID、反证缺 against 的类型负例通过。新增 SQL 用例实际拒绝缺 input、未纳入与异 Run 输入，允许同 Run 已纳入的用户及 Watch 输入，同时拒绝 Watch 批准订单。已有证据别名用例补齐真实宿主输入。SQL 只向既有 required durable input 列表加入 record_evidence；在内存撤回这一处改动后 SHA256 恢复为上一版 `801b8d911190d6a85c0ab767a698b23985972876996768d97697fad7f05a552f`，证明 user-only 列表及其他 SQL 未改。后台 summary/memory/message_summary 检查继续通过；未改业务 handler。

新增测试为 [design-gaps.test.ts](../tests/db/design-gaps.test.ts)（由既有 schema 测试入口加载）及 [design-gaps.typecheck.ts](../tests/contracts/design-gaps.typecheck.ts)。这些检查运行真实 SQLite 与编译器，未用假业务 handler 宣称实现。运行时 parser、鉴权与当前用户资格、证据来源和依赖语义核实、真实参与/旧轮结束/版本适用判断、跨 Session 待办生成、健康投递扫描/发送前复验/迟到补偿、网络回执核对、进程强杀和断电耐久仍待实现与验证。SQLite 的触发器不是角色安全沙箱。

### 5.3 历史 v0.1.1 补丁

本节仅保留前轮与旧 SHA 绑定的结果；文件链接现已指向 v0.1.3，不将下述旧表数和用例数作为当前验收。

2026-12-12 使用 mise 固定的 Node 24.13.1、pnpm 10.29.2，以及项目 TypeScript 5.9.3、tsx 4.23.15 执行 `mise exec -- pnpm check`，类型检查和 10 个 SQL 测试全部通过。`pnpm install --frozen-lockfile --offline` 也通过，证明本机已缓存依赖可按锁文件复用；不表示其他主机已完成安装验证。

[类型正负样例](../tests/contracts/protocols.typecheck.ts) 覆盖六类提案、系统与安排合并确认、普通 Watch 创建、消息身份、账户事实、后台 Job 用途及人工归属用户依据。[SQL 测试](../tests/db/schema.test.ts) 在内存库验证 28 张 STRICT 表、无 REAL 列、连接约束、提案枚举、后台步骤 owner，以及人工归属工具的宿主输入。已纳入同 Run 的用户输入可记录调用；缺输入、Watch 输入及尚未纳入的用户输入被拒绝。这些是存储与类型检查，不证明真实用户鉴权、归属语义或业务写入已实现。

新 DDL 的 SQLite 版本为 3.51.2，28 表、91 个触发器，integrity_check=ok，foreign_key_check 无异常。SQL SHA 为 `3d390870a7b32501774d4759cad2a2f1da4eff2dd4a722eee19a621c96c7813d`。移除两处新增 `record_fact_attribution` 工具名后，SHA 与历史 SQL 完全一致，确认 no_delete、next_ordinal 链及其他 SQL 未变。本轮未新增业务 handler 或运行时 parser。

### 5.4 历史 v0.1 验证

以下 164 次结果仅绑定旧 schema SHA `b442ed2c4b1236bd801a381bde1e8dc9d2ca93f94f80becbebeae36ae97d7340`，本轮没有重新执行这套历史用例。

该轮使用 Node v24.13.1 自带 node:sqlite（SQLite 3.51.2）在合成数据的文件数据库上执行。主验收 146 次具名 SQL 检查及 18 次定向补充检查全部通过，共 164 次；部分检查覆盖相同不变量，不等于 164 个独立需求。TypeScript 使用 5.9.3 编译器，该轮未向项目增加依赖或包管理文件。

| 验证集合 | 实际结果 |
| --- | --- |
| 初始约束、恢复和回滚用例 | 80/80 通过；保留原检查及目标约束 |
| 宿主输入、版本条件更新、绑定历史、Context 修订及成员关系 | 56/56 通过 |
| revision 初值与首次条件更新 | 6/6 通过；统一从 1 开始 |
| 独立 REPLACE、删除后重建、伪摘要参数别名反例 | 4/4 被准确拒绝 |
| 原始交易所身份、技术调用身份、六类关系边、Session driver、封存、输入 checkpoint 和未知投递 | 18/18 通过；用新本地 ID 和合法对照确认错误命中目标约束 |
| TypeScript | 严格检查通过；5 个合法样例成立，10 个非法样例被预期拒绝 |
| 文档一致性 | 28 张实际表与读写矩阵一一对应；Architecture §3.4 的 19 笔本地事务全部映射；新增相对路径可解析、无尾空白 |

结构检查确认全部 28 表为 STRICT，无 REAL 列，55 个结构化时间列为 INTEGER，7 个独立财务列为 TEXT。文件连接实际读回 WAL、FULL、foreign_keys、recursive_triggers 和 busy timeout；最终 integrity_check=ok、foreign_key_check 无异常。

行为检查包括五项核心排他、输入来源/顺序去重、确认成员和跨账户 FK、稳定调用与业务键、同项提交子步骤去重、跨 Run 澄清、后台 owner、两连接 BEGIN IMMEDIATE 竞争、后半步失败后的显式整笔回滚，以及成功工具结果 commit 后重开可读。原始的不可变覆盖反例在修复后实际重跑，不只检查触发器是否存在。

历史 SQL 验证指纹：`b442ed2c4b1236bd801a381bde1e8dc9d2ca93f94f80becbebeae36ae97d7340`。各套件起止及交付前均核对同一文件。曾误将 revision 初值设为 0 的六项校验判定已撤销；这属于验证条件错误，未记为产品缺陷或历史通过。协议解析器注释已对齐 revision≥1。

严格类型检查参数：

```sh
tsc --noEmit --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess \
  --target ES2024 --module NodeNext --moduleResolution NodeNext src/contracts/protocols.ts
```

没有启动业务服务或调用真实模型、渠道、交易所。真实宿主鉴权、当前有效 claim、语义对应、财务 JSON 输入精度、生产写入口是否正确使用条件更新、发送者实际退出、Node 22 直接运行、进程强杀和断电耐久均未验证。SQLite 无角色授权；这些结果不构成完整系统验收。
