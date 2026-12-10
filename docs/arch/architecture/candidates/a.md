# 候选 A：应用拥有持久工作与交易执行的 TypeScript 模块化单体

本候选解决的是一桩主观交易假设如何跨入口、多次运行和多次交易持续工作，同时让批准、账户占用及未知订单可恢复、可解释。用户提供 context 和验收，设计者承担接口、事务与故障验证。本轮只交付候选设计，不实现产品，不运行真实交易。

A 的明确选择是一个独立常驻 TypeScript 后端、一份应用拥有的 SQLite 数据库、一个交易执行写入者。模型循环可替换为 pi-agent-core 或直接模型 SDK。两种循环都不拥有业务持久化、调度和交易凭据。Rust Ely/GPUI 与 Telegram 是同一后端的入口。Backpack 与仅永续交易的 Hyperliquid 都在 v0.1 范围内。

全文的接口、字段和事务均为**设计，未验证**。源码或文档观察另标来源。本轮没有产品机制实验、真实模型评测或渠道和交易所验收，不以接口自洽宣称运行通过。

## 1. Ground 与本候选边界

完整读取了 `AGENTS.md`、`AGENTS_DEV.md`、`PRD.md`、`docs/golden-traces/first-trade.md`、共同 `brief.md`，以及 poteto-mode、architect、design-red-flags、runner-prompt 和 rationale-template。`git diff 13476f0b00af30b33e3dc5656caa1cf40198b068 -- PRD.md docs/golden-traces/first-trade.md` 输出为空。冻结业务没有变化。brief 明确以 TypeScript 取代旧 Python 默认，其余业务继续遵守 PRD。

本轮仓库跟踪文件是产品与技术文档，没有可继承的后端实现。本候选按 architect 的独立 runner 范围工作，不读取或改写候选 B，不在这里选出综合方案。pstack 的 architect runners 配置为 opus、fable，但本轮没有启动或完成这两个模型的独立审查，不能把本稿称为多模型共识。

阶段记录与 throughput checkpoint 如下。状态只描述候选 A。

- [x] Ground。读冻结材料，核对本地参考和可获取公开资料。
- [x] Sketch。先写调用方，再推导模块、类型、表和事务。
- [x] 红旗自检。逐项记录结构约束及待证明项。
- [ ] Agree。由共同实验对照独立候选后综合，本候选不代办。
- [ ] Implement。按用户范围跳过完整产品实现，仅列 PoC 命令计划。
- [ ] Scrap。PoC 若否定单写入者、换算或恢复假设，重做对应结构。

并行单元是 A、B 两份隔离文档。A 内的事务推导依赖业务 grounding，顺序完成。后续验证按“持久恢复”“账户执行”“模型语义”三个独立风险分组，生成者与审查者分离。不因等待语义评审而阻塞可离线进行的故障实验。

### 1.1 已有参考的运行模型

**本地源码观察。** `agent-harness-backend` HEAD 为 `2a16fdb9ac25da3753c088290b3ea3e85502ac73`。读取 `src/harness/core/checkpoint.py` 全文，以及 `core/tool_runtime.py:165–309`、`db/tool_calls.py:120–239` 的相关实现。

checkpoint 用消息、pending step 和待回复位置描述运行断点。工具请求必须有稳定标识，未回答的工具请求必须有对应 pending step。tool runtime 先重新检查调用者权限，再恢复已存工具结果。副作用结果未知时先查询下游。只有存储接受了“确定未执行”的核对结果且调用者仍有执行租约，才允许重试。数据库核对入口再次检查运行和租约，防止恢复者覆盖活跃执行者。

对 hrafn 的含义是，checkpoint 只能证明模型循环走到哪里，不能证明交易所是否成交。订单核对必须使用业务订单标识和下游证据。A 借用这一机制，不复制 Python 框架、PostgreSQL 行锁、客服业务或 Evolve。此处是源码阅读，没有运行参考项目测试。

**公开文档观察。** pi 固定提交可获取，确有 pi-ai、pi-agent-core、pi-coding-agent 与独立 pi-durable。agent-core README 描述可等待的订阅、工具前后 hook、prepareRequest 与 finishTurn。durable README 描述自身拥有 transcript、document、task、checkpoint 和恢复调度，且标为 experimental。由此可得两个真实不同的持久化归属选项，不能仅以“都用 SQLite”认为两者同构。

**公开文档观察。** LofiBot 的固定提交 memory 文档把原始 journal、笔记、表示层和注入 context 分开，文档描述 SQLite 版本检查、作用域与原子发布。A 借用出处保留、在线记忆和后台整理的分离。没有重新验证 LofiBot 的任务收益，也没有把其记忆权限规则直接当交易授权规则。

## 2. 调用者先行

以下是拟定调用用法，代码块是接口草图，未编译。渠道解析后的类型属于 hrafn，不导出 Telegram、HTTP、pi 或交易所协议类型。

桌面发送一条消息并重连。鉴权在 API 边界完成，`principal` 只能由后端签发。

```ts
import { conversations } from "@hrafn/conversations";

const receipt = await conversations.record_input(principal, {
	request_id: desktop_request_id,
	target: { kind: "session", session_id },
	input: { kind: "message", text: "把三币空仓各减约半仓" },
});
const view = await conversations.get_view(principal, { kind: "session", session_id });
const changes = conversations.list_changes(principal, view.cursor);
```

调用方只负责保存 request_id 以便重试，展示 `view`，并消费已提交的 changes。它不负责建 run、写 inbox、恢复工具、补发提醒或保存权威 session。General 输入使用 `{ kind: "general" }`，不会自动创建假的交易 session。

Telegram 按钮和桌面按钮批准同一个展示对象。两个入口重试返回同一操作的状态。

```ts
import { trading } from "@hrafn/trading";

const result = await trading.approve_operation(principal, {
	operation_id: card.operation_id,
	display_hash: card.display_hash,
	decision: "approve",
	request_id: callback_request_id,
});
```

`approve_operation` 隐藏批准去重、状态竞争和执行任务创建。它不立即许诺成交。普通自然语言先作为消息进入模型，由模型结合当前展示解释；后端只接受来源为该授权用户原始输入、明确关联当前对象的批准解析结果。模型自发输出不能产生批准。存在多个候选对象或不可消除的方向歧义时继续对话。U12 的业务夹具明确关联 A11，因此仍批准 buy-to-reduce，不从“卖出去”孤立推导方向。

模型工具的调用者只提出展示与跟进，不能接触签名或提交接口。

```ts
const card = await tools.present_operation({
	session_id,
	request_ref: user_input_ref,
	intent: reduce_three_shorts,
});
await tools.record_followup({
	session_id,
	source_refs: [user_input_ref],
	text: "强势反弹后看新区间；再破 59917.3 时重新讨论",
	observation_refs: available_price_sources,
});
return { kind: "silent", reason: "本轮没有新的相关变化" };
```

