# hrafn 综合架构设计

2026-12-07。状态：本轮局部验证和独立反例整改已完成，交付待用户验收；完整 Sketch / Verify 仍未完成。批准 hash 冲突与 reservation 全表覆盖已修复并复跑，原始失败证据见 [审查记录](interrogate.md)。本文是设计契约，不是产品实现报告。接口与表结构均为草图，未编译、未迁移。当前运行证据仅限 [局部实验报告](experiments.md)，没有任何 AC 获得全系统通过结论。

采用 A 的应用单库与模块所有权，嫁接 B 的逐腿执行、提交 attempt 及任务版本恢复约束。表按身份、引用和事务需求拆分，不固定九表。一个独立常驻 TypeScript 后端拥有持续 session、工作调度、批准与账户事实；Rust Ely/GPUI 和 Telegram 共用后端 API。Hyperliquid 仅永续优先，Backpack 仍在 v0.1 范围。brief 对后端语言的明确修订覆盖 PRD 旧 Python 默认，其余业务以 [PRD](../../PRD.md) 与 [first trade](../golden-traces/first-trade.md) 为准。

## 1. 用户验收的结果与范围

用户从讨论具体操作开始，在同一 session 提炼并确认系统，持续接收有依据的早期提醒，讨论新信息后决定调整。系统确认和具体订单批准分别记录。桌面与 Telegram 显示同一个批准对象，重复确认只产生一个操作。一次操作可以包含多币逐腿订单，分别报告提交、成交、余单与保护。未知结果先核对，不自动再下单。

仓位结束不结束假设。未来分支、累计尝试、成本、讨论反馈和出处跨 run 保留；关闭桌面不停止后端已定跟进。模型负责主观理解、关键陈述核实、相关性与 context 组织，工程层只对访问、资金计算、明确安排、批准和执行事实实施确定性约束。不新增亏损次数、固定回撤、冷静期、强制 SL 或市场形态 gate。

本次交付让用户验收这套行为、架构取舍与证据边界，无需逐表决策。本文不启动完整产品实现，不授权外部消息或真实交易。两段参考 session 均止于模拟批准，不能把后续真实历史成交接到 if 线中。

## 2. 调用方先看到什么

以下 TypeScript 仅为接口草图，未编译。`client`、ID、数据类型由后续协议 schema 生成；没有可运行客户端包。金额和数量在协议上为十进制字符串。身份由后端认证产生，调用方不能传 user_id 取得权限。

桌面发送输入并恢复视图。`request_id` 重试保持不变，同 key 不同内容返回冲突；接收成功仅表示已持久化。

```ts
const receipt = await client.record_input({
	request_id: local_request_id,
	target: { kind: "session", session_id },
	text: "三币空仓各减约一半，剩余仓位继续观察",
});
const view = await client.get_view({ kind: "session", session_id });
for await (const change of client.list_changes({ after: view.cursor })) {
	render(change);
}
```

General 使用 `{kind: "general"}`，不强制创建交易 session。后端快照与 cursor 来自同一读事务；重连先取快照，再补读其后的已提交变化。cursor 过旧明确要求重新取快照，不能返回空流假装无变化。流式模型草稿可展示，但不能作为正式确认卡。

按钮明确引用后端保存的展示对象。两个入口共用此方法，批准结果不承诺成交。

```ts
const receipt = await client.approve_operation({
	request_id: callback_request_id,
	presentation_id: card.id,
	presentation_hash: card.hash,
});
const progress = await client.get_operation(receipt.operation_id);
// progress 分别展示每腿的成交、余单、未知结果及保护。
```

自然语言仍走 `record_input`，模型结合当前卡片和对话理解确认，不普遍要求用户再点一次按钮。U12 的“卖出去”依 A11 明确表示买入回补。批准服务验证原始用户输入、认证身份、session、展示 revision/hash 和解析所用 context 的关联，拒绝模型伪造的来源。语言理解正确性仍须真实模型评阅。

模型只能调用业务工具，不能签名或提交交易。`record_followup` 一次完成跟进内容与后续唤醒的持久化，调用方不拼接 memory、timer 与通知事务。

```ts
await tools.present_operation({
	session_id,
	request_input_id,
	intent: reduce_three_shorts,
});
await tools.record_followup({
	session_id,
	source_input_ids: [request_input_id],
	text: "强反弹后看新区间；再破 59917.3 时重新讨论",
	capability_ids: available_price_sources,
});
return { kind: "silent", reason: "没有新的相关变化" };
```

内部恢复者只调用 `apply_approved_operation(operation_id)`。它不传数量、不拿可复用的 AuthorizedOrder token，也不串联“检查、预约、发送”。trading 在每次首次发送前读取当前权威事实。这个深接口隐藏批准去重、账户并发与核对复杂性，保留给调用方的只有产品概念和真实状态。

## 3. 模块、部署与所有权

```text
GPUI ─ HTTPS / SSE ─┐
                    ├─ access ─ conversations ─ context ─ model adapter
Telegram ──────────┘       │          │             │       │
                           │          └─ runtime ◀──┘       │ proposals only
                           └──────────── trading ◀─────────┘
                                            │
observations ─ market evidence / account data│
                                            └─ private exchange adapters
notifications ─ durable deliveries / Topic lifecycle
所有业务 owner ─ 同一应用 SQLite 的短事务
```

| 模块 | 唯一写入与知识所有权 | 外部能力与限制 |
| --- | --- | --- |
| access | 应用授权身份、认证会话、渠道身份绑定 | 桌面令牌和 Telegram user/chat/callback 校验先于模型、健康详情和业务查询；网络可达不等于授权 |
| conversations | session、系统展示及确认、系统版本、本次安排、Topic 绑定意图 | `record_input`、`confirm_context`、`get_view`、`close_session_if_settled`；不判断市场值不值得交易 |
| context | 证据、context revision、followup、memory、archive | `build_context`、`record_evidence`、`record_followup`；正式系统和批准没有通用正文写入口 |
| runtime | work、run、模型实际请求、工具调用与 checkpoint、版本兼容 | 调度计算和恢复，保存稳定调用身份；不定义熊市或止盈语义 |
| trading | 账户快照、展示操作、批准、逐腿执行、attempt、订单成交、资源预留和保护事实 | 唯一能调用交易所 mutation 的 owner；`apply_approved_operation` 内协调所有资金事务 |
| observations | 工具能力、市场采集与来源口径 | 市场结果交 context，账户数据交 trading 归一化；不能自己改账户权威行 |
| notifications | delivery 与发送 attempts、渠道回执 | 固定异常通知独立于模型；Topic 远端结果交 conversations 归并，不能把发送成功写成已读 |
| model adapter | 单轮模型协议、流式内容和取消 | 供应商 SDK 或经验证的 pi 轻循环；不拥有持久调度或批准 |
| store | 连接、事务、迁移、备份机械操作 | 原始 SQL 仅 owner 的私有存储可用，不对模型和渠道导出万能 repository |

