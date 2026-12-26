# hrafn 后端系统设计

文档版本：0.7.3\
日期：2026-12-12\
状态：系统设计讨论稿。General 已接通 core 内的 ToolRuntime 和本机工具通道。提案、观察、账户事实与人工归属等交易契约仍待实现。

运行协议以本文为准；TechStack 0.14 已同步短 Run、跨 Run 待决状态与开发验证工具链。

依据：[PRD 0.16](PRD.md)、[UseCaseAnalysis](UseCaseAnalysis.md)、[DomainModel 0.2](DomainModel.md) 与 [TechStack 0.14](TechStack.md)。本文承接业务规则，提出模块、调用、持久化和并发边界。§3.4 与 §4 进一步规定运行时协作协议，覆盖输入数据流、状态转换和事务恢复。本轮用户明确选择 TypeScript + Node.js，并将账户交接收敛为显式解绑后再绑定。上游旧文中的“换绑、回收”据此理解为用户参与的两个操作，不提供自动抢占或原子换绑。上游业务文档仅同步 PRD 0.16 两处语言，其他条款与历史归档未改，也不表示实现或真实接入已经通过验收。

本稿已经给出模块归属、主线、关键内部契约、默认提交顺序和本地事务边界。文中的待验证事项不预先宣称通过。

## 1. 架构设计

### 1.1 总体结构与取舍

采用 TypeScript + Node.js 的单机、单实例常驻后端，生产推荐 core、agent、reconciler 三进程，共用本机 SQLite，开发时可合并运行。单实例指同一套数据和运行管理，不限制操作系统进程数。agent 模型 Worker 恢复原步骤，core 执行 worker 优先核对当前交易调用，reconciler 独立核对未决外部结果，不依赖原 Run 继续执行。Telegram 与未来桌面通过同一应用层访问持久 Session、提案及结果。网络调用采用异步 I/O；运行时边界校验库在 init 中采用 Zod；HTTP 框架、SQLite 驱动及具体交易客户端仍按 TechStack 的能力要求选择，尚未定案。

核心分工是：Agent 在有限 Run 中理解和讨论，通过 core 内的 ToolRuntime 受限工具网关形成具体提案；用户确认后，core 的确定性执行任务推进对应提案项。一份 Run 可包含多次模型和工具调用，在必要业务效果、回复或提案及 Outbox 保存完成、当前可处理输入已处理后正常 succeeded。Proposal 待确认、暂缓及澄清事项作为持久业务或输入事实跨 Run 存在，不占运行位置，也不阻塞 Watch 分析或无关日常提问。同一 Session 至多一个 queued 或 running Run，运行期间可在模型边界纳入新输入。订单跟进和消息交付有自己的持久进度，不要求模型 Run 持续运行。模型恢复先接续原 checkpoint 中的回复与工具结果，不能重跑整个原输入。新的事实在后续推理和执行有效性检查中使用，不覆盖已保存的观察。Session 可以跨很多 Run 和交易轮次延续。

旧版交互式架构总览仅在保留该文件的本机可查看，不随版本提供，也不作为权威依据；它尚未同步后续语言、绑定、确认与 Run 输入协议，以本文 v0.7.3 为准。逻辑模块不逐一对应进程，运行职责见 §1.4。

本稿比较了两种可行结构：

| 结构 | 能获得什么 | 对 hrafn 的代价 | 本稿取舍 |
| --- | --- | --- | --- |
| 所有事件进入同一个 Agent 工作循环，模型按工具结果继续推进 | 入口与上下文集中，早期演示容易连通 | 模型调用、等用户和交易核对容易绑定；固定通知也可能依赖模型；执行恢复需从对话中判断下一步 | 保留统一持久接收，不把全部后台工作交给同一个模型循环 |
| 持久事件按责任分派，Session 对话与确定性执行分别推进 | 模型不可用时仍可核对已提交订单；确认、提交和投递各自有清楚的结果 | 需要明确业务命令、工作身份和提交事务 | 推荐。按真实业务对象划分并发范围，在单机多进程中分别推进执行、对账与交付 |

### 1.2 模块、所有权与依赖

下表列出各模块的设计职责。`src/bootstrap/` 已支持 core 和 agent 以独立进程运行 General 对话。交易工具和 reconciler 仍待实现。

| 模块 | 负责什么 | 权威写入与依赖 |
| --- | --- | --- |
| `runtime` | 持久接收、Session 待办调度、Run 状态、任务领取、Sweeper、到期扫描和健康 | core 写 Inbox、创建或合并 Session 待办并持久扫描兜底；agent 认领时创建或恢复 Run，在模型边界保存输入归属与 checkpoint，不设输入预分派阶段 |
| `agent` | 组装 context、请求 Core 调用模型、维护 Run、步骤与 checkpoint，发出 tool_use | 可纯读上下文并保存运行记录与输入纳入进度；所有模型驱动业务写入经 core ToolRuntime，不直接调用交易所 adapter 或写核心业务表 |
| `tool_runtime` | core 内的 ToolRuntime，托管白名单读取与受限业务工具 | 校验调用身份、schema、权限及代次，持久保存调用意图、业务效果与结果；不注册交易发送工具 |
| `trading` | 系统版本、提案及确认、账户绑定、执行进度、订单归并、轮次归属 | 唯一维护交易业务约束的入口；调用存储与交易所端口。内部按 systems、proposals、accounts、orders、episodes、execution 拆文件即可 |
| `watch` | 普通观察与复议 timer 的有效范围、注册、取消、能力和触发判断 | 写 Watch 业务记录，登记技术 timer 或订阅；调用行情和账户读取端口；产生有明确归属的事件 |
| `context` | Session 读取视图、证据引用、历史检索、摘要、Memory 与 recap | 写整理结果与来源关系；读取有权业务事实；不能修改系统版本、订单或批准 |
| `delivery` | 待发消息、目标路由、合并呈现及发送进度 | 写 Outbox 和渠道回执；调用消息渠道端口，不调用交易提交 |
| `adapters` | Telegram、HTTP、Messages、两家交易所、WS 订阅生命周期及凭据接入 | 验证或转换外部协议；统一维护连接、重连与订阅恢复，通过应用接口交付输入，不自行改业务对象 |
| `store` | SQLite 事务、查询与模块所需的存储实现 | 实现上述模块的持久化接口；不根据一行状态自行判断用户是否批准 |

依赖按进程角色由 `src/bootstrap/` 组装，core.ts、agent.ts、reconciler.ts 是角色入口，不是业务模块。runtime 只负责编排，不吸收 trading、delivery 或领域规则，也不另拆微服务。模块之间调用有含义的接口，不把整个 Store、所有 adapter 或全局 Runtime 作为工具参数传遍系统。同一进程内可直接调用；agent 工具请求通过 §3.3 的本机内部通道交给 core ToolRuntime，确定性后台工作通过持久任务传递引用。两者均区分已接收与实际完成。业务和工具协议使用 TypeScript 类型，外部输入与持久记录仍须运行时校验。协议不依赖具体 HTTP 框架、存储驱动或模型 SDK 的类型；存储实现集中维护记录与事务，不要求每个函数都有接口类。

core 执行 worker 与 reconciler 都调用 `trading.reconcile_submission`。reconciler 是独立进程角色，不是第二个交易领域模块。它独立取得核对所需凭据、读取授权与查询 adapter，不经过 core 或 ToolRuntime，core 停机时仍可核对。只读限制针对交易所操作；reconciler 仍通过 trading 与 store 写入核对事实。原 Run 的存活、模型可用性和 Session 当前绑定都不替代原账户的读取授权；授权撤销时保存无法核对的具体原因。

交易客户端通过 adapter 使用 Node.js 异步 HTTP，不引入 Python 同步 SDK 或线程池。Hyperliquid 的 nktkas 客户端为候选；Backpack 评估为社区客户端补充请求控制或实现薄适配器，具体客户端均待验证。adapter 明确总请求期限、各阶段超时、取消收尾与重试规则，不让 SDK 在结果未知时隐式重发。调用取消后确认本地执行已停止继续发起请求；交易所可能已接受的请求仍由原 attempt 与 reconciler 核对。

账户 WS 订阅的生命周期由 `adapters` 中明确的管理者持有，由 core 进程承载，不额外拆服务。管理者按真实账户与订阅范围管理连接集合，负责建立、重连、补查、恢复订阅及关闭，独立于单次 Run。agent 模型 Worker 经 ToolRuntime 登记订阅意图，或消费已持久保存的归并事件，不各自建立同一范围的私有连接。行情订阅也在接入模块内合并与管理。连接所有权不能替代 REST、WS 与对账事实的幂等归并。

### 1.3 模型与确定性代码的边界

模型理解系统、判断证据相关性、权衡新 context、提出建议并解释差异。数据结构校验不负责证明某个市场判断正确。市场证据不足与必要执行事实不足继续分别处理。

确定性代码核验身份、关联具体展示、保存确认、检查账户绑定与操作适用性、使用十进制精确数值计算数量、提交交易、归并订单与成交、记录真实投递。模型只有读事实、保存讨论、形成提案、登记有效观察及请求消息交付等工具；真实交易由执行任务按业务记录调用。生产工具不提供携带交易凭据的任意 shell、代码执行或任意 HTTP 通道。

### 1.4 运行角色与接入边界

模型上下文和工具参数只持有 AccountRef、连接能力及允许操作范围。Core 从[私有配置目录](../src/bootstrap/README.md#业务凭据与升级)按次读取业务密钥。Agent 不接收这些密钥。reconciler 只取得核对所需的读取授权，在 Core 离线时仍能记录核对事实和通知，投递由 Core 接手。同一 UID 下能任意运行代码的进程仍可读取私有文件，交易所权限和独立授权继续生效。

| 运行角色 | 职责与独立性 |
| --- | --- |
| core | Telegram 与 HTTP 入口认证、Session 路由、去重及持久接收；交易所与行情 WS 管理；Model Invoker 的单次模型调用、ToolRuntime 的受限工具执行；确定性交易执行、绑定与解绑执行；调度、Sweeper 和 Outbox 投递。组装唯一交易发送能力，确认收到不等于交易完成 |
| agent | 模型 Worker 领取 Session 当前执行权，创建或恢复 Run，在模型边界纳入有限输入批次；组装 context、请求单次模型调用、编排 tool_use，保存步骤与 checkpoint；通过本机通道请求 Core，不持业务凭据、不直接写核心业务表 |
| reconciler | 独立查询未决外部请求、归并事实、条件回填和记录人工复核；不依赖原 Run 存活，不拥有交易发送或自动补单入口 |

`src/bootstrap/` 按上述角色组装依赖，生产推荐三进程，开发可合并。ToolRuntime 是 core 内正式模块，不增加第四个进程或通用远程服务框架。开发合并启动仍执行相同的身份、代次、schema 与权限校验契约。共享数据库不证明操作系统安全沙箱已经成立。跨进程交接引用持久业务事实：批准与 ItemRef 执行待办同事务保存，core 读取现行批准、绑定与事实，内存通知仅唤醒。agent 解析自然语言或请求业务命令时仍遵守宿主身份和原输入接受契约，不提供模型直接下单工具。

Tailscale 只解决连通，API 仍做应用认证。Linux 与 systemd 沿用部署方向，后端使用 mise 固定 Node.js 24.13.1 与 pnpm 10.29.2，当前用 TypeScript 5.9.3 和 tsx 4.23.15 直接运行 TS。`pnpm start:core` 使用显式 `HRAFN_DB_PATH`，按配置启用 Telegram long poll、Outbox 和本机 HTTP 入口。`pnpm dev --roles=core,agent` 在角色配置校验通过后启动两个子进程。角色和配置细节见 [启动文档](../src/bootstrap/README.md)。关闭时先停止领取新任务，再处理尚未退出的实际调用；客户端关闭不停止后端。角色重启不清空领取历史、checkpoint 或未决请求。

Hyperliquid 与 Backpack 都属于首版，Hyperliquid 优先调试且交易只覆盖永续。共用端口名称不抹平两家账户、签名、请求身份、订单历史和保护语义。实测未完成的组合在能力视图中明确显示未验证。本文不新增任何真实账户操作授权。

- 待验证：两家凭据的真实权限；客户端请求身份、历史查询覆盖与重复请求行为；原生 TP/SL 接受、部分成交保护量及取消联动。

### 1.5 设计依据与采用边界

#### 1.5.1 Anthropic 五原语的出处与适配

出处已经核实。Anthropic 于 2026-11-13 发布的 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) 在 “The core primitives” 明确列出 Event inbox、Timers、Memory、Permissions、Outbox。文章将 Run 描述为一次短暂工作，将 Session 描述为延续消息及工具调用的上下文。以下左列是原文，右列是 hrafn 的设计建议。

