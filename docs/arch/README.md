# 文档归档

本目录保存 2026-12-08 整理前的文档原件，包括架构方案、评审记录、系统行为推演和参考场景。归档保留原目录结构及文件内容，场景的证据附件一并保存。

当前阅读入口在仓库根目录：

| 文档 | 内容 |
|---|---|
| [PRD](../../PRD.md) | 产品需求 |
| [DomainModel](../../DomainModel.md) | 领域对象、职责与跨对象约束 |
| [TechStack](../../TechStack.md) | 技术选型 |
| [UsageScenario](../../UsageScenario.md) | 首个交易轮次的参考场景 |
| [UseCaseAnalysis](../../UseCaseAnalysis.md) | 关键交互路径的系统行为推演 |
| [ROADMAP](../../ROADMAP.md) | 演进方向 |

## 原件位置

| 原路径 | 归档位置 |
|---|---|
| `docs/golden-traces/first-trade.md` | [第一桩交易原稿](golden-traces/first-trade.md) |
| `docs/golden-traces/assets/first-trade/ac23-first-turn-context.json` | [首轮上下文与作者证据](golden-traces/assets/first-trade/ac23-first-turn-context.json) |
| `docs/design/first-trade-system-walkthrough.md` | [系统行为推演原稿](design/first-trade-system-walkthrough.md) |
| `docs/architecture/` | [架构文档索引](architecture/README.md) |

架构目录包含任务说明、两份候选方案、综合设计、比较评审、实验报告和核验记录。归档只改变文件位置，保留各文档原有的决定、候选和验证状态。这些状态仅描述当时工作。`architecture/` 是归档方案，根目录 `experiments/` 是独立局部实验，均为可选历史参考，不是本轮已选实现基线，也非当前领域设计的前置或必做对照。现行技术基线见根目录 TechStack，本次不重选后端语言。

## 引用说明

原件正文未作修改，其中的路径、命令、校验值和日期描述归档前的情况。部分指向原目录外的相对链接在移动后不再适用，当前阅读入口见上表。本地架构实验仍位于根目录的 `experiments/`，该目录已被 Git 忽略，不随仓库提交。原件对实验路径和结果的引用保留为当时记录，不表示实验文件包含在当前版本中。

根目录的 `UsageScenario.md` 和 `UseCaseAnalysis.md` 是在原稿基础上整理的阅读版，后续修改在根目录进行。

## 当前术语与历史措辞

2026-12-09 起，现行文档采用“交易轮次 / Trading Episode”，正式定义见 [PRD 核心概念](../../PRD.md#4-核心概念与职责)。归档中的“交易尝试”“业务交易”“一桩交易”在指完整参与经历时，对应现行的交易轮次。一个轮次可以包含多个仓位，参考场景的 BTC、ETH、SOL 空头属于同一轮，单个组成仓位退出不结束整轮。

按 2026-12-10 的现行定义（PRD 文档 0.16，DomainModel 0.2，产品仍为 v0.1），TradingSystem 有独立业务身份，SystemVersion 归属该系统；Session 是持久会话与确认入口，一系统一活跃 Session；相关 event 唤醒后恢复上下文、处理并经 sendmessage API 发消息。每个 Session 同时至多一个 ongoing 交易轮次，可保留多个历史已结束轮次。本轮所有 positions 已核实全平即结束，后续同 Session 的新 position 通常开始下一轮，无需关闭或重新激活 Session，也不引入结束 Session 前转交研究事项的流程。

现行 [DomainModel](../../DomainModel.md) 以不可变 ProposalItem 作为操作意图来源，确认、attempt 和执行进度为从属事实，不另建复制意图的 ExecutionOperation。Watch 统一观察和复议 timer，但保留用途与确认差异。Position 来自交易所查询或推送，本地保留关键观测来源与时间、成交和轮次关联，不建立自有仓位实体、实时估值或仓位生命周期引擎。账户检查以交易所实际可用资金、保证金、可减数量及订单反馈为准，不引入本地预占、未决占用实体、新增操作额度或资源预算机制，保留用户明确资金安排与真实冻结事实。普通提交不明时自动补查，不盲目重发；请求可能超时，不设全局停单。Runtime 的 Inbox、Run、Outbox 属于下一层，本层只保留恢复、批准、去重和如实记录等跨层语义要求。

首版按 Telegram 即可独立使用设计，不以桌面交付为前置，保留独立后端 API 与 Rust + Ely / GPUI 未来桌面方向。

新建交易 Session 时，hrafn 即主动用自然语言询问选择账户并结构化确认，不等首份订单提案才绑定。允许非空账户接入，说明已有仓位和订单对执行分析的影响，不增加清仓门槛或逐仓审批。可观察多个账户，但一个交易 Session 只绑定一个独占账户或子账户，同一账户不能双重绑定。空仓不自动释放绑定；允许主动解绑、换绑或回收，transcript 与持久记录保留历史账户交易 context。带仓或余单的交接代表路径已在 [W06](../../UseCaseAnalysis.md#path-w06) 写出，具体并发与恢复仍须实现验证，不限定首版仅空仓可换绑，也不假定静默迁仓。默认交易通过 hrafn 执行；遇到外部人工操作等异常来源，主动请用户 human review 界定交易轮次，不自动归入当前或下一轮，也不忽略敞口。

换另一系统分叉时保留旧 Session、轮次及有效跟进，旧系统相关 event 继续唤醒。行情 event 可主动触发开仓建议，订单仍须独立结构化确认。每轮结束后自动简短 recap，可主动请求或合并多轮，不阻挡下一轮；改进提案仍独立确认。归档中把 Session 等同持续假设的旧设计仍按其历史身份保留，当前行为以根文档为准。

这次术语扩散覆盖根目录产品、场景、行为分析、技术选型、路线图与阅读入口，并由本节说明历史对应关系。目的是避免将完整交易经历与仓位、订单、成交或一次运行混用。原稿、证据附件、历史路径及实验中的技术 attempt 和 tradeId 原义保留，不按新术语改写历史记录。