单后端进程、本机 SQLite、WAL、初选 FULL。单写连接串行短事务，网络与模型等待在事务外。同 session 的语义 run 串行，其他 session 可并行计算。交易首次发送由一个协调器管理；未知资源保持占用，其核对不阻塞无关账户、对话或通知。跨账户明确组合安排在同一事务核验。

进程在打开交易能力前取得 OS 单实例锁。第二进程不能成为发送者。work epoch 只阻止过时本地写入，不能 fence 已发往交易所的网络请求；不因 lease 到期启动另一个发送者。当前不支持多机多主或把 SQLite 放网络盘。

API schema 同源生成运行时验证器、TypeScript 和 Rust DTO。每个包仅导出业务入口，exports 和相对路径越界检查共同限制导入。模型工具注册表由 schema 与实现生成。跨 owner 原子动作由所属业务命令的内部事务协调，不向调用者暴露 transaction handle。上述编译和权限隔离尚未实现，需负例验证。

## 4. 类型草图与关键身份

以下是领域签名，不是 SDK API，也不是完整可编译定义。缺省 DTO 和 parser 留待实现，不能凭品牌类型代替服务端校验。

```ts
type Id<K extends string> = string & { readonly __id: K };
type Decimal = string & { readonly __decimal: unique symbol };
type Instant = string & { readonly __instant: unique symbol };
type Digest = Id<"digest">;
type Principal = { user_id: Id<"user">; auth_session_id: Id<"auth_session"> };
type Target = { kind: "general" } | { kind: "session"; session_id: Id<"session"> };
type AccountScope = {
	venue: "hyperliquid" | "backpack";
	account_id: Id<"account">;
	subaccount_id: Id<"subaccount">;
	collateral_pool_id: Id<"pool">;
};
type Evidence = {
	id: Id<"evidence">;
	identity: "live" | "historical" | "derived" | "user_supplied" | "synthetic";
	source: string;
	market: string | null;
	price_kind: "mark" | "spot" | "trade" | "index" | null;
	event_at: Instant | null;
	available_at: Instant | null;
	retrieved_at: Instant;
	verification: "observed" | "inferred" | "unverified" | "contradicted";
	parent_ids: readonly Id<"evidence">[];
	content_id: Id<"content">;
};
type SystemDefinition = { logic: string; entry_exit: string; position_management: string };
type QuantityBasis =
	| { kind: "exact"; quantity: Decimal }
	| { kind: "fraction_of_displayed"; numerator: string; denominator: string;
		base_quantity: Decimal; snapshot_id: Id<"snapshot">; conversion_policy_id: Id<"policy"> };
type LegIntent =
	| { kind: "sell_spot"; market_id: Id<"market">; quantity: QuantityBasis }
	| { kind: "reduce_perp"; market_id: Id<"market">;
		position_side: "long" | "short"; quantity: QuantityBasis }
	| { kind: "open_perp"; market_id: Id<"market">; side: "buy" | "sell"; quantity: QuantityBasis }
	| { kind: "cancel_order"; order_id: Id<"order"> }
	| { kind: "replace_protection"; protection_id: Id<"protection">; specification_id: Id<"protection_spec"> };
type ApprovalSource =
	| { kind: "callback"; input_id: Id<"input">; presentation_id: Id<"presentation">; hash: Digest }
	| { kind: "language"; input_id: Id<"input">; interpretation_id: Id<"interpretation">;
		presentation_id: Id<"presentation">; hash: Digest };
type AttemptOutcome =
	| { kind: "unknown"; attempt_id: Id<"attempt"> }
	| { kind: "accepted"; order_id: Id<"order"> }
	| { kind: "rejected"; evidence_id: Id<"evidence"> }
	| { kind: "proven_not_sent"; evidence_id: Id<"evidence"> };
type RunEnd =
	| { kind: "reply"; content_id: Id<"content"> }
	| { kind: "silent"; reason: string }
	| { kind: "waiting_user"; presentation_id: Id<"presentation"> }
	| { kind: "model_unavailable"; error_id: Id<"error"> };

interface Conversations {
	record_input(p: Principal, input: InputEnvelope): Promise<InputReceipt>;
	confirm_context(p: Principal, source: ContextConfirmation): Promise<ContextRevision>;
	get_view(p: Principal, target: Target): Promise<ViewWithCursor>;
	close_session_if_settled(p: Principal, id: Id<"session">): Promise<CloseResult>;
}
interface Trading {
	present_operation(input: ProposedOperation): Promise<OperationPresentation>;
	approve_operation(p: Principal, source: ApprovalSource): Promise<ApprovalReceipt>;
	apply_approved_operation(id: Id<"operation">): Promise<OperationProgress>;
	get_operation(p: Principal, id: Id<"operation">): Promise<OperationView>;
}
```

`present_operation` 接受语义操作，规范化为非空 legs、账户、方法、比例基准、近似政策、TP/SL 路径、排除项、影响和限制。method 为 market、limit 或明确 trigger specification；取消和改保护也须展示具体已有对象及新参数。保护 specification 固定触发价格口径、数量绑定、关联主体及部分成交路径，并进入展示 hash。未验证路径不得声称支持。

`ApprovalSource` 是内部服务签名。公网按钮接口仅接受第二节的请求字段，access 持久化 input 后构造来源；语言入口由 runtime 从已保存解析结果构造。输入中的 principal、认证上下文与来源角色不可由模型参数覆盖。`apply_approved_operation` 不从来源类型推断永远有效，发送前再读批准与版本。

session 是持续假设，run 是一次计算，operation 是获批操作，leg 是具体逐腿目标，attempt 是一次可能发送的尝试，order 是交易所订单事实。它们不能共用 ID 或状态。取消成功可伴非零成交；保护 accepted 也不表示已触发或成交。

## 5. 具体存储结构

下列为拟定迁移的字段契约。所有表有 schema migration 管理；FK 默认 RESTRICT，关键记录不级联删除。时间使用带时区 UTC；金额和数量用规范十进制文本或经验证的整数单位，禁止 SQLite REAL 和 JS number 财务运算。JSON 只装版本化正文或交易所原始事实，不承担批准唯一性、工具幂等或财务去重。

### 5.1 身份、输入、系统与上下文