| 原语 | 原文的关键机制 | hrafn 的落点 |
| --- | --- | --- |
| Event inbox | 先持久接收，再由 worker 读取；来源标识去重；同一 inbox 一次只有一个 active worker；可合并待处理输入 | 所有需要恢复的输入进入 SQLite；对话按 TradingSession 分区，重复输入与重复交易分别判断；订单事实可走确定性处理器 |
| Timers | 跟进和周期安排持久保存；scheduler 将到期事项转为 inbox 事件 | Watch 保存业务意图与注册结果，timer 保存技术到期信息；复议 timer 只有在独立确认后注册，触发只恢复讨论 |
| Memory | 指令、用户笔记、过去消息和任务进度跨 Run 存在；外部事实保留查询入口；按需读详细记录 | 对话、证据、偏好及 recap 有来源和范围；每次按预算组装上下文；订单、批准与当前持仓由业务记录和交易所提供 |
| Permissions | 凭据隔离、动作权限与需要等待用户的调用分开；等待期间 Run 可以结束 | 入口认证、业务授权、具体 ProposalItem 确认、执行前复核及凭据边界分别落实；hrafn 保存业务待决事项后可结束本轮 Run，不使用通用 auto mode 代替订单批准 |
| Outbox | 出站消息可以单独持久排队和重试；Run 可以不发言 | 提案展示、订单结果、重要反证及 recap 先保存待投递内容；发送失败只接续交付，不重新执行交易 |

两个适配点需要明确。原文建议从“一用户一个 inbox”起步，并允许为并行进一步拆分。hrafn 已有一系统一活跃 Session，因此采用同一物理 inbox 表、按 conversation scope 分派对话的结构（交易 scope 关联真实 Session，General 独立存在）。原文允许新事件开启新 Session，hrafn 中属于既有系统的有效 Watch 则唤醒原 TradingSession，不因每次触发创建新的业务 Session。

原文的 deferred tool call 提供结束 Run、保存等待事项、用户回复后接续的模式。hrafn 将 Proposal 待确认、暂缓与澄清事项持久保存，本轮工作满足完成条件后结束 Run。用户回复是新输入：有活跃 Run 时在模型边界纳入，没有时创建新工作，不重开已终态 Run。Proposal 保存展示与批准事实，Run 保存执行进度，恢复不依赖进程栈。提案创建工具的成功结果不会被后续批准覆盖。

#### 1.5.2 生产 harness 的持久执行机制

本轮研究了本地项目 `agent-harness-backend`，固定提交为 `2a16fdb9ac25da3753c088290b3ea3e85502ac73`。下列链接指向其配置的远端 `HoYiShui/harfn-prototype`。研究读取了源码和相关测试，没有重新运行测试或将历史报告当作当前验收结果。

该 Python 参考实现已经具备持久调用记录、未知结果恢复与独立对账机制。hrafn 在 TypeScript 中实现精细接续所需的契约，结合自己的提案身份、账户授权与交易所能力落地。以下 Python 源码链接只作为设计证据，不是 hrafn 的运行依赖；其 PostgreSQL 存储与线程执行方式不直接移植。