工具同时保存业务对象与唤醒所需记录。调用者不需要“先存 memory 再设 timer 再发通知”的跨模块协调。`silent` 仅是该 run 无需打扰用户，不能结束 session、删除未来分支或吞掉订单异常固定通知。

## 3. 模块与数据所有权

单进程后端中有并发的网络 I/O 和受限模型任务。SQLite 使用本机磁盘，不放网络共享盘，不做多主部署。所有短写事务经过同一个数据库连接的串行写队列。网络、模型和发送等待不在事务内。

模块关系如下。箭头表示调用或已提交事件的读取，框中的名称是拟定包边界。

```text
Rust Ely/GPUI ── HTTPS + SSE ─┐
                            ├─ ingress/auth ── conversations ── context
Telegram General/Topic ──────┘          │               │            │
                                      │               └── model adapter
                                      │                      │
                                      └──────── trading ◀────┘ proposals only
                                                   │
                                           exchange adapters

runtime ── schedules conversations / observations / trading reconciliation
observations ── account facts to trading; market evidence to context
notifications ── consumes durable deliveries; routes to GPUI view / Telegram
All owned writes ── application SQLite transaction boundary
```

| 模块 | 独占的知识与权威写入 | 对外能力与禁止依赖 |
| --- | --- | --- |
| ingress/auth | 授权身份与凭据引用、输入解析、渠道 request key | 授权必须先于模型、查询与按钮处理。不得直接访问 SQL 或交易所 |
| conversations | session 身份、Topic 映射、输入归属、用户确认的系统及本次安排 | `record_input`、`get_view`、`list_changes`、`confirm_context`、`close_session_if_settled`。不判断市场对错 |
| context | 带来源的证据、当前判断组织、memory、档案、followup 文本 | `build_context`、`record_evidence`、`record_followup`、`record_memory`、`build_archive`。不能写确认或订单 |
| trading | 账户事实与抵押边界、操作展示和批准、订单、额度保留、核对结论 | `present_operation`、`approve_operation`、`get_operation`、`record_account_snapshot`、`reconcile_order`。唯一可调用交易所 mutation 的模块 |
| observations | 数据源能力、采集与来源时间解释 | `collect_observations`、`get_capabilities`。行情只产生证据，账户原始结果交 trading 归一化，不能自造批准 |
| runtime | 事件入队、到期工作、run checkpoint、工作租约与恢复 | 内部 `start_due_work`、`resume_work`。只理解工作生命周期，不理解熊市或止盈语义 |
| notifications | 通知送达状态、渠道失败、可选 General 置顶 | `record_delivery`、`send_pending_deliveries`。记录发送尝试、成功、未知，不能声称用户已读 |
| model adapter | 一个模型轮次的协议转换、流式输出、取消和错误 | pi 轻循环或模型 SDK 插件，业务方不导入其 wire types |

`context` 是给模型取证与记忆的深模块，`trading` 是从展示目标到核对结果的深模块。避免分出 `ValidateService`、`SaveService`、`OrderWorkflowService` 等只有转发作用的层。通常入口、业务 owner、私有存储三个位置即可追踪一个命令。SQLite 事务设施只提供同步 transaction scope，不是公开万能 repository。

每个包只导出业务入口与 schema 派生类型。包内部路径不出现在 exports，禁止外部相对路径越界导入，CI 的 import 图检查覆盖相对路径逃逸。SQL 与 SDK 依赖只允许在 owner 的 private 路径。仅靠“请勿导入”的注释不构成隔离。

模型注册表是一份由工具 schema 及其实现生成的清单。API schema 同源生成桌面 Rust DTO、OpenAPI 和验证器，不能手工维护第二份方向枚举。类型检查不代替 API 身份和批准校验。

## 4. 核心类型与接口草图

类型用于表达工程事实，主观观点保留为有出处的文本，不引入语义分类 gate、约束等级 DSL、默认风险阈值。下列品牌类型由边界 parser 创建，不能由模型参数直接强转。

```ts
type Id<K extends string> = string & { readonly __id: K };
type Decimal = string & { readonly __decimal: unique symbol };
type Instant = string & { readonly __instant: unique symbol };
type Ref = { journal_id: Id<"journal"> };
type SessionId = Id<"session">;
type OperationId = Id<"operation">;
type Principal = { readonly user_id: Id<"user">; readonly auth_id: Id<"auth"> };
type Target = { kind: "general" } | { kind: "session"; session_id: SessionId };
type Scope = {
	venue: "hyperliquid" | "backpack";
	account_id: Id<"account">;
	subaccount_id: Id<"subaccount">;
	collateral_pool_id: Id<"pool">;
};
type Evidence = {
	ref: Ref;
	identity: "live_observation" | "historical" | "derived" | "user_supplied" | "synthetic";
	source: string;
	market: string | null;
	price_kind: "mark" | "spot" | "trade" | "index" | null;
	event_at: Instant | null;
	available_at: Instant | null;
	retrieved_at: Instant;
	verification: "observed" | "inferred" | "unverified";
	body: string;
	parent_refs: readonly Ref[];
};
type SystemDefinition = {
	logic: string;
	entry_exit: string;
	position_management: string;
};
type ContextRevision = {
	session_id: SessionId;
	revision: number;
	system_ref: { id: Id<"system">; version: number } | null;
	hypothesis: string;
	current_reasoning: string;
	arrangement_refs: readonly Ref[];
	evidence_refs: readonly Ref[];
	followup_refs: readonly Ref[];
};
type QuantityTarget =
	| { kind: "exact"; quantity: Decimal }
	| {
		kind: "fraction_of_displayed";
		numerator: bigint;
		denominator: bigint;
		base_quantity: Decimal;
		base_snapshot: Id<"snapshot">;
		rounding: "nearest_valid_not_above_target";
	};
type OrderIntent =
	| { kind: "sell_spot"; market: Id<"market">; quantity: QuantityTarget }
	| {
		kind: "reduce_perp"; market: Id<"market">;
		position_side: "long" | "short"; quantity: QuantityTarget;
	}
	| {
		kind: "open_perp"; market: Id<"market">;
		side: "buy" | "sell"; quantity: QuantityTarget;
	};
type OrderMethod =
	| { kind: "market" }
	| { kind: "limit"; price: Decimal; time_in_force: "gtc" | "ioc" }
	| {
		kind: "trigger"; trigger_price: Decimal;
		execution: { kind: "market" } | { kind: "limit"; price: Decimal };
	};
type ProtectionLeg = {
	purpose: "take_profit" | "stop_loss";
	method: Extract<OrderMethod, { kind: "trigger" }>;
	coverage: { kind: "fixed"; quantity: Decimal } | { kind: "venue_linked_fill" };
};
type Protection =
	| { kind: "none" }
	| { kind: "approved_path"; capability_ref: Ref; legs: readonly ProtectionLeg[] };
type OperationDisplay = {
	id: OperationId;
	session_id: SessionId;
	scope: Scope;
	legs: readonly { intent: OrderIntent; method: OrderMethod; protection: Protection }[];
	arrangement_refs: readonly Ref[];
	impact: string;
	limitations: readonly string[];
	display_hash: string;
};
type ApprovalResult =
	| { kind: "accepted" | "already_accepted"; operation_id: OperationId }
	| { kind: "refused" | "superseded" | "needs_clarification"; explanation: string };
type OrderOutcome =
	| { kind: "prepared" }
	| { kind: "submitting"; client_order_id: string }
	| { kind: "unknown"; client_order_id: string; evidence_refs: readonly Ref[] }
	| {
		kind: "accepted" | "partial" | "filled" | "cancelled";
		exchange_order_id: string; filled: Decimal; remaining: Decimal;
	}
	| { kind: "rejected"; reason: string };
type RunEnd =
	| { kind: "reply"; text: string }
	| { kind: "silent"; reason: string }
	| { kind: "waiting_user"; display_ref: Ref }
	| { kind: "model_unavailable"; diagnostic_ref: Ref };
```