| 表，owner | 字段与关系 | 约束及用途 |
| --- | --- | --- |
| `principals`、`auth_sessions`，access | user_id；auth_session_id、user_id、credential_digest、channel、expires_at、revoked_at | 保存令牌摘要与授权记录，不保存原始 bearer token 到 trace；实际 secret 在后端安全存储 |
| `sessions`，conversations | id、hypothesis_state、context_revision、system_version_id、created_at、ended_at | 状态仅 active/ended；空仓不改状态。system_version_id 可空直到同 session 确认 |
| `channel_bindings`，conversations | id、session_id、channel、chat_id、topic_id、state、generation、remote_evidence_ref | 有效 `(chat_id,topic_id)` 唯一、session 至多一个有效 Topic；General 无假 session |
| `inputs`，conversations | id、principal_id、auth_session_id、channel、external_key、target_session_id NULL、role、content_id、payload_hash、received_at、presentation_id NULL、reply_to_input_id NULL | UNIQUE(principal_id,channel,external_key)；同 key 不同 hash 冲突。用户原文不可改；assistant/tool 不得成为确认来源 |
| `context_presentations`，conversations | id、session_id、revision、items_content_id、hash、state、created_at | 系统、本次安排、判断可在一次展示含多个 item；不含可执行订单授权 |
| `context_confirmations`，conversations | id、presentation_id、hash、input_id、principal_id、interpretation_id NULL、confirmed_at | UNIQUE(presentation_id)；验证输入角色、身份、session 与对象关系 |
| `system_versions`，conversations | id、system_id、version、logic、entry_exit、position_management、data_conventions_content_id、confirmation_id、supersedes_id | UNIQUE(system_id,version)；正式版本不可变，必须指向有效 context confirmation |
| `arrangements`，conversations | id、session_id、revision、scope_content_id、body_content_id、confirmation_id、source_input_id、supersedes_id | 本次所选账户、组合范围与明确意图保留版本；不引入约束等级 DSL |
| `context_revisions`，context | session_id、revision、system_version_id、reasoning_content_id、evidence_refs、arrangement_refs、followup_refs、created_at | PK(session_id,revision)；session 当前 revision CAS；保留新信息的作用与不确定性 |
| `evidence`，context | id、identity、source、market、price_kind、event_at、available_at NULL、retrieved_at、verification、content_id、calculation_version NULL | 已知时间不明保持 NULL；derived 必须保留父证据关系与算法版本 |
| `evidence_links`，context | evidence_id、parent_evidence_id、relation | 复合 PK 与 FK，来源、推导和反证可追踪 |
| `followups`，context | id、session_id、revision、body_content_id、source_refs、capability_refs、state、last_seen_cursor、next_due_at、schedule_version | 语义目标与下一唤醒持久化；无能力标 unavailable，不声称监测；研究可跨 Topic 关闭存活 |
| `memory_items`、`archives`，context | id、revision、session_id NULL、body_content_id、source_refs、supersedes_revision、created_at | 版本不可变；档案区分事前、事中、执行、事后。两者无正式系统或批准写权限 |
| `capabilities`，observations | id、version、source、operation_kind、status、evidence_ref、validated_at、limitations_content_id | 来源可观察与可交易分别登记；讨论一次数据不产生持续监测能力 |

正文和附件进入 `contents(id, hash, media_type, schema_version, bytes, created_at)`，不可变且可完整还原。大附件可移到受控文件存储，但迁移必须原子维护引用与备份清单。仅留 hash 不够。所有 `*_refs` 均由 owner 的 schema 验证对象类型；必须独立查重或保护生命周期的引用使用关系表和外键，不得只依赖 JSON 中任意字符串。

### 5.2 工作、模型实际输入与工具记录

| 表，owner runtime | 字段 | 不变量 |
| --- | --- | --- |
| `work` | id、kind、kind_version、target_id、source_event_id、occurrence_key、due_at、state、epoch、lease_until、attempt_count、checkpoint_schema_version、checkpoint_content_id、last_error | UNIQUE(kind,target_id,occurrence_key)；调度索引(state,due_at)。仅有限工程 kind：review、observe、sync、execute、reconcile、deliver |
| `runs` | id、work_id、session_id NULL、input_cursor、context_revision、cutoff、state、end_reason、started_at、ended_at | run 是计算事实，silent 只终止 run；不结束 followup 或 session |
| `model_requests` | id、run_id、attempt_no、retry_of NULL、provider、model、parameters_content_id、instruction_version、tool_schema_version、input_content_id、input_hash、cutoff、state、created_at | UNIQUE(run_id,attempt_no)；实际发送的有序消息、附件、检索、摘要版本完整持久化，调用前提交 |
| `model_responses` | id、request_id、raw_content_id、normalized_content_id、finish_kind、received_at | 响应含稳定 tool call ID，执行工具前落盘；流式草稿不当正式 response |
| `tool_calls` | id、run_id、response_id、provider_call_id、tool_name、schema_version、raw_args_content_id、parsed_args_content_id、parser_version、payload_hash、source_input_id NULL、auth_context_ref、state、started_at | UNIQUE(run_id,provider_call_id)；相同 ID 不同参数拒绝；权限校验在调用前；记录不含密钥 |
| `tool_results` | id、call_id、observation_attempt、result_content_id、error_content_id NULL、observed_at、recorded_at、business_receipt_id NULL | UNIQUE(call_id,observation_attempt)；读工具重查追加新观测；写工具只有一个逻辑结果 |
| `command_receipts` | command_id、owner、payload_hash、result_content_id、created_at | PK(command_id)；写工具的 receipt、业务效果与结果在同一事务，不能只更新 checkpoint |
| `interpretations` | id、request_id、response_id、input_id、presentation_id、context_revision、meaning_content_id | 语言确认的实际解析依据；只能关联该模型请求确实包含的用户输入与展示 |

确认服务验证 `interpretations` 的 input 和 presentation 来自实际 request，不能允许模型任填旧 source_ref。引用用户消息不等于自动批准，真实语义由模型理解、完整 context 和用户评审负责。源码和模拟负例不能证明语言判断正确。

`changes(seq,event_id,owner,aggregate_id,revision,record_ref,recorded_at)` 只承担已提交变化流和审计导航，event_id 唯一。它不是万能 journal，也不是财务权威表。工具参数、输入全文、批准、attempt 和成交的保留期不随 SSE 游标压缩而删除。原始 trace 由这些稳定记录和显式关联组成，可导出一个 run 的实际输入与输出。

### 5.3 批准、逐腿订单与账户

