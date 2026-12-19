# hrafn 技术选型

版本：0.14\
日期：2026-12-12\
状态：第一阶段选型基线，供交叉审查  
对应需求：[PRD.md](PRD.md)，文档版本 0.16（2026-12-10，产品仍为 v0.1）

本次修订补齐证据更正、新轮次人工归属和 General 独立运行归属；健康置顶保存持久选择与独立投递进度。继续使用 mise 固定的 Node.js 24、pnpm、TypeScript 与 tsx 验证设计，短 Run、跨 Run 待决状态与模型边界纳入输入规则保持不变。数据库与核心协议草图见 [持久化设计](PERSISTENCE.md)，业务实现仍待完成。交易所客户端候选尚未实测或最终选定。Ely 核查与 S1–S29 资料沿用历史记录，本轮未重新上网核验。

## 1. 文档边界与依据

本文决定采用哪些技术、选择理由、备选方案与适用限制。本文同时记录已确定的架构契约，作为技术选型与接入验收约束。Run 状态与输入交接按 Architecture 的运行时协作协议执行，数据表和声明协议见 persistence v0.1.3，业务实现仍待完成。

首版按 Telegram Bot 即可独立使用设计，通常没有桌面，不以桌面交付为前置。保留独立后端 API 与 Rust + Ely / GPUI 未来桌面方向。独立常驻 TypeScript + Node.js agent 后端承担 agent、工具、监控、memory、执行状态与权威数据。首版交易所为 Hyperliquid 与 Backpack，开发和调试优先 Hyperliquid；Backpack 不能因调试顺序而被默认推迟到第二版。

部署时桌面只作为前端，后端运行在另一台个人电脑或云端。单用户、单个常驻后端是初始基线，Linux + systemd + Node.js、omarchy 与已有 Tailscale 网络为既定初始参考实现，不强制云供应商或引入集群、微服务。macOS 可本地开发，允许桌面与后端同机调试，也可从 MacBook 访问 omarchy 后端。同机与异机部署使用相同 API、权限与批准语义。桌面与后端分机不意味着数据库多主机共享；只有后端多实例、共享存储或多用户需求才触发相关选型重评。

本稿采用 TypeScript + Node.js 后端。本地 `experiments/` 不纳入版本控制，其中的框架、依赖或局部实验不自动获得采纳，也不构成领域设计的前置或必做对照。订单通过 REST 提交、WS 跟踪成交，断线自动查询对账并持久化。实际保护能力与存储故障保证继续核验，缺少业务前提的全局停单、默认撤父单及持续未知催促不作为额外产品选择；以下具体技术候选不因此自动获采纳。

“已定”表示用户已确认的方向；“本稿推荐”表示为落实该方向补充的具体依赖；“待定”表示缺少实际接入条件，不在本文虚构结论。官方文档确认的是上游能力，不等于 hrafn 已完成接入验证。

## 2. 选型总表

| 编号 | 决策项 | 首版选择 | 状态 |
| --- | --- | --- | --- |
| TS-01 | 后端语言与运行时 | TypeScript + Node.js 24；全面异步 I/O | 开发版本由 mise 与 package.json 固定；生产接入兼容性待验 |
| TS-02 | 项目与依赖管理 | mise 管理 Node.js 与 pnpm；package.json 与 pnpm-lock.yaml 管理依赖 | 已定 |
| TS-03 | Agent harness | 自行实现范围有限的 harness，不引入通用 agent 框架 | 已定 |
| TS-04 | 模型接入 | Core 中的 Anthropic Messages Adapter，Node.js fetch 和 SDK 类型 | 直连或本机 Magpie |
| TS-05 | 数据定义与校验 | TypeScript 纯协议类型；Zod 4.6.7 边界校验 | init 已定，仅启动参数 parser 已实现；业务 parser 待实现 |
| TS-06 | 持久化 | SQLite；推荐 WAL + synchronous=FULL；异步访问不得阻塞事件循环 | 数据库已定；驱动待定 |
| TS-07 | 工具接入 | harness 内类型化工具优先；需要跨客户端复用时再引入 MCP | 已定 |
| TS-08 | Hyperliquid | 官方 API；nktkas TypeScript SDK 为候选；首版交易仅覆盖永续合约 | 交易所与范围已定；客户端待验证 |
| TS-09 | Backpack | 官方 REST / WebSocket API；TS 客户端补请求控制或薄适配器 | 交易所及官方接入方向已定；客户端方案待选 |
| TS-10 | 数值与指标计算 | 金额与订单数量使用 Decimal；指标库按首套系统选择 | 数值方向已定；Decimal 与指标库待定 |
| TS-11 | 首版独立入口与通知 | Telegram Bot；异步 TS 接入，未来与桌面共享后端 session 和批准对象 | 渠道已定；客户端待定 |
| TS-12 | 常驻后端部署 | 另一台个人电脑或云端；Linux + systemd + Node.js、omarchy 与 Tailscale 为初始参考实现，开发允许同机 | 架构已定；具体部署配置待设计 |
| TS-13 | 开发质量与评估 | tsc 静态检查；tsx 配合 node:test 运行定向测试；本地 trace/case 与人工评审起步 | 开发验证工具已选；格式与 lint 工具待选 |
| TS-14 | HTTP 服务 | Node.js HTTP 服务；独立客户端 API 与按需健康查询 | 能力要求已定；框架及接口范围待定 |
| TS-15 | 系统表达与计算工具 | 模型理解并整理系统与 context；边界运行时校验数据，TypeScript 工具计算实际需要的指标、财务与数量 | 职责已定；具体数据结构与工具范围按真实需求设计 |
| TS-16 | 未来桌面前端（非首版前置） | Rust + Ely / GPUI；对话、行情与图表 context 展示及结构化确认 | 方向已选定；官网与固定提交源码初查完成，接入及性能未验证，见 §3.3；完整图表与选区按 ROADMAP 逐步实现 |

## 3. 语言、运行时与项目工具

### 3.1 TypeScript + Node.js

后端采用 TypeScript + Node.js，模型调用、行情获取、账户查询、数据库访问与 Telegram 通信全面采用异步 I/O。Promise 接口本身不能证明底层不阻塞事件循环；SDK、SQLite 驱动及其隔离方式须逐项验证。当前不以高频交易、极低延迟撮合或重型回测为技术目标。

桌面已选 Rust + Ely / GPUI，不改变 Node.js 后端的职责。Ely 的官网与固定提交源码初查沿用既有记录，hrafn 的平台构建、API 接入和实际性能仍未验证，详见 §3.3。