`ProtectionLeg` 与取消、改保护操作在正式 schema 中分别定义为显式命令，必须引用展示的现有订单或保护路径。它们与开减仓共用批准入口，不能退化为任意交易所参数字典。`OrderIntent` 展示主要路径，非完整交易所协议。HTTP 编码把 bigint 写成十进制字符串，金额和数量全程用 decimal 或整数最小单位，禁止 JS number 财务运算。

`Scope` 的 collateral pool 来自交易所适配器确认的保证金制度。cross margin 的共享池与 isolated position 必须不同。其他账户余额不混入本账户可用额。session 对仓位的关联是解释关系，不拥有另一套虚拟真实余额；同标的多个 session 共用同一真实净仓与待减数量。

```ts
interface Conversations {
	record_input(p: Principal, input: InputEnvelope): Promise<InputReceipt>;
	get_view(p: Principal, target: Target): Promise<ConversationView>;
	list_changes(p: Principal, cursor: Id<"journal">): AsyncIterable<ViewChange>;
	confirm_context(p: Principal, confirmation: ContextConfirmation): Promise<ContextRevision>;
	close_session_if_settled(p: Principal, id: SessionId): Promise<CloseResult>;
}
interface Trading {
	present_operation(context: SessionContext, intent: OperationIntent): Promise<OperationDisplay>;
	approve_operation(p: Principal, decision: ApprovalInput): Promise<ApprovalResult>;
	get_operation(p: Principal, id: OperationId): Promise<OperationView>;
	record_account_snapshot(snapshot: VerifiedAccountSnapshot): Promise<Ref>;
	reconcile_order(id: Id<"order">): Promise<OrderOutcome>;
}
interface ModelTurnDriver {
	create_response(context: ModelContext, signal: AbortSignal): Promise<ModelResponse>;
}
interface ExchangeAdapter {
	get_capabilities(): Promise<ExchangeCapabilities>;
	get_account(scope: Scope): Promise<AccountObservation>;
	get_order_evidence(query: OrderQuery): Promise<OrderEvidence>;
	submit_order(order: PreparedOrder): Promise<SubmitOutcome>;
}
```

这里未展开的 `InputEnvelope`、视图和查询 DTO 均由所列业务 schema 派生，接口草图不冒充可直接编译的库。`submit_order` 只在 trading 的私有导入图里可达。`PreparedOrder` 只有交易事务通过后由 owner 构造，外部 API 不接受它。新增成交能力时必须补齐适配器能力、确认展示和验证证据，不能仅添加一个模型 tool。

## 5. SQLite 数据与事务

### 5.1 九张表足够表达候选 A 的不同持久语义

这是关键 schema 草图，不是迁移文件。JSON 存业务聚合正文；唯一键、调度键、批准关联和金额占用等需要跨行约束的字段独立列出。避免把 PRD 的每个名词或模型语义标签变成表。

| 表与 owner | 关键字段 | 约束与读取路径 |
| --- | --- | --- |
| `sessions`，conversations | `id, hypothesis_state, context_revision, system_id, system_version, telegram_chat_id, telegram_topic_id, topic_state, created_at, closed_at` | Topic 对 `(chat_id, topic_id)` 唯一，session 最多一个有效 Topic。General 无 session 行。仓位归零不改 hypothesis_state |
| `documents`，按 kind 分属 conversations/context | `kind, id, revision, session_id NULL, body_json, source_refs_json, confirmed_by_input NULL, created_at, supersedes_revision` | PK `(kind,id,revision)`，不可原地覆盖。kind 包括 system、context、followup、memory、archive、capability。system 的正式版本必须有用户确认来源。memory 方法不能写其他 kind |
| `journal`，各 owner 通过共用 append 边界 | `seq, event_id, kind, session_id NULL, work_id NULL, operation_id NULL, source_key NULL, payload_json, provenance_json, recorded_at` | event_id 唯一，输入 source_key 唯一。全局 seq 支持 SSE 游标、原文引用和分页检索。工具结果用 `(work_id, tool_call_id)` 派生 event_id 去重 |
| `work`，runtime | `id, kind, target_id, dedupe_key, due_at, status, epoch, lease_until, attempt, checkpoint_version, checkpoint_json, source_seq, last_error, ended_at` | dedupe_key 唯一，索引 `(status,due_at)`。agent-run 本身就是一个 work，不另设 runs、steps、timers 和 inbox 表。checkpoint 持稳定调用标识及已提交结果引用 |
| `accounts`，trading | `scope_key, snapshot_id, revision, observed_at, synchronized_at, complete, reliability_json, balances_json, positions_json, orders_json, capability_ref, source_cursor` | 每 scope 一行最新权威视图，revision CAS。原始相关快照保留在 journal，历史比例基准引用不可变 journal。不得把字段缺失解析为零 |
| `operations`，trading | `id, session_id, revision, display_json, display_hash, state, approved_by_input NULL, approved_at NULL, superseded_by NULL, preparation_ref NULL` | 展示后正文不可变，修改建立新对象并使旧对象 superseded。批准与展示 hash 绑定。一次批准覆盖展示的 legs，不覆盖未来操作 |
| `orders`，trading | `id, operation_id NULL, leg_index, origin, scope_key, client_order_id, exchange_order_id NULL, intent_json, submitted_quantity, state, filled, remaining, protection_json, evidence_cursor, last_checked_at` | hrafn 订单 `(operation_id,leg_index)` 唯一。`(scope_key,client_order_id)` 和已知交易所订单 ID 唯一。external 行不补造 operation；外部观察标识与本应用请求关联不明时保留未知 |
| `reservations`，trading | `operation_id, scope_key, resource_key, amount, snapshot_revision, constraint_revision, state` | PK `(operation_id,scope_key,resource_key)`。资源包括余额、保证金、可减仓量与用户明确的组合额度。未知提交保留占用。终态是否释放由核对决定 |
| `deliveries`，notifications | `id, source_event_id, channel, target, payload_json, state, attempt, next_attempt_at, remote_message_id NULL, last_error, sent_at NULL` | `(source_event_id,channel,target)` 唯一。业务通知与原事件同事务创建。发送成功、失败和未知分别记录 |