| 表，owner trading | 字段与关系 | 约束及作用 |
| --- | --- | --- |
| `accounts` | scope_id、venue、account_id、subaccount_id、collateral_pool_id、current_snapshot_id、revision | UNIQUE(venue,account_id,subaccount_id,collateral_pool_id)；isolated 与 cross pool 分开 |
| `account_snapshots` | id、scope_id、revision、observed_at、synchronized_at、source_cursor NULL、completeness_content_id、balances、liabilities、margin、positions、open_orders、raw_content_id | 不可变；缺字段不补零。完整性和时效按具体操作及适配器证据判定 |
| `operation_presentations` | id、session_id、revision、system_version_id、canonical_content_id、hash、arrangement_revision、state、superseded_by NULL、created_at | 展示后内容不可变；canonical body 含所有 legs、基准、近似口径、保护、排除项及部分完成策略 |
| `order_approvals` | id、presentation_id、hash、principal_id、source_input_id、interpretation_id NULL、confirmed_at | UNIQUE(presentation_id)；输入必须是有效原始用户来源，不接受 memory/assistant/tool；拒绝与撤回另留输入和状态转换 |
| `operations` | id、presentation_id、approval_id、revision、state、last_check_ref、created_at | UNIQUE(presentation_id)、UNIQUE(approval_id)；总状态由逐腿事实归纳，不能覆盖腿状态 |
| `operation_legs` | id、operation_id、leg_index、scope_id、intent_content_id、quantity_basis_content_id、method_content_id、protection_spec_id NULL、state、frozen_quantity NULL、instrument_rule_version NULL、conversion_ref NULL、client_order_id NULL | UNIQUE(operation_id,leg_index)，已分配的(scope_id,client_order_id)唯一；无发送意图时才可重新准备 |
| `execution_checks` | id、leg_id、approval_id、snapshot_id、arrangement_revision、capability_version、rule_version、calculation_content_id、applicability_content_id、checked_at | 保存实际账户与计算证据；每次发送资格关联一个检查，不把旧 PreparedOrder 当永久许可 |
| `submission_attempts` | id、leg_id、attempt_no、client_order_id、payload_content_id、payload_hash、check_id、sender_instance_id、intent_at、sent_at NULL、state、outcome_evidence_id NULL、retry_basis_id NULL | UNIQUE(leg_id,attempt_no)；一腿最多一个未结清发送 attempt；新 attempt 需确定未发送或已验证幂等重试依据，不换逻辑订单身份 |
| `exchange_orders` | id、scope_id、exchange_order_id、client_order_id NULL、leg_id NULL、origin、state、filled_qty、remaining_qty、evidence_ref、last_observed_at | UNIQUE(scope_id,exchange_order_id)；origin=hrafn/external/unresolved；外部单不能补造 approval |
| `fills` | id、scope_id、market_id、trade_id、exchange_order_id、quantity、price、fee、fee_asset、event_at、evidence_id | UNIQUE(scope_id,market_id,trade_id)；身份以真实交易所保证为准，重复及乱序不能重复计成交 |
| `reservations` | id、leg_id、resource_key、scope_id NULL、arrangement_id NULL、amount、unit、snapshot_id、state | UNIQUE(leg_id,resource_key)；resource 区分可售资产、可减净仓、抵押池保证金、明确组合额度 |
| `reservation_settlements` | id、reservation_id、evidence_id、snapshot_id NULL、settlement_kind、amount、created_at | 唯一吸收关系，区分已被快照计入、确定未执行释放与仍未反映占用；不靠笼统 done 释放整笔 |
| `protection_specs` | id、venue、capability_version、trigger_price_kind、trigger_price、direction、quantity_binding、parent_relation、partial_fill_policy、content_hash | 纳入展示，未支持的联动不伪造；不强制 SL |
| `protection_observations` | id、leg_id、condition_order_id NULL、requested_qty、covered_qty、state、evidence_id、observed_at | 状态独立：not_requested/pending/accepted/insufficient/failed/triggered/unknown；成交不替代保护证明 |

`reservations.amount` 与 settlement 均用确定性 decimal 算法归并。已反映到可靠快照的成交或挂单占用不再本地双扣；未反映占用继续扣除。不能确认对应关系时保守占用并说明，而不是用一个泛化 source_cursor 假定吸收。各交易所提供什么订单标识、水位和时序保证，必须实接验证。

### 5.4 通知与渠道效果

`deliveries(id,source_event_id,channel,target,payload_content_id,state,next_attempt_at,remote_message_id,last_error)` 的 `(source_event_id,channel,target)` 唯一。`delivery_attempts(id,delivery_id,attempt_no,started_at,result,remote_id,error,recorded_at)` 保留每次发送。业务异常与 delivery 同事务生成；发送在事务外，远端接受与本地记账间的崩溃保持 unknown。

Topic 创建、改名、关闭和删除也走持久渠道效果，绑定 generation 防旧结果覆盖新映射。渠道未知时先核对，不能凭本地唯一键承诺 Telegram exactly-once。必要重发保留同一逻辑事件身份。没有远端已读证据就不写“用户已读”。

## 6. 事务、并发与恢复契约

### 6.1 本地业务事务

| 编号 | 一个短事务内必须完成的动作 | 崩溃后行为 |
| --- | --- | --- |
| T1 接收 | 认证后写 inputs、changes、唯一 work occurrence | 成功提交才回复 receipt；Telegram offset 在提交后推进；重复 key 返回原 receipt |
| T2 模型请求 | 固定 context revision、cutoff、完整实际请求、schema 与指令版本 | 请求前崩溃未发模型；响应未存时可新建 request attempt，保留关联；尚无工具副作用 |
| T3 工具 | 先存 response 与 tool_calls；业务写时原子写 owner 变更、command receipt、tool_result、changes 和相关 work | checkpoint 落后仍复用原结果；相同 call ID 不同 payload 拒绝；网络读重跑为新观测 |
| T4 系统确认 | 校验来源和 context presentation，写 confirmation、系统版本、本次安排、session 关联与 changes | 一次多 item 确认；不生成 order_approval 或 execute work |
| T5 操作批准 | 校验原始输入、身份、session、presentation/hash、解析关系及对象状态；CAS presented→approved，写 approval、唯一 operation、legs 与 execute work | 多端确认返回同一 operation；拒绝、修改与批准竞争线性化；旧卡不迁移授权 |
| T6 准备 | 网络取事实后，BEGIN IMMEDIATE 重查账户 revision、批准、安排及所有相关预留；写检查、逐腿数量和 reservations | revision 冲突重取数据；不持网络事务；跨账户明确安排同事务计算 |
| T7 取得首次发送资格 | 每腿发送前重新检查批准适用性、版本、事实可靠性、剩余资源与前腿影响；CAS prepared→submission_intent，固化 attempt、client ID 和 payload | 只有刚完成该事务的活跃发送者持内存发送资格；恢复者不继承资格，先核对 |
| T8 归并 | 写订单、fills、保护、快照吸收关系、reservation 变化、检查证据、changes 和固定通知 | 幂等归并；partial/cancelled 不等于零成交，unknown 不释放；不能用旧消息覆盖新成交 |
| T9 跟进与结束 run | 写 followup revision、能力状态、下一 occurrence；写 run 终态与选定 delivery | silent 不发普通提醒，不删 followup；固定异常通知独立存在 |