### 3.2 项目工具与版本固定

采用 mise 固定 Node.js 24.13.1 与 pnpm 10.29.2；TypeScript 5.9.3、tsx 4.23.15 用于当前设计验证。TypeScript、tsx 和 Node.js 类型声明作为项目开发依赖，由 package.json 精确声明并通过 pnpm-lock.yaml 锁定。mise.toml 固定工具版本，不修改其他项目或全局 fnm 默认配置。

`tsc --noEmit` 负责静态检查，tsx 负责执行 TypeScript 验证脚本，node:test 负责运行测试。tsx 不执行类型检查，也不替代边界运行时校验。当前根包承载协议、SQLite 设计验证与明确未实现的角色入口骨架，尚无业务服务。安装和检查命令见 [README](../README.md#开发验证)。

开发版本先按本次验证固定。两家交易所、模型及 Telegram 的生产接入兼容性仍待核验，不把本地检查通过等同于生产版本验收。init 采用 Zod 4.6.7 作为运行时边界校验库，具体版本固定在 package.json 与锁文件。HTTP 框架、SQLite 驱动、调度库与 Decimal 库仍未定案。

### 3.3 Ely / GPUI 桌面选型核查

用户已选 Rust + Ely / GPUI。独立技术判断是，Ely 的 chat、documents 与 finance 实现贴合 hrafn 的对话、证据展示和图表需求，可减少基础 UI 自建工作，代价是早期 API 变化、GPUI 版本对齐和业务适配。

此前已完成官网与固定提交源码初步核查。[官网](https://elygpui.com/) 的页面脚本指向官方仓库 ELY-Open-Source/Ely-GPUI-Components；以下技术证据均固定在提交 fa389be224ac769db763c24557c936ddc38cb555。

| 能力或路线 | 可复用能力与取舍 |
| --- | --- |
| 对话与文档 | [PromptInput](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-chat/src/composer.rs) 有 Enter 发送、Shift+Enter 换行、停止、附件拖放和 @ 选择回调，仅负责 UI，不含 agent 后端。[MessageList](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-chat/src/list.rs) 有虚拟化和底部跟随，[长列表](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-core/src/lists/long.rs) 用 GPUI ListState 支持变高行。[MarkdownRenderer](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-documents/src/render.rs) 支持选择复制、链接及自定义代码块。 |
| 表格与工作区 | [DataTable](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-core/src/tables/table.rs) 虚拟化限等高行，禁止与详情展开组合，固定列也不能与虚拟化或展开组合。[Dock](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-core/src/layout/dock/mod.rs) 支持四边停靠、窗口内浮动与布局读取恢复，不能据此承诺跨窗口停靠。 |
| 金融图表与绘图 | [CandlestickChart](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-finance/src/market.rs) 已有 OHLC、HeikinAshi、量、指标副图、同步、平移缩放及十字线。[绘图工具](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/crates/ely-finance/src/tools.rs) 有趋势线、水平线、矩形、Fib 和 .on_draw/.drawings；这些不等于 hrafn 业务选区 API，也不证明编辑、删除、撤销全生命周期齐备。 |
| 同生态路线比较 | 直接 GPUI 需自建大量组件；Ely 的上述实现更匹配当前需求。gpui-component、GPUI Kit 也是同生态组件路线，仅作比较，不改变已选决定或引入双库；混用还需对齐 GPUI、主题与 focus 基础设施。 |

[README](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/README.md) 标为 early，[稳定性清单](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/tasks/stability.md) 将全部 crates 列为 unstable，升级需承担 API 适配成本。[Cargo.toml](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/Cargo.toml) 绑定 gpui-pre、gpui-pre-platform、gpui-pre-web =0.3.15，同源依赖与版本必须对齐，避免混用类型。上游根配置对 gpui-pre、gpui-pre-windows、pulldown-cmark 的 vendor patch 不会被 git 消费端自动继承，接入时需核对。README、[CHANGELOG](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/CHANGELOG.md) 与[安装文档](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/frontend/src/docs/installation.md) 的发布方式不完全一致，crates.io API 未能验证，故不作已发布版本断言，建议固定 git rev 并对齐 GPUI 依赖。

market.rs 每次 render 存在全序列 clone 或 HeikinAshi 计算，overlay/study 接收全数据，有 O(N) 相关工作；未跑 benchmark，不能称为已知卡顿。tools.rs 横坐标为 candle 索引、价格为 f64，时间、周期切换及前插历史的业务坐标映射需应用层处理，精确订单价格仍由后端 Decimal 保留。Candle::new 对非法 OHLC、非有限值或负量会 panic，外部数据须先校验。

[根许可证](https://github.com/ELY-Open-Source/Ely-GPUI-Components/blob/fa389be224ac769db763c24557c936ddc38cb555/LICENSE) 为 MIT，字体与图标有独立许可，尚未完成全依赖许可审计。安装文档列出 macOS、Windows、Linux 目标及 WASM gallery，不等于本地验证。既有核查未本地编译、运行样例、测试、benchmark、打包，本轮亦未补做这些验证，也未验证中文 IME、流式长对话或长历史性能。结论为方向已选、上游初查完成，hrafn 接入与性能待验证。

## 4. 模型与 harness

### 4.1 自建 harness

harness 在后端保留对模型调用、工具请求、session 上下文和 trace 的直接控制。强模型结合充分 context 自主理解意图、判断关键性与相关性、决定追问并组织记录和跟进；harness 提供工具、持久化、恢复、确定性财务计算、授权与可靠执行。模型表现不足时先检查模型能力和 context，再按具体失败调整 harness，不以语义分类状态机或约束等级代替能力验证。复用成熟的模型 SDK、网络库与数据库库，不扩展成自研所有基础组件。

目前不采用通用编排框架，也不将开发 hrafn 的 coding agent 直接作为生产执行后端。供应商适配与工具调用由有限范围的 TypeScript harness 承担。

### 4.2 供应商 SDK

Core 使用 Anthropic Messages 协议。Provider Registry 解析已绑定的模型和当次凭据，Adapter 用原生 `fetch` 提交一次请求，保留 SDK 的请求类型。模型、服务地址和调用参数由用户选择。

兼容 API 是备选接入方式，工具调用、结构化输出、流式响应和错误行为需逐项验证，不能仅凭“兼容”标签承诺相同能力。

模型供应商与 judge 模型不要求相同。LLM-as-judge 不作为首版必须依赖的运行服务。

模型不可用时，后端已实现的确定性监测、已提交订单状态核对和固定格式通知可继续运行，前提是后端、相应数据与通信可用。依赖模型的意图理解、市场分析、系统整理和相关性判断暂停并明确告知，不将判断暂停报告为条件未出现。恢复后核对请求、当前事实和批准有效性，不自动重放交易。高自主提醒和跟进不自动授权交易，组件隔离和错误恢复机制留给架构设计。

### 4.3 数据校验与工具调用

使用 TypeScript 定义内部类型，在工具参数、外部输入、结构化模型输出及配置边界进行运行时校验，init 已采用 Zod，当前仅实现启动参数 parser；业务协议 parser 尚未实现。静态类型不能代替边界校验，结构校验不证明交易条件成立，也不替代用户批准。

首版工具以 harness 内可检查的类型化接口接入。若同一交易所能力需要供其他 agent 使用，再考虑 MCP。Skill 用于描述能力的使用方式；MCP 是连接协议，二者不作为互斥的执行技术。[S4]

工具接口、审批边界和交易执行权限在架构阶段设计，必须满足 PRD 的交易分析、独立订单批准与执行核验要求。

### 4.4 精细接续与工具恢复

精细接续为必选能力，恢复时沿用原 Run，不能重跑整个原输入。checkpoint 带版本，恢复前校验兼容性；不兼容时明确停止恢复，不能退回整段重跑。终态 Run 走终态分支，不再次调用模型或执行工具。

每轮模型请求前先保存含 visible_input_refs/active_input_ref 的版本化 checkpoint，并持久关联 model_calls.input_checkpoint_id；回复整批工具固定绑定 model_call_id 和该 active input，不能在批次中途改绑。当前输入完成或持久澄清后，原工具批次及结果 checkpoint 全部保存，才在下一模型边界推进。每轮 `model_call` 后先保存包含原模型回复及工具身份映射的 checkpoint，再执行工具。映射保留该轮每个工具调用的唯一调用 ID、工具身份及参数。本轮工具结果分别保存到调用记录并追加到模型工具链后，再保存第二阶段 checkpoint；`last` 明确区分模型回复阶段与工具结果阶段。`completed_tool_result` 按唯一调用 ID 存储，不能只按工具名区分同名工具的多次调用。

恢复时将已成功工具的原结果回灌上下文，不再执行这些工具；未决调用按各工具恢复契约查回。只有本轮全部工具结果完成并成功提交 checkpoint 后，才允许下一次模型调用。本地业务效果、幂等关联与成功结果须在同一事务中提交。恢复按稳定调用身份找回已提交的效果及结果、补齐 checkpoint；不能先提交效果，再以可查回为由省略同事务的成功记录。

涉及下游且结果未知的调用由独立 reconciler 按恢复契约持续核对，不依赖原模型 Run 存活，也不把未知视为未执行。本地写工具查回自己的事务结果。交易 attempt 本身保存实际请求与结果；通用调用日志与 checkpoint 只引用该记录，不复制第二套可独立变更的交易状态。恢复契约、原 Run 与终态分支、同名多调用、提交失败及效果与结果之间的故障窗口均须实现验证。

### 4.5 系统表达、市场分析与确定性计算

TradingSystem 有独立业务身份，保留交易逻辑、进出场条件和仓位管理三项。SystemVersion 归属该系统，Session 是持久会话与确认入口。模型结合 context 理解系统、本次安排及变化，用类型化数据结构与运行时校验保存所需数据；确认可合并多个 item，具体订单仍独立批准。结构校验不证明市场判断成立，不引入语义分类状态机、约束等级或 DSL。

模型自主判断陈述的关键性，主动核实所有关键陈述，区分观测事实、用户陈述、推断与未知。来源或能力不足时说明不能确认及原因，不冒充核实，也不把未知当作未发生。定性描述可拆成可观察变量，按需要澄清，不强制全部量化。市场证据不足、原形态未完全复现或模型不同意，都不自动否决交易；保留差异、反证和新 context 的作用，由用户知情决定。

只实现有实际需求的指标与工具，用已实现并验证的 TypeScript 工具完成可重算指标、财务与数量计算，不在运行时执行模型自由生成的代码或任意表达式。缺失数据或未支持的指标须如实披露，不伪造结果或声称持续监测；仍可基于可用 context 分析、提醒和讨论，不自动否决整个系统或交易。必要账户状态、可用数量、资金保证金、权限、批准和执行去重必须确定性核验，市场风险接受不能替代执行事实。

### 4.6 短 Run 与执行中输入

每个 conversation scope（General 或真实 Session）至多一个 queued 或 running AgentRun；succeeded、failed 与 cancelled 是终态。提案待决、暂缓和阻塞性澄清持久保存在业务或输入记录中。必要结果与 Outbox 保存完成且当前可处理输入已处理后，Run 可以正常结束。用户后续决定作为新输入处理，不重开终态 Run，也不覆盖提案创建工具的成功结果。未完成的故障 Run 仍沿原 checkpoint 精细恢复。

core 接收输入时保存对应 scope 的 Inbox 与唤醒待办，不提前分派给某个 Run。agent 在模型边界先接续原步骤，再选择有限输入批次，在同一 BEGIN IMMEDIATE 事务中复验领取和 Run 状态，保存归属、纳入关联与 checkpoint。模型共同阅读批次，按 seq 处理用户文本并看到后来撤回反馈；同 Run 已纳入不等于 current，无 active 不得借历史输入批准。Watch 保留自身来源，pending Watch 不形成前序文本屏障，不能充当用户批准；待决提案不阻止后续 Watch 分析和无关对话。

正常收尾在短写事务中重查当前可处理输入，再决定继续原 Run 或提交终态。已接收、已纳入 checkpoint 和语义处理完成分别记录；模型故障、换 Run 或收到新消息都不能解除确认屏障。完成支持有依据 no_reply 和持久非提案效果，解除修改/取消澄清仍需窄提案效果证明。独立 recap、摘要、Memory 与消息整理 Job 不占 Session Run，只走固定 submit_background_result；DDL 限制 owner/产物映射，不等于实际工具网关已实现。具体协议见 [Architecture §4.2](Architecture.md#42-run-生命周期与输入接续协议)，实现与故障恢复仍待验证。

## 5. 存储、记录与检索

采用 SQLite 保存持久化业务状态，选择依据是单用户、单个后端主机持有数据库和降低运维成本。[S5] Node.js 驱动待选，数据库访问须避免阻塞事件循环，并验证事务边界、错误传播与取消收尾。异步接口不意味着数据库拥有无限写入并发。

推荐 WAL + synchronous=FULL。采用该配置时，每个连接显式设置并读回 journal_mode=WAL、synchronous=FULL、foreign_keys=ON、recursive_triggers=ON 和 busy_timeout；所有应用写事务使用 BEGIN IMMEDIATE。持久意图成功提交后才允许产生副作用，checkpoint 成功提交后才推进 Run 进度。提交失败不得报告成功或继续推进。其他配置须重新评估持久化契约，不能直接用驱动默认值或以 NORMAL 代替 FULL 的提交耐久性；具体驱动的提交行为与故障保证仍须验证。

订单价格、数量及金额以十进制字符串存入 SQLite TEXT 列，读取时还原为 Decimal；不使用 REAL，也不将声明为 DECIMAL 的列当成原生十进制类型。序列化和 JSON 导出同样保留十进制字符串，避免经过 JavaScript number 丢失精度；精确运算在 Decimal 层完成，不依赖 SQLite 对 TEXT 的隐式数值转换。[S25]

备选 PostgreSQL。出现多主机共享数据库、多实例运行或实际写入竞争超出 SQLite 适用范围时重新评估。执行检查与批准处理的并发正确性不能仅靠更换数据库保证。

交易 trace、结构化档案与 memory 维持 PRD 中的语义区分；它们不因此必须使用三套数据库。首版采用普通结构化检索，本地 JSON/JSONL 和 Markdown 可作为 case 或档案导出格式，权威存储位于后端，索引和备份组织在架构阶段确定。

暂不引入向量数据库、独立记忆服务或知识图谱。是否需要语义检索，依据实际记录规模和查询失败案例再判断。

SQLite 的持久化范围须覆盖待处理事件、Run 输入关联、等待事项、定时提醒与后续跟进，使其跨执行片段和重启延续。Inbox、Run 与 Outbox 按 Architecture 的运行时协议实现，具体 DDL 已给出 30 张 STRICT 表，新增 conversation_scopes 和专用 health_settings；事件可恢复、批准可追溯、重复处理不重复执行及投递结果如实记录的要求保持不变。

按 [DomainModel](DomainModel.md) 本轮 0.2 决定，ProposalItem 是不可变操作意图的来源，确认、attempt 和执行进度均为从属事实，不另建复制意图的 ExecutionOperation 模型。Watch 统一表达观察与复议 timer，普通观察支持 revision CAS 的取消/新身份替换及 core 自动失效，复议 timer 改时刻仍须新批准。提案 remove/replace 操作保留未改项身份和非空最终展示，全部删除走明确用户拒绝入口。Position 由交易所查询或推送获取，本地保留关键观测的来源与时间、成交和轮次关联，不建立自有 Position 实体、实时估值或仓位生命周期引擎。

Session 是类似 Claude Code 的持久会话，一个系统对应一个活跃 Session；相关 event 唤醒后恢复上下文、处理并经 sendmessage API 向用户发消息。这是产品行为要求，不表示已核实 Claude Code 的具体 API 实现，接口签名留待设计。每个 Session 同时至多一个 ongoing 交易轮次（Trading Episode），可保留多个历史已结束轮次。一轮可包含多个 open positions 及多次订单和成交，本轮所有 positions 已核实全平即结束；后续同 Session 的新 position 通常开始下一轮。轮次结束无需关闭或重新激活 Session，也无需在结束 Session 前转交研究事项。换另一系统分叉时保留旧 Session、轮次和有效跟进，旧系统相关 event 继续唤醒。行情 event 可主动触发开仓建议，订单仍须独立结构化确认。每轮结束后自动简短 recap，也可主动请求或合并多轮，不阻挡下一轮；系统改进提案仍独立确认。新建交易 Session 时，hrafn 即主动用自然语言询问选择账户并结构化确认，不等首份订单提案才绑定。允许非空账户接入，说明已有仓位和订单对执行分析的影响，不增加清仓门槛或逐仓审批。可观察多个账户，但一个交易 Session 只绑定一个独占账户或子账户，同一账户不能双重绑定。

空仓不自动释放绑定。请求绑定已占用账户时直接拒绝，并展示当前归属；只能由用户显式解绑后再绑定，不自动抢占、不原子换绑，也不引入转移批准。解绑先禁止旧绑定的新提交，待本地在途调用结束或取消收尾、停止重试后才报告完成；这不要求等待旧订单终态。旧请求仍按原账户、绑定身份及原业务对象核对，不能改挂到新绑定。数据库须原子检查并占用账户，解绑使旧绑定任务失效，阻止其继续产生新执行；旧请求的结果核对仍保留。transcript 与持久记录保留历史账户交易 context。带仓或余单仍适用此规则，相关旧账户事实跟踪须实现验证；[W06](UseCaseAnalysis.md#path-w06) 的交接描述不能被解释为自动转移执行权。概念定义见 [PRD 核心概念与职责](PRD.md#4-核心概念与职责)。

拒绝提案后不再劝，并持久化拒绝记录。暂缓提案可安排周末或另定时间再讨论，设置该定时器须单独结构化确认；触发只重开讨论，不批准交易。用户提出由 super agent/session 或 personal session 对消息分层、过滤、合并后推送，消息组织与故障接续代表路径见 [W02](UseCaseAnalysis.md#path-w02) 和 [W11](UseCaseAnalysis.md#path-w11)，具体实现仍待设计，不据此赋予执行权或自动审批权。

持久化与检索需保留假设及变化、当时证据与可知范围、所依系统版本、跨交易轮次记录及累计成本口径，并关联核验、批准与执行结果。长 session 的单次模型输入应有明确预算，历史检索与摘要策略在架构阶段确定，不默认每次加载完整 transcript。摘要不替代上述关键记录；当前订单和仓位仍以同步核对的事实为准，memory 不改变用户确认的系统、安排或执行授权。

## 6. 交易所与网络接入

### 6.1 Hyperliquid：优先开发与调试

采用 Hyperliquid 官方 API，mainnet 与 testnet 地址及能力分别核验。[S7] nktkas TypeScript SDK 是候选，依据为用户已有源码核查，尚未最终选定。本轮未运行接入测试，不把历史 Python SDK 核查当作该候选的验证结果。

HTTP 与 WebSocket 接入必须满足全面异步 I/O、总请求期限、取消收尾与停止隐式重试的要求。接入验证须覆盖签名、请求控制、订阅恢复及输入数值转换；候选库无法满足时需补适配或重新选择。

Hyperliquid nonce 允许符合有效窗口与去重规则的乱序请求，不要求严格按 nonce 到达顺序串行提交。共享 signer 的 nonce 必须原子分配，覆盖并发调用及重启恢复；原子分配不等于强制网络请求按到达顺序排队。窗口、去重及重启后的分配行为须按实际协议验证。[S10]

优先使用专用 API / agent wallet 签名，账户查询使用实际主账户或子账户地址，不能将两者混用。[S10] 不以主账户私钥作为常规接入凭据；实际允许的操作范围按 §6.3 验证，不把签名密钥作为模型上下文。

本稿建议：先用固定 case 与模拟回执验证产品行为，再优先在 Hyperliquid testnet 验证适用的交易接口；mainnet 与 testnet 明确区分。测试网支持不代表全部功能或真实市场条件相同；进入实盘仍遵守 PRD 中的用户审批，不因“调试优先”获得任何自动交易授权。

### 6.2 Backpack：首版必需接入

采用 Backpack 官方 REST / WebSocket API。[S11] 根据用户已有源码核查，现有 TS 客户端补齐请求控制或自行实现薄适配器仍是待选方案，不声称客户端已最终确定或本轮已实测。

接入须验证总请求期限、取消收尾、停止隐式重试与 WebSocket 生命周期。Backpack 所需 Ed25519 签名复用成熟密码学实现，不自行实现签名算法；具体依赖随客户端方案验证后确定。

Backpack 的账户、交易品种、保证金模式与可用测试环境仍需核验。本文不假定存在与 Hyperliquid 等价的公开测试网。调试顺序可以晚于 Hyperliquid，但需完成自身接入与验收后才能称为首版完成。

模拟行为验收、真实鉴权查询与真实订单路径验证分别记录，不能用模拟通过替代实际签名、下单、撤单与 TP/SL 验证。若没有适用测试环境，受控小额实盘是候选验证路径，须先明确金额与步骤，并逐次满足用户审批要求；文档修订不授权任何交易。未验证路径保持未验证状态，具体验收边界遵循 PRD §8。

### 6.3 两家交易所的共同约束与备选

所有网络请求设置总请求期限，覆盖排队、连接、响应读取及允许的显式重试，不仅设置单次 socket 超时。取消时须终止本地等待、清理资源并停止 SDK 或传输层隐式重试。取消或超时都不证明交易所未接受请求；结果未知交由 reconciler 按原调用与订单身份查回，不盲目补发。

账户 WebSocket 订阅的建立、复用、重连、解绑后的调整与关闭，由已有 adapters 接入模块明确管理，生命周期独立于单次 Run，不拆成新服务。Run 结束不结束仍需维持的账户订阅；解绑使旧执行任务失效，但旧请求仍需按原对象核对，不能因订阅调整而遗失结果。断线后结合查询补齐事实，并验证重连与重复事件不会重复执行。

统一技术栈不意味着两家交易所的订单、保证金和仓位语义相同。接入需保留交易所及账户身份，独立验证余额、IMR/MMR 或对应保证金指标、精度、订单状态和 TP/SL 能力。两家余额不能作为一个保证金池使用。

假设核验还可能依赖已有现货与永续仓位的套保关系。所需观察数据范围、接口可用性及 Backpack 品种仍见 PRD Q-01，不能假定已接入；数据不足时不得确认相关敞口核验通过。该需求不扩大 Hyperliquid 首版仅永续合约的交易范围，也不增加提现或资金转移权限。

按各账户实际抵押范围分别核验保证金；跨账户组合约束仅按用户明确表达并确认的安排启用，不能将组合净敞口或合并余额用作单账户保证金充足的替代证据。统一只读账户事实与规则作用范围仍须保留。必要账户检查以交易所实际可用资金、保证金、可减数量及订单反馈为准，独占绑定不取消并发与执行前事实核验。不引入本地预占余额、未决占用领域实体、新增操作额度或资源预算机制；用户明确的资金安排与交易所真实冻结事实仍须保留。默认交易通过 hrafn 执行；遇到外部人工操作等异常来源，主动请用户 human review 界定交易轮次，不自动归入当前或下一轮，不忽略敞口，也不追认为 hrafn 已获授权。具体并发与恢复机制留给下一层设计。

所选 TP/SL 路径需验证部分成交、继续成交、剩余挂单撤销时的生效时点、保护数量与订单关联，区分交易所原生附带订单行为与 hrafn 后续修改订单。提交前须说明并批准整组订单行为；不能假设两家交易所会自动按成交量调整保护，也不能默认由 agent 自行补单、改量或撤单。尚未定义或验证的组合不作为已支持能力。

还需独立验证客户端订单标识及查询语义：Hyperliquid 的 cloid 可用于订单状态查询；Backpack 使用 clientId，但其单笔未完成订单查询不覆盖已成交或已撤销订单，需结合订单历史与成交记录核对。[S11][S26] 验证应覆盖标识唯一性范围、重复提交行为、历史可查范围及查询时效。客户端 ID 本身不构成幂等保证，查不到当前挂单也不代表请求未执行；普通提交结果未明时自动补查，不得盲目重下。请求可能超时，超时本身不证明订单未执行，也不触发全局停单。

凭据采用所需的最小查询与交易权限，不授予提现或资金转移权限。Backpack 官方资料确认可创建只读密钥，但尚未据此确认交易密钥可以独立关闭提现权限；两家平台的实际权限边界须在接入前验证。[S10][S27] 若无法落实既定限制，应记录缺口并调整接入范围，或由用户明确修改该约束后再启用对应真实交易能力。执行账户的独占绑定按真实账户或子账户身份判断，不同 API key 不会把同一个真实账户变成两个账户。子账户资金隔离不代表 key 只能操作一个子账户，须另行核验凭据实际可操作范围。小资金限额、IP 白名单仍是待验证的风险降低候选；独占绑定及资金隔离均不能等同于凭据已禁止提现或划转。应用不暴露相关工具也不构成凭据权限隔离。凭据保存与轮换的实现留给部署设计。

监控与账户同步须遵守各交易所的请求权重、速率和订阅限制，监控范围不能耗尽执行与结果核对所需能力；具体配额按接入时官方规则核验，不在本文固定易变数值。[S11][S28]

CCXT 是备选，不列为首版必需依赖。即使覆盖两个交易所，账户与条件订单的准确性仍优先于统一接口的便利；只有完成目标功能对照后才考虑替换或补充。CCXT 官方手册也保留交易所特定参数。[S15]

### 6.4 行情与指标的数据来源

首版默认以执行交易所官方行情和 K 线起步，外部来源按真实需求逐步接入。讨论跨来源 context 不要求每次先注册数据源；模型判断相关性并主动核实关键陈述，保留来源、市场与价格口径，不将 Binance 现货或其他市场数据冒充执行市场事实。承诺持续监测某来源须有实际可运行的工具、CLI 或 MCP 能力，不能凭一次讨论宣称已接入。

分析与工具计算按实际需要明确交易所、市场或合约、价格类型（如成交价、标记价或指数价）、K 线周期及收盘口径。实际可取得的字段与历史长度须验证；缺失时披露未知，不默认用另一价格口径补足。指标值和计算结论保留来源、时间、所依系统版本及足以重算的输入依据；主观分析保留证据、定性描述、判断依据与不确定性。数据缺口不冒充已核实，也不自动否决用户交易，执行所需账户事实仍须另行核验。具体存储与留存策略另行设计。

内部时间存储与比较统一使用 UTC，保留事件或数据观测时间与本地接收时间的区别；桌面与 Telegram 展示按用户配置的时区转换并标明口径。K 线开闭区间与日线边界按数据源及实际采用口径明确，跨交易所不能仅凭日期标签认定对齐；用户实际采用单日回撤等安排时，须明确日界线。时间格式统一不改变数据源原有的分桶语义。

## 7. 数值与指标计算

订单价格、数量及金额采用 Decimal 十进制运算，具体库待选，避免将 JavaScript number 的二进制浮点误差带入订单数值处理。Decimal 仍需结合交易所精度、最小数量和舍入规则使用；SDK 输入转换须验证，不能先转成 number 再恢复精度。

技术指标的计算精度与实现库在第一套交易系统明确后确定。TypeScript 指标实现或专门指标库可以作为候选，不预先加入整套量化框架。EMA 初值、数据周期、缺失值和未收盘数据的处理属于策略与指标口径，不能由库的默认行为静默决定。

整数最小单位保留为订单数值的备选表示，不在首版同时维护两套等价的主要数值体系。

## 8. 桌面前端、Telegram 与后端 API

首版 Telegram 独立承接对话、账户选择及结构化确认等交互。未来桌面负责对话、行情与图表 context 展示、假设导航及结构化确认，通过独立后端 API 访问事实与操作，不作为首版交付前置。完整图表和选区交互按 [ROADMAP.md](ROADMAP.md) 逐步实现，不增加完整行情终端或 TradingView 等价能力的硬前置。关闭桌面不停止后端 agent、监控及已定跟进。

Telegram Bot 承接首版独立交互与主动通知，入口为仅包含用户与 Bot、开启 Topics/Forum 的私密超级群组。[S17] General 承接 Telegram 全局系统讨论、账户查询及可选置顶健康状态，不主动推送无系统归属的交易机会。Topic 与后端 session 一一映射，但 Topic 只是渠道映射，不是 session 的唯一身份；桌面访问同一交易系统的 Session 上下文。置顶状态展示最后成功上报时间和当时可获得的健康状态，更新频率、字段与展示细节待设计。

Bot 具备管理话题与置顶消息权限；删除话题还需删除消息权限。[S17] Topic 的创建、标题更新、关闭和清理遵循 PRD §6.4，后端 trace 留存不依赖 Telegram 话题是否保留。

Telegram 通过异步 TypeScript 客户端或官方 HTTP API 接入，具体客户端待选。接入须覆盖话题、消息及确认回调，并遵守统一请求期限与取消规则；社区客户端不能被描述为官方 SDK。

Topic 与后端 session 的渠道映射已定，长轮询或 webhook 及映射实现待设计。确认支持按钮及模型解析的自然语言输入，不限定为按钮，也不强加一个 Session 只能有一个待确认展示。桌面与 Telegram 共享同一订单批准对象，多端重复批准不得重复下单，也不新增批量操作授权。

后端接受确认时必须认证原输入，并将确认关联到已向该用户展示且本次输入明确指向的展示版本、ItemRef 及批准范围。模型解析自然语言确认，后端核验原输入来源、展示版本、ItemRef 归属与选择范围，持久化候选解释及接受记录。身份与结构校验不证明自然语言解释必然正确。附带条件、修改或部分选择不能扩大批准；有歧义时先澄清，不能把它们当作对整份展示的无条件批准。存在多个待确认展示时仍按版本与 ItemRef 明确对象，不能由模型猜测扩大范围。

同一 Session 内，只要存在 `seq < confirm_seq` 且尚未完成语义处理的文本，按钮确认就只能等待，或明确拒绝并提示重试。模型失败、超时或重试耗尽均不能解除该屏障；`failed` 不等于语义完成。接收、落库或结束一次 Run 也不能替代文本语义处理完成，相关业务变更成功保存后才算处理完成。待决确认不阻断后续澄清消息；等待解除后重新核验原展示，不迁移或扩大批准范围。确认顺序须由后端验证。客户端库不代替这些接受契约及批准记录持久化。

Telegram 入口按预先配置的数值 user_id 和允许的 chat_id 校验发送者与会话，覆盖消息及确认按钮回调，不以用户名或显示名称授权。校验在模型调用、受保护信息读取和审批处理前完成；无法确认身份或会话不在允许范围时拒绝访问。桌面与后端 API 同样要求授权身份，Tailscale 网络可达性不替代应用授权；具体凭据形式留给架构设计。

首版由 Node.js HTTP 服务提供独立于入口的后端 API，具体框架待选，支持健康查询与未来桌面接入，不要求通过 Telegram 斜杠命令触发检查。实时传输协议、接口与执行生命周期留给接口设计，不在本次选定。远程访问以已有 Tailscale 网络为初始参考，具体监听与访问控制由部署设计确定。不同入口遵守同一套应用授权、交易分析、订单批准与执行核验要求，部署位置不改变这些语义。桌面重连从后端恢复 session、批准和执行事实，缓存或旧快照不能替代执行前账户核验。

## 9. 部署、开发质量与评估

### 9.1 部署

后端部署在另一台个人电脑或云端，初始参考为单台 Linux 常驻主机、systemd 进程管理与 Node.js 运行时，omarchy 用于初始部署和调试。开发允许桌面与后端同机运行；不绑定云供应商，不引入集群或微服务。systemd 提供进程监督能力，业务状态恢复和订单结果核对仍需由应用完成。[S19]

单台常驻主机是部署参考，不强制单进程，也不默认加入跨进程账户 OS 锁。账户独占依靠数据库原子占用检查，旧绑定任务失效与共享 signer 的 nonce 分配须在实际并发部署下成立，不能以进程数量代替正确性。多实例或共享存储需求仍触发数据库与部署方案重评。

以下目录已按 [Architecture](Architecture.md) 的模块归属建立，业务模块目前只有 README，角色与存储入口明确未实现。目录以仓库根为起点，没有额外 backend 包。函数命名沿用 [AGENTS_DEV.md](../AGENTS_DEV.md)。

```text
hrafn/
  package.json        固定依赖；pnpm-lock.yaml 锁定解析结果
  src/
    contracts/        protocols.ts：唯一纯类型与 declare 协议
    bootstrap/        main.ts、options.ts、core.ts、agent.ts、reconciler.ts
    runtime/          持久输入、任务认领与调度编排
    tool_runtime/     core 内受限工具执行
    agent/            模型、步骤、checkpoint 与原 Run 接续
    trading/          提案、确认、绑定、提交与核对
    watch/            观察、timer 与触发判断
    context/          Session 读取、证据、Memory 与 recap
    delivery/         Outbox 与渠道交付
    adapters/
      telegram/
      http/
      exchanges/
        hyperliquid/
        backpack/
      llm/
    store/            schema.sql：唯一 DDL；db.ts：未实现边界
  desktop/            未来独立 Rust + Ely / GPUI 工程说明
  ops/                运维说明，引用根 .env.example
  tests/
    contracts/        类型正负例与 bootstrap parser/CLI 测试
    db/               原 37 个 SQL 测试及 helper
    recovery/         后续真实故障注入说明
    scenarios/        后续真实场景回放说明
```

入口骨架直接运行 TS，不提供 dist 构建。`mise exec -- pnpm dev --help` 成功输出用途；`mise exec -- pnpm dev --roles=core,agent` 与 `start:core`、`start:agent`、`start:reconciler` 均在启动前整体报 `bootstrap not implemented` 并非零退出。启动参数使用 Zod；业务协议的 declare parser 仍未实现。完整命令见 [README](../README.md#入口骨架)。角色模块只组装依赖，runtime 只编排，不吸收 trading、delivery 或领域职责，也不新增微服务。

主机启用 NTP 时间同步，并验证系统时间满足交易所签名时间戳与窗口要求；Backpack 请求签名包含时间戳和有效窗口，不能假设主机时钟始终准确。[S11]

健康信息通过后端 API 供桌面或用户按需查询，并可选地更新到 Telegram 置顶消息。区分桌面连接、后端与各能力健康，界面在线或消息更新成功不代表全部健康；已知异常与未知须如实表达。桌面关闭或离线不停止后端已定跟进，后端停机本身不保证监控和通知。v0.1 不要求独立 watchdog、外部心跳服务或失联主动告警。后端完全离线后，桌面缓存与置顶消息只保留最后已知内容，由用户依据时间戳判断是否过期，不承诺自动更新状态。健康展示不替代执行所需市场与账户数据的时效核验。

Docker Compose 保留为后续打包与迁移方案，首版不将容器平台作为运行前提。omarchy 的部署配置、资源安排、凭据保存和备份方式待部署设计确定。交易所凭据仅保留在后端，不进入桌面、Telegram、Git、模型对话、普通 trace 或诊断输出。

数据库与相关日志仅允许授权运行及维护身份访问。备份恢复方案仍在解释与讨论，异机定期备份及恢复验证尚未获用户采纳。若采用备份，需考虑敏感交易信息的访问控制、传输和存储保护；工具、频率、保留周期、加密及脱敏方式待定。相关讨论不授权恢复后自动重放交易。

### 9.2 开发质量与 trace

`pnpm typecheck` 检查协议声明和类型正负样例，`pnpm test` 使用 tsx 与 node:test 执行 SQLite 定向验证，`pnpm check` 顺序执行两者。命令通过 `mise exec --` 使用项目固定工具版本。格式与 lint 工具仍待选。本轮检查不启动业务服务，也不替代真实鉴权、恢复或交易所接入验收。

初始评估使用构造 case、模拟执行结果和真实使用 trace。以当时证据和完整对话评审意图理解、关键陈述核实、提醒相关性、追问、context 修订及对用户知情决定的帮助；市场未知须如实披露，不以统一审议通过作为交易前提。实际指标重算、财务与数量、账户可行性、权限、批准、幂等和结果核对使用程序化检查。首版验证 Telegram 独立使用与后端持续跟进；桌面接入后再验证桌面断开、重连恢复、同机与异机一致及多端批准去重。模型表现不足先查模型和 context，不增加语义 gate；LLM judge 后续按需要补充。

诊断日志采用可关联请求与调用身份的结构化输出，具体日志库待选，结构化 trace 独立遵循 PRD 的记录要求。首版不要求引入完整远程观测或评估平台；具体事件格式、关联标识与脱敏设计留给架构阶段。

## 10. 暂缓决策与架构参考

| 内容 | 当前结论 | 后续决策依据 |
| --- | --- | --- |
| 模型供应商和模型 | 通过 Messages 接入，由用户选定 | 实际账号、工具调用表现、预算与延迟 |
| 生产接入依赖与运行时兼容性 | 开发工具版本已固定；业务依赖随接入验证选定 | 两家交易所、模型及 Telegram 依赖兼容性 |
| 指标库 | 暂缓 | 第一套真实交易系统的指标范围 |
| 系统数据结构与实际计算工具 | 系统三项定义及版本保留，模型结合 context 理解与整理，运行时校验数据，init 已采用 Zod，业务 parser 待实现 | 首套真实系统和实际失败案例；只实现所需指标与工具，不引入语义状态机、约束等级或 DSL |
| 长 session 上下文管理 | 围绕交易系统跨交易轮次延续，输入预算与历史组织待设计 | 事前依据、假设变化、试错记录与实际会话长度；关键规则、证据和批准不由摘要替代，空仓不自动结束 session |
| 实际观察来源与指标口径 | 以执行交易所官方数据起步，跨来源讨论无需每次注册，持续监测须有工具 | 可用字段、历史长度、价格类型、收盘条件与关键陈述核实需求 |
| 桌面接入、API 与实时传输 | 首版 Telegram 独立可用，保留独立 API 与未来桌面方向，HTTP 框架待选，协议和具体接口待设计 | Ely 上游初查已完成，后续接入验证见 §3.3；重连恢复、统一授权和多端批准去重 |
| 调度、队列与工作流产品 | 调度库待选；暂不引入 Redis 或持久化工作流平台 | 架构阶段明确执行与恢复需求后评估 |
| SQLite 驱动、ORM 与迁移工具 | 具体工具待选；推荐 WAL + synchronous=FULL | 异步访问、事务与提交失败行为验证 |
| HTTP 框架与 Decimal 库 | 尚未定案；边界校验库已采用 Zod | 兼容性、取消能力与精度验证；业务 parser 待实现 |
| Memory 语义检索、独立评估平台 | 暂不引入 | 实际检索或评审需求 |
| 凭据保护、订单恢复、并发与 session 路由 | 本文约束必须保留；单非终态 Run、跨 Run 待决与模型边界纳入输入协议已定，具体实现待设计 | 精细接续、确认屏障、输入与收尾事务交接、数据库原子占用及交易所核对验证 |
| 入口鉴权与数据保护实现 | 白名单、统一授权沿用；备份恢复尚未决定 | 桌面、Telegram 与 API 接入形式、文件权限、备份恢复与凭据保护 |
| 健康信息与置顶状态展示 | 后端 API 按需查询，Telegram 置顶状态由用户配置启用 | 区分桌面连接与后端健康，更新频率、字段与时间口径待设计；v0.1 不要求失联主动告警 |
| 交易所接入验收环境与范围 | 两家独立验证，Backpack 测试环境待核验 | 所选订单与 TP/SL 路径；必要的实盘验证须另获明确批准 |

后续架构设计参考 Anthropic 的 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)。其 event inbox、timers、memory、permissions 与 outbox 用于检查持续工作需要解决的问题，不直接规定 hrafn 必须部署五个服务，也不预定模块数量。[S23]

交叉审查重点是：上述技术是否支撑 PRD；已定选择与工作假设是否分清；候选客户端的异步、取消与重试行为及交易所差异是否被低估；是否存在应当删除的无需求依赖。审查产生的新架构建议，应与本阶段选型结论区分。

演进先验证 TS 异步接入与 SQLite 提交语义，再验证精细接续、跨 Run 待决与模型边界纳入输入、Inbox 接收与终态提交竞争、账户绑定并发、确认顺序与两家交易所结果核对。验收须包含同名工具多次调用、效果已提交但结果未回灌、取消后交易所已接受、旧绑定任务失效及模型失败后屏障仍保留等故障情形。Telegram 独立首版和两交易所验收范围不变；Rust + Ely / GPUI 桌面后续接入，不能代替后端恢复与批准契约验证。

## 11. 官方与维护者资料

既有资料核对日期：2026-11-28 至 2026-11-29，本次修订未重新上网核验。链接可能随上游变化，实际接入以锁定版本及其对应文档为准。S1、S2、S3、S6、S8、S9、S12、S13、S14、S16、S18、S20、S21、S22、S24、S29 仅保留为历史研究来源，不代表现行依赖；其中 Python SDK 的行为不能作为 TS 候选已验证的证据。

- [S1 Python asyncio](https://docs.python.org/3/library/asyncio.html)
- [S2 uv 项目与锁定](https://docs.astral.sh/uv/concepts/projects/sync/)
- [S3 Pydantic Models](https://docs.pydantic.dev/latest/concepts/models/)
- [S4 MCP 架构概述](https://modelcontextprotocol.io/docs/learn/architecture)
- [S5 SQLite 适用场景](https://www.sqlite.org/whentouse.html)
- [S6 aiosqlite](https://aiosqlite.omnilib.dev/en/stable/)
- [S7 Hyperliquid API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api)
- [S8 Hyperliquid Python SDK](https://github.com/hyperliquid-dex/hyperliquid-python-sdk)
- [S9 Hyperliquid SDK HTTP 实现](https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/api.py)
- [S10 Hyperliquid API wallets](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets)
- [S11 Backpack Exchange API](https://docs.backpack.exchange/)
- [S12 HTTPX 异步支持](https://www.python-httpx.org/async/)
- [S13 websockets](https://websockets.readthedocs.io/en/stable/)
- [S14 cryptography Ed25519](https://cryptography.io/en/latest/hazmat/primitives/asymmetric/ed25519/)
- [S15 CCXT Manual](https://github.com/ccxt/ccxt/wiki/Manual)
- [S16 Python Decimal](https://docs.python.org/3/library/decimal.html)
- [S17 Telegram Bot API](https://core.telegram.org/bots/api)
- [S18 python-telegram-bot](https://docs.python-telegram-bot.org/en/stable/)
- [S19 systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
- [S20 pytest](https://docs.pytest.org/en/stable/)
- [S21 Ruff](https://docs.astral.sh/ruff/)
- [S22 Pyright](https://github.com/microsoft/pyright)
- [S23 Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)
- [S24 Hyperliquid SDK WebSocket 实现](https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/websocket_manager.py)
- [S25 SQLite 数据类型与类型亲和性](https://sqlite.org/datatype3.html)
- [S26 Hyperliquid Info endpoint](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint)
- [S27 Backpack API 密钥创建](https://support.backpack.exchange/exchange/api-and-developer-docs/generate-api-keys-for-backpack-exchange)
- [S28 Hyperliquid 速率与用户限制](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)
- [S29 FastAPI](https://fastapi.tiangolo.com/)

## 12. 版本历史

| 版本 | 日期 | 修订内容 |
| --- | --- | --- |
| 0.9 | 2026-12-04 | 当时沿用 Python + asyncio 后端选型，补充 Ely / GPUI 固定提交源码初查与技术取舍。此行为历史记录，不代表现行技术栈。 |
| 0.10 | 2026-12-11 | 后端改为 TypeScript + Node.js，同步七项架构决策与 SQLite 提交约束，更新选型表、目录草图、部署及演进要求；具体依赖与接入行为仍待验证。 |
| 0.11 | 2026-12-11 | 当时记录等待用户后续接原 Run 的方案，后由 Architecture 的短 Run 协议取代。 |
| 0.12 | 2026-12-12 | 采用 mise、Node.js 24、pnpm、TypeScript 与 tsx 开发验证工具链；同步短 Run、跨 Run 待决和模型边界纳入输入，运行实现与真实接入仍待验证。 |
| 0.13 | 2026-12-12 | 明确 General 独立 scope、30 表 DDL、证据更正与新轮次归属声明、健康置顶持久选择和逐操作回执；SQL/类型定向检查不代替运行时与真实接入验收。 |
| 0.14 | 2026-12-12 | 同步 persistence v0.1.3：静默/非提案完成、明确删项、模型 active input 持久绑定、Watch 生命周期、固定后台 owner 结果入口与外部事实首次归属；仅 DDL/声明/真实 SQLite 与类型检查。 |