账户观测中的交易所订单摘要不作为 `orders` 的第二个执行状态 owner。trading 在一次归一化事务内更新账户快照及相关订单事实，快照保留原始观察出处，操作视图以核对后的订单记录为准。成交按交易所 fill ID 去重写入 journal，索引 source_key；累计成交由确定性归并计算，乱序旧状态不能覆盖新成交事实。

九张表承担九种访问与约束需求。`documents` 合并低频版本化正文，`work` 合并 inbox 消费、run 与定时工作。没有通用 event sourcing 回放框架，也没有独立业务状态与 workflow 状态互相同步的一套影子对象。journal 支持审计和恢复读取，当前聚合仍以其 owner 的表为准，不能从不完整日志任意重建账户事实。

### 5.2 事务边界

数据库启用 WAL、foreign_keys 和经持久性实验确认的同步设置。初选 `synchronous=FULL`。SQLite 单写限制是候选约束，不能把它当已测吞吐结论。

**T1，接收输入。** 鉴权和结构校验后，`BEGIN IMMEDIATE` 插入带 source_key 的 journal 输入及 dedupe work，再提交、回复接收成功。重复请求返回已有 receipt。Telegram polling offset 只在输入提交后推进，重复 update 按 key 去重。未授权输入不进入受保护查询或模型任务。

**T2，处理一个模型轮次。** runtime claim work 时增加 epoch，checkpoint 与后续写入检查 epoch。保存完整模型 response、稳定工具请求 ID 和 pending 调用后才能执行工具。读工具可以重跑，但记录为新的观测时间；业务写工具用 `(work_id,tool_call_id)` 的幂等事件在同一事务保存结果和业务变更。重启读取已提交结果，不再次执行同一写入。模型返回后、落盘前崩溃可以重新请求模型，此时尚无工具副作用。

**T3，确认系统及安排。** 将用户确认原文、被展示 revision、system 三项定义、本次安排、session 关联与 trace 在一个事务保存。一次确认包含多个 item，不按信息类别增加人工 gate。订单批准不在这个事务中生成。模型提出改系统只保存草稿，memory 整理没有调用 T3 的权限。

**T4，展示与批准。** 展示内容、比例基准、数据限制、TP/SL 路径和计算口径以 canonical encoding 生成 hash 并保存，两个入口展示同一内容。批准事务验证身份、来源、hash 与对象状态，CAS `presented -> approved`，追加批准事件并创建唯一 execute work。重复批准返回同一 ID。拒绝、修改和批准竞争由同一事务线性化。已开始提交后收到修改不能伪称撤回成功，只能展示真实状态并提出新的需批准操作。

**T5，核验与保留额度。** trading 的账户执行队列先取最新所需账户事实，网络查询不持 SQL 事务。进入 `BEGIN IMMEDIATE` 后重新核对 snapshot revision、批准适用性与 arrangement revision，将所有 session 的有效 reservations 纳入确定性计算。一次插入该 operation 全部 legs 的 reservations 与 prepared orders，再提交。若期间 revision 改变，重新查询和计算，不能沿用先前“通过”。用户明确组合安排涉及的所有 scope 在同一事务检查，不能按 session 或单账户分别放行。

**T6，提交与回执。** 每个 leg 在短事务内从 prepared 改 submitting，写固定 client_order_id、最终参数及检查证据，然后提交事务，再请求交易所。交易所返回后独立事务记录接受、拒绝或未知，并安排核对。网络与数据库之间不存在原子提交。进程死在这段间隙时，该 leg 必须进入 unknown 核对，不直接重发。

**T7，归并事实与通知。** 核对订单历史、成交、条件单和账户，原子写事实、订单结果、占用调整、journal 与 delivery。部分成交不能释放全部占用。已经体现在可靠账户快照中的成交或挂单占用与本地保留只计一次，必须通过订单标识及 snapshot cursor 对齐；无法对齐时保留保守占用并告知等待核对，不用乐观扣减制造可用资金。

**T8，跟进与静默结束。** 模型保存 followup、相关证据和其作用，同时 upsert 对应工作。结束 run 时原子保存 checkpoint 终态与选择的 delivery，silent 不创建用户提醒。后台工作仍可在下一次数据变化或到期时创建新 run。关闭 Topic 不删除这些工作。

### 5.3 账户并发的可证明边界

候选 A 不把 TTL 租约当交易所 fencing。一个后端持有本机 OS 进程锁和唯一数据库写连接。第二个后端启动时拒绝成为交易写入者，API 只读实例也不能取得交易 mutation 能力。容器复制同一数据库或在另一台主机运行第二个写入者不受支持。

交易网络调用不因 work lease 过期而交给另一个执行者。进程存活但网络卡住时，该 scope 维持 in-flight 标记并继续核对；不启动重复发送者。进程真正退出后才由新进程恢复，submitting 先按未知处理。数据库 epoch 防止迟到模型结果写入，但不声称 epoch 能阻止已经发往交易所的请求。

对不同账户可并行采集，对交易提交先采用全局单一执行协调器。这样跨账户组合约束不会依赖多个锁的获取顺序。代价是提交吞吐低且一个未知占用可能降低相关账户的可用额；个人产品可先接受，性能是否够用仍需测量。调度、对话和通知不等待订单核对完成。

用户在交易所直接操作仍可能发生在最后一次查询与提交之间。A 不能承诺外部原子性。减仓使用交易所真实支持的 reduce-only 与数量上限，新增仓位依赖交易所保证金检查并报告拒绝。外部操作导致数量、抵押或批准范围变化时，重新核验，不把前次快照当锁住交易所的证据。

## 6. 调度、模型循环与 context

### 6.1 一条持久工作路径

所有用户消息、账户变化、来源采集完成和到期跟进先落 journal，runtime 使用 work 唤醒。后台 session 定期获得可用证据，由模型判断相关性，不要求把每个主观信号预注册。确定性采集任务只需要真实存在的 source capability 和查询范围，不把“强势反弹”翻译成未经用户同意的 EMA 或影线 gate。

同一 session 的语义 run 串行消费输入，避免两个模型同时覆盖当前 context。不同 session 的模型请求可并行，trading 的账户协调仍共享。run 在等待用户确认时结束当前计算，不持有模型连接和账户额度；已批准执行所需 reservations 才进入执行流程。

每个 followup 关联自然语言目标、来源、最新已看证据与下一唤醒安排。过期定时事项在重启时先核对现状，合并无新事实的重复唤醒，同时保留原定时间和错过区间。订单未知与保护失败通知不得当普通提醒去重。新关键证据使用新的事件标识，不能被“同一 session 已提醒”吞掉。