T5 的内容绑定是事务前固定本次输入、事务内比较持久事实：对本次不可变输入计算 hash，校验展示内容与 hash，再比较相同批准 ID 已有 hash。任一不一致必须明确冲突退出，且不得创建 operation、legs 或 execute work，也不得改写旧批准。只有同 ID 同内容才能幂等复用；`INSERT OR IGNORE` 不能替代冲突检查。本轮 PoC 的 `record_presentation` / `apply_approval` 已对两个不同 UTF-8 payload、既有批准冲突、展示不可改写及重复批准做回归；输入仍为预编码字符串，不代表通用 canonicalization 或真实批准来源校验已实现。

T3 的本地写工具只能调一个完整业务命令。外部副作用工具不套用本地 receipt exactly-once：交易归 T7/T8，渠道归 delivery attempt，其他外部写能力须先设计核对协议再开放。数据库满、同步写入失败或损坏时，不确认输入已接收、不发新订单；不得绕过落盘屏障继续工具。

### 6.2 逐腿发送与未知

腿的工程状态沿 `awaiting_check → prepared → submission_intent → accepted/unknown/rejected` 演进。accepted 后按证据进入 partially_filled、filled 或 cancelled。prepared 可因用户撤回转 withdrawn_before_send；需实质修改则 needs_confirmation。已进入 submission_intent 的腿不能靠本地撤回宣称远端已撤销。撤单、改保护和补单都是新的具体获批操作。

发送超时、进程死亡或 sent_at 缺失都不能证明未发送。恢复先查询 client ID、订单历史、fills、条件单和账户。没有当前挂单、404 或重试次数耗尽不足以判定失败。未知可以长期存在，并保留相关资源与固定通知。

新 attempt 只能在原逻辑身份、原 payload 仍适用且账户重新核验后创建，并满足以下之一：已验证的交易所幂等语义允许安全重试；或有完整证据证明前次未执行、旧发送者已终止且迟到请求不再可能生效。任何条件缺失就继续 unknown，不生成新 client ID 绕过。实际交易所的标识保留期、历史完整性和重试语义仍未测。

多币批准不保证原子成交。展示说明逐腿执行与可能部分完成。某腿失败或未知时暂停尚未发送的相关腿，报告已完成和待处理部分，不反向补偿。确定事实后，只有原展示已包含该继续路径、原批准仍适用且账户可行时才恢复未发送腿；否则新展示重确认。无关账户任务不必停止。

### 6.3 资源结清与外部操作

同标的多 session 减仓争用同一个真实净仓资源，不各有虚拟余额。保证金按交易所、账户、子账户、cross 或 isolated 抵押池计算。其他账户余额不能填补本池不足。用户明确的组合安排另作为同事务资源约束，不预设组合限额。

成交、余单和快照衔接必须逐腿结清。一腿成交、一腿拒绝、一腿未知时，只释放有证据可释放的资源；不能整笔 operation 释放。快照先到、fills 后到或反向到达都以关联证据去重，不按消息到达顺序覆盖事实。账户原始观察、交易所订单和本地预留由 trading 同事务归并，避免账户 owner 与执行 owner 双写。

每次吸收快照时，reservation 更新必须带明确的订单/leg、resource 与账户作用域，不能无条件改写整张预留表。账户更新和目标预留调整必须同事务；目标不存在时拒绝，其他订单的预留及 unrelated unknown 占用保持不变。单账户 PoC `record_account_snapshot` 已按订单 ID 限定并验证目标不存在时无写入、多订单及 unknown 共存、同一匹配快照重复应用。它只接受调用者已匹配的快照，尚未实现本设计的多资源作用域、证据验证或 cursor 陈旧/乱序归并，不能将指定 ID 当作释放证据。

用户在交易所直接操作不受本地数据库锁控制。读取后至发送仍存在远端竞争；减仓使用实际支持的 reduce-only，开仓依交易所保证金与权限检查。如实记录拒绝或数量变化，不承诺本地快照锁住远端账户。外部订单 origin=external/unresolved，只同步事实、分析关系与提醒，不追认 hrafn 批准。

### 6.4 任务版本、备份与启动

work 固定 kind_version、checkpoint_schema_version，模型请求另固定 tool schema、parser 和指令版本。升级时保留旧定义到未完成工作结束，或显式迁移 checkpoint 并通过恢复实验。缺定义、解析不了旧 checkpoint 或参数已不兼容时标 blocked，显示原因；不能清空状态重新发送。迁移维护 operation、leg、attempt、call ID 和去重键不变。

启动顺序为取得单实例锁、打开数据库并校验迁移、恢复输入和工作、先核对 submitting/unknown 及受影响账户，再开放相关资源的新发送。聊天和固定通知可以较早恢复。旧进程迟到结果须匹配实例及 epoch，不能覆盖新 revision；epoch 仍不代表远端 fencing。

使用 SQLite 一致性备份并保存 schema、work 定义版本与附件 manifest。从旧备份恢复后全局禁止新发送，先核对备份后可能发生的订单与渠道效果，重建去重与占用依据；无法证明历史覆盖就保持受影响范围 blocked。恢复旧库不能凭“库里没有”断言远端不存在。SIGKILL 局部实验不证明掉电、磁盘损坏、备份回滚或迁移安全。

## 7. 数量、批准适用性与保护

A11 的批准绑定展示基准：BTC 0.01446、ETH 0.9379、SOL 43.02 空仓，各约一半，理论回补 0.00723、0.46895、21.51。执行时不得把新仓位再乘 50%。实际 instrument rule、最小额和 step 从交易所取得，记录规则版本、理论值、取整方向、实际值与差额。

默认待验证的近似政策为“不超过理论目标的最近合法数量”，需在正式卡片展示。差额小于一步仅证明算术取整边界，不能证明对用户目标忠实。零结果、粗步长、最小额不满足、可减量不足或标的、方向、风险范围实质变化都需解释并重新展示。正常忠实换算无需重复确认。这里不设通用百分比容差、固定批准有效期或实际 Backpack 精度。

批准适用性核验区分确定性事实与语义变化。市场走势变差本身不是否决理由；执行账户不可靠、权限不足或目标不可执行必须阻止提交。安排有新 revision 时先解释与旧批准的关系，不能自动按旧 token 发送，也不把不相干 revision 一律当额外人工 gate。无法确定范围时针对实际影响澄清。

