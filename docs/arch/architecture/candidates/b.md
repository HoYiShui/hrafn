# 候选 B：runtime 恢复执行，hrafn 保存领域事实与授权

状态为候选设计，尚未采用。研究日期为 2026-12-07。本文只交付设计、固定提交源码观察和 PoC 验收计划，没有实现产品或运行恢复实验。

目标是让用户围绕一桩交易假设持续讨论、观察和操作，同时把任务恢复交给外部 durable runtime。hrafn 保留系统、证据、账户事实和具体批准的解释权。用户提供 context 并验收体验，工程细节由实现者落实。

结论是保留这种分工，但不把指定 pi-durable 称为成熟依赖。固定提交确实包含独立包、SQLite 存储、持久任务、sleep 和 signal；其 README 明确声明 Experimental，API 可在版本间无预告变化。它适合进入候选 PoC，尚不足以承诺生产交易恢复。若成熟度是不可放宽的采用条件，B 当前不能通过依赖选型，不能用自写调度器悄悄补成另一套 A。

## 1. 范围、工作记录与证据等级

业务依据为 [PRD](../../../PRD.md)、[first-trade](../../golden-traces/first-trade.md) 和 [共同任务](../brief.md)。读取时 HEAD 为 `13476f0b00af30b33e3dc5656caa1cf40198b068`，前两份文件相对该基线无差异。已完整读根目录 AGENTS.md、AGENTS_DEV.md、poteto-mode、architect 和 design-red-flags。默认后端为 TypeScript，覆盖 brief 对旧 Python 默认的明确修订。桌面仍为 Rust Ely/GPUI，Telegram 仍为远程入口。

本候选的 architect 阶段记录如下。

- [x] Ground。完整读业务材料，核查固定提交的 runtime 接口、存储和恢复示例。
- [x] Sketch。完成 B 的调用者用法、数据所有权、事务接缝、失败路径和红旗筛查。
- [ ] Agree。交共同任务的独立 cross-judge 与后续选择。本候选不替整体实验选胜者。
- [ ] Implement。按用户范围跳过产品实现，只列 PoC 计划，不新增实验文件。
- [ ] Scrap。预先规定否定条件，尚无运行实验可触发此阶段。

throughput checkpoint 为先解决依赖真实性和事务边界，再展开业务设计。本文承担共同任务中的候选 B，不另写 A 或改 brief。本会话没有 Task 子代理接口，按 poteto-mode 的无子代理 fallback 自行核查；没有运行 opus/fable 双模型评审，也没有把自审称为独立交叉评审。内部比较 B1 和 B2 的整体结构，最终 A/B synthesis 留给主任务。

本文使用四种标签。**源码观察**表示在固定提交读到的接口或实现。**文档依据**表示产品或上游说明。**设计决策**表示本候选拟实现的契约。**未验证**表示尚须运行证据。下文所有 hrafn 模块、表和接口都是设计决策，不表示仓库已有实现。

## 2. 调用者先看到什么

桌面与 Telegram 仅依赖 hrafn 的版本化应用协议，不导入 pi 类型。客户端不用自己启动 run、写 outbox、检查账户或取得 runtime task ID。

下面是拟议客户端用法。`client`、ID 和解析函数由后续协议实现提供，代码用于说明契约，未编译执行。

```typescript
const accepted = await client.record_message({
	request_id: messageId,
	scope: { kind: "session", session_id: sessionId },
	content: "三币空仓各减约一半，剩余仓位继续观察",
});
// accepted 只证明消息持久化，不表示模型已经回答。

const view = await client.get_session({ session_id: sessionId });
const confirmation = view.pending_order_confirmation;
if (confirmation !== null) {
	await client.record_order_approval({
		request_id: clickId,
		proposal_id: confirmation.proposal_id,
		presentation_hash: confirmation.presentation_hash,
	});
}

for await (const event of client.watch_changes({ after: lastCursor })) {
	// 保存新 cursor，断线后先取快照，再从该快照的 cursor 续读。
	render(event);
}
```

API 接入层先验证应用身份，才能调用这些方法。客户端不能提交 actor ID 来冒充身份。Telegram update ID 用于消息去重；按钮绑定服务端保存的展示对象。自然语言 U12 先由模型结合 A11 的明确对象解析，再由同一批准服务写入，不能跳到下单工具。

`record_order_approval` 原子保存批准、对应操作和 runtime 待交付记录，返回同一个 operation ID。它不等待交易所响应。两个入口批准同一展示对象得到同一个 operation ID，而不是各创建一笔订单。界面分别展示“批准已记录”“正在核对”“结果未知”和成交事实。

General 的消息使用 `{ kind: "global" }`。明确属于已有假设的消息使用独立 SessionId。创建 Topic 失败时 session 已存在，桌面仍可使用，后台重试渠道建立。任何入口都不把 Topic ID 当 SessionId。

## 3. pi-durable 实际是什么

### 3.1 固定提交证据

下列链接全部固定到 `00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88`。通过公开 GitHub API 与 raw HTTP 读取，未安装 npm 包、运行示例或使用凭据。Python urllib 曾发生 TLS EOF；curl 能取得正文，迁移文件首次 TLS 失败后重取成功。网络故障没有被解释为依赖不存在。