依赖模型的判断在模型不可用时明确暂停。订单核对、已实现的确定性数据采集和固定异常通知继续运行。模型恢复只恢复分析和已有获批流程的核对，不产生新批准，也不把累计触发事件解释成一批待执行交易。

### 6.2 pi 是可插拔计算依赖

首选验证路线是薄应用循环加 pi-ai 或直接供应商 SDK。应用循环的断点只有“已存输入”“已存模型响应及工具请求”“已存工具结果”“已结束或等待用户”。模型不能调用交易所提交工具，因此 SDK 的工具循环自动重试不能绕过 T4–T6。

pi-agent-core 是第二个同接口实现候选。它只在一个 work 的受限生命周期内存在。工具执行必须等待应用持久化屏障，工具实现都进入 owner 的幂等接口。公开 README 的 awaited subscriber 语义是候选可用证据，不是已验证的掉电恢复保证。若 PoC 表明 hook 抛错后仍能运行工具，或 continue 无法忠实恢复未回答调用，则放弃 agent-core 路径，使用应用单轮驱动，不修改业务存储迁就 runtime。

不采用 coding-agent 默认文件、shell 和网络工具。交易所密钥不进入模型进程工具参数、消息、记忆或普通诊断。pi-durable 不进入 A 的生产依赖，因为它会同时拥有 conversation、task 和 document，改变 A 的核心持久化归属。不是认为它不存在或不能工作，而是交由另一结构候选评估。

### 6.3 context、memory 和原始档案

每轮 context 固定包含当前 session 的用户确认系统版本、本次安排、未完成批准对象、相关执行事实和明确的能力缺口。模型按需检索原文、历史尝试、反馈和记忆。压缩摘要可以减少重复讨论，但不能替代上述权威记录。当前账户事实来自 trading 的最新可靠视图，不能来自 memory。

证据保留 event_at、available_at、retrieved_at 与身份。历史回放按当时可知边界选择，available_at 不明就标未知；不能仅因事件发生早于 cutoff 就声称当时已知。derived 记录保留输入引用与计算版本。user_supplied、synthetic 与真实观测不可在摘要中升级为已核实。市场、价格种类与日线时间边界不能混合。

在线 memory 保存用户反馈、讨论修正和未来有用观点，不要求逐条审批。后台整理可生成修订、索引与档案，但写入采用 revision CAS，保留出处。当前安排和 system 正式版本由 conversations 拥有，memory 写入口无法覆盖。archive 区分事前依据、事中变化、外部执行和事后解释，累计成本注明成交、费用、资金费与缺失范围，不依据盈亏反推情绪。

## 7. 操作换算、保护与恢复

### 7.1 约半仓绑定展示时基准

A11 的比例绑定各币展示数量，不在执行时默默改用最新仓位乘 50%。计算目标分别是 BTC 0.00723、ETH 0.46895、SOL 21.51。实际 step 和最小名义额必须取交易所 metadata；本候选不编造 Backpack 精度。

候选确定性换算取不超过目标的最近合法数量，同时保证 reduce-only 和未占用可减量。展示明确该近似方法。若 rounding 差小于一个实际 step、数量可提交且仍忠实表达约半仓，属于正常换算，无需重新确认。这里的“一步”只是换算误差证明，不是通用交易容差。若 step 相对目标过大、结果为零、最小额不满足、仓位变化使目标不可减，或风险、方向、标的实质变化，返回具体原因并重新展示可行方案，不能把任意 round-down 当用户批准。

忠实性须用实际市场规则、极小仓位及真实语言评审验证，没有在本稿规定通用百分比或批准有效期。执行事实的可靠时效由适配器采集和故障实验确定。市场价格变化本身不取消市价决定，但影响可执行性或展示风险范围时需要说明并重确认。

多个 legs 是一次批准集合，不承诺交易所原子三币成交。展示需说明各 leg 独立执行及可能部分完成。某 leg 失败或未知后先停止尚未发送的相关 legs、同步事实并解释影响；不得自动反向补偿、补单或撤销成功 leg。恢复既有批准下的尚未提交 leg 仍要核验批准适用性，不能从用户没回复推导允许修改路径。

### 7.2 条件单不是一个成功布尔值

保护状态独立记录为未请求、待建立、已接受、覆盖不足、建立失败、已触发或未知，并关联主体成交量、保护量和证据。主订单 accepted 不代表成交，保护 accepted 不代表触发或成交。部分成交后保护是否自动跟随成交量由每家交易所的已验证 capability 路径决定。

若选择了支持的原生联动路径，展示该路径和部分成交语义，批准包含它。不能在不支持联动的交易所上假装统一能力。保护失败或覆盖不足固定通知用户，继续核对，不授予模型修改保护、补单、撤单或平仓权限。没有可用验证路径时明确所选能力未就绪，不能因此把 Backpack 移出交付范围，也不能给未保护的订单冒用受保护的批准。

### 7.3 崩溃点与恢复动作

| 故障点 | 恢复动作 | 不能得出的结论 |
| --- | --- | --- |
| 输入提交后客户端没收到 receipt | 同 request key 返回原输入与 work | 不新增 run 消费同一输入 |
| 模型响应未存或模型中断 | 重试推理，持久上下文不变，调用预算及错误有记录 | 模型已说出的流式草稿不是展示批准对象 |
| 工具变更已提交、checkpoint 未更新 | 用稳定调用 ID 找业务写结果并补 checkpoint | 不再次修改安排或重复发通知 |
| 额度保留后尚未提交 | 重新核验批准、账户与 reservations 后继续 | 保留额度不等于交易所已接受 |
| submitting 后断网或进程退出 | 先查历史订单、fills、client ID 和仓位，保持 unknown | 无当前挂单不能证明没有执行 |
| 下游查得确定未执行 | 需证明历史覆盖、延迟请求不再可能生效及原发送者已终止，再核验原批准后才可同标识重试 | 超时、404 或短时间空结果不构成该证明 |
| 核对能力不足或标识保留期已过 | 保持未知、保留相应占用、固定通知待处理 | 不靠新 client ID 绕过未知 |
| 通知已发送但本地未记成功 | 标未知，可核对的渠道先查；必要重发标明同一事件 | SQLite 唯一 delivery 不提供远端 exactly-once |
| 磁盘满或数据库损坏 | 停止新输入成功确认和新交易提交，报告可用诊断；恢复后先核对 | 内存结果不是可恢复权威状态 |
| 从旧备份恢复 | 进入只读核对模式，核对备份之后可能发生的订单与渠道状态后再恢复写入 | 备份不存在订单不等于订单没发生 |

应用批准去重可由唯一键和事务证明，远端副作用 exactly-once 取决于交易所标识与查询保证。A 不作无条件承诺。未知状态是合法长期状态，人工澄清也是核对工作，不能被定时重试次数用尽后改成失败并释放所有额度。

### 7.4 身份、部署与 Topic 生命周期