保护按所选已验证路径展示。原生联动、固定数量和部分成交下的覆盖不能假定两家一致。主体订单 accepted、已成交、保护 accepted、triggered、filled 分别报告。保护失败或不足固定通知，记录发送结果并继续核对；不授予模型自动补保护、撤单或平仓权。批准的原有条件单触发无需再批准，新增或修改仍需批准。本次不新增 TP/SL 必须明确显示，不能从全损接受推导。

## 8. 持续导航、context 与渠道

每轮 context 包含已确认系统、本次安排、当前假设及其修订、未完成批准与执行、必要账户可靠性、未来分支及能力缺口。模型检索相关历史和 memory，压缩不能替代原始批准、关键证据和当前事实。模型请求保存实际输入，之后改 memory 或工具 schema 也能还原旧轮所见。

证据同时保存事件、可知和取回时间。历史回放按 cutoff 限制 available_at 与观测区间；时间未知保留未知，不用后来取得的历史数据证明当时可知。derived、synthetic、用户陈述身份沿摘要传播。Backpack Mark、Binance spot、成交量和盘口各自标口径；K 线承接推断不能变成 Taker Buy、清算或 ADL 实测。

后台采集以真实能力为前提，定时或变化唤醒模型判断相关性；部分符合即可提醒，不要求每条主观信号先注册。未来分支自动持久化，不等待逐项记忆指令。缺量能或 EMA 定义只限制对应分析，不能停止所有价格观察。提醒去重按事件和已看证据，不能吞新关键变化。逾期工作保留原计划时间和停机区间，重启后基于最新事实合并讨论，不补发每个错过周期。

模型不可用时主观分析明确暂停，已实现的确定性采集、订单核对和固定异常通知继续；恢复不自动交易。run 的 silent 只表示这轮无需提醒，不能抑制保护失败或持续未知通知。memory 接收反馈与反驳，用于调整相关性和频率，不修改安排、系统或授权。

明确归属的事件进入后端 session、桌面和对应 Topic，未归属事件进入全局视图与 General，真实归属歧义才澄清。session 在 Topic 创建成功前已存在。真正结束且操作、订单、仓位清结并复盘后可关闭 Topic；未形成仓位时还需无待处理操作、trace 已存才可按要求删除。活跃空仓不关闭，关闭 Topic 不删档案、不平仓、不撤单、不取消仍有效研究。

桌面令牌、Telegram 允许的 user/chat 及 callback 对象关系均在业务入口校验；消息、查询、按钮和健康详情同样受保护。交易凭据仅在后端适配器注入，不能进入模型、桌面、Telegram 或普通诊断。上线接入必须验证禁止提现和划转的实际凭据权限；不暴露相关 tool 不是权限证明。

systemd 管常驻后端，同机与异机使用相同 API、授权和批准语义。健康返回最后成功采集、同步、模型状态、核对积压、通知结果和观测时间。General 置顶可选。后端完全离线时缓存只显示最后已知状态，不承诺自动离线判断或 watchdog 通知。

## 9. first trade 逐步映射

本节是设计映射，没有执行回执。第一段 cutoff 为 2026-01-29 09:25 北京时间，第二段 A9 为 2026-02-06 09:00；后续用户回复无精确时间，不人为补造。

| 步骤 | 设计动作与存储 | 保留的业务及证据边界 |
| --- | --- | --- |
| U1/A1 | T1 记录输入、建立持续 session，读取账户证据，context 记录解除套保意图 | 无已注册系统；25.97 永续为 derived，现货为 synthetic；查询权限不是交易批准 |
| U2/A2 | evidence 保存用户区间、模拟日线观察与“尚未下破”；记录日期冲突 | 2025-11-21 与回忆日期不默改；四根小时线不验证多周日线 |
| U3/A3 | 确定性情景计算留 calculation version 和输入，保存观点失效参考 | 320u、3200u、10% 是演示值，不声称精确强平价，不双计浮盈 |
| U4/A4 | 记录本次全损选择、账户范围待澄清 | 不保证责任仅账户余额，不推出强制不设 SL 或未来预算 |
| U5/A5 | 建系统三项与安排草稿、保留未讨论退出项 | 本次不追加资金；草稿未确认，不默填未来规则 |
| U6/A6 | 保存止盈讨论候选与能力缺口 | 周期、成交指标是候选，不自动变为生效门槛 |
| U7/A7 | 生成不可变 context presentation | 接受价格承接的主观含义，不强制量化，不认定 ADL/Taker Buy 实测 |
| U8 | T4 确认系统和本次安排，关联 session 当前版本 | 一次确认多 item，不产生订单批准 |
| A8 | trading 生成独立操作展示 | Backpack SOL 现货市价卖出 25.99，保留 25.97 永续空仓，无新增 TP/SL；可售和可行性为 synthetic，真实仍需抵押、负债及可用量核验 |
| U9 | T5 模拟批准 A8 hash、方向、账户和排除项 | 本段到此停止；不运行发送，不补造 order ID 或成交 |
| 两段衔接 | 外部 facts 同步，更新同一 session context | BTC 0.01446、ETH 0.9379、SOL 43.02 为 fills 派生净仓，不是完整账户，不补造中间授权或 U9 回执 |
| A9 | observe work 唤醒 review，保存实际 context，生成 session delivery | 只用 09:00 前已完成 Mark K 线；59917.3、63358.3、前 UTC 日 62321.4 与约 5.74% 可引用，不当最早提醒、系统阈值或完整日线条件 |
| U10/A10 | 保存 Binance、社交与链上 user-supplied evidence 及对本次判断的作用 | 缺核验来源明确说明，不写“未发生”；保留原前低区域未对应，不把整数位加入系统，不以市场证据不足否决 |
| U11/A11 | T9 保存强反弹与再破低点分支；新建三腿约半仓展示 | 固定各币基准、买入回补、reduce-only；不提现、不改杠杆或 TP/SL；EMA 未明、Mark 无量能，不承诺已监测 |
| U12 | 语言解释绑定 A11，T5 模拟批准同一对象 | “卖出去”不改成卖出加空；到模拟批准结束，真实语言理解仍未测 |
| 后续未构造部分 | 需独立 synthetic 订单回执或授权的真实接入验收 | 不沿用真实 17:21 BTC 减仓、20:22 加空或提现；if 线仓位从自己的成交计算 |

## 10. AC-01 至 AC-29 的证据矩阵

D 表示本文设计覆盖，P 表示 [experiments.md](experiments.md) 与 [interrogate.md](interrogate.md) 中已运行的**局部**机制，U 表示未验证。本轮亲自运行修复后的 a.ts 和直接导入真实函数的 interrogate.ts，均退出 0；原始失败记录单独保留。每行都仍有 U，不把设计或 PoC 提升为 AC 通过。真实模型、Telegram、GPUI 和两家交易所链路全部未验，pi 环境阻塞未通过；完整 Sketch / Verify 保持未完成。