| 编号 | 直接证据 | 观察与限制 |
| --- | --- | --- |
| S1 | [README](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/README.md) | 明示 Experimental。解释 Harness、Conversation、Session、Task、Submission、Document，存储错误关闭 Harness，单进程写入。本文查阅相关章节，不声称完整审计全部 README 或规范。 |
| S2 | [package.json](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/package.json) | 包名为 `@earendil-works/pi-durable`，导出 SQLite Node、portable SQLite、JSONL、IndexedDB、store 等入口。Node 要求 >=22.19.0。依赖 chord、pi-ai、pi-schema、pi-codemode、pi-telemetry 等，不能当作无依赖的小库。未验证 npm 发布物与提交对应。 |
| S3 | [Node storage](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/storage/sqlite/node.ts) | `openNodeSqliteStorage(path, options)` 返回 `Promise<SqliteStorage>`，数据库适配器来自 chord，并非 better-sqlite3。 |
| S4 | [chord Node SQLite](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/chord/src/sqlite/node.ts) | 使用 Node 内置 SQLite。打开时设 WAL、`synchronous=NORMAL`，有连接内串行操作队列。公开 options 包含 mode、walAutoCheckpointPages、busyTimeoutMs，没有 synchronous option。 |
| S5 | [storage.ts](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/storage/sqlite/storage.ts#L152) 与 [commit.ts](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/storage/sqlite/commit.ts) | `commit(batches, receive, context)` 在自身 `db.transaction` 中检查并写入。拒绝某批时可提交此前被接受的批，数据库错误则事务回滚。不能把整个 batch 数组理解为一个逻辑全有或全无命令。 |
| S6 | [schema.ts](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/storage/sqlite/schema.ts) 与 [migrations.ts](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/storage/sqlite/migrations.ts) | 表有 conversations、entries、tasks、submissions、documents、document_revisions 和元数据。迁移 v2 加 sleeping，v3 变更索引字符串编码。submission request 索引是普通索引，不是数据库唯一约束。 |
| S7 | [12-recovery](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/test/examples/12-recovery.ts) | `defineTask`、`tx.createTask`、`runtime.memo`、`runtime.sleepUntil`、`harness.resume()` 和重开恢复用法真实存在。该例 close/reopen 不是本次 SIGKILL 实验。先 memo 再打印存在提交后打印前的丢失窗口，不能用它证明交易 exactly-once。 |
| S8 | [34-submit-in-commit](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/test/examples/34-submit-in-commit.ts) | `root.admit(tx, draft)` 可与 pi document 修改同一 commit；示例要求 admission 在该 commit 自己的 table writes 之前。这里的 tx 是 pi 提交对象，不是 hrafn SQL 事务句柄。 |
| S9 | [38-signals](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/test/examples/38-signals.ts) | `defineSignal`、`harness.signal(taskId, definition, key, value, context)`、sleeping 的 signals keys、`runtime.readSignal` 和 `harness.wake()`。早到信号留存，相同 key 返回 duplicate，终态返回 closed，均为上游示例语义，尚未本地运行。 |
| S10 | [40-tool-waits-for-webhook](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/test/examples/40-tool-waits-for-webhook.ts) | 外部 CI 效果仍依赖外部按 key 查找与幂等语义，再通过 signal 唤醒。工具重跑不自动解决外部提交不确定性。 |

### 3.2 运行模型与容易混淆的身份

源码和文档观察如下。一个 Harness 在一份 storage 上打开底层 Session，并沿同一提交序列保存记录。Conversation 是消息及关联状态的容器，Task 是保存 checkpoint 的执行状态机，Submission 是已入队的输入或写入。`submit()` 不等于模型已完成，等待者取消也不等于取消后台工作。

任务恢复从最近持久 checkpoint 继续，phase 可以再次运行。内置 generation 管模型调用和工具任务。自定义任务可以睡到时间或等待 signal，期间不占活动调用。宿主仍须运行进程并响应 wake，持久定时不代表电脑关闭时也能执行。

hrafn 的交易 SessionId 不等于 pi 的底层 Session。B 在一个后端、一个 Harness 中给每个交易 session 分配 Conversation，另设全局 Conversation 和服务任务的宿主 Conversation。映射由 hrafn 保留，pi 数字 ID 不进入桌面协议。

普通 agent run 的 abort 不拥有下单后核对任务。后者由服务 Conversation 拥有，使用 background 任务并独立继续。停止聊天不能撤销交易所订单；runtime abort handler 只能停止本地任务与记录状态，不能暗中调用撤单、补保护或平仓。

### 3.3 三条不能跨越的事务边界

1. `conversation.commit` 能原子修改 pi entries、documents 和 tasks。自定义领域 JSON 放进 document 可以获得这项原子性，但不是独立 hrafn SQL 表的原子性。
2. SQLite prefix 只隔离命名。共享文件或共用 adapter 并不自动把两次 commit 合成一个事务。在 adapter transaction 回调内调用外层 database 或 pi commit 还可能被同一队列阻塞。S1 明确要求使用回调给出的 transaction handle。B 不套娃这条路径。
3. 交易所请求与本地 SQLite 没有共享事务。先写 memo 会在写完但未发请求时遗漏副作用，先发请求再记结果会在响应前崩溃时产生未知。B 的操作账本明确记录这条接缝，不承诺 exactly-once 网络传输。

默认 `synchronous=NORMAL` 的主机掉电风险与进程 crash 不同。拟议 PoC 使用公开 adapter 先执行 `PRAGMA synchronous=FULL`，再交给 `SqliteStorage.open(database)`，读回 PRAGMA 并重开检查。该组合有公开 API 支撑，但尚未运行，不能宣称已满足掉电耐久性。hrafn 领域库也要求 FULL。磁盘或控制器不兑现同步语义时，软件不能保证不丢数据。

## 4. 整体结构与候选比较

```text
Rust Ely/GPUI               Telegram General 与 Topic
      \                       /
       应用鉴权与渠道适配，HTTP + SSE
                       |
             hrafn 领域 API
        /              |                \
  假设与证据        授权与操作         账户与交易所
        \              |                /
             domain.sqlite 权威记录
                       |
          持久待交付记录与幂等领域命令
                       |
              runtime bridge
                       |
            pi-durable Harness
          /            |             \
     agent turns   跟进与通知任务   操作核对任务
                       |
              runtime.sqlite
```

这是部署在一台个人后端机器上的模块化单进程设计，不要求集群。systemd 负责进程重启，OS 级单实例锁在打开任一数据库前取得。pi 自身没有跨进程锁，第二实例必须拒绝启动。Tailscale 提供网络可达性，应用鉴权独立存在。

| 结构 | 任务与恢复所有权 | 领域与批准所有权 | 取舍 |
| --- | --- | --- | --- |
| B1，本文基底 | pi-durable 管任务、checkpoint、sleep、signal、重启调度 | hrafn 独立领域库、操作账本 | 多一个跨库存储协议，领域授权不被 runtime 升级和内部状态结构绑定。 |
| B2，内部替代 | pi-durable | hrafn 规则写入 pi typed documents，与任务一并 commit | 跨存储接缝少，调用接口更短；但授权、账户预留与长期档案全部依赖 experimental document 与 migration 语义，导出和跨 session 领域约束更难独立验证。此轮不选。 |
| 自有 SQLite 调度候选的结构 | hrafn 自己维护 inbox claim、timer、worker 状态与恢复 | hrafn | 单库事务更直接；调度正确性、任务升级和重放由自己承担。本文没有读取或评判 A 的实际文稿，只比较 brief 指定的结构。 |

B1 的实质差异不在是否使用 SQLite。B 不建立自有 runnable 队列、lease 超时接管、通用重试时钟或 task checkpoint 引擎。领域库只存必须解释的业务状态与待交付事实，任务运行次序和下次唤醒由 pi 负责。runtime pump 也是 pi 的持久任务。若最后需要重写这些机制才能运行，B 的复用收益即被否定。

接口深度来自应用方法一次完成领域事务、幂等和派工。客户端不知道两份数据库。runtime bridge 隐藏 pi 的 Context、数字 ID、版本和重放要求。账户与执行模块隐藏交易所 wire 类型、数量规则和核对逻辑。保留给调用者的是 session、展示对象和操作状态，这些都是产品概念。

## 5. 模块及数据所有权

以下为拟议模块路径，不是当前文件树。

| 模块 | 唯一写入所有权 | 对外能力及边界 |
| --- | --- | --- |
| `backend/access` | 应用身份、授权会话、渠道身份绑定 | 鉴权在模型、受保护查询、健康查询、按钮处理之前。适配 Telegram chat、user 和 topic 的组合。 |
| `backend/hypotheses` | session、已确认系统版本、本次安排、context 修订、未来分支 | 模型理解语义并提出修订。系统版本经用户确认生效；memory 无权修改版本。 |
| `backend/evidence` | 来源、时间、证据身份、原始引用和派生关系 | 确定性行情计算保留输入与口径。市场不足进入分析，不转成交易许可布尔值。 |
| `backend/operations` | 展示对象、批准、操作、逐腿提交意图、额度预留、核对结论 | 唯一交易效果入口，内部完成批准适用性和并发检查。模型只能建议、展示或请求读取状态。 |
| `backend/accounts` | 账户快照、同步游标、交易所订单与 fills 事实 | 账户和子账户抵押边界明确。外部订单记录为 external，不补写批准。operations 事务读取共享快照。 |
| `backend/memory` | 可追溯记忆、摘要、档案投影 | 修正可回溯。关键安排、批准和原始证据不可被摘要替代。 |
| `backend/channels` | Topic 映射、逻辑通知、实际发送尝试与回执 | 桌面和 Topic 共享 session。发送尝试、渠道接受和已读分别表示，Telegram 不支持的保证不得伪造。 |
| `backend/runtime` | pi runtime.sqlite、bridge admission receipts、任务定义与版本 | 唯一依赖 pi-durable 的模块。任务调用领域服务，不直接写业务表。 |
| `backend/store` | SQL 连接、迁移与事务机械机制 | 无交易政策，不导出原始连接给 runtime、模型或渠道。领域模块通过内部事务单元协调必要原子写入。 |

模块组织按知识所有权，不按“读取、校验、转换、保存”阶段拆分。`operations` 和 `accounts` 共享领域库但写不同事实。可用资源预留只由 operations 写，不让账户同步任务重算并覆盖预留。

未来通过 package exports 和导入边界检查禁止跨模块访问内部 SQL 与交易所签名器。模型工具 registry 从同一声明生成，禁止手写第二份可交易工具清单。runtime 可恢复任意任务的能力不意味着模型有提交任意订单的能力。

## 6. 类型与接口草图

以下是 hrafn 自有接口草图，**不是 pi 的 API**。实现时从单一运行时 schema 推导协议类型；外部 JSON 为 unknown，认证身份由接入层构造。使用 Type System Discipline，将 SessionId、ProposalId、OperationId 分开，并用判别联合区分证据和提交结果。没有新增描述市场好坏的状态机或约束等级 DSL。

```typescript
type Id<K extends string> = string & { readonly __brand: K };
type SessionId = Id<"SessionId">;
type ProposalId = Id<"ProposalId">;
type OperationId = Id<"OperationId">;
type AccountId = Id<"AccountId">;
type SnapshotId = Id<"SnapshotId">;
type RequestId = Id<"RequestId">;
type EvidenceId = Id<"EvidenceId">;
type Cursor = Id<"Cursor">;
type Digest = Id<"Digest">;
type Decimal = string & { readonly __brand: "Decimal" };
type Instant = string & { readonly __brand: "Instant" };
type Principal = { readonly user_id: Id<"UserId">; readonly auth_session: Id<"AuthSessionId"> };
type Scope = { kind: "global" } | { kind: "session"; session_id: SessionId };

type Evidence = {
	id: EvidenceId;
	source: string;
	market: string;
	price_kind: "mark" | "spot" | "trade" | "not_price";
	observed_at: Instant;
	available_at: Instant;
	recorded_at: Instant;
	content_ref: string;
	provenance:
		| { kind: "observed" }
		| { kind: "derived"; inputs: readonly EvidenceId[]; calculation_version: string }
		| { kind: "user_supplied"; message_id: RequestId; verification: "unverified" | "supported" | "contradicted" }
		| { kind: "synthetic"; fixture_id: string };
};

type QuantityBasis =
	| { kind: "exact"; quantity: Decimal }
	| { kind: "fraction"; numerator: 1; denominator: 2;
		baseline: SnapshotId; baseline_quantity: Decimal; conversion_policy: string };

type OrderLeg = {
	leg_id: Id<"LegId">;
	account_id: AccountId;
	instrument: string;
	action: "sell_spot" | "buy_to_reduce_short" | "sell_to_reduce_long" | "open_long" | "open_short";
	quantity: QuantityBasis;
	execution: { kind: "market" } | { kind: "limit"; price: Decimal };
};

type OrderProposal = {
	id: ProposalId;
	session_id: SessionId;
	system_version: Id<"SystemVersionId">;
	legs: readonly [OrderLeg, ...OrderLeg[]];
	protection:
		| { kind: "none" }
		| { kind: "specified"; specification_ref: Id<"ProtectionSpecId"> };
	arrangement_revision: number;
	effects_text: string;
	exclusions_text: string;
	presentation_hash: Digest;
};

type SubmissionOutcome =
	| { kind: "not_sent"; reason: string }
	| { kind: "unknown"; attempt_id: Id<"AttemptId"> }
	| { kind: "accepted"; exchange_order_id: string }
	| { kind: "rejected"; evidence_id: EvidenceId };

type ApprovalReceipt = {
	proposal_id: ProposalId;
	operation_id: OperationId;
	result: "recorded" | "already_recorded";
};

type DomainResult<T> =
	| { kind: "ok"; value: T }
	| { kind: "conflict"; reason: string }
	| { kind: "unavailable"; reason: string };

interface Hrafn {
	record_message(principal: Principal, input: {
		request_id: RequestId; scope: Scope; content: string;
	}): Promise<DomainResult<{ message_id: RequestId; cursor: Cursor }>>;
	record_system_confirmation(principal: Principal, input: {
		request_id: RequestId; presentation_id: Id<"SystemPresentationId">; presentation_hash: Digest;
	}): Promise<DomainResult<{ system_version: Id<"SystemVersionId"> }>>;
	record_order_approval(principal: Principal, input: {
		request_id: RequestId; proposal_id: ProposalId; presentation_hash: Digest;
	}): Promise<DomainResult<ApprovalReceipt>>;
	get_session(principal: Principal, input: { session_id: SessionId }): Promise<SessionView>;
	get_operation(principal: Principal, input: { operation_id: OperationId }): Promise<OperationView>;
	watch_changes(principal: Principal, input: { after: Cursor }): AsyncIterable<Change>;
}
```

`SessionView`、`OperationView`、`Change` 是待由协议 schema 定义的读取投影，分别包含 session 修订与待确认对象、逐腿订单和保护状态、带 cursor 的已提交变化。它们不能导出 pi record、原始 SQL 行或交易所响应。品牌由边界验证函数产生，不靠客户端 `as` 转型获得授权。

内部 operation API 为 `apply_approved_operation({operation_id})`、`record_exchange_observation({operation_id, observation})` 和 `get_operation({operation_id})`。第一项返回现有结果、等待核对、需重新确认或本次执行进展，不能从参数接受新的订单数量。它隐藏账户预留、请求 ID 固定、提交前复核和 unknown 处理，避免让 runtime 协调多个危险的阶段调用。

此处没有可持久保存后直接重用的 `AuthorizedOrder` token。每次可能发请求前，operations 在事务中读取当前批准、快照及预留，验证适用性。TypeScript 类型不能证明数据库里的授权仍有效。

与真实 pi API 的最小接缝如下，源于 S1、S3、S7、S8。

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const context = BACKGROUND_CONTEXT;
const harness = await Harness.open(
	await openNodeSqliteStorage(runtimePath),
	{ models, registry },
	context,
);
// models、registry、任务定义由宿主构造，不在启动时自动读取交易密钥。
// 生产配置的 FULL 路径使用 S4 的公开数据库 adapter，见第 3.3 节。
```

bridge 以 `harness.commit` 配合 `tx.doc` 和 `tx.createTask` 原子写 admission receipt 与任务。消息投递以 `conversation.admit(tx, {type:"input", content, requestId})` 与 receipt 同 commit。这些方法均有上游示例，但“hrafn 跨库投递”整体仍是待验证组合。pi signal 只携带业务事件 ID，不携带可以直接执行的批准布尔值。

## 7. 持久化字段与不变量

### 7.1 hrafn 领域库

表名为候选设计。所有引用有外键或显式校验。金额和数量保存规范十进制字符串并由确定性十进制算法计算，禁止 JS 浮点下单计算。

| 表及所有者 | 关键字段 | 事务或唯一性 |
| --- | --- | --- |
| `sessions`，hypotheses | id、hypothesis_text、status、revision、system_version_id、created_at、ended_at | status 为活跃或真正结束，不随仓位归零自动更改。 |
| `system_versions`、`system_confirmations`，hypotheses | id、system_id、version、三项正文、数据口径、presentation_hash、principal、message_id、confirmed_at | 已确认版本不可变。三项之外的确认元信息不变成第四项交易规则。 |
| `context_revisions`、`arrangements`，hypotheses | session_id、revision、text、source_ids、scope、reason、supersedes、recorded_at | 明确本次安排作用账户和请求；修改保留旧值。 |
| `messages`、`evidence`、`trace_links` | request_id、source_channel、session_id、内容或内容引用、各时间字段、证据身份、run_ref、runtime_entry_ref | `UNIQUE(principal, source_channel, request_id)`；引用 runtime 记录不能替代关键业务证据。 |
| `account_snapshots`，accounts | id、exchange、account_id、subaccount、collateral_scope、source_sequence、positions、balances、liabilities、margin、open_orders、observed_at、sync_status、missing_fields | 不把未提供字段补零。完整性与时效检查依具体操作需求。 |
| `order_proposals`，operations | id、revision、session_id、system_version_id、legs、basis_snapshot_ids、conversion_policy、protection_spec、excluded_actions、effects、canonical_payload、presentation_hash、superseded_by | 展示后内容不可修改。修改生成新对象，旧批准不能迁移。 |
| `order_approvals`，operations | id、proposal_id、presentation_hash、principal、source_message_or_callback、confirmed_at、auth_context_ref | `UNIQUE(proposal_id)`；服务端核验展示哈希与身份，记录不存 bearer token。 |
| `operations`，operations | id、proposal_id、approval_id、state、revision、last_check_ref、created_at | `UNIQUE(proposal_id)`。state 只描述工程执行，不表达交易是否值得。 |
| `operation_legs`、`submission_attempts`，operations | operation_id、leg_id、frozen_quantity、rule_version、client_order_id、payload_hash、state、attempt_id、started_at、outcome_ref | `UNIQUE(operation_id,leg_id)`、`UNIQUE(exchange,account_id,client_order_id)`；同一腿恢复不得生成新的交易意图。 |
| `reservations`，operations | operation_id、leg_id、account_id、collateral_scope、resource、amount、snapshot_id、state | 与准许发送的状态同事务。未知、挂单及未结算成交继续保守占用，不因任务失败自动释放。 |
| `exchange_orders`、`fills`，accounts | exchange、account_id、order_id、client_order_id、status、filled_qty、remaining_qty、trade_id、fee、observed_at、origin | 订单和成交按交易所身份去重。origin 区分 hrafn、external、unresolved。 |
| `protection_observations`，accounts | operation_id、leg_id、condition_order_id、requested_qty、covered_qty、status、evidence_ref | 主体成交与保护覆盖分开，缺保护不能冒充整体成功。 |
| `followups`，hypotheses | id、session_id、text、source_refs、revision、desired_state、capability_refs、next_review_intent | 记录跟进含义和意图，实际任务 deadline 在 runtime。无工具的来源标记 unavailable。 |
| `memory_items`、`archives`，memory | id、source_refs、text、revision、supersedes、created_at、validity | 摘要引用原始依据，检索过滤 available_at，不持有批准权限。 |
| `channel_bindings`、`notifications`、`delivery_attempts`，channels | session_id、chat_id、topic_id、binding_state；notification_id、revision、evidence_refs；channel、attempt、remote_id、status、error | 活跃 Topic 与 session 一一映射。逻辑通知去重不能宣称外部发送 exactly-once。 |
| `runtime_dispatches`，bridge 领域事务出口 | id、kind、aggregate_id、aggregate_revision、repair_generation、runtime_store_generation、payload_ref、created_at、admitted_runtime_id、admitted_at | `UNIQUE(kind,aggregate_id,aggregate_revision,repair_generation)`；只表达交付意图，不保存 worker lease、retry_at 或运行 checkpoint。 |
| `command_receipts`、`changes` | command_id、payload_hash、result_ref；cursor、aggregate_id、revision、event_ref | 领域命令重放返回原结果；同 key 不同 payload 拒绝。变化流与领域修改同事务。 |

### 7.2 runtime 库

源码 S6 的实际表字段如下，不能由 hrafn 直接写。

- `tasks` 包含 id、conversation_id、kind、status、abort_requested、background 和 JSON record。checkpoint、memos、sleep 等 task 信息通过 runtime record API 管理。
- `submissions` 包含 id、conversation_id、request_id、status 和 JSON record。request 去重依 runtime 语义和单写者，不借普通索引宣称数据库唯一性。
- `entries` 包含 id、conversation_id、head、commit_seq 和 JSON record。
- `documents` 包含 kind、family、key_value、scope_kind、owner_id、创建与退休位置、record；`document_revisions` 保存 document_id、seq、kind、version、content。
- `durable_metadata` 分配 next_id、next_seq。schema 版本由 migration 维护。

B 另外定义私有 pi documents，记录 `dispatch_id -> task/submission_id + payload_hash`、服务任务注册和 conversation 映射。它们只拥有 runtime admission 事实，不能保存第二份权威批准。admission receipt 不使用 deferred persistence。无界 map 不适合长期运行，PoC 需验证 document family 按 dispatch 分片与保留策略。

## 8. 跨存储一致性与账户并发

### 8.1 领域到 runtime 的至少一次交付

1. 领域事务原子写业务变化、command receipt、变化流和 dispatch。例如批准、operation 和 dispatch 同时出现或同时不出现。
2. runtime 内 `DispatchPump` 持久任务扫描未确认 dispatch。新消息可提供内存唤醒提示，但崩溃后扫描仍能找到它。
3. 对一个 dispatch，在同一个 pi commit 读 admission receipt。已存在且 hash 相同便返回原 ID；不存在则创建任务或 admission 并保存 receipt。
4. pi commit 完成后，单独更新领域 dispatch 的 admitted 信息。只有该字段晚到，业务事实不丢失。
5. 下一轮由 `runtime.sleepUntil` 保存下一次检查时间。宿主启动时通过固定 document 地址与一个 pi commit 建立唯一 pump，然后 `resume()`。这不是 hrafn 自己的定时表。

| 崩溃点 | 恢复行为 |
| --- | --- |
| 领域事务提交前 | 没有受理记录。入口以相同 request_id 重试。 |
| 领域事务后、pi admission 前 | pump 扫描并交付。用户看到消息或批准已记录、工作待恢复。 |
| pi admission 后、领域 admitted 回写前 | 用同一 dispatch_id 找 receipt，返回原任务，不创建第二份。 |
| 领域命令已完成、pi checkpoint 未写 | 重跑 phase，以 command_id 查询 command_receipts，复用结果。交易提交额外受逐腿账本保护。 |
| pi task 已 terminal、领域结果存在 | 状态读取以领域结果为准，不因 runtime 状态滞后重新执行。 |

signal 不承载唯一事实。signal 丢失、重复或目标 closed 时，任务仍从领域待处理事实检查工作。持续输入使用 dispatch ID 作 signal key，不能重复使用一个“有更新”key 期望无限次触发。终态任务不可唤醒时，由新修订 dispatch 创建后继任务。

admitted 只表示 runtime 接收，不表示业务完成。启动核对与 pump 的低频完整性检查还要比较未完成 operation、活跃 followup 和 runtime receipt 指向的实际任务。任务 faulted、缺失或已终态但业务未完成时，记录原因并创建有唯一 repair generation 的后继任务；交易后继只能先核对，不能从新 task ID 推出新交易意图。领域 dispatch 保存对应 runtime store generation，防止恢复另一份 runtime 库后误把旧数字 ID 当作本次任务。清理 receipt 必须先证明业务终结且不会重投；领域 command receipt 和交易去重键的保留期独立于 runtime task 历史。

两库没有分布式事务。平时依靠 receipt 和可重放命令收敛，不要求同步提交。备份必须暂停新 admission，停止执行入口，排空领域与 runtime 提交，分别 checkpoint 后生成同一备份 manifest。恢复旧备份后，任何可能在备份之后提交的订单都先查交易所，不能当作新操作执行。

runtime 库丢失时不能直接给未完成操作生成全新任务然后重放发送。恢复程序从领域 operation 与 followup 重建任务，只给 operation 安排核对。领域库丢失时 runtime checkpoint 不足以证明批准，停止交易入口并恢复领域备份。

### 8.2 账户资源在一个领域事务里检查并预留

单进程不等于没有并发。不同 session 的 async tasks 会交错。operations 使用领域库 `BEGIN IMMEDIATE` 读取必要快照、当前安排和所有相关 reservations，确定性计算后写入预留与逐腿状态。整个事务不等待网络请求。SQLite 写入串行化是业务不变量的实现，不是 scheduler。

交易所和子账户决定抵押范围。已确认的组合安排在同一事务读齐相关账户和待执行操作，防止 session 拆分绕过。不存在用户表达的组合限额时，不发明回撤、次数或冷静期 gate。其他账户有余额不能弥补当前抵押范围不足。

对 runtime 重试、重复任务和两个入口，最终仲裁都在 operation 的唯一键与事务里。一个腿从准备态进入“可能已发送”的提交意图后，其他调用只能核对或返回当前状态，不能发送新请求。未知状态保持预留，直到完整订单、fills 与账户同步足以说明可释放多少。成交与快照衔接使用同步水位，避免同时算已成交占用和全部旧预留，也避免先释放后新快照未到产生可用量空窗。

外部人工操作不受本地事务锁控制。发送前仍读取最新必要账户事实，并使用交易所可验证的 reduce-only 语义约束减仓。核验与远端接受之间仍有竞争窗口，交易所可拒绝，hrafn 如实记录。没有交易所原子预留能力时，不能保证外部操作者与本程序之间的账户资源线性一致。

### 8.3 未知提交只进入核对

每腿发送前固定 client_order_id、规范 payload hash、数量换算和提交意图。先持久化，再调用交易所。崩溃发生在请求之前，也保守成为可能发送，允许牺牲暂时活性换取不重复交易。

恢复查询按请求标识、历史订单和 fills 关联。查不到当前挂单不是未执行证明。只有适配器已验证幂等请求键语义，或者存在足以证明未接受的证据，才可按原授权重新尝试；仍使用原逻辑操作身份。证据不足保留 unknown 并通知，不自动换 key 重下。

API 网络超时不是 rejected。订单 accepted 也不是 filled。取消、部分成交、终态失败和保护状态各自记录。多币操作不是交易所原子组合，一个腿已执行另一个失败时，报告实际进展，不回滚已成交腿、不补额外交易。继续尚未发送的腿需要原批准仍适用且账户可行，实质改变时创建新展示对象。

逐腿工程状态与允许动作固定如下。operation 的总状态从各腿推导，不能用一个 succeeded 掩盖部分失败。

| 状态 | 含义与允许的后继 |
| --- | --- |
| `awaiting_check` | 已有批准，尚未取得执行可行结论。事实不足则等待，批准范围需改变则 `needs_confirmation`，可行并预留成功则 `prepared`。 |
| `prepared` | 数量、规则、账户与预留已记录，尚无发送意图。新的账户变化须再核对；用户撤回可转 `withdrawn_before_send`。 |
| `submission_intent` | 已提交本地发送意图，本进程持有本次唯一发送资格。恢复者只进入核对，不能继承内存发送资格。 |
| `submitted`、`unknown` | 前者记录已知发送动作，后者记录接受结果不确定。二者不能因等待超时转成可重发状态。 |
| `accepted`、`partially_filled` | 根据交易所证据进入，继续同步成交与保护。 |
| `filled`、`cancelled`、`rejected` | 交易所结果终态，仍需按资金同步水位结清预留。cancelled 可带非零成交。 |
| `needs_confirmation`、`withdrawn_before_send` | 原对象不继续首次提交。修订操作需新展示和批准。已可能发送的腿不能仅靠这两个状态宣称远端已撤销。 |

批准撤回与首次发送竞争时，以领域事务中的 `submission_intent` 为提交边界。撤回先提交则禁止发送；意图先提交则告诉用户请求可能已经发出，撤单作为新的具体操作展示并批准。保护 specification 保存所选交易所、触发价格口径、价格、方向、数量绑定方式、与主体订单的关联及部分成交处理路径，并纳入 presentation_hash。没有验证联动的组合不显示为已支持。

## 9. 任务、context、主动跟进与恢复

runtime 注册有限的工程任务类型。它们不编码市场语义分类。

| 任务 | checkpoint 最小信息 | 恢复和终止条件 |
| --- | --- | --- |
| `DispatchPump` | 扫描位置、下一轮阶段 | 周期扫描持久 dispatch，cursor 不能跳过未 admission 项。数据量增长后按未确认索引分页。 |
| `ReviewSession` | SessionId、触发事件 ID、context revision、输出命令 ID | 再次调用模型前重建已知边界。输出带预期 context revision，过时输出被拒绝并重审，不覆盖新安排。 |
| `FollowHypothesis` | followup ID、revision、数据水位、sleep deadline | 数据事件或时间唤醒，调用已具备的观察能力；新 revision 取代旧任务，过期任务写不进新通知。 |
| `ReconcileOperation` | OperationId、已处理证据游标、下次核对时间 | 读取领域账本，先查订单与仓位。聊天 abort 不停止必要核对。终态需领域事实确认。 |
| `DeliverNotification` | notification ID、channel、attempt ID | 固定消息无需模型；重启核对发送记录。响应丢失时可能重发，记录不确定性。 |
| `SyncAccount` | account ID、同步水位 | 获取最新账户与历史订单成交，外部变化进入同一事实视图，触发 session 分析。 |

模型 context 每次包含已确认系统、本次安排、当前证据、账户可靠性、待批准与未完成操作、未来分支、相关 memory，以及压缩前可追溯引用。市场查询可使用未注册来源，只有真实可运行的 capability 才能写入持续监测承诺。关键用户陈述由模型主动选择工具核实，能力缺失说明原因，保留陈述的作用与权重。

run 的 context cutoff 固定为当轮可知时点。每条引用同时过滤 available_at 和观察范围，聚合 K 线只用已完成区间。不能仅用数据库 recorded_at 筛历史，也不能把后来导入的历史行情当作当时已经取得。synthetic 和 derived 身份沿摘要传播。

模型故障时暂停 ReviewSession 与主观判断，不输出“没有事件”。SyncAccount、ReconcileOperation 和已实现的确定性数据监测、固定异常通知继续运行。恢复模型不自动下单。runtime 故障时 systemd 可重启进程，恢复后先启用账户与订单核对，再允许 operation 的首次提交阶段。

逾期跟进不补发每一个错过的周期。任务记录停机区间，补齐可取得的数据，基于新鲜事实组织一次带时间说明的提醒。重要的新账户变化不能被提醒去重吞掉。用户反馈影响 memory 与后续提醒，不静默修改系统或批准。

桌面断线只停止订阅。重连读取一致快照与 cursor，随后续接已提交 changes；cursor 被压缩时返回需要重取快照，不把空流当作无变化。健康视图包含最后成功账户同步、数据更新时间、runtime 是否已打开、待交付数量、未知操作和模型可用状态。后端完全离线时旧桌面和置顶只能表示最后已知时间，不承诺独立 watchdog。

真正结束假设时，hypotheses 检查相关操作、订单、仓位和复盘。活跃空仓 session 不关闭。Topic 关闭或按规则删除只影响渠道，后台记录和仍有效研究跟进保留。结束不向交易所发送取消或平仓。

升级时固定 task kind 和 version。未完成任务要么保留对应旧定义至完成，要么显式迁移 checkpoint 并跑恢复实验。缺少定义或状态无法解释时显示 blocked，禁止假装重新创建相同交易。runtime 存储错误关闭 Harness 的事实来自 S1；自动重开不等于自动补交易。

## 10. first-trade 两段映射

以下是设计映射，不是运行结果。回放止于 U9 和 U12，没有订单回执。第一段 cutoff 为 2026-01-29 09:25 北京时间，第二段推进到 2026-02-06 09:00。

| 轮次 | 领域事实与模型职责 | runtime 工作与不可越界项 |
| --- | --- | --- |
| U1/A1 | 新 session，没有注册系统。读取 SOL 现货和 25.97 SOL 空仓，说明解除套保关系，追问 BTC 或 SOL 的区间。 | Message dispatch 启动 ReviewSession；不能创建交易 operation。 |
| U2/A2 | 记录 2025-11-21 区间表达与日线模拟观测。下破未确认，熊市和头肩顶是观点。日期冲突保留。 | 证据 identity 为 synthetic 的长周期观测不能变成真实已验证数据。 |
| U3/A3 | 保留 BTC 高点失效参考；320u、3200u 与 10% 是演示情景。确定性风险计算不声称精确强平价。 | 分析任务不能生成强制止损或自动退出授权。 |
| U4/A4 | 用户接受本次全损，说明借贷等责任仍需实际规则，澄清账户范围。 | 不把风险接受 signal 当 order approval。 |
| U5/A5 | 写候选系统三项和本次账户安排，尚未确认。 | context revision 可持续保存，观察不因尚未量化而全部停止。 |
| U6/A6 | 将具体指标作为讨论候选，核实数据能力。 | 不因提到 Taker Buy 就注册不存在的真实成交量监测。 |
| U7/A7 | 定性承接与长下影表达，生成 system presentation；不默填影线比例。 | immutable 展示等待明确确认，非订单任务。 |
| U8/A8 | system confirmation 生效。新建订单展示，SOL 现货市价卖出 25.99，保留 25.97 永续空仓，不新增 TP/SL。 | system confirmation 不创建可执行批准。25.99 可售量是独立 synthetic 参数，不从库存自动推出。 |
| U9 | 只批准 A8 的展示哈希与账户、规模、方向和排除项。 | 生成 operation dispatch，但 golden trace 回放在模拟批准处停止，不能编造成交。 |
| 两段衔接 | 原 session 和系统继续。BTC 0.01446、ETH 0.9379、SOL 43.02 空仓为历史 fills 派生快照，不是完整账户事实。 | SyncAccount 导入后标记来源，不能补造中间批准；U9 成交仍未知于示例。 |
| A9 | 09:00 已完成小时 Mark K 线支持快速收回与约 5.74% 描述，未证明日线、ADL、Taker Buy 或原流动性区域全部符合。 | FollowHypothesis 提供事件，ReviewSession 生成提醒，DeliverNotification 路由到原 session。提醒不创建 order operation。 |
| U10/A10 | 保存 Binance、社交与链上陈述为 user-supplied 未核实 context，记录它们为何影响判断。记录与原流动性区域的差异。 | 无对应工具则说明，不能用材料缺失阻止用户知情减仓，也不把整数位加入系统。 |
| U11/A11 | 保留未来强反弹与再破 59,917.3 分支，EMA 参数未知。展示三币各约半仓，固定原数量基准。 | followups 与 memory 自动保存。新 proposal 的买入回补与 reduce-only 语义不被口语方向覆盖。 |
| U12 | 将“卖出去”绑定 A11 明确确认对象，保存独立批准。 | 不产生新 sell-short。回放停止于批准，模拟后的账户不得沿用真实历史成交。 |

数量计算的输入与输出必须可解释。BTC 理论回补为 `0.01446 × 1/2 = 0.00723`，ETH 为 `0.9379 × 1/2 = 0.46895`，SOL 为 `43.02 × 1/2 = 21.51`。批准绑定这些展示基准和比例，不能在执行时悄悄改成最新仓位的一半。

适配器取得真实 instrument rule 后，用十进制精度和步长计算，保存规则版本、理论值、取整策略、实际值及忠实性说明。没有得到真实步长前，不给 ETH 编一个可提交数量。批准范围内的正常换算不再确认；若无法忠实表达或账户变化使请求实质改变，明确说明并重新展示。不得在此文自行设置百分比容差或固定批准有效期。

## 11. AC-01 至 AC-29 覆盖契约

本表全部为设计覆盖与待验证断言，**没有任何 AC 因本文而通过**。语义质量需真实模型与用户评审，工程边界需程序实验，交易所与渠道需各自实际验收。

| AC | 责任与应检验断言 |
| --- | --- |
| AC-01 | hypotheses 保留三项定性系统；同 session 多轮确认与订单批准分开，回放 U1 至 U9。 |
| AC-02 | evidence 和模型指出差异，不伪造条件成立；用户仍可知情决定。 |
| AC-03 | 模型只追问影响动作的歧义；不强制 SL 或全面量化。 |
| AC-04 | arrangement 修订保留差异理由，系统版本不自动切换。 |
| AC-05 | 无批准、拒绝或仅系统确认时，适配器调用次数为零。 |
| AC-06 | 比例基准和换算记录绑定 proposal；正常步长换算不重复确认，实质修改生成新 proposal。 |
| AC-07 | apply_approved_operation 读取当前必要事实与批准适用性；单纯市场分歧不成为阻断。 |
| AC-08 | 两 session 争同一可用额度，原子预留后最多一个可按原额度发送。 |
| AC-09 | 部分价格反应可提醒；General、Topic、桌面路由正确；提醒不下单。 |
| AC-10 | U10 差异、新 context 与知情减仓理由保留，模型不同意不能成为执行 gate。 |
| AC-11 | 既有 SL 触发只同步事实；保护失败固定通知，不补单。 |
| AC-12 | 重复批准复用 operation；提交超时先查历史与 fills；无挂单不证明未执行。 |
| AC-13 | 外部操作更新共享账户与 context，origin 不改成 hrafn。 |
| AC-14 | 原始 trace 和档案保留，memory 可修正，系统改进需确认。 |
| AC-15 | 桌面断开仍跟进，重连恢复后端 cursor；停机只显示最后已知健康时间。 |
| AC-16 | 双库各崩溃窗口后恢复 followup 与未知操作，先核对再执行；同机和异机协议相同。 |
| AC-17 | capability 缺口明确，市场讨论继续；执行必要账户事实仍必须具备。 |
| AC-18 | 每腿部分成交、余单和保护覆盖独立记录，保护修改不能由重试自发产生。 |
| AC-19 | 未授权消息、查询、回调先拒绝，模型和数据访问计数均为零。 |
| AC-20 | 模型故障不影响已实现的确定性同步、核对和固定通知，主观分析明确暂停。 |
| AC-21 | 不跨抵押边界借用余额，组合安排在领域事务中跨 session 检查。 |
| AC-22 | 活跃空仓不关 Topic；真正结束且清结复盘后关闭，删除 Topic 不删除业务档案。 |
| AC-23 | 第一段解除套保和第二段组合减仓可解释；执行前仍需完整相关账户事实。 |
| AC-24 | 保留跨尝试成本与新 context；不增失败次数限制、不强迫继续。 |
| AC-25 | 市场证据未知与账户执行缺口使用不同结果路径，成对 case 验证。 |
| AC-26 | 未来分支自动记忆与持久跟进，未支持 EMA 如实说明，空仓 session 保留。 |
| AC-27 | 时间过滤与 trace 引用防止以后见盈利改写理由。 |
| AC-28 | 模型主动核实关键陈述；发现反证修改 context 并通知，不冒充持续监测。 |
| AC-29 | 本次全损选择仅在明确范围生效；反馈改善提醒，授权不受 memory 改动。 |

## 12. PoC 计划与淘汰条件

本轮没有安装或运行 pi、交易所、真实模型或真实渠道。以下是后续实施者可落地的实验契约，不是“已运行实验”。实验目录建议为共同任务允许的 `experiments/architecture/b/`，本轮未创建。下载、依赖、临时数据库与 crash 子进程均限定在该隔离目录，清理安装和个人临时产物，仅保留获准交付的实验源码与报告。

| 实验 | 最小装置与故障点 | 验收及否定条件 |
| --- | --- | --- |
| P0 依赖可复现 | 固定源码 SHA，核对 workspace 依赖版本和锁文件，安装到隔离目录，记录 Node、包解析路径与 license。运行无模型 SQLite task smoke。 | 能从干净目录复现；不得声称 npm 某版本自动对应 SHA。依赖无法构建或接口不符则 B 的 pi 路径暂停。 |
| P1 真实恢复 | 子进程创建 defineTask、sleep 和 signal，父进程在 checkpoint 前后 SIGKILL，重开同一 SQLite。测试 signal 早到、重复、closed，过期 sleep，缺任务定义。 | 观察真实任务记录和外部计数文件，不以正常 close 代替 crash。任务无丢失且不忙轮询；不支持迁移的旧定义必须 blocked。 |
| P2 双库接缝 | 真实 pi SQLite 加最小领域 SQLite，实现一个批准事务、DispatchPump 和 receipt。逐一注入第 8.1 节崩溃点，重复 100 次入站确认。 | 仅一个 operation 和一个逻辑 admission，领域完成后 runtime 重跑不重复业务效果。receipt 清理不能使旧 dispatch 再执行。 |
| P3 未知提交 | 本地 fake exchange HTTP server 独立持久订单。先落订单再断连接；在发请求前后、回执前后 kill worker。另做无幂等查找能力的 server。 | 前者核对到同一订单；后者保留 unknown，不第二次发送。不能用进程内 mock 随 worker 一起丢失远端订单。 |
| P4 账户竞争 | 两 session、同账户、部分可用额度和两个 runtime tasks。再加入第二账户、外部仓位变化和未知订单。 | 不重复预留，不跨抵押抵补；unknown 不释放。部分 fills 与同步水位衔接不产生额度空窗。 |
| P5 比例与方向 | 完整 synthetic 账户快照、显式 synthetic instrument rules，回放 A11/U12；提供不整除步长、最小数量和仓位变化。 | 固定基准计算；买入回补且不反向开多。fixture 步长不能标成 Backpack 已验证规则。 |
| P6 持久性与备份 | 通过公开 adapter 设置 FULL，读回 PRAGMA；备份双库 manifest；制造 runtime 库落后、缺失和旧备份恢复。 | 未核对的操作不发送。SIGKILL 通过仅证明进程故障恢复，掉电耐久性另测，不能混称。 |
| P7 语义与渠道 | 按 cutoff 注入 first-trade，真实强模型生成回应并由用户评阅；模拟渠道验证鉴权顺序、cursor 和 Topic 映射。后续单独实接渠道。 | 主观提醒、意图理解无真实模型结果则记未验证。模拟不能证明真实 Telegram 权限或 GPUI 接入。 |

每次实验报告记录源码 SHA、依赖锁摘要、命令、环境、故障注入位置、两库行摘要、fake exchange 请求与订单日志、退出码和未覆盖项。不要只报告“测试通过”。上游 test 文件数量和示例存在不能替代这些实验。

P0 至 P3 是是否继续 pi 路径的首批判定。若 receipt 与 task 无法在公开 API 同 commit，或者为了安全恢复必须依赖未导出的 runtime SQL，拒绝当前集成方案。若 task version 升级需长期维护 fork 才能保住账本关系，重新比较 B2、其他外部 runtime 与 A。没有在本轮研究 Temporal、Restate 或其他替代的实际接口，因此不指定它们为可直接替换依赖。

## 13. 红旗审查、设计决策与未解决风险

| 红旗 | B 的检查结果与约束 |
| --- | --- |
| Shallow module | 客户端批准只调用一个领域方法，内部完成批准、操作与 dispatch 的必要原子写入。拒绝让调用方依次确认、写队列、启动 task。 |
| Information leakage | 协议不用 pi ID、Context、SQLite row 或交易所 wire type。runtime 升级主要停留在 backend/runtime。 |
| Temporal decomposition | 模块按假设、证据、操作、账户和渠道归属，未拆成公共 load/validate/save 管线。 |
| Pass-through method | bridge 必须实际承担幂等 admission、类型转换和恢复映射，不能只是把 submit 换名再暴露全部 options。 |
| Split ownership | domain.sqlite 唯一拥有批准和操作；runtime documents 只存 admission receipt。缓存和摘要不反写权威事实。 |
| Two ways | 所有账户效果只从 operations 发出。LLM 工具、runtime abort 与渠道 handler 都不能另行签名下单。 |
| Importable internals | 后续 package exports 与依赖检查拒绝跨模块导入签名器和 SQL 内部接口，目前仅为设计要求。 |
| Hand-synced list | 工具声明、协议 schema 和 capability 描述各有单一来源，派生展示与类型；不手工复制交易能力清单。 |

设计决策记录如下。

| 决策 | 理由与接受的代价 |
| --- | --- |
| D1 采用 B1 作为本候选基底 | 独立保存领域事实和批准，接受双库交付与备份复杂度。B2 原子性更简单，但当前 experimental runtime 不宜成为财务事实唯一存储。 |
| D2 不把 pi 标为成熟 | S1 明示 Experimental。已有功能足以提出 PoC，不能推导生产质量、长期维护承诺或掉电安全。 |
| D3 领域账本仲裁交易效果 | runtime 只保证恢复工作，不保证远端效果。unknown 可能需要人工核对，宁可明确停留未知，也不盲重下。 |
| D4 保留单后台进程 | 匹配个人常驻后端和 pi 单写者约束，接受无热备、无停机期间监测保证。 |
| D5 用公开 API，不 fork runtime | 固定 SHA 验证复用边界；遇到 API 缺口先淘汰设计或依赖，不向私有表注入授权逻辑。 |
| D6 模型保留语义职责 | first-trade 的定性形态、知情调整和未来分支不能缩成硬 gate。工程类型只编码来源、身份、批准和执行状态。 |

synthesis decision 仅限 B 内部。B1 为基底，保留 B2 的“同一 pi commit 保存 admission 与工作”机制用于 bridge；拒绝将全部授权和账户迁到 pi documents。与 A 的选择、独立评分和嫁接尚未发生，不虚构评审结果。

未解决风险都已有下一步验证，不要求用户逐字段裁决。pi 的公开 API 稳定性、升级恢复和长历史性能由 P0/P1 验证。双库恢复与清理顺序由 P2/P6 验证。两家交易所 client ID、reduce-only、TP/SL 联动、凭据禁止提现划转和必要账户时效必须独立实接验证；本轮未读凭据、未联网私有接口、未交易。Hyperliquid 仅永续优先，Backpack 仍在 v0.1 范围，不因当前未知移出产品。

下一实现单元是 P0 加 P1 的无模型、无交易最小 runtime 恢复实验。只有它提供真实证据后，才实现 P2 的跨库批准交付与 P3 的未知提交核对。用户最终评阅可见行为、证据和边界，工程方负责将这些假设变成可复跑检查。