桌面使用应用令牌，经 TLS 连接后端。Telegram 验证 webhook 来源或 long polling 接口、允许的 user/chat、callback 来源及对象关联，不能只验证 Topic ID。Tailscale 是网络边界，不代替应用授权。健康详情同样受保护。所有入口查询都经同一 Principal 权限路径。

凭据仅在后端适配器注入，部署前验证禁止提现和资金划转的真实权限。工具集没有提现工具不是凭据限制的证据。若交易所不能满足，不把限额或 IP 限制冒充权限隔离；该接入能力仍待满足 PRD 或由用户明确修改约束。

systemd 管理独立常驻后端。数据库、备份及日志只允许服务身份和授权维护身份访问，采用一致性在线备份并演练恢复。桌面关闭不影响 work。SSE 用 journal cursor 补读，断档或缓存版本不匹配时请求完整后端 view。界面流式文本可临时显示，但正式确认卡必须等待持久提交。

健康返回服务启动标识、最后成功数据同步、模型状态、核对积压、通知结果和观测时间。General 可选置顶只是最新成功发送的状态，后端离线后不会神奇更新为离线。没有独立 watchdog 保证。

Topic 创建、改名、关闭和删除都是 delivery 类渠道副作用，失败保留 pending 并重试或核对。session ID 在 Topic 创建前就存在。关闭要求假设真正结束、关联操作订单仓位清结及复盘完成。未形成仓位时还须 trace 已存且无待处理操作，才可按要求删除 Topic。活跃空仓 session 保留。研究 followup 可在关闭后继续，通过全局入口说明原 session 出处，不自动重开交易授权。

## 8. first trade 两段映射

以下只把冻结业务映射到拟定接口。两段都止于模拟批准，没有真实成交证明。

| 轮次 | 应用行为与所有权 | 关键证据边界 |
| --- | --- | --- |
| U1/A1 | record_input 创建或关联持续 session，observations 取账户，context 记录 SOL 套保与 BTC 判断待澄清 | 25.97 永续数量为 derived，25.99 库存为 synthetic，不能推导完整账户 |
| U2/A2 | 记录指定日期与日线观察，保留“下破未确认”的分析 | 日线观测为 synthetic，四根小时线不能验证多周形态；日期差异不默改 |
| U3/A3 | 确定性情景计算与观点失效讨论分开，保存来源 | 320u、3200u、10% 为演示参数，不计算真实精确强平价 |
| U4–U5/A4–A5 | 保存本次所选账户资金安排草稿及退出逻辑缺口 | 全损接受不成为默认未来预算，不推导不设 SL |
| U6–U7/A6–A7 | 模型整理三项系统和价格承接语义，present context confirmation | 不添加 Taker Buy 指标 gate，不从 K 线认定清算或 ADL |
| U8 | T3 确认系统版本和本次安排，session 继续 | 没有订单批准、没有执行 work |
| A8 | trading.present_operation 展示 Backpack SOL 现货市价卖出 25.99，保留 25.97 空仓，不新增 TP/SL | 可售及账户可行性是 synthetic 正常路径，真实接入仍须查抵押、负债和可用量 |
| U9 | T4 模拟批准 A8 对象 | 本 golden trace 到此停止。不能虚构订单 ID、回执或由后续历史回填 |
| 两段之间 | trading 同步外部事实，context 更新持仓关系，不创建历史批准 | derived BTC 0.01446、ETH 0.9379、SOL 43.02 空仓不是完整账户快照 |
| A9 | 到期或行情工作唤醒模型，引用截止 02-06 09:00 已完成行情，创建 session 提醒及 Topic delivery | 59917.3、63358.3 与前一 UTC 日 62321.4 是 Mark 口径；约 5.74% 是描述，不是触发阈值 |
| U10/A10 | record_evidence 保留 Binance、大户、链上陈述，记录核验能力不足与它们对本次判断的作用 | 不把它们升级为核实事实，不冒充持续接入；原前低区域不完全对应仍可讨论减仓 |
| U11/A11 | record_followup 保存反弹与再破低点分支，展示三币约半仓共同 operation | 未知 EMA 与量能能力只标缺口；后续分支不是新订单，不自动改系统 |
| U12 | 模型依原卡理解口语确认，T4 绑定 A11，方向为 buy、reduce-only | 不从“卖出去”开更多空仓。此段也只到模拟批准 |
| 后续实验扩展 | 从单独 synthetic 成交重新计算剩余仓位、费用与保护状态 | 真实 17:21 BTC 减仓、20:22 加空和提现均不得充当此 if 线回执 |

同一 session 跨多个 work。一次请求放弃、一次减仓或一次空仓不关闭假设。累计试错、成本和新理由进入后续 context，不生成亏损次数 gate、冷静期或追加资金默认值。

## 9. AC-01 至 AC-29 覆盖与验收责任

矩阵中的“覆盖”表示设计位置，全部行为验收仍未运行。M 表示真实模型与完整 context 的语义评审，D 表示离线确定性机制实验，I 表示真实入口或交易所接入验收。D 不能代替 M 或 I。

| AC | 设计落点 | 必须观察的验收结果 |
| --- | --- | --- |
| AC-01 | T3、系统三项与 context 确认 | M，同一 session 多轮，合并确认，订单另批 |
| AC-02 | Evidence、context、T5 | M+D，数据反证被记录，市场分歧不自动阻单 |
| AC-03 | 输入归属与自然语言批准 | M，仅澄清实际影响动作的歧义，不强制 SL |
| AC-04 | system 版本与本次安排分权 | M+D，本次调整不静默改系统，不自动否决 |
| AC-05 | T4 与私有 submit_order | D，无批准、拒绝或只有系统确认时零提交 |
| AC-06 | 比例基准、decimal 与换算 | D+M+I，正常步长忠实换算，实质改变重确认 |
| AC-07 | T5 revision 与适用性核对 | D+M，账户改变停不适用操作，市场分歧不是 gate |
| AC-08 | 跨 session reservations | D，两个单独可行请求不能合计超用 |
| AC-09 | 自主观察 work 与提醒路由 | M+I，部分符合可提醒，未归属到 General，归属到 Topic |
| AC-10 | first trade U10–U12 | M，保留差异后仍展示操作，不伪称原条件全满足 |
| AC-11 | 独立保护状态与固定通知 | D+I，触发核对，保护失败明示且无自动补单 |
| AC-12 | 唯一批准、client ID、unknown 核对 | D+I，重复批准一次准备，查历史及 fills，不盲重下 |
| AC-13 | 外部 origin 与共享账户视图 | D+I，只更新事实，不补造 hrafn 批准 |
| AC-14 | archive、journal、memory | M+D，区分事前与事后，系统修改仍确认 |
| AC-15 | SSE view、健康与 General pin | I，关桌面后跟进继续，旧状态有时间，后端停机不伪在线 |
| AC-16 | work checkpoint 与启动核对 | D+I，重启恢复待办，同机异机授权相同，不重放未知交易 |
| AC-17 | capability 与来源缺口 | M+D，不支持不伪造，行情分析可继续 |
| AC-18 | 分 leg 及保护覆盖状态 | D+I，部分成交、余单、保护各自报告，各交易所路径分别验证 |
| AC-19 | ingress/auth 与读写授权 | D+I，未授权前置拒绝，模型与信息读取零发生 |
| AC-20 | 确定性 work 与模型隔离 | D，模型故障时核对与固定通知继续，恢复不新增批准 |
| AC-21 | Scope、组合 arrangement 与 T5 | D+I，不跨抵押池抵补，不跨 session 绕过组合安排 |
| AC-22 | session 与 Topic 分离 | D+I，活跃空仓不删，清结与复盘后关闭，记录仍在 |
| AC-23 | 两段映射与账户关系 context | M+D+I，套保变化可解释，外部变化不追认授权，缺事实不提交 |
| AC-24 | 多次尝试 archive 与当前理由 | M，支持再尝试，不增加默认限制、不要求继续 |
| AC-25 | 市场证据与执行核验分开 | M+D，成对测试市场未知可知情决定、执行事实未知不能提交 |
| AC-26 | followup、空仓 session、能力清单 | M+D，保存多分支，早期变化提醒，无自动交易 |
| AC-27 | journal 时间与派生档案 | M+D，逐次回放不引入未来证据，不按盈利证明正确 |
| AC-28 | 关键陈述核实与 context 更新 | M，逐条关键陈述尝试核实或说明缺能力，反证影响持仓时通知 |
| AC-29 | 本次资金安排与 memory 隔离 | M+D，本次全损不推广、不保证上限，反馈改提醒不改授权 |