| AC | D：设计落点 | P：已有局部通过 | U：必须补的验收 |
| --- | --- | --- | --- |
| AC-01 | §2、T4、§9 U1–U8，同 session 三项与多 item 确认 | 无 | 真实模型多轮理解、确认与订单隔离 |
| AC-02 | §7–8 市场反证与执行检查分开 | 无 | 数据重算、完整对话、反证后知情操作 |
| AC-03 | §2 绑定上下文、针对真实动作歧义澄清 | 无 | 真实语言歧义、放弃与不强制 SL |
| AC-04 | system_versions、arrangements、T4 | 无 | 调整与系统修改区分、无静默切换 |
| AC-05 | T5、来源校验、唯一交易 owner | 既有批准 hash 冲突、缺展示时拒绝且不新增 operation；仅覆盖内容绑定局部 | 无批准、拒绝、仅系统确认时零发送，真实身份/来源 |
| AC-06 | §7 比例基准、规则版本与换算记录 | 三币固定基准、synthetic step 整数运算；同展示 ID 改数量 payload 被拒绝，两个合法输入各有独立 hash | 真实步长/最小额、粗步长忠实性、修改重确认 |
| AC-07 | T6/T7 每腿发送前重验 | 无 | 准备后变化、批准适用性、市场分歧不阻单 |
| AC-08 | §6.3 共享资源与原子保留 | 两 session 在余额100各取70只成功一个；目标70→40时其他预留20不变，可用量保持10 | 多资源、多腿、外部变化、组合范围 |
| AC-09 | §8 自主观察及 General/Topic 路由 | 无 | 真实早期提醒质量、路由与零交易 |
| AC-10 | §9 U10–U12 保留差异后展示 | 无 | 模型不伪造条件、不以分歧否决 |
| AC-11 | §7 保护独立状态、固定通知 | 无 | SL 触发、保护失败及送达，不自动补单 |
| AC-12 | T5/T7/T8、attempt、历史核对 | 12进程批准唯一、同内容重放去重、hash冲突拒绝；独立 HTTP 丢响应后只查不重发；另一订单快照后 unknown占用仍50 | 来源负例、真实历史/fills、迟到请求、通知与多端实接 |
| AC-13 | origin 与共享账户事实 | 无 | 真实外部操作同步，不补造授权 |
| AC-14 | 原始 trace、archive、memory 分权 | 无 | 完整复盘、系统修改确认、权限负例 |
| AC-15 | §2 重连、§8 健康与常驻部署 | 无 | GPUI断连、后端停机、API、置顶启停 |
| AC-16 | §6.4 版本与启动核对、T9 | 工具效果提交后 checkpoint 落后恢复；到期任务重启去重；提交未知先查 | 同机/异机、完整context、版本升级、旧备份、持续周期调度 |
| AC-17 | capabilities、§8 来源诚实表达 | 无 | 模型缺能力说明与执行数据缺口区分 |
| AC-18 | 逐腿状态、fills、protection、settlements | 重复 fill 去重；匹配快照只调整目标预留，多订单及 unknown 共存保持占用；同快照重放不变、缺目标拒绝且账户/预留不变 | 乱序、撤余单、真实部分成交及保护联动 |
| AC-19 | access 前置授权，输入来源不可伪造 | 无 | 全入口负例、零模型与受保护读取、实际凭据限制 |
| AC-20 | §8 模型隔离及固定能力继续 | synthetic 模型异常时 followup/sync 任务效果独立完成 | 真实模型故障、固定通知、常驻运行恢复不交易 |
| AC-21 | 抵押池资源与跨账户明确安排同事务 | 无；单余额互斥不覆盖抵押 | 多账户/子账户/模式、组合范围与接入计算 |
| AC-22 | §8 结束条件与 Topic 生命周期 | 无 | 真实Topic权限、关闭/删除、研究保留 |
| AC-23 | §9 两段套保和三币调整映射 | 固定比例算术局部 | 语义、完整账户、外部变更、成交后跟进；golden trace 仅模拟批准 |
| AC-24 | context 与 archive 保留多次尝试 | 无 | 真实跨尝试讨论、成本口径、无默认限制 |
| AC-25 | §7 市场未知与必要执行事实分开 | 无 | 成对case：知情决定可继续、执行缺口零发送 |
| AC-26 | followups、T9、空仓session | 到期记录重启与单次去重 | 多分支、周期唤醒、能力缺口、主动记忆与提醒 |
| AC-27 | model_requests、evidence时间、archive | 无 | 实际输入回放、未来信息负例、不按盈亏改写 |
| AC-28 | §8 核验关键陈述与context作用 | 无 | 模型完整核实尝试、反证通知、来源监测边界 |
| AC-29 | 本次安排范围、memory无授权写权 | 无 | 全损语义、提醒反馈质量、不推广与不静默改授权 |

## 11. 候选选择、嫁接与决策来源

已完整读取两份候选再选择。采用与独立静态比较一致的 A 基底；没有重跑候选生成，也不把既有审查说成新完成的跨模型实验。pstack 配置的 architect runners 为 opus/fable、arena runners 为 fable/sonnet、cross-judge pool 为 fable/sonnet；本文不声称这些模型均实际参加本次综合。独立比较的评分为文档判断，不是性能或可靠性测量。

| 比较项 | A | B | 综合判断 |
| --- | --- | --- | --- |
| 需求适配、接口深度 | 独立比较各4/5；客户端不拼持久工作 | 各4/5；只传 operation ID 的执行入口较明确 | 保留同一深业务接口，补来源与输入契约 |
| 恢复接缝 | 4/5；业务与 work 同库事务 | 3/5；domain dispatch、runtime receipt、repair/store generation | 单库减少必须实现的恢复协议 |
| 实现维护成本 | 3/5；自建工作引擎仍有成本 | 2/5；runtime 复用加双库修复 | 接受自建最小工程工作状态，不按表数评价 |
| 可验证性 | 4/5；已有局部PoC | 4/5；计划明确，真实依赖前置受阻 | A局部成功只支持局部机制；B未跑不等于runtime失败 |

独立比较合计 A 19/25、B 17/25，出处为 [review-comparison](review-comparison.md)。基底选择以所有权与事务为主，不由总分或 B 网络安装失败单独决定。