| 参考机制与固定源码 | hrafn 的采用方式 |
| --- | --- |
| [创建 Run](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/runs.py#L251) 将运行记录、事件和待调度工作一起保存 | 业务变更与后续工作同事务提交。现有 Inbox 与持久任务直接承接调度，不要求另复制内部 outbox 到 job 的两阶段转运 |
| [Checkpoint](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/core/checkpoint.py#L48) 与[步骤存储](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/db/agent_steps.py#L30) 保存模型回复、未结束步骤和工具身份 | 接续中断的原 Run，复用已持久回复和工具结果。持久 Session、等待批准的 Proposal 与 Run 各自延续 |
| [ToolRuntime](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/core/tool_runtime.py#L136) 在执行前校验类型和权限，先提交调用记录，再调用 handler | core 内 ToolRuntime 声明输入输出、权限、副作用和恢复方法。入参在执行前校验，输出在成功落库与返回前校验；`trading.submit_approved_item` 严禁注册为工具，仅由确定性执行 worker 调用 |
| [调用存储](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/db/tool_calls.py#L57) 区分调用 ID 与业务幂等键 | 业务身份来自 ItemRef 及其明确提交子步骤。请求、结果和重试有稳定关联，不以消息文本或模型生成的工具 ID 代替交易身份 |
| [worker](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/workers/worker.py#L133) 遇到未知结果退出本次执行；[Sweeper](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/workers/recovery.py#L90) 在租约过期后恢复调度 | 保留持久任务、领取代次和尝试计数。退出一次执行不等于 Run 进入终态，Run 失败也不等于交易请求失败 |
| [独立 reconciler](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/workers/recovery.py#L158) 扫描未决调用；[结果回填](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/src/harness/db/tool_calls.py#L154) 与人工复核事件分别保存 | core 执行 worker 优先核对，reconciler 独立补查。两者调用同一业务接口。原 Run 结束后未决请求仍可查，未知不能写成失败 |
| [晚到 handler 回归](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/tests/integration/test_recovery.py#L1000) 与[故障边界选择](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/tests/e2e/durable/trial.py#L65) | 借用中断后核对真实副作用的验证方法。晚到 handler 测试的一次效果依赖示例下游按 key 去重，不能直接外推到交易所 |

参考实现的[等待与后续执行测试](https://github.com/HoYiShui/harfn-prototype/blob/2a16fdb9ac25da3753c088290b3ea3e85502ac73/tests/integration/test_harness_database.py#L505)表明，等待 Run 保留非终态，本次 Job 可结束，Worker 可处理另一 Run。这是参考 harness 的 waiting_for_user 源码事实，不是 hrafn 的 Run 协议。hrafn 将业务待决事项留在 Run 外，本轮工作完成即可终态；同一 Session 仍至多一个 queued 或 running Run。

参考项目的任务 outbox 用于可靠投递执行任务；hrafn 的消息 Outbox 用于向用户交付内容。两者的事务模式可借鉴，身份和完成条件仍分开。数据库内投递的原子性也不能外推到外部消息 broker。

参考项目的租约保护本地写入，不能撤回网络请求。`not_applied` 后重跑仍依赖下游可靠查询和业务去重。示例恢复入口的角色认证与恢复令牌不是 hrafn 的批准边界；hrafn 沿用原用户身份、展示与具体 ItemRef 的确认契约。参考实现的多 worker PostgreSQL 行锁不能原样当作 SQLite 的能力。

#### 1.5.3 Coding agent 的执行中输入机制

2026-12-11 只读核查的 [Claude Code 排队输入说明](https://code.claude.com/docs/en/interactive-mode#when-claude-code-sends-what-you-queued)允许消息在当前工具调用结束后进入同一轮执行。[Codex 接口文档](https://developers.openai.com/codex/app-server/)区分新建 turn、向当前 turn 追加输入和中断 turn。固定提交 `0a6b8355dbfc9a9b2de6e5754051211cd02b64ec` 的[输入接收](https://github.com/openai/codex/blob/0a6b8355dbfc9a9b2de6e5754051211cd02b64ec/codex-rs/core/src/session/turn_input.rs#L1089)与[循环消费](https://github.com/openai/codex/blob/0a6b8355dbfc9a9b2de6e5754051211cd02b64ec/codex-rs/core/src/session/turn.rs#L568)保存待输入，再将其纳入后续模型请求。

hrafn 借用执行期间持续接收输入的机制，具体协议见 §4.2。各产品的 turn 不直接等同于 AgentRun；上游允许抢占采样或将工具转入后台，也不证明任意副作用能够取消。本版采用执行边界纳入输入，没有实测这些产品，也不要求复制其强制中断机制。

## 2. 数据模型

### 2.1 业务对象与持久记录

七个领域主干仍是 TradingSystem、TradingSession、TradingEpisode、Proposal、Account、Order、Watch。它们不决定模块或进程数量。runtime 的事件、Run 和投递记录只描述工作进度。

| 记录类别 | 保存内容 | 读取和恢复用途 |
| --- | --- | --- |
| 交易业务 | 七个主干、不可变版本和提案项、确认、绑定历史、attempt、订单成交与归属 | 判断哪项操作仍可推进、真实发生了什么 |
| 输入和运行 | 来源事件、目标引用、处理进度、Run 关联、对话与工具结果 | 接续待办和重建模型上下文，不从这里重新授予批准 |
| 定时与交付 | Watch 引用、下一次到期、触发序号、Outbox 与渠道结果 | 恢复观察触发和待发消息，不重做已记录交易 |
| 证据和整理 | 关键观测、原始来源或可靠引用、Memory、摘要与 recap | 保留当时依据并辅助后续分析，不建立第二份订单或持仓权威状态 |

### 2.2 运行对象、状态与输入进度

| 对象 | 职责与生命周期 |
| --- | --- |
| ConversationScope | 运行归属身份：唯一 General 或关联真实 TradingSession；不新增业务会话产品 |
| TradingSession | 持续的业务协作上下文，跨 Run 和交易轮次延续 |
| AgentRun | 一份有独立身份、checkpoint 和执行进度的有限模型工作，可包含多次模型与工具调用，在模型边界纳入新输入 |
| Job | 队列中驱动一次执行片段的持久任务。同一 Run 可以先后由多个 Job 接续 |
| Worker | agent 模型 Worker 领取 Session 工作并推进 Run；core 执行 worker 推进确定性业务任务。结束一次执行片段不等于 Run 已终态 |

`agent_runs.status` 只使用 `queued`、`running`、`succeeded`、`failed`、`cancelled`。后三个是终态。每个 conversation scope（General 或真实 Session）至多一个非终态 Run，仅包含 `queued` 和 `running`。数据库约束与事务共同保证这一点，不能仅依赖进程内标记或某条 Job 的领取状态。

持久任务保存原事件或 ItemRef、工作类型、可领取时间、领取代次、到期时间和尝试次数。任务 payload 不复制交易意图。AgentRun 表示一份有限且可精细恢复的持久模型工作，Job 驱动其中一次执行片段。确定性交易任务不为调用交易所而伪造模型 Run。

输入进度保留以下三个不同事实，不强制三个枚举或新增表。agent 将输入归属与纳入 checkpoint 在自己的同一事务中保存，不另设预分派阶段。阻塞性 needs_clarification 的原输入保持未完成，普通澄清保存回复与 Outbox 后可完成，详见 §4.2.2：

| 进度 | 持久记录表达的事实 |
| --- | --- |
| 已接收 | 输入已进入 Inbox，来源确认可以返回 |
| 已纳入 checkpoint | 输入归属、纳入关联与 checkpoint 已提交，恢复时不能重复追加；收到、取走或纳入都不等于语义处理完成 |
| 已完成语义处理 | core 原子保存所需业务效果、输入处理依据与工具成功结果；agent 随后引用结果更新 checkpoint，不承诺跨 HTTP 原子提交 |

#### 2.2.1 General 的非交易运行归属

PRD 的 General 承接全局系统讨论、账户查询与健康；普通全局查询不新建 TradingSystem 或 TradingSession。`conversation_scopes` 仅表示运行归属，单人实例唯一 General，其他 scope 一对一关联真实 Session。Run、Inbox、Job、Outbox 使用同一 scope 外键，Step/checkpoint 继承 Run owner；scope 内输入 seq 与活跃 Run 唯一。独立 scope 比各表重复 general/session 判别与可空 FK 更容易约束完整链，详细取舍见 [persistence §1.6](PERSISTENCE.md#16-general-归属取舍与本轮边界)。

General 需要模型时照常保存输入、Run、step、checkpoint 与回复。其独立信封只允许账户读取、健康读取、消息入队和 General 输入完成；不允许提案、交易/系统/绑定/timer 确认、事实归属或交易澄清。GeneralUserInputRef 与 Session UserInputRef 不兼容，core 还须从持久 Run/scope 反验；不能只相信 TypeScript 或信封 kind。实际属于具体系统的讨论由 core 明确路由到真实 Session，记录原 General 来源和独立派生输入身份，不能把原 General 行改成 Session 用户输入。只有用户真实表达了该 Session 的意图并经入口授权与当前输入核验，才产生合格 Session 用户依据；全局查询本身不授予交易权限。原 Session seq 确认屏障保持不变。

#### 2.2.2 健康置顶的期望选择与实际投递

`health_settings` 是单功能状态，不是通用配置 KV。`TELEGRAM_PINNED_STATUS` 只提供首次默认；持久用户选择优先于重启环境默认。认证客户端的 `update_health_setting` 带真实当前 General 用户输入、expected_revision、启停与固定 Telegram chat/topic 目标；core 将设置 CAS、必要 Outbox 及 Inbox 命令回执同事务保存，同输入重试返回原回执，异参冲突。首版不注册自然语言设置模型工具。

Outbox 区分 send/pin/edit/unpin，保存 setting revision、固定目标、受管原 send 引用、remote message 身份及本操作回执。健康专表只记录当前选择与已采用的 send 引用；实际状态和未完成操作从 Outbox 读取，包含旧 revision 和旧目标的未决清理，不由选择布尔值推断已启停。只能操作本功能已保存回执的消息，禁止 unpinAll。

core 在恢复及发送前重读当前设置，取消过期且尚未发送的 send、pin 和 edit。先保存 send 回执再排队 pin。edit 与 pin 各有自身回执。接纳当前受管消息使用 revision CAS，迟到结果登记在原 Outbox 项。禁用或换目标后的旧 pin 确认成功后，core 按当前 revision 排队定向 unpin。core 对回包丢失的 pin 持久安排只读核对，空查或查到无关置顶后按有界退避继续核对。确认 pin 后才允许撤顶，且只向 `getChat` 中目标和作者都匹配的消息发送定向 unpin。已确认 pin 后若 unpin 回包丢失，空查可确认撤顶。未决 pin 保持 `unknown`，普通投递可继续。恢复扫描当前设置和旧 revision 的未决健康 Outbox，由现有 core 投递 worker 推进，与 Episode 无关。

### 2.3 调用身份与交易提交记录

| 身份 | 含义与唯一记录 |
| --- | --- |
| ItemRef | 已展示的不可变业务意图。新意图即使参数相同也有新身份 |
| ToolCallRef | 一次模型工具调用的持久身份，由宿主分配并写入 checkpoint；模型的 `tool_use_id` 只是该回复内的关联标识 |
| 业务幂等键 | 识别同一项已明确的操作或提交子步骤，包含必要账户与操作范围；不以 Run ID、文本或参数 hash 代替业务身份 |
| AttemptRef | 具体交易请求的技术记录，关联 ItemRef、提交子步骤、实际 payload、计算依据、客户端标识及结果；同一请求的恢复沿用原记录 |
| 交易所客户端标识 | 发送前生成并保存，用于查询和关联。Hyperliquid 为 `cloid`，与交易所生成的 `oid` 分开；Backpack 为 `clientId`，与 `orderId` 分开 |

普通模型工具可以使用 `tool_calls` 存储调用日志。交易发送由既有 attempt 承担调用记录职责，通用日志只引用其结果，不另建一份能独立修改交易状态的 `tool_calls` 副本。共用的是执行与恢复契约，不是复制订单意图或强制所有操作落在同一张表。一次项若包含多个已明确提交，每个子步骤有自己的关联，不能用一个键吞掉合法的不同请求。

### 2.4 会话信息与 checkpoint 字段

Session 的三种信息各有用途：transcript 保存原始交互与运行事实，供追溯；对话 context 保存用户与助手消息，不承担完整工具调用轨迹；checkpoint 保存当前执行位置、原模型回复及恢复所需工具链，给模型的实际输入由 context 与这条工具链共同组成。模型恢复不必重读整个 transcript，也不能仅凭不含工具调用的 context 猜测进度。

| checkpoint 字段 | 恢复用途 |
| --- | --- |
| 格式版本、RunRef、步骤身份 | 识别原 Run 与同一轮模型回复；不支持的版本报告恢复问题，保留原记录 |
| context 快照或稳定引用、来源游标、所读业务版本 | 保留本轮输入与当时依据；新的输入不覆盖已经消费的原输入 |
| 原模型回复、工具参数、`tool_use_id` 到 ToolCallRef 的映射 | 接续模型已经决定的调用；不能只保存工具名而丢掉参数与唯一身份 |
| `last` | 区分 `model_result` 与 `tool_result` 两个保存阶段，并关联步骤。原回复另区分 tool_use、final answer 或错误分支；澄清请求关联持久输入事实，不增加 Run 等待状态 |
| `completed_tool_result` | 按 ToolCallRef 保存已得到的结果或不可变结果引用，并保留与原 `tool_use_id` 的对应，重复调用同名工具不混淆 |
| 待完成调用、业务待决或澄清引用、已纳入与已处理输入身份 | 判断哪些调用尚待恢复、哪些业务事项缺用户决定或信息，以及输入是否已完成语义处理；新 Run 经 ToolRuntime 显式关闭明确关联的阻塞性旧澄清时引用 core 保存的处理依据，不改写旧 Run 或旧 checkpoint，旧回复不能顺延批准新项 |

### 2.5 存储与数值约束

§2.1 的记录类别共用 SQLite。对话和工具结果首先保存到权威存储，JSONL、Markdown 可按需导出。价格和数量使用十进制字符串及支持精确十进制计算的类型，具体库待选；不经 JavaScript `number` 或 SQLite REAL 表达金额与数量。记录实际请求与回执时屏蔽密钥和认证头。

SQLite 位于后端本机磁盘，推荐配置为 WAL + `synchronous=FULL`。采用该配置时，同一实例的角色进程分别建立连接，显式设置并读回核验 journal mode、同步级别、`foreign_keys=ON`、`recursive_triggers=ON` 及 `busy_timeout`；等待时间由实际负载验证决定。其他配置须重新评估持久化契约，不能直接依赖驱动默认值，或将 NORMAL 等同于 FULL 的提交耐久性。

所有会写入的显式本地事务统一使用 `BEGIN IMMEDIATE`，包括认领、纳入、确认、绑定及收尾；只读操作使用读事务。通过短写事务、条件更新和唯一约束协调，不跨网络或模型调用持有事务。进程内锁不能替代跨进程约束，也不能依赖 SQLite 未实现的 `FOR UPDATE` 或 `SKIP LOCKED` 语义。`BEGIN IMMEDIATE` 自身仍可能返回 `SQLITE_BUSY`；配置 `busy_timeout`，失败后回滚、重读并有界重试整笔可重复的本地事务，不能把事务重试扩大为重发交易请求。[事务文档](https://www.sqlite.org/lang_transaction.html)与[隔离文档](https://www.sqlite.org/isolation.html)说明读写事务及升级限制；不能概括为 DEFERRED 的所有升级都无视 busy_timeout，也不要求纯只读条件检查抢写锁。

Telegram 与未来客户端通过应用接口访问，不直接打开数据库。

调用意图必须成功提交后才执行副作用，checkpoint 成功提交后才推进依赖它的下一步；提交失败不得先执行再补记。[WAL 文档](https://www.sqlite.org/wal.html) 说明 FULL 会在每次提交时同步 WAL。该配置不等于任意磁盘丢失都可恢复，实现时分别验证进程崩溃、主机掉电与磁盘丢失下的保证，并检查备份及恢复流程。复原旧备份不能直接当作完整执行历史；先核对可恢复日志与外部真实结果，仅对实际缺口限制相关操作，不统一抹掉已能恢复的批准。

- 待验证：SQLite 在实际多进程负载下的事务争用、磁盘及备份配置的耐久性保证；长 Session 的上下文质量；必要数据时效和数量近似规则。

## 3. 接口契约

### 3.1 业务工具与客户端契约

以下只固定 TypeScript 接口的调用目的、输入身份与结果，不是已实现的 API，也不展开全部数据表。操作名沿用仓库的领域命名规则。此表包含角色内部 API，不是模型工具注册清单。ToolRuntime 仅托管白名单查询、create_proposal、replace_proposal_items、各类确认、record_fact_attribution、record_evidence、register_watch、cancel_watch、replace_watch、cancel_discussion_timer、enqueue_message、Memory 与整理结果保存及下述输入处理与澄清关闭工具。绑定与解绑执行、交易事实归并和核对保留各自角色入口，不自动注册为模型工具。

客户端的 `Principal` 由已认证入口提供；模型工具调用的 Principal 与 `SessionScope` 由 core 从可信持久记录解析并反验宿主上下文。SessionScope 包含 Session 及当前允许读取和操作的范围，模型不能自填权限。`ItemRef` 唯一标识一个不可变项版本：替换意图产生新引用；未改变的项目可在新展示中继续引用同一项。新的操作即使参数完全相同，也有新的引用。

| 调用与归属 | 主要契约 |
| --- | --- |
| `runtime.record_inbound_event(source, source_event_id, payload, route)` | 返回已保存 EventRef 或既有重复记录；外部接收确认在事务提交之后 |
| `context.build_session_context(scope, event_refs, budget)` | 返回有来源的模型输入和读取版本；必含本 Session 未关闭的阻塞性 needs_clarification 清单及原输入、相关操作、问题引用，不因摘要或预算丢弃；可在 agent 纯读组装 |
| `trading.create_proposal(scope, draft)` | 保存新提案的不可变项目及展示；返回 ViewRef 与 ItemRef；修改既有项使用下述替换接口，不执行交易 |
| `trading.record_order_confirmation(principal, view_ref, item_refs, input_ref)` | 检查前序输入屏障、展示归属、原输入、所选范围与适用性；原子保存确认及待执行事件；返回已确认、重复或具体拒绝原因；有前序未完成文本时拒绝本次按钮请求并提示处理后重新点击 |
| `trading.replace_proposal_items(scope, old_refs, new_draft, input_ref)` | 以 expected_view_ref 做当前展示 CAS，接受 remove/replace 操作组；删除 ETH/SOL 可保留 BTC 原 ItemRef，最终展示仍非空；旧项保存 superseded_by_view 与 replacement_map，原已发请求继续核对 |
| `trading.apply_account_binding(principal, confirmed_binding_ref)` | 原子检查账户与 Session 均可绑定并保存关系；占用时明确拒绝；不自动解除旧绑定或抢占其他 Session，保留历史与代次 |
| `trading.clear_account_binding(principal, confirmed_unbinding_ref)` | 接受显式解绑，停止旧绑定的新提交；确认本地旧发送已停止后解除占用，返回处理中或已生效结果；保留历史和旧单核对 |
| `trading.submit_approved_item(item_ref)` | 只接受持久项引用；内部查批准、绑定、事实与既有尝试，记录请求后提交；仅由 core 执行 worker 从持久 ItemRef 待办调用，严禁注册到 ToolRuntime；调用方不能另传一份订单意图 |
| `trading.record_exchange_observation(account_ref, observation)` | 按交易所原始身份归并 Order、Fill 和关键观测；保存原始来源及变化事件 |
| `trading.reconcile_submission(attempt_ref)` | 查询原请求、订单历史和成交；返回已查明结果或待补查状态，不因无当前挂单而重新下单 |
| `watch.register_watch(scope, args)` | 接受带 system_version_ref、明确范围与条件的 observation 草案，core 分配并保存 WatchRef 后注册；也接受既有 ref。讨论 timer 只能注册原已批准意图；返回 ref、注册成功、失败或未支持状态 |
| `delivery.enqueue_message(scope, call_identity, draft)` | call_identity 由可信宿主提供，模型只传消息草稿；core 按稳定调用或业务身份分配 MessageRef 并返回 queued。原调用重试复用，异参冲突，不覆盖既有消息，不表示已读 |
| `context.create_episode_recap(episode_ref, source_revision)` | 登记固定来源的 recap 整理任务；需要模型生成的内容由 agent 编排，core 受限工具按来源版本校验并保存结果，不修改原交易或系统 |
| `context.record_input_processing(scope, input_ref, outcome)` | 保存 reply、持久业务效果或有依据 no_reply；效果可为提案、证据、Memory、Watch、归属，core 核验成功、生效、当前输入和范围；普通回复或普通澄清的 Outbox 与处理事实在 core 同事务落库。阻塞性澄清保存原输入、相关操作及问题引用，保留原输入未完成；已存在的阻塞性澄清不能被普通处理结果覆盖，只能经下述关闭工具解除 |
| `context.record_clarification_resolution(scope, clarification_ref, input_ref, resolution)` | 显式关闭原阻塞性澄清；核验当前 Session、原事项、领取代次及合格新用户输入，原子保存关闭事实、解决依据、原输入语义进度和工具成功结果，详见 §4.2.2 |

`ProposalItemDraft` 对齐 SQL 的 order、system_version、account_bind、account_unbind、discussion_timer、arrangement 六种 kind；绑定与解绑载荷分开。arrangement 只记录本次判断、资金、风控及明确 Session 或 Episode 范围，不引入风险 DSL。`record_system_confirmation` 一次原子记录所选 system_version 与 arrangement，也允许仅安排；每项必须核对持久 kind，禁止订单、绑定或 timer 混入。Core 命令与工具结果保留这一选择集合。

`trading.get_account_facts(scope, account_ref)` 返回查询快照 DTO，含余额、持仓、挂单、保证金事实及时间和来源。财务值为十进制字符串，known 空集合、partial 缺失项与 unknown 分开；不新增 Position 实体，不代表真实 adapter 已验证。

`trading.record_fact_attribution(scope, input_ref, args)` 由 core 接受真实当前宿主 UserInput、Order 或 Fill 引用、目标已有 Episode、unresolved 或 new_episode、更正依据与 expected_revision。原子保存用户依据、归属及新 revision；跨 Session 拒绝，不追认批准，不修改交易所原始身份或 hrafn 原发送 Session。外部事实初始 origin_session_id=NULL，首次 human review 确定 S1 后赋值表示业务归属，仍以 attempt_id、attribution_source 和原始事实区分外部来源；已有 S1 仅允许同 Session 内修正 Episode 或置 unresolved，不清空再迁往 S2。工具参数不允许模型指定 input_ref。

new_episode 是归属命令的受限分支，模型不能自由 create_episode 或指定新 EpisodeRef。core 核验用户确实界定新一轮、真实成交/参与观测、适用版本及起始时间；原轮必须已按事实结束，唯一 ongoing 约束仍生效。有持仓或结束事实未知时拒绝，不能靠该输入强行关闭原轮。Episode、用户依据、事实归属 revision CAS 和成功回执一次提交；失败整笔回滚，同业务调用重试返回原 EpisodeRef。外部 Order/Fill 的原始身份、发送 Session 和批准事实保持原义，不构建本地 Position。

`context.record_evidence(scope, input_ref, args)` 全体调用要求宿主提供绑定当前 model_call 不可变 checkpoint.active_input_ref 的真实 `InputRef`，不要求 `UserInputRef`；自动 Watch 核实证据仍可调用。模型来源可用无 ID 的 `{kind:'current_input'}`，由宿主解析该输入，并在证据中保存原来源类型、原话和可知/未知边界；首次用户陈述不必先有 Context 记录或 publication。Watch 来源不得改称用户陈述，任何证据来源都不授予交易批准。普通 evidence 的 assessments 可为空，不强造 supports/contradicts；counterevidence 仍必需 against，由 core 自动生成指向它的 contradicts。后台整理继续走 `BackgroundProduct`，不借此工具绕过 Job 授权。命令接受 evidence 或 correction 判别载荷：来源、事件/发布/取得时间的已知或未知值、市场口径、核实范围与限制、支持/反驳目标、业务依赖引用。correction 区分 expected_revision 替代和独立反证。core 核验替代目标是当前 Session 拥有的 evidence/correction，revision 匹配且无后继；引用可读不等于可修改。Context、typed links、core 根据持久依赖推导的受影响 Session 待办/必要通知及工具结果同事务保存。模型不取得跨 Session 写权，也没有裸 add_link 或任意 CRUD；Memory 职责保持独立。业务键来自宿主持久意图身份，同更正重试复用原记录和通知，异参冲突；未知通知不算已完成。

后台授权由 core 固定在 jobs.payload_json：recap Job 只产 recap，context_compaction Job 只产 summary、memory 或 message_summary。typed authorization 固定产物 kind、来源及目标；模型只交产物，core 比较实际来源、目标和版本，模型不能变更授权，SQL kind 不增加。

系统版本与 timer 确认采用各自的命令，不用 `record_order_confirmation` 代替。交易所端口提供账户查询、提交、历史查询和实时事件，结果保留两家的原始回执与差异。原生保护未验证的数量联动不能在统一接口里伪装成相同能力。

自然语言确认保留模型解析。模型输出候选语义与引用，后端按下列契约接受；认证不能由模型声称“用户已批准”代替：

- `Principal` 从可信持久记录解析，原用户消息与 `input_ref` 由宿主强制关联当前用户和 Session，并满足 §3.3 的当前 Run 合格输入要求。模型不能改写身份、选择任意历史消息或拿 Watch 文本充当批准。
- 候选必须明确关联已经展示的 ViewRef、版本、具体 ItemRef 及完整选择范围。提及或引用一份展示不等于批准，后端检查所选项确实属于该展示且仍有效。
- 部分选择只批准明确选中的项。条件句、修改参数、否定或不清楚的对象不能被扩展为整份批准；实质修改先产生新展示，不能悄悄改变旧项。
- 无法明确解析时澄清或呈现结构化确认。确认接受仍经过 §4.3.1 的前序输入屏障，并在同一事务核验适用性、保存批准及待执行事件。

语义判断由模型承担，结构与身份校验不能证明自然语言解释必然正确，需以真实口语和歧义用例验证。首版可先贯通按钮路径，但按钮通过不表示自然语言能力完成，也不将产品限制为按钮-only 或每个 Session 只能有一份待确认展示。

最小客户端 API 支持提交 General 或 Session 消息、读取展示、提交所选项目确认、查询增量与健康、修改健康置顶选择。Telegram 适配器可直接调用相同应用接口；未来桌面通过后端 HTTP API 调用，不能绕过身份、展示与批准检查。Session 与 Telegram Topic 映射属于渠道记录，重建 Topic 不更换 Session 身份。

- 待验证：Telegram 回调身份、自然语言确认的可信关联、Topic 映射及不确定投递的可恢复能力。

### 3.2 工作认领与步骤接续契约

| 内部调用 | 原子性与接续契约 |
| --- | --- |
| `runtime.claim_ready_work(worker_ref, work_kind)` | 在短事务内认领一项到期工作，返回带领取代次的 WorkClaim；没有可领工作时返回空 |
| `runtime.renew_work_claim(claim)` | 只延长当前仍有效的领取；代次、所有者或状态不符即失败，不重新获得已丢失的执行权 |
| `runtime.record_work_outcome(claim, outcome)` | 在同一事务核验领取并保存完成或后续安排；保留累计尝试次数，拒绝旧领取的迟到确认 |
| `runtime.requeue_expired_work()` | 对过期领取重读状态，再按恢复策略重新排队或保存终态；不把运行失败写成外部请求失败 |
| `agent_steps.record_model_reply(run_ref, reply, checkpoint, claim)` | 模型回复、步骤、调用映射与 checkpoint 同事务保存，持久化完成后才开始依赖该回复的工具调用 |
| `agent_steps.record_step_completion(run_ref, step_ref, checkpoint, claim)` | 原子保存工具结果 checkpoint、步骤收尾及恢复位置；`completed_tool_result` 引用已经保存的结果，重复收尾不重调工具 |

这些是接口草图，具体类型和数据库布局仍待实现。SQLite 的认领采用条件更新或短写事务，并核对受影响行数，不能照搬 PostgreSQL 的 `SKIP LOCKED`。每个进程独立连接，旧领取不能写入运行状态、步骤或工具进度。后续定时任务由持久记录决定，进程内通知只减少等待。

### 3.3 工具执行与结果恢复契约

ToolRuntime 位于 core 的 `tool_runtime` 模块。本机通道采用监听 `127.0.0.1` 的内部 HTTP 与共享鉴权 token，agent 使用 Node.js 原生 `fetch`。该监听与对外入口分离，认证也分开；token 来自受限配置，不进入模型输入、业务日志或错误内容。这是三进程内部通道，不是独立通用远程服务框架。内部鉴权不等于交易批准。

`POST /v1/model/invoke` 只接收领取信息、Model Call 引用及 Core 实例标识。Core 在短事务内验证领取、渠道访问、Active Input、可见批次和 Run 对应的请求与绑定，从 Provider Registry 取当次凭据，交给 Messages Adapter。网络等待在提交后进行。选模与 Session 清除继承同步写入，既有 Run 恢复原目标和参数。

General 首发、恢复和同一输入的后续模型请求都通过 `POST /v1/general/access` 核对工作身份。core 从持久化状态选取当前输入，再验证来源、用户与目标。对仍在执行的工具批次，core 在授权后按原映射查回成功回执。agent 只接续未完成的调用，并在整批结束后单独提交结果 checkpoint。

`claim_generation` 标识 Run 领取代次，`core_instance` 标识作出授权决定的工具服务实例。core 重启时前者可以保持不变，后者每次重新生成。agent 收到决定后和 Core 派发前都同步检查[实例锁](../src/bootstrap/README.md#进程边界)。失效时重新申请授权。最后一次检查与调用原生 `fetch` 之间没有异步等待。已交给网络层的请求无法靠撤权收回，core 仍会核验随后的工具调用。见 [General 恢复验收](../tests/recovery/README.md#06-general-回放)。

Session 工具请求将模型参数与宿主上下文 `{scope, run_ref, claim_generation, tool_call_ref, model_call_ref, input_ref}` 分开。宿主先持久保存模型请求的 input checkpoint 关联、原回复及整批 ToolCallRef 映射，再发工具请求。core 从 model_call → checkpoint 读取 active input，对照 input_ref、步骤和 scope；同 Run 已纳入不足以证明当前资格，不相信 agent 自由填写的 host。core 查询 SQLite，反验活跃 Run、当前有效领取代次、所属 Session，以及调用身份与宿主持久步骤的关联；Principal 与 SessionScope 从可信持久记录解析，不信任模型自报。需要用户依据的自然语言确认、修改或澄清关闭命令，其 input_ref 由宿主强制注入，须属于当前 Session、是真实用户消息且是当前 Run 正在处理的合格输入。Watch 或任意历史消息不能充当新批准。读取工具可由 Watch 唤醒，不要求所有工具都有用户消息。

独立 recap、摘要、Memory 或消息整理不占 Session 对话 Run。它们经同一 ToolRuntime 的受限结果提交入口保存产物，宿主注入 `{work_ref, claim_generation, tool_call_ref}`。core 从既有持久整理 Job 核验任务类别、授权来源范围、当前领取代次、来源与目标版本，以及调用身份与持久步骤的关联。此入口固定映射到 tool_calls.tool_name=submit_background_result，BackgroundProduct 映射到 args_json；SQL 限制后台 owner 只能使用此名，Run owner 不能冒用。Job 固定 recap→recap、context_compaction→summary/memory/message_summary，授权 payload 不可更新；只接受该 Job 固定用途的整理结果，不接受任意工具名、提案、订单确认、Watch 或澄清关闭命令，不能凭后台任务身份冒充 Session Run。两类入口均遵守下述鉴权、提交时代次复验、结果原子保存及恢复契约。

工具定义固定输入输出 schema、权限、副作用性质、超时、重试规则、业务键构造和结果查询方法。core 在执行前校验入参 schema 与权限，复用既有结果前也先鉴权并反验调用上下文。新调用获业务许可后先提交调用意图，再执行白名单只读查询或受限业务写命令；参数拒绝或缺少用户决定不会占用可执行操作的键。同 ToolCallRef 或业务键的参数不符报冲突，恢复不改原 payload 或生成新 key。输出在成功落库与返回前校验 schema，不能在执行前验证尚不存在的输出。

入口校验不替代提交校验。任何模型驱动业务变更，都在 core 的 BEGIN IMMEDIATE 本地提交事务内重新核验当前领取代次、权限及业务版本，防止异步等待期间失效；网络查询不持有写事务。业务效果、幂等关联、输入处理依据及工具成功结果在同一事务保存，输出校验失败不能提交业务效果。agent 随后引用结果提交自己的 checkpoint，两个进程不承诺跨 HTTP 原子事务。

内部回包丢失、core 或 agent 重启后，按原 ToolCallRef 查询或重试同一请求，不换 ID、不重跑已保存的模型回复或已完成业务效果。新 claim 代次可沿原调用身份接续，core 仍核验其当前执行权；旧代次拒绝，不能改写已有成功结果。create_proposal 的成功结果始终保留，后续批准是独立业务事实。Proposal 待决或阻塞性澄清记录及必要消息保存后，本轮可正常结束；未决工具执行不能因此视作完成。

ToolRuntime 支持带凭据的私有账户实时读取：core 调用查询 adapter 获取 Backpack 余额、持仓及 Hyperliquid 账户事实。模型只得到 AccountRef 和带来源、时间的结果，不得到密钥。reconciler 独立取得核对所需凭据、读取授权和查询 adapter，不经过 ToolRuntime，core 停机也可查回。

`trading.submit_approved_item` 严禁注册到 ToolRuntime，只由 core 确定性执行 worker 处理持久 ItemRef 待办。需要恢复发送时仍检查当前批准、项有效性、绑定及必要事实。`reconcile_submission` 只有读取与事实回填能力，不升级为发送入口。ToolRuntime 不提供任意 SQL、HTTP 或 shell 工具。

### 3.4 本地事务契约

下表均为会写入的短本地事务，统一使用 `BEGIN IMMEDIATE`，遵守 §2.5 的 BUSY、回滚重读及有界整笔重试规则，不跨网络或模型调用。

| 本地事务 | 必须一起保存的内容 |
| --- | --- |
| 接收输入 | 来源身份去重、输入内容或可靠引用、conversation scope、scope 内持久 seq 与 Inbox 待办；创建或合并该 scope 调度待办，来源确认在提交之后 |
| 认领 scope 工作 | 核验当前 Run 与领取代次，原子创建或恢复 Run、关联 scope 与执行 Job，保证每 scope 至多一个非终态 Run；不提前逐条指派输入 |
| 纳入模型输入 | 核验领取代次与 Run 状态，按 seq 保存本批输入归属、纳入关联、含 visible/active 的 checkpoint 和 model_calls.input_checkpoint_id；提交之后才调用模型，后续工具固定引用此模型调用 |
| 完成输入处理或关闭阻塞性澄清 | core 核验当前代次、权限、业务版本及必要业务效果，原子保存处理依据、语义进度、关闭事实或普通回复的 Outbox 与工具成功结果；跨 Run 保留原输入关联，不改旧 Run 或旧 checkpoint |
| 引用工具结果推进步骤 | agent 核验领取代次，引用 core 已提交结果更新当前步骤与 checkpoint；回包丢失先按原 ToolCallRef 查回，不与 core 业务事务合并 |
| Run 正常收尾 | 核验领取、当前工作、必要业务效果、回复或提案及 Outbox 和 Inbox 中当前可处理的新输入；无剩余可处理工作时，将最终进度、`succeeded` 与仍指向原 Run 的 Session 关联释放一起提交。持久待决及 needs_clarification 不独占 Run |
| 发布或替换提案 | 当前 view CAS、不可变非空展示、保留原 ID 的成员、remove/replace 映射、旧未发送项失效及展示待发消息；全部删除走明确用户 reject，不封存空展示 |
| 本地写工具 | core 在提交事务内重验当前代次、权限与业务版本，原子保存稳定调用身份、业务效果、输入处理依据、成功结果和必要后续事件；覆盖提案、Watch 意图、Memory 与 Outbox 入队 |
| 绑定生效 | 账户与 Session 空闲检查、绑定关系、历史及新代次 |
| 解绑受理或完成 | 各阶段的原输入引用、禁止新提交或解除占用的结果及历史；完成阶段必须已确认本地旧发送停止 |
| 确认具体订单 | 接受时保存确认来源与范围、批准、项进度及引用 ItemRef 的执行待办；屏障拒绝时保存请求身份、原展示、所选项、拒绝原因和回执，不产生批准或待决按钮队列 |
| 保存模型回复 | 模型回复与调用元数据、步骤、工具调用身份映射及 checkpoint |
| 保存工具或提交结果 | 调用记录或 attempt 的结果、原始来源、结果事件及必要后续工作；工具步骤尚未收尾时也能独立读回 |
| 回填未决结果 | 当前未决记录及其版本的核验、查到的事实、结果变化、后续通知或待办 |
| 记录人工复核 | 未决对象、证据与原因、复核事件及可交付通知；事件身份去重，重复请求限频 |
| timer 到期 | 原 Watch 仍有效的核查、触发序号、到期进度及唯一触发事件 |
| 归并交易事实 | 原观察或回执、Order 与 Fill 变化、相关待处理事件和必要固定通知 |
| 结束轮次 | 已核实的结束依据、Episode 状态及唯一 recap 待办 |
| 证据与更正 | Context、typed links、core 推导的受影响 Session Inbox/必要 Outbox 和工具成功结果；替代做 revision/无后继 CAS |
| 用户界定新轮次 | 核验真实参与与旧轮已结束，原子保存 core 分配的 Episode、用户依据、事实归属和工具成功结果；冲突全部回滚 |
| 健康设置 | 真实 General 用户输入、期望 revision CAS、新选择、待交付操作及输入回执；环境变量只初始化 |
| 取得渠道回执 | Outbox 投递进度及自身回执；健康操作另按当前设置 revision CAS 采用受管消息，迟到结果不改变期望选择；不包含或重做任何订单操作 |

待执行事件只引用 ItemRef、触发来源和技术处理进度。它不复制目标、账户、批准或交易意图形成另一份 ExecutionOperation。

事件认领本身可恢复。处理期间已经提交的业务效果要用业务身份去重，不能只看事件是不是完成。来源消息、提案项、提交尝试、真实成交、timer occurrence 与出站消息各有自己的身份：同一输入只接收一次，同一项不因多次确认多做交易，新的相同参数操作仍可独立执行。

## 4. 数据流与运行行为

### 4.1 一条完整的调用主线

以已有系统出现相关行情、用户最终确认一次调整为例：

1. `watch` 从已注册来源取得新事实。确定性条件由已有指标工具计算；需要定性判断时保存候选事实，交回原 Session 分析。没有注册能力时保留缺口，不称为正在持续监测。
2. 输入保存为持久事件，包含来源身份、Watch 版本和目标 Session。来源接收成功后才确认收妥。scheduler 与进程内通知只唤醒消费者，消费者总是从数据库重新读取待办。
3. core 创建或合并 Session 待办，agent 模型 Worker 按 §4.2 认领并创建或恢复 Run，在模型边界直接选取 Inbox 有效有限批次，原子保存归属、纳入关联与 checkpoint。Worker 在模型请求前组织有效系统版本、当轮安排、近期对话、相关证据、批准及执行进度。当前账户事实按需要经 ToolRuntime 请求 core 的查询 adapter，不能从 Memory 补成现状。
4. `agent` 讨论并发出 tool_use，经内部 HTTP 请求 core ToolRuntime 形成不可变 ProposalItem 和展示。展示明确具体账户、方向、数量或比例基准、类型、保护安排及影响。core 原子保存展示、待发送消息、处理依据与工具结果，agent 引用结果推进 checkpoint；`delivery` 发到 Telegram。
5. 提案创建结果、展示及 Outbox 持久保存，原请求可标记语义完成。当前可处理输入已处理后，Run 正常 succeeded 并释放 Session 运行位置；Proposal 待确认独立保留，Watch 分析和无关提问可继续。
6. 用户点击确认或回复原展示，作为新输入接收。入口核验身份，文字交给 agent 解析；有活跃 Run 时边界纳入，无活跃 Run 时新建工作，不重开旧 Run。确认通过 §4.3.1 与 §3.1 后，一致保存批准及 ItemRef 执行待办，通知仅唤醒 core。按钮遇到前序未完成文本则拒绝并提示处理后重新点击，同一回调重投返回原拒绝。未选项目不获批。
7. core 执行 worker 读取该项、当前绑定、原批准和必要交易所事实，计算实际请求。正常步长换算沿用原批准，实质变化形成新展示。
8. core 先保存实际请求、计算依据、客户端请求标识与 attempt，按 §4.3.2 在授予发送资格前登记受解绑控制的执行句柄，再在短事务中复核最新适用性并记为 `running`。提交后仍响应取消，只有未取消且资格有效才调用交易所 adapter。返回接受、拒绝、成交或不确定结果分别记录。结果不明时 core 执行 worker 优先查询；独立 reconciler 接续延后核对，不能因未保存回执而重发。
9. REST、WS 与对账结果通过同一入口归并订单及成交，并原子保存必要后续消息。固定结果可以直接通知；需要解释的新事实再唤醒 Session。父单、保护、成交和剩余挂单分别呈现，原生保护触发不再次索要批准。
10. 根据实际持仓、订单、成交及必要历史观测确定轮次状态。已核实全平时结束本轮，留下 recap 待办；余单独立跟进。下一轮不等待 recap 完成。

首次建系统时，Session 创建后即询问账户并通过结构化确认绑定；该流程复用相同的展示和确认基础设施。确认系统、绑定账户、设置复议 timer、批准订单仍是不同业务命令，各自适用规则不相互替代。

### 4.2 Run 生命周期与输入接续协议

Run 是一份有限模型工作，可包含多次模型与工具调用。必要业务效果、回复或提案及 Outbox 保存完成，且当前可处理输入已处理后，Run 正常进入 succeeded。Proposal 待确认、暂缓和澄清事项持久保存在业务或输入记录中，跨 Run 存在，不占运行位置，不阻塞 Watch 分析或无关日常提问。用户决定是新输入，不覆盖 create_proposal 的原成功结果。

对象与状态定义见 [§2.2](#22-运行对象状态与输入进度)。未完成的故障 Run 按 §4.5 沿原 Run 和 checkpoint 精细恢复，不整段重跑。已终态 Run 不重新打开。

#### 4.2.1 持久接收与 Session 工作认领

core 入口认证、定位 Session、按来源身份去重，并持久保存 seq 与 Inbox。调度创建或合并 Session 待办，持久扫描负责兜底。入口的 Session 路由继续存在，但 core 不提前把每条输入分配给某个 queued 或 running Run，也不设独立 Router 分派阶段。

agent 模型 Worker 认领 Session 当前执行权时，在同一短写事务中核验领取代次和当前 Run，原子保存创建或恢复 Run、Session 关联及执行 Job。数据库约束和事务保证每个 Session 至多一个 queued 或 running Run。已有活跃 Run 时沿用当前工作；没有时为可处理的新输入创建 Run。没有活跃 Worker 不等于没有非终态 Run，进程故障不能借此创建替代 Run。

确认或澄清回复也作为新输入接收。已有活跃 Run 时在后续模型边界纳入，没有时启动新工作，不恢复已终态的提案创建 Run。结构化确认仍须满足 §3.1 和 §4.3.1；接受时批准与 ItemRef 执行待办同事务保存。重复请求返回原结果。Watch 保留自身来源，不能包装成用户回复或批准。可确定性完成的工作不为统一形式额外请求模型。

#### 4.2.2 在模型请求前纳入新输入

agent 模型 Worker 先接续原 checkpoint，复用已完成工具结果，处理尚未完成的调用。原步骤所需结果和 checkpoint 保存完成后，才准备下一次模型请求。

Worker 在模型边界直接从 Session Inbox 按稳定顺序选择有效、当前可处理的有限输入批次。在同一 BEGIN IMMEDIATE 短事务中校验领取代次、Session 执行权和 Run 状态，保存每条输入的 Run 归属、纳入关联与新 checkpoint，提交后才调用模型。归属与纳入可合并为一次提交，不需要预分派状态机。Watch 适用范围和版本在消费时重新核验。晚到事件留给后续边界，已经发出的请求与已保存回复不被改写。

每个请求的 checkpoints.state_json 使用 `{version:1,kind:'run_input',visible_input_refs:[按seq排列],active_input_ref:ref|null}`。先保存 checkpoint、更新 Inbox 纳入关联，再保存指向它的 model_calls.input_checkpoint_id，均在发模型请求前提交。模型可见每条身份和宿主的只读 active 标记，共同阅读批次不意味着可用参数任意选择 input_ref。宿主先处理前序用户文本；Watch pending 不产生前序文本屏障。当前 active 完成或持久 needs_clarification 后，只有原回复整批工具及结果 checkpoint 保存完毕，才能在下一模型边界推进；澄清屏障仍保留。General 复用此原则，使用独立品牌和 scope。

工具的 model_call_id/input_id 固定到产生它的模型请求；即使该回复的首个工具完成输入，后续工具仍保持原绑定。恢复未答工具查原调用与结果，不整段重跑或改绑新批次。无 active 时不能以历史消息制造当前批准。同批“批准、随后取消”必须共同可见，按 seq 保存处理但不能机械批准已撤回意图；core 提交前还须检查新到/未读用户文本，拒绝过期批准，待下一模型边界读新反馈。有界批次读不完时保留待办，未读文本不允许旧意图新获批准。SQL 检查已纳入集合、顺序及绑定，完整工具批次、实际上下文注入和语义复验仍由待实现 runtime 负责。

已接收、已纳入 checkpoint、已完成语义处理是不同事实，见 [§2.2](#22-运行对象状态与输入进度)。收到、取走或纳入不解除前序文本屏障，模型故障也不解除。语义处理通过 ToolRuntime 由 core 原子保存必要业务效果、处理完成标记、处理依据与工具结果；agent 查回结果后在自己的事务中更新 checkpoint。普通回复及普通澄清的 Outbox 与处理事实也走 core 受限路径，agent 不能直接写核心表。不把外部调用包在数据库事务内。完成还可引用已成功生效的非提案结果，或记录有理由的 no_reply；General 同样允许静默。模型失败、超时或单纯读取不能写业务完成，也不能覆盖 needs_clarification。

原请求已落实为待确认提案时，其语义处理可以完成，不必等用户批准。needs_clarification 仅用于模型已判断含糊文本可能影响、修改或取消已有待确认提案或待执行操作意图的阻塞性澄清。模型分类为普通含糊提问时，core 保存澄清回复、Outbox 与处理事实后将原输入标为已处理，不阻塞后续确认。未解析或尚未判断的前序用户文本仍未完成，模型超时或故障不能将其自动归为无关。确定性代码只验证来源、范围与持久结果，语义分类由模型承担，不新增语义 DSL。

阻塞性澄清的问题、Outbox 与关联依据保存后，本轮 Run 可以成功，但原输入保持未完成。`context.build_session_context` 必须提供本 Session 所有尚未关闭的阻塞性澄清及原输入、相关操作、问题引用，不能因摘要或预算省略，也不重开历史 Run。

用户后续明确澄清、改口或放弃时，模型通过 ToolRuntime 调用 `context.record_clarification_resolution`。core 核验 Session、原事项、当前领取代次以及宿主注入的合格新用户 input_ref，记录新输入和解决依据。明确修改或取消所需的业务效果必须先经既有命令提交，core 才能关闭澄清，不能仅删屏障而让旧项执行。这里使用窄 Proposal 修改/取消证明，与普通完成的 InputCompletionEffect 分离，保存 Memory 不能解除取消订单屏障。关闭事实、原输入语义进度及工具成功结果在 core 同一事务保存；agent 随后引用结果更新当前 checkpoint，不修改旧 Run 或旧 checkpoint。

关闭按原澄清身份幂等，重复请求返回已保存的关闭事实，不改写解决依据。Watch、定时触发、仅有失败、换 Run 或单纯无关聊天不能自动关闭。关闭不授予订单批准，也不等于拒绝或撤销 Proposal。不能把失败输入自动换 Run 全部重放，也不能让已保存的阻塞性澄清永久阻止当前 Run 收尾。

只有缺少用户决定或信息、且相关业务待决或澄清记录已保存时，才可将这部分工作留到后续输入；未决工具执行不能因此视作完成。追加市场信息不授予执行权，也不迁移既有批准。已批准交易仍按提交前检查推进，不增加“全部积压 Watch 已经由模型分析”的执行门槛。

#### 4.2.3 输入接收与 Run 收尾

正常收尾在 BEGIN IMMEDIATE 短事务中核验领取代次、Run 状态、当前工作、必要业务效果、回复或提案及 Outbox，并检查 Inbox 中当前可处理的新输入。有这类输入时继续原 Run；没有时，一致保存最终进度、succeeded 和仍指向原 Run 的 Session 关联释放。不增加“准备结束”状态。已保存的业务待决或 needs_clarification 不作为永久阻止收尾的待办。

当前可处理的新输入先入库，收尾事务就能看到并继续当前 Run；终态先提交，后到输入就可调度下一 Run。不能在事务外查到 running 后再向终态 Run 追加输入。输入归属只在模型边界的受校验事务中保存。

新事件、恢复及收尾均可唤醒执行，持久待办扫描负责兜底。唤醒可丢，持久待办不可丢。失败或取消不能把未处理输入标为完成，也不能解除确认屏障。保留原输入归属、处理进度及未决结果，按明确的恢复或人工处理路径处置。订单核对、已批准执行和固定通知有独立进度。

### 4.3 并发与写入顺序

#### 4.3.1 Session 对话写入顺序

同一 TradingSession 至多一个非终态 Run，仅包含 `queued` 与 `running`，不同 Session 可并行。Proposal 待决与澄清不占用 Session 运行位置。认领事务同时核验 Session 当前 Run 与领取代次，不能只锁住某条 Job。可恢复的未完成 Run 沿原身份接续，旧代次不能提交对话或提案。当前 Run 可按 §4.2 追加输入，由 agent 模型 Worker 在模型边界纳入上下文；连续输入可合并供模型阅读，但每条原消息及确认、拒绝、修改和订单结果保留身份与顺序。

同一 Session 的已到达用户输入与确认回调使用服务端持久接收序号。存在任意 `seq < confirm_seq` 且尚未完成语义处理的文本事件时，按钮确认明确拒绝，并提示用户处理前序文本后重新点击。该规则保持 Session 级前序 seq 范围，不另设按币种或逐项屏障。尚未解析时不猜测文本是否只是闲聊。模型故障、超时和重试耗尽都不能跳过这些文本；技术任务的 `failed` 或取消状态不代表语义已处理。

停止生成让该输入退出模型队列并保留其接收序号和归属，下一条普通输入可以继续。停止回执在原发送者显式处置前仍作为未处理文本挡住后续确认。原发送者可放弃未保存效果的文本，或核对后结束讨论并保留已保存效果。处置记录保留原停止事实。单条输入的失败已持久化时，迟到的停止请求返回 `inactive`，原失败及后续输入的 Run 归属均保留。

语义处理完成包含相关业务变更已成功保存。拒绝时保存请求身份、原展示、所选项、拒绝原因及回执供去重。同一回调重投始终返回原拒绝，即使屏障已解除也不自动转为批准；新主动点击是新输入，重新检查原展示及适用性。不保存等待自动放行的按钮队列，被拒的是本次确认请求，不是用户拒绝 Proposal。拒绝记录不阻止后续澄清，明确关联的澄清可跨 Run 解决原事件。模型已分类为普通澄清的文本在回复、Outbox 与处理事实保存后即完成，不挡确认；阻塞性 needs_clarification 仅在 §4.2.2 的显式关闭提交后解除。前序文本被判定无关并处理完成后，新的确认请求可继续；屏障不自动暂停此前已批准操作或其他 Session 的订单。明确修改生效后，受影响的未进入发送段项目失效；在途请求继续核对。

只有明确关联展示且所有前序文本都已完成语义处理的结构化确认，才可在模型不可用时由确定性处理器处理。自然语言确认保留模型解析，并按输入顺序和 §3.1 接受契约检查；不能把该按钮拒绝策略扩展为拒绝所有自然语言输入。订单与成交核对独立于对话写入。Run 保存所读对象版本，写提案、修改或回复前检查相关事实是否变化；过期结果不覆盖期间的新反馈，原模型回复和已完成工具结果继续保留。

#### 4.3.2 账户占用、显式解绑与提交

账户绑定按真实 Account 判断，API key 不代替账户身份。绑定请求在短事务中检查账户与 Session 的双向排他，并原子保存绑定。已占用的账户直接拒绝新绑定，向用户显示当前归属；并发请求不能各自先读空闲、再分别写入。允许非空账户绑定，但新绑定不追认旧订单或继承旧批准。

用户必须先显式解绑，再发起新的绑定。首版不提供自动抢占、自动换绑或跨账户原子切换，不以多进程为由默认引入账户 OS 文件锁或新的集中提交服务。解绑后若新绑定失败，保留真实的解绑状态，由用户决定下一次操作。

core 按 Account 与绑定代次管理 AbortController 和本地执行句柄，覆盖准备发送、在途调用、重试直到退出的完整生命周期。执行句柄登记必须在取得发送资格或进入发送段之前，受与解绑关闭入口相同的协调机制保护，不能留下已获资格但尚未登记的窗口。core 的 `trading` 在 BEGIN IMMEDIATE 短事务中核验项、批准、绑定代次及必要事实的适用性，并把 attempt 记为 `running`，以此授予进入发送段的资格。提交后仍须响应已发生的取消，不能从未受控窗口发出请求。修改、拒绝、暂缓和解绑也经该业务入口提交；它们与发送段入场按本地事务顺序生效。已经失效的项或旧绑定不能新进入发送段。事务不跨网络等待，新的执行者也不能把既有 `running` 当成未执行而重发。

显式解绑先关闭旧绑定的新提交入口并持久保存，使旧代次排队任务失效，再取消并等待所有旧执行生命周期收尾，不能只遍历已经建立的 HTTP 连接。重试停止且本地执行退出后才解除占用；此前保留“解绑处理中”。AbortController 不证明外部请求已撤回，也不证明 SDK 必然停止，adapter 仍须有总期限与可验证的取消收尾规则。

systemd 与运行管理保证同一时刻只有一个 core 发送者，旧 core 实际退出后才启动接管者。core 被强杀后，接管者从持久解绑状态与 attempt 恢复；只有确认没有活跃旧进程，才能继续解除占用。不能仅凭租约过期或心跳消失认定旧执行者已退出，也不引入账户 OS 锁服务。

本地调用已退出、交易所结果仍未知时，保存原 attempt，解绑可以完成。不等待旧订单成交、保护触发或整轮终态。已发请求、迟到回执和未决核对继续引用原账户、原项及原批准；必要读取授权失效时如实报告，不能改用新绑定冒充原授权。用户显式参与解绑与绑定，不表示确认了撤单或迁仓。

同一项仍由任务认领、调用身份和业务幂等键防止重复推进。不同账户可以并行；同账户各项按其依赖与必要交易所事实核验，不等待全部旧单终态。每项读取实际资金、保证金、可减数量与真实冻结，不从 attempt 汇总本地预占。

Hyperliquid 共享签名者的 nonce 由 adapter 在共享存储中原子分配，不能由各进程独立计数。交易所允许符合窗口与去重规则的乱序抵达，不以“nonce 必须严格按序到达”为请求串行化理由。具体规则见[官方 nonce 文档](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets.md)。多订单提案按明确依赖和用户安排执行；没有组合依赖时逐项报告，不假定整批原子成功。

#### 4.3.3 后台整理独立保存结果

recap 对固定 Episode 和来源版本计算；需要模型生成时，由 agent 认领独立持久整理 Job，按 WorkRef 保存模型步骤和恢复进度，不创建或占用 Session 对话 Run。core 经 §3.3 的后台整理结果入口核验该 Job 的领取代次、授权范围及来源版本，保存独立回顾与可投递结果，不直接覆写实时 Session 上下文。它不占用实时对话写入者，因此不阻挡下一轮。

需要更新共享 Memory 或摘要时，写回检查原读取范围、来源游标和目标 revision。期间出现新反馈就重新读或追加修订。独立回顾不必共用一个可变总结对象，只有确实共享的条目才需要版本检查。

### 4.4 外部请求与未决结果

准备请求时保存 ItemRef、实际 payload、计算依据、原账户、业务键和交易所客户端标识。`cloid` 与 `clientId` 在发送前由客户端生成并持久化，不依赖回执中的 `oid` 或 `orderId`。adapter 按交易所的类型和作用域编码标识，保留内部键与外部标识的关联。

| 调用状态 | 能证明什么 | 恢复动作 |
| --- | --- | --- |
| `prepared` | 请求已保存，控制流程尚未授予网络发送资格 | 经现行批准、绑定和事实复核后进入发送段 |
| `running` | 已提交允许进入发送段的记录，可能已发出，也可能尚未抵达交易所 | 活跃执行者继续处理；执行者退出或丢失后先查原结果，不能按未发送处理 |
| `response_lost` | 请求结果未知，可能已生效，也可能未生效 | 使用原账户与客户端标识查询，禁止普通错误处理直接重发 |
| `succeeded` | 本次调用的预期外部动作已有确定证据 | 复用结果，不再次调用 handler；下单接受不等于订单全部成交 |
| `failed` | 有明确的调用失败证据 | 保存原因；不能仅因查询失败、Run 失败或找不到当前挂单写入此状态 |

`running` 是调用状态，与任务领取或 Run 的同名状态分开。发送段对应旧稿的 `dispatching` 概念，本稿统一以调用的 `running` 表达。异步客户端内部的隐式重试也受副作用规则约束，不能在外层不知情时重发不确定请求。

查询结果保留以下四种语义。`succeeded` 表示找到了原动作成功的证据及结果，回填调用并归并订单事实；`failed` 表示原请求有明确失败证据，例如交易所拒绝；`not_applied` 需要可靠证据确认从未执行；`unknown` 表示证据不足。查询超时、当前订单列表为空或历史接口暂未可见都不能冒充 `not_applied`。已接受后又撤销或过期的订单仍证明原请求发生过，其当前订单状态不能被解释成原下单从未执行。

core 执行 worker 可优先执行只读核对。独立 reconciler 定期领取到期的未决核对工作，扫描长期未决且不再由有效执行者推进的 `running` 或 `response_lost` 记录，通过同一个 `trading.reconcile_submission` 查询与回填。查一个对象失败不阻塞其他对象。核对工作有独立进度，不随原 Run 结束或工作重试耗尽而丢失。

查询在数据库事务外完成。回填在短事务内重读调用身份、版本和当前结果，按原订单与成交身份归并，已由其他观察确认的结果不能被迟到的未知覆盖。reconciler 不取得交易发送权，也不因查到 `not_applied` 自动下单。若允许重新发送，执行者还必须证明所用交易所契约允许安全重发，并重查业务适用性，沿原请求身份记录恢复发送，不临时生成另一个订单 key。下游去重未证实或原请求仍可能晚到时，保留未知并继续核对或交人工处理。

无法查明时记录 `tool.manual_review`，附原请求引用、已尝试的查询和缺失事实。这个事件不把调用标成失败，不自动结束 Run，也不表示用户已接手。相同未决项的复核事件限频，出站提醒按同一事项合并；有新事实再更新。人工给出证据后仍由相同的结果归并入口保存，不能只删除待办来表示问题解决。查询与回填不需要新的交易批准，重新下单或撤改单则沿原有批准规则。

两家交易所的文档能力与待验证边界如下，本轮只核实文档，没有调用真实交易接口：

| 交易所与依据 | 已知能力 | 不能据此推导的保证 |
| --- | --- | --- |
| Hyperliquid [下单](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint.md)与[状态查询](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint.md) | 请求可带客户端 `cloid`，`orderStatus` 可按该标识查；历史订单和成交另有查询接口 | `unknownOid` 不证明从未执行；文档尚未明确同 `cloid` 在挂单、成交、撤销、拒绝后的完整去重语义及保留期 |
| Backpack [单订单查询](https://docs.backpack.exchange/#tag/Order/operation/get_order)与[历史订单](https://docs.backpack.exchange/#tag/History/operation/get_order_history) | 单订单接口可按 `clientId` 查仍在订单簿上的订单；历史记录含 `clientId`，可分页查找关联 | 当前订单 404 不证明未执行；历史查询不能直接按 `clientId` 筛选，其可见性、保留范围与跨终态去重仍待验证 |

Nonce 或签名时间窗约束请求有效性，不自动等于业务幂等。接入测试要覆盖原订单挂单、成交、撤销、拒绝，以及查询结果延迟和晚到请求；不能只测一次重复挂单后宣称完整保证。两家均保留首版范围，未验证能力如实呈现。

订单归并使用交易所、网络、真实账户及订单或成交的原始身份。累计成交快照不与逐笔明细直接相加。先到的 Fill 可以保留待补关联，不虚构批准。重连后按实际查询窗口及游标补查；历史范围不足时保留真实缺口。

- 待验证：reconciler 的扫描与退避策略、有效执行者和未决请求的交接、人工复核接续及通知合并。参数由故障与使用验证决定，不照搬参考项目的默认秒数。

### 4.5 Run、checkpoint 与精细接续

精细接续是首版要求。恢复不能把原输入重新交给模型从头查询、推理和创建业务对象。已经保存的观察、模型回复及工具结果保持原样；下一轮推理可以取得新事实，写业务状态前仍检查当前批准、绑定与版本，不把历史 checkpoint 当成永久执行许可。

一个包含工具调用的循环有两个结果 checkpoint 写入边界：先 load context、model_call，再保存原模型回复；随后经 core ToolRuntime 执行或恢复该回复中的工具，agent 在 append_tool_result 后保存工具结果 checkpoint，才进入下一轮。工具调用自己的结果记录可以先于第二次 checkpoint 提交。每次模型请求前，按 §4.2 保存新增输入与 checkpoint 的关联；已发出请求的输入保持固定，后续消息在后续请求中使用。

会话信息与 checkpoint 字段见 [§2.4](#24-会话信息与-checkpoint-字段)。

中断后领取原工作，接续原 Run，恢复行为如下：

| 最后成功提交的位置 | 恢复动作 |
| --- | --- |
| `model_result`，原回复包含工具调用 | 逐一查原调用记录。成功的回灌原结果，明确失败的回灌原错误；只有在执行前必先落库的契约下能证明尚未开始的调用，才按原身份和参数开始。`running` 或 `response_lost` 不直接重跑，先依工具契约查回结果 |
| 部分工具已有结果，第二次 checkpoint 尚未提交 | 已完成结果不再调用 handler；恢复剩余调用，再补齐 append 与步骤收尾。不能因一个工具未完成就重做整组 |
| `tool_result`，本轮所有工具结果已保存 | 用原模型回复和工具结果进入后续处理；下一次模型请求前可纳入新增输入，不回到整个原输入的起点 |
| 原回复已是 final answer，Run 尚未终态 | 核验本轮工作与待输入。没有需要继续处理的输入时直接收尾；存在合格新输入时在原回复之后继续，不重做或覆盖原回复 |
| 已保存提案或澄清及必要 Outbox，Run 尚未终态 | 核验当前可处理输入和剩余工具执行；本轮完成则 succeeded。待决或澄清跨 Run 保留，后续新输入关联原事项，不重复创建原提案或覆盖原工具结果 |
| 明确错误分支或 Run 已终态 | 按相应错误或终态分支处理，不无条件再次调用模型；新输入不重新打开终态 Run |

本地写工具经 ToolRuntime 按稳定 ToolCallRef 查回业务效果，复用结果前仍鉴权。core 原子提交业务写入、输入处理依据、幂等关联和成功结果，agent 随后引用结果更新 checkpoint，见 §3.4。内部回包丢失或任一角色重启沿原身份查询或重试；新领取代次可接续，旧代次不能写回。需要核对下游的调用通过其恢复接口查回；交易请求仍使用 attempt 与独立 reconciler，不把交易结果复制到通用日志。结果查不回就保留当前未完成步骤，记录原因或进入明确的错误处理，不能让模型从头重建提案、Watch 或消息。

恢复之前已经成功提交的内容不重算。模型返回到首次保存回复之前、工具返回到结果保存之前仍有未持久化窗口；无法找回时只处理当前步骤的缺口，不能重跑整个原输入，也不能声称从未持久化的数据可以恢复。若需重试尚未保存结果的当前步骤，必须使用其明确恢复策略，不能覆盖既有 checkpoint。checkpoint 保存可恢复数据，不保存模型内部推理状态或进程堆栈。

正常完成的 Run 不因后续事件被重新打开。新输入在当前 Run 为 `queued` 或 `running` 时可在模型边界纳入，没有非终态 Run 时才创建新 Run。订单提案待决不妨碍本轮完成；用户回复是新输入，关联原 Proposal 或澄清事项，必要时在新 Run 经 ToolRuntime 显式关闭原阻塞性澄清并保存处理依据，不改写旧 checkpoint。提案创建工具的原成功结果保持不变。通用恢复令牌与 Run 状态都不能替代订单批准。Run、Session、交易轮次、Job 和交易 attempt 的终态分别判断。

参考实现的 `ToolReconciliationRequired` 表示退出本次 worker 执行，不立即把 Run 标为失败。hrafn 保留这项恢复语义：持久任务可在领取失效后重新调度，未决请求有独立核对进度，不依赖重新请求模型。工作重试耗尽不将交易结果写成失败，也不解除 §4.3.1 的未处理文本屏障。reconciler 回填事实不把已结束 Run 改写成成功。

- 待验证：Node.js 异步请求期限、取消收尾与停止重试；显式解绑的完成条件、跨进程认领与迟到写回、实例及角色重启、两个 checkpoint 边界和版本升级，以及本地记录与外部请求交界的故障行为。

### 4.6 Watch、交付与存储恢复

同一实例的进程共享本机数据目录与实例身份，运行管理防止另一套未经协调的实例接管同一目录。角色进程可单独重启，从持久输入、任务领取、技术 timer、未决 attempt、有效 Watch 和 Outbox 恢复。systemd 与运行管理在启动接管 core 前确认旧 core 已实际退出，保证唯一发送者，不以失去心跳或租约过期代替退出证据。强杀恢复读取持久解绑与 attempt；确认没有活跃旧进程后才继续解除占用，未知外部结果仍独立核对。数据库领取代次保护本地写入，账户绑定、发送段入场与显式解绑按 §4.3.2 生效。

普通 observation 的 cancel_watch/replace_watch 要求当前 scope、持久 active InputRef 和 expected_revision，无逐项批准。替换事务保存旧 Watch superseded、新稳定 WatchRef/pending 注册待办及工具回执，旧 intent 不修改；取消保存 cancelled 与 revision，冲突整笔回滚。core 内部 invalidate_watch_if_inapplicable 处理范围退出/版本过期和旧触发消费，不请求 LLM、不伪造用户输入。讨论 timer 使用独立 cancel_discussion_timer 和当前真实用户依据；改变时刻必须重新提案并批准，不能通过普通替换或已有 ref 注册绕过。

停止或替换 Watch 时增加 revision；到期扫描、注册恢复和事件消费都核对有效版本。到期触发保存成功但唤醒通知丢失，仍可由待办扫描找到。停机后同一复议事项只恢复一次；普通周期观察合并为一次当前检查，并说明缺失时段，不声称停机期间一直监测。订单历史补查有自己的进度，不靠反复触发 Watch 补齐成交。

未完成的模型故障 Run 按 §4.5 沿原 checkpoint 接续；已终态 Run 不重开，后续讨论由新输入启动。Proposal 待决与已保存的澄清不阻塞 Watch 分析或无关提问。普通澄清处理完成后不留屏障；阻塞性 needs_clarification 的原输入屏障保留至显式关闭，未解析文本不因故障而完成。定性分析暂不可用不报告成条件未发生。订单查询和固定通知不经过模型循环，reconciler 独立取得读取授权和查询 adapter，其恢复不要求模型成功返回或 core 在线。

确定性订单核对、固定通知和已注册确定性观察分别运行，单个任务失败不取消全部后台任务。健康视图显示各部分的实际可用性、积压与最后成功时间。若必要记录无法持久保存，依赖它的提交不能先发送再补账。

Outbox 的业务消息身份稳定，能明确未发送的失败可重试；发送结果不明时保留不确定状态及已有渠道标识。Telegram 是否支持所需查询和去重须验证，不承诺绝对不重发或已读。后端查询始终能看到持久结果，入口重连不再次发起交易。

### 4.7 Context、观察与消息组织

每次模型调用按当前模型容量控制预算。必需身份、有效规则、当前请求、工具定义和未完成工具对先保留；`context.build_session_context` 还必须提供本 Session 未关闭的阻塞性 needs_clarification 清单及原输入、相关操作、问题引用，这些内容不能被摘要或预算丢弃；超出预算时有界检索或压缩较早对话。初始化输入带简短 Memory 导航，详细笔记及原记录按需读取。摘要注明来源范围与生成时间，明确区分当时已知和后来补充的材料。

系统版本及适用关系从业务记录读取。当前订单、账户和持仓从同步事实与交易所查询读取。agent 可纯读本地上下文；模型请求的私有账户实时查询经 ToolRuntime 交给 core 的带凭据 adapter，结果注明来源与时间。Memory 保存偏好、纠正、讨论背景和证据入口，不维护可执行批准、实时持仓或余额副本。对证据的更正沿已保存引用定位依赖它的 Session，并产生相关事件，不广播全部系统。

Watch 保存“需要跟进什么”，adapter 保存“现在是否真正订阅或可查询”。行情先按有效观察范围过滤；已有工具能计算的触发条件由代码完成，再将相关证据交给模型判断。定性观察可按明确观察安排周期唤醒，来源不足时说明能力限制。首版只实现首套系统实际需要的指标，不创造全策略 DSL，也不要求每条市场变化调用模型。

super/personal 先实现为通知的汇总入口和读取视图。需要语义合并时可以运行独立的消息整理任务，产出新通知并保留来源；关键执行结果、保护状态和必要人工界定使用确定性路径，不等待整理模型。合并不改变原确认卡指向，也不删除尚未交付的必要结果。可选周期审阅沿 Watch 和 timer 机制接入，不新增常驻推理循环。

首版偏好笔记、长对话摘要和轮次 recap 足够形成记忆雏形。更复杂的 Dreaming、Wiki、向量检索及跨轮自动改进评测以后按使用需要扩展。recap 可以没有系统修改候选；有候选时仍基于已结束轮次提出独立提案。

- 待验证：真实使用中的提醒频率、recap 合并和定性 Watch 周期。先观察使用效果，再决定是否增加 Memory 整理或消息评测机制。

### 4.8 代表路径与故障结果

下表各项均为待验证的路径和结果，尚未执行运行测试。

| 业务路径 | 设计中负责的边界 | 待验证：实际观察结果 |
| --- | --- | --- |
| W01 多币操作及重复确认 | 不可变 ItemRef、所选确认范围、项进度及交易所 attempt | 重复输入返回既有进度；新意图不因相同参数被误吞；保护结果分别可查 |
| W02 相关事件与消息组织 | Watch 范围、订阅管理者、Inbox 输入接续协议与 Outbox | 活跃 Run 在模型边界纳入事件；Proposal 待决期间 Watch 分析和无关提问继续推进；Run 结束不销毁订阅 |
| W03 系统、账户与监测初始化 | 系统版本、绑定命令、Watch 注册独立记录 | 首次系统确认不依赖历史轮次；非空绑定不追认旧订单；部分注册失败如实可见 |
| W04 新 context 与证据更正 | 证据引用、版本检查与依赖传播 | 更正不覆盖历史依据，只有真实依赖的对象收到影响；市场未知不替代账户事实检查 |
| W05 修改后旧确认到达 | 前序文本屏障、替代关系、发送段入场与提交前复核 | 未处理文本使本次按钮确认被拒绝；重复回调不转为批准，新点击重新检查；模型失败不解屏障；失效项不能新进入发送段，已发项继续核对 |
| W06 显式解绑再绑定后的旧单回报 | 账户原子占用检查、解绑完成条件、绑定代次与历史来源 | 已占用绑定请求被拒绝；解绑后旧方不能新发；迟到回执仍归原对象，新绑定不继承旧批准 |
| W07 部分成交与重复回执 | 订单归并及各交易所 adapter | 累计快照不重复叠加逐笔；保护数量及取消联动由实测说明 |
| W08 全平后余单继续 | Episode 结束依据与独立订单跟进 | 全平可结束本轮；真实新开仓与迟到旧成交可区分；异常新仓不自动归入下一轮 |
| W09 复盘与版本升级 | 独立 recap 结果、版本适用关系及确认 | recap 不阻挡下一轮，后续版本不覆盖进行中安排或自动生成修改 |
| W10 接入、鉴权与凭据 | 入口身份核验、连接能力、adapter 凭据隔离及权限检查 | 未授权消息、查询和回调在模型与受保护读取之前被拒绝；凭据失效如实呈现；实际权限另行验证 |
| W11 故障、多入口恢复与授权导出 | 持久任务、领取代次、checkpoint、独立核对、渠道映射与按范围导出 | 中断接续原 Run；原 Run 终态不遗失未决请求；模型故障不停止对账；换入口仍回原 Session；导出与备份排除凭据 |

优先验证未解析文本与确认、显式解绑与旧发送、提交成功但回执未保存、重复成交以及 timer 到期中断，再贯通端到端主线。需要观测最终请求数、实际订单数、归属、消息与持久结果，不能只断言某个保护分支被调用。

持久执行的故障检查至少覆盖以下结果，均为待验证要求：

- 待验证：过期 claim、伪造 ToolCallRef 或未关联持久步骤的调用被拒绝且无业务效果；入口通过后在异步查询期间使代次、权限或业务版本失效，提交事务仍拒绝。伪造用户 input_ref、其他 Session 输入、Watch 或任意历史消息不能成为新批准或关闭依据。
- 待验证：内部回包丢失及 core、agent 分别重启后，原 ToolCallRef 查回同一结果，不重跑原模型回复或已完成业务效果；新 claim 代次可接续，旧代次不能改写成功结果。结果复用仍执行身份与权限校验。
- 待验证：recap 与下一轮对话同时推进，整理 Job 不占 Session Run，按自身 WorkRef、领取代次及来源版本提交和恢复；旧代次或越界来源被拒绝。后台结果入口不能调用提案、订单确认、Watch 或澄清关闭工具，重复提交不产生第二份整理结果。
- 待验证：ToolRuntime 注册表不含 trading.submit_approved_item，网关请求不能触发发单；批准与 ItemRef 待办同事务保存后，仅确定性 worker 可推进发送。内部 token 不出现在模型输入、业务日志或错误内容中。
- 待验证：私有账户查询经 core 返回有来源及时间的结果，agent 不持交易所密钥；停止 core 后，reconciler 仍能独立取得核对凭据、读取授权和查询 adapter，查回原未决请求，且没有发送或补单能力。真实 API key 权限须另行接入验证。

- 待验证：提案及 Outbox 保存、当前可处理输入完成后，原 Run 正常 succeeded；Proposal 待确认或暂缓期间 Watch 与无关提问推进。旧 Run 结束后确认启动新工作，原提案与工具成功结果不重做。
- 待验证：分别在 queued、running 及无非终态 Run 时送入 Watch 和用户回复，核对有限输入批次、归属、checkpoint 与实际模型请求；每个 Session 始终至多一个非终态 Run，Watch 不冒充用户回复。
- 待验证：新输入纳入 checkpoint 后中断，恢复不重复追加，也不把纳入记录当作语义处理完成。核对原输入屏障仍按真实处理进度生效。
- 待验证：输入入库先提交则原 Run 继续，终态先提交则后到输入进入下一 Run。核对两种顺序下的持久记录和实际处理结果，重复或丢失唤醒均不丢待办或创建两个非终态 Run。
- 待验证：模型回复提交后中断，恢复不再次请求该回复；回复未落库的窗口单独记录，不能宣称模型调用恰好一次。
- 待验证：工具结果已保存、步骤收尾前中断，恢复补齐步骤而不再次调用已成功 handler。
- 待验证：请求进入发送段后中断，以及交易所已接受而本地未保存回执，恢复用原标识核对。统计真实订单与副作用，不能只数本地记录。
- 待验证：并发绑定同一空闲账户只有一个成功，占用中的绑定请求明确拒绝；用户显式解绑后才允许新绑定。暂停旧发送者并令任务租约过期，不能假报解绑完成；其他账户继续推进。异步取消完成后仍未知的请求按原 attempt 核对。
- 待验证：较早文本未处理时提交按钮，注入模型超时、故障与重试耗尽，均返回持久拒绝。屏障解除后重投同一回调仍返回原拒绝，只有新主动点击重新检查；拒绝不改变 Proposal 为用户拒绝，也不阻挡澄清。
- 待验证：普通澄清的回复、Outbox 与处理事实保存后原输入完成，不挡新确认；可能影响已有交易意图的阻塞性澄清仍挡，未解析或模型故障的文本也仍挡。两类澄清保存后本轮 Run 均可成功，未决工具执行不能被当作完成。
- 待验证：后续明确澄清、改口或放弃通过显式关闭工具解决原项，保存新用户输入与依据，旧 Run 和 checkpoint 不变；摘要与预算不能遗漏未关闭清单。Watch、定时、失败、换 Run 和无关聊天均不能关闭。
- 待验证：涉及修改或取消时，必要业务效果未提交则关闭被拒绝；提交后关闭事实、原输入进度及工具结果原子保存。重复关闭幂等，不重复修改业务，不授予批准或直接拒绝、撤销 Proposal。
- 待验证：分别在执行句柄登记前、登记后、取得发送资格后及网络调用或重试中触发解绑。观察旧生命周期全部退出才释放占用，关闭入口后无遗漏执行者继续发请求；未知结果仍按原 attempt 核对。
- 待验证：强杀旧 core 后接管者只在确认旧进程实际退出后启动，依据持久解绑与 attempt 接续；暂停但仍存活的旧 core 不能被租约或心跳判作退出，不出现两个发送者。
- 待验证：对自然语言中的部分选择、条件句、修改与歧义核对实际批准范围，不因关联了展示就批准全部项。
- 待验证：core 执行 worker、reconciler 与 WS 同时得到相关事实，回填不覆盖较新结果、不重复累计成交，不产生第二份执行意图。
- 待验证：下游查询长期不可用，调用保持未知，核对工作可恢复，人工复核与通知不会每次扫描重复产生；查明后继续归并原请求。
- 待验证：原 Run 已失败或取消，独立 reconciler 仍能在原读取授权内核对未决请求；回填不重启已结束 Run，也不生成未经批准的补单。

本版保留 TypeScript + Node.js、显式解绑、精细接续、WS 生命周期与 Session 级确认屏障，采用有限 Run、模型边界纳入输入、core 内 ToolRuntime、三进程职责和 BEGIN IMMEDIATE 短事务交接。普通澄清处理完成即不挡确认，阻塞性澄清由受限工具显式关闭；core 业务提交与 agent checkpoint 分别落库并按稳定结果引用恢复。按钮屏障采用拒绝后由用户重新点击的唯一策略；解绑覆盖旧执行完整生命周期，接管以旧 core 实际退出为前提。运行角色及内部接口仍需实现验证，交易所未证明的能力不因文档自洽而视为成立。后续实现从这些接口、状态与故障结果细化类型、表约束及 adapter 契约测试。本文不创建生产实现、运行实盘或提交代码。