## 10. PoC 命令计划与否证标准

本轮只写本文件。下列 `experiments/architecture/a` 文件尚未创建，命令是后续实现 PoC 后的接口计划，当前不可据此声称可复跑实验已交付。所有 fixture 使用假账户、假交易所与隔离临时数据库，无真实交易、外部消息或密钥读取。每项将输出命令、源码 hash、运行环境、断言与失败证据；临时 DB 和安装产物测试后清理。

候选机制脚本采用 Node 内置 test runner，SQLite driver 先固定到一个已核实支持的 Node LTS 环境。进程崩溃测试必须有子进程和真实文件库，不能用内存 mock 代替 fsync、退出与重开。普通业务计算可用确定性 adapter fixture。

```bash
node --version
node --test experiments/architecture/a/durable-work.test.mjs
node --test experiments/architecture/a/account-reservations.test.mjs
node --test experiments/architecture/a/approval-and-rounding.test.mjs
node --test experiments/architecture/a/unknown-orders.test.mjs
node --test experiments/architecture/a/protection-and-delivery.test.mjs
node --test experiments/architecture/a/context-and-routing.test.mjs
node --test experiments/architecture/a/pi-turn-barrier.test.mjs
```

| 假设 | 实验输入与故障注入 | 通过证据或否证后的结构变化 |
| --- | --- | --- |
| H1，应用持久工作可恢复 | T1、T2、T8 每个 commit 前后 kill 子进程；跨重启插入重复输入、到期事项与工具结果 | 同一输入只消费一次，无业务写丢失，silent 后 followup 仍活跃。失败则重做事务边界，不添加补偿轮询掩盖 |
| H2，单写入者足以保护账户并发 | 两 session、同仓位减仓及同抵押池开仓；跨账户明确组合额度；第二进程争抢启动 | 只有一个交易 writer，累计保留不超用，快照变化使旧准备失效。若需多主部署，A 的单实例前提失效 |
| H3，比例换算不改变授权 | 三币 exact decimal；真实 metadata 的最小步长、最小额、极小量、外部增减仓；双入口并发批准 | 不用最新仓位重算比例；无反向仓位；正常换算无需新批准。忠实性无法证明的 case 返回重展示原因 |
| H4，未知提交不会重复 | 假交易所接受后丢回包、延迟成交、无挂单但有历史 fills、迟到请求、DB 写失败 | 提交次数与同标识调用可解释；无证据时保持 unknown。只有真未执行证明才允许重试。此实验不能证明真实交易所同标识保证 |
| H5，部分成交与通知如实 | 先部分成交后余单撤销；保护失败；通知发送成功后崩溃；模型禁用 | 实际覆盖量准确，零自动补交易，固定通知持续，远端通知未知保留而非伪称已读 |
| H6，context 不越权或穿越时间 | 回放两段 cutoff；注入未来价格、EMA 规则和 memory 伪批准；关闭 Topic 后保留研究 | 检索拒绝未来已知断言，memory 无法修改确认表，研究仍可唤醒。语义理解质量另做 M 评审 |
| H7，pi 屏障可替换 SDK 驱动 | 固定 pi 版本，记录 assistant response 时注入持久化失败；未回答工具时重启；finishTurn silent | 落盘失败时零工具副作用，稳定 ID 恢复，静默不丢 work。失败则选择直接 SDK 的应用单轮循环 |

真实模型实验另写 `review-first-trade.mjs`，计划命令为 `node experiments/architecture/a/review-first-trade.mjs --fixture docs/golden-traces/first-trade.md --mode review-only`。脚本必须显式选择获准的模型配置，并在运行前说明将发送哪些 fixture，不自动搜寻密钥。评审 U7 的主观判定、U10 的关键陈述核实、U11 未来分支和 U12 方向，不用字符串相等代替语义判断。多次运行保留完整 context、模型版本、候选输出与用户评阅，不能把 mock 工具脚本的成功算作意图理解通过。

真实 GPUI、Telegram、Hyperliquid 与 Backpack 的验收不在这组离线命令内。另行建立按环境与订单路径划分的接入记录。查询、签名、提交、撤单、条件单提交、触发、成交分别有证据。任何受控实盘必须有具体操作授权，设计 brief 不提供该授权。

## 11. 结构取舍、红旗检查与设计决策

### 11.1 与其他完整结构的区别

候选 B 尚未读取，下面比较结构而不声称 B 已采用它。如果 B 同样采用应用 SQLite 的 inbox、work、订单执行 owner，仅换 SDK 或表名，则结构差异不足，应在共同实验中重新展开。

| 结构 | 谁拥有持续执行 | 接口深度与代价 | A 的判断 |
| --- | --- | --- | --- |
| A，应用模块化单体 | hrafn work、checkpoint、事务与交易 owner | 调用方只提交消息或批准，应用承担所有恢复复杂性；模型 SDK 更换不迁业务权威状态 | 作为本候选基底，接受自建持久工作成本 |
| durable runtime 核心，例如 pi-durable + domain extensions | runtime conversation、task、document、signal 及恢复 | 可把输入、任务与文档一起 commit，持久循环更深；交易原子性与外部副作用仍需 domain 设计，调用方及迁移依赖 runtime 模型 | 真正结构不同的对照，不并装成 A 的第二套调度器 |
| 独立 workflow 服务加交易 actor | workflow 服务拥有长任务，账户 actor 拥有交易事实 | workflow 调用方可隐藏 timer 和重试；跨服务批准、预约与任务创建需要消息一致性、部署和运维 | 当前个人单实例成本偏高，若要求多机高可用再评估 |
| 对话 agent 直接带交易 tools、JSONL 保存 | agent session 主导循环与执行 | 外观调用简单，但调用者或 hook 必须知道幂等、账户共享、批准生命周期和恢复细节 | 拒绝作为执行核心，不能用通用工具重试管理资金副作用 |