| 决定 | 来源 | 理由、接受的代价与反证条件 |
| --- | --- | --- |
| D1 应用单库与单交易 owner | A §3/5；比较评审 | 同事务保存输入/工作、批准/操作及资金事实；接受自建调度与迁移责任。若关键恢复不可控，重新比较runtime，而非添加第二套权威调度 |
| D2 嫁接逐腿与attempt | B §7/8.3；比较评审 | 独立发送意图、payload、规则版本与撤回竞争适配进 trading；接受更多关系表以表达真实约束 |
| D3 嫁接版本恢复 | B §9及P1/P3/P6 | work kind/version、缺定义blocked、真实kill、独立下游和旧备份核对；采用单库备份，不复制双库manifest协议 |
| D4 补实际模型输入和工具来源 | 比较评审“模型与工具input” | 完整请求不可变内容、工具原始及解析参数、同key异payload拒绝；接受存储与隐私访问成本，不能只存hash |
| D5 补批准来源关系 | 比较评审“批准来源”；PRD EXE-02 | 原始用户input、身份、session和展示关联；语义仍由模型理解，不增普遍二次按钮gate |
| D6 拆财务与运行记录 | 比较评审“九表”“reservation结清” | 放弃固定九表；inputs、tool_calls、approvals、attempts、fills 独立。changes只作导航，不吸收领域约束 |
| D7 薄模型单轮驱动 | A §6；B §3源码观察 | 默认应用控制持久屏障，pi-ai或直接SDK待验证择一；agent-core需证明hook屏障。pi-durable不作为默认生产核心 |
| D8 持续session与模型语义 | PRD P-02/03/07/10；first trade | 不把主观形态编码为交易许可，不把仓位结束等同假设结束；语义质量需真实使用评阅 |

拒绝 B1 双库作为默认：sleep、signal、checkpoint 的复用是真实候选收益，但仍需自建交易账本与双库交付、修复、保留和备份。B 的安装受阻仅限制当前证据，不能证明其不可用。拒绝 B2 全领域迁入 runtime documents：批准与长期财务事实会绑定 experimental 依赖的迁移。拒绝 A work 与 pi tasks 并行成为两个权威调度器。拒绝 agent 直接拿交易 mutation tools、通用 journal 替代财务记录、凭 hash 推断用户同意、凭无挂单推断未执行。

候选在持续session、主观理解、未知先查和证据边界上已收敛，无需另作拼装。详细上游研究保留在 [A §1/12](candidates/a.md) 与 [B §3](candidates/b.md)，本文未重新审计上游源码：agent-harness-backend `2a16fdb9ac25da3753c088290b3ea3e85502ac73` 的checkpoint/未知工具核对，pi `00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88` 的轻循环与durable，LofiBot `a4e94e97c9ed3d48d03457334cf69cec35789bbc` 的memory出处分层。源码观察不等于运行验证。A未取得正文的两篇Anthropic参考不用于支持具体保证。

## 12. 当前证据、风险与实现前关键验证

[experiments.md](experiments.md) 报告 A 在 Node 24.13.1、文件SQLite 3.51.2、WAL/FULL 下局部通过真实子进程 SIGKILL、批准唯一、工具结果原子写、单余额预留、一个快照吸收fixture及独立HTTP未知查询。不是本设计全schema的实现。比例实验仅支持正数、8位小数及synthetic规则，不是通用decimal引擎。B固定源码取得成功，但依赖网络失败、构建缺tsc，sleep/signal真实恢复未运行；保留脚本仅语法检查通过。

本轮已直接修改并运行真实 PoC：`apply_approval` 从实际 payload 计算 SHA-256，绑定持久展示及原批准，不一致拒绝且不建 operation；`record_account_snapshot` 只更新指定订单预留，保留其它及 unknown。原始反例中 operation=1、available=-10、unknownHeld=40，修复回归分别为 0、10、50。同内容批准重放仍只有一个 operation。`a.ts` 与直接调用其函数的 `interrogate.ts` 均退出 0，精确命令与完整输出见 [实验报告](experiments.md) 和 [审查记录](interrogate.md)。局部验证与审查已完成，等待用户设计验收；完整产品、真实模型、渠道、交易所均未验证，pi 环境阻塞未运行，不能判其缺陷。V1–V8 仍是完整实现的验证工作，不是本轮局部修复未完成。

| 优先验证 | 必须看到的证据 | 若失败的处理 |
| --- | --- | --- |
| V1 实际输入与工具恢复 | 请求后改memory/schema再重启，仍能导出旧实际输入；写工具commit后kill不重复效果，同ID异payload拒绝 | 重做输入与receipt关系，不能靠重建“应该看到的context”掩盖 |
| V2 批准来源与撤回竞争 | U8、U11、memory旧批准、错session、旧卡、伪造input均零发送；多端一个operation；撤回与submission_intent只有一个胜者 | 修正唯一批准入口与来源关联；另用真实模型评阅U12，程序负例不代替语义 |
| V3 逐腿资源生命周期 | 两session共享净仓、独立抵押池、组合范围、乱序fill/快照、外部变更、partial后cancel、未知长期保留 | 修订资源身份及settlement，不通过新增默认交易限制规避 |
| V4 完整恢复边界 | 发送前后kill、迟到请求、模型工具屏障、缺任务版本、迁移、旧备份、通知成功后崩溃 | 不能保证的路径保持blocked/unknown；核心假设失败回到结构选择 |
| V5 两段真实模型评阅 | 足够context下U7主观含义、U10全部关键陈述核实或说明、U11分支、U12方向与来源均可评阅 | 先检查模型能力及context，再针对具体失败改harness，不预建分类gate |
| V6 真实渠道与部署 | GPUI与Telegram同session/卡片、鉴权负例、Topic生命周期、断连恢复、后端常驻、固定通知、健康时间 | 按路径记录未支持，不把模拟路由称接入通过 |
| V7 两家交易所 | 分环境记录凭据禁提现划转、账户/子账户模式、数量步长、最小额、reduce-only、client ID历史、下单撤单、条件单提交/触发/成交及部分成交保护 | 未验路径不开放真实执行；Backpack不移出v0.1；具体实盘另获具体批准 |
| V8 存储与维护 | 掉电/磁盘故障、访问权限、备份恢复、数据保留与去重寿命、长期context检索；实际负载下的工作延迟 | 不把SIGKILL等同掉电保证；性能无测量不承诺 |

进入完整实现前先完成 V1–V4 尚未覆盖的最小纵向机制切片，并持续运行本轮已修复的两类反例回归；并行准备 V5 的真实模型评阅。此为下一实施建议，不是本轮启动命令。真实交易上线还必须完成 V6/V7 的对应路径，且未经具体授权不运行实盘。

用户最终验收关注：持续导航是否保留原业务；批准和执行是否可解释；A基底及两组嫁接是否合理；未验证项是否清楚且有可执行验证责任。表和接口的工程细节由实现者承担，不能把这些未完成验证转成用户逐字段裁决。