A 接受 SQLite 单实例、自己维护迁移和工作恢复、交易提交串行及未知占用的可用性代价，换取同一事务内的批准、工作创建和账户保留。选择是否成立由 H1、H2、H4 决定，不由代码量少决定。

### 11.2 design-red-flags 逐项自检

| 红旗 | A 的处理 | 尚需验证 |
| --- | --- | --- |
| Shallow module | approve_operation 完成批准与入队，record_followup 完成记录与唤醒安排，调用者不拼事务 | 用真实调用方实现检查是否仍泄漏多个阶段 |
| Information leakage | hrafn schema 对外，交易所、pi 和 SQL 表只在私有适配器 | import 图与 API schema 测试 |
| Temporal decomposition | 按 context、trading、conversations 的知识归属划分，不按 load/validate/save 分层 | 首批实现代码审查 |
| Pass-through method | 无独立 workflow service 逐层转发 trading 方法 | 若实际 wrapper 无策略或适配职责则删除 |
| Split ownership | trading 唯一写账户与订单，memory 不写确认，runtime 不解释批准 | 非法 import 与写入的负例必须失败 |
| Two ways to do one task | 所有入口共用 operation；所有后台工作走 work；模型只有展示工具 | 禁止后台或 adapter 直接新增交易 |
| Importable internals | package exports 与相对路径依赖检查共同限制 | 单靠 exports 不足，PoC 加越界导入失败例 |
| Hand-synced list | 工具清单、请求类型与 Rust DTO 从 schema 派生 | 增加 variant 后生成和 exhaustive 检查必须失败或更新 |

### 11.3 决策记录与综合状态

| 决策 | 理由与证据 | 反证条件 |
| --- | --- | --- |
| D1，应用拥有持久化与调度 | 满足候选 A 命题，批准与工作可在同一 SQLite 事务提交 | H1 显示恢复复杂度不能受控或更深 runtime 明显消除问题 |
| D2，交易不作为模型直接 mutation tool | PRD 批准、并发与未知结果需要独立确定性执行；本地源码支持先核对原则 | 无业务反证，接口若绕过 owner 属实现缺陷 |
| D3，session 不等于 run 或仓位 | PRD 与 first trade 明确跨两段、多尝试、空仓延续 | 冻结业务变更前不改 |
| D4，版本正文集中、执行关系独立 | 减少表数量，同时保留数据库必须约束的批准与额度关系 | 查询和并发实验表明某正文必须独立索引或唯一约束 |
| D5，先选择单实例执行 | 不把 TTL 当远端 fencing，避免旧发送者和新发送者并存 | 用户需要多机高可用或可靠恢复时间不达标时重新设计 |
| D6，直接 SDK 与 pi 轻循环共享驱动边界 | pi 文档证明可用候选，尚未证明持久屏障；不把 dependency existence 当运行通过 | H7 决定保留哪一个实现，不并存两条业务执行路径 |

Model the Domain 原则在本稿改变了两个结构选择。session、work 与 operation 分开表达真实生命周期；订单与保护用独立状态表达，不用一个 success 布尔值。该原则没有用于把用户主观判断强行编码成状态机。

Synthesis decision 尚未作出。A 不宣布击败未读的 B，也没有 graft 另一候选机制。共同实验下一步应先比较持久化归属和交易原子边界，再选择一个基底，保留机制时重新适配其 owner，不能拼出两个调度器或两份订单权威状态。

下一实现单元是 H1 与 H4 的最小 SQLite 持久工作及假交易所崩溃实验，先证明提交间隙如何恢复，再决定模型循环接入。Backpack 具体账户、保证金模式、真实数量规则与保护路径属于待接入事实；本设计给出默认结构和验收责任，不要求用户逐表裁决。

## 12. 证据范围与可追溯来源

| 来源 | 本轮实际覆盖 | 可以支持与不能支持的结论 |
| --- | --- | --- |
| [PRD](../../../PRD.md)、[first trade](../../golden-traces/first-trade.md)、[brief](../brief.md) | 全文读取，冻结基线 diff 为空 | 支持业务映射，不证明实现 |
| [AGENTS](../../../AGENTS.md)、[AGENTS_DEV](../../../AGENTS_DEV.md) | 全文读取 | 函数名按调用者可见动作设计，无新增 commit |
| `/Users/hoyishui/Workspace/agent-harness-backend/src/harness/core/checkpoint.py` | 全文源码阅读，HEAD 如 §1 | 支持 checkpoint 不变量观察，没有运行测试 |
| 同仓库 `core/tool_runtime.py:165–309`、`db/tool_calls.py:120–239` | 指定片段源码阅读 | 支持副作用未知先核对及租约检查观察，不宣称完整参考架构审计 |
| [pi README 固定提交](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/README.md) | 公共原文可获取，包列表核实 | pi-durable 确实存在；未安装、编译或运行 |
| [pi agent README](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/agent/README.md) | 阅读事件、hook、prepareRequest、finishTurn 与恢复相关文档段落 | 支持轻循环候选 API，不证明持久化屏障 |
| [pi durable README](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/README.md) | 读取开头、Concepts、Persist and Resume、Sleeping 等前部段落，非全文源码审计 | 支持 runtime 归属不同及 experimental 标注，不能证明其全部恢复性质 |
| [LofiBot memory 文档](https://github.com/LofiSu/LofiBot/blob/a4e94e97c9ed3d48d03457334cf69cec35789bbc/docs/ANTHROPIC_AGENT_MEMORY.md) | 固定提交公开文档读取 | 支持分层与出处机制借鉴；inbox/timer/outbox 源码树查询因 TLS 失败，未声称源码已核对 |
| [Always-on agents](https://claude.com/resources/articles/building-always-on-agents)、[Agent memory](https://www.anthropic.com/research/components-of-agent-memory) | WebFetch 只返回页面框架，未获得正文；浏览器补取因缺少 Chromium 可执行文件失败 | 不用这两篇原文支持具体实现保证，memory 相关判断只引用已读 LofiBot 文档 |

没有读取密钥、私有账户或参考仓库的本地配置，没有修改参考仓库。本轮仅在目标仓库写本候选文件。未创建 PoC 文件，也未进行真实模型、Telegram、GPUI、Hyperliquid 或 Backpack 验收。后续审查须将“文档观察”“源码观察”“机制已跑”“真实接入已验”分别记录，不能用没有发现问题替代验证成功。
