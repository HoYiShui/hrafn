# hrafn

hrafn 是服务个人主观交易的持续协作 agent。它围绕用户的交易系统与交易轮次理解意图、整理并确认交易系统，获取可用行情与账户 context，主动提醒相关变化，记录讨论理由和未来分支。市场分歧与证据不足需要如实分析，由用户知情决定；具体账户操作仍须独立批准，并检查必要执行事实。

交易系统（TradingSystem）是有独立业务身份的可复用方法，SystemVersion 归属该系统；Session 是持久会话与确认入口，一个系统对应一个活跃 Session。相关 event 唤醒 Session，恢复上下文并处理，再经 sendmessage API 向用户发消息。这里描述产品行为，不代表已核实 Claude Code 的具体 API 实现。每个 Session 同时至多一个 ongoing 交易轮次（Trading Episode），可保留多个历史已结束轮次。一轮可包含多个 open positions 及多次订单和成交，本轮所有 positions 已核实全平即结束；后续同 Session 的新 position 通常开始下一轮。轮次结束无需关闭或重新激活 Session，也无需在结束 Session 前转交研究事项。概念定义见 [PRD 核心概念与职责](PRD.md#4-核心概念与职责)。

按 PRD 文档 0.16（产品仍为 v0.1），新建交易 Session 时，hrafn 即主动用自然语言询问选择账户，再结构化确认，不等首份订单提案才绑定。可观察多个账户，但一个交易 Session 只绑定一个独占账户或子账户，同一账户不能双重绑定。允许非空账户接入，说明已有仓位和订单对执行分析的影响，不另设清仓门槛或逐仓审批。空仓不自动释放绑定。按本轮确认的规则，占用账户的新绑定请求直接拒绝，用户须显式解绑后再绑定，不提供自动抢占或原子换绑。transcript 与持久记录保留历史账户交易 context，旧单继续按原归属跟进。带仓或余单的历史讨论见 [W06 代表路径](UseCaseAnalysis.md#path-w06)，本轮收敛后的流程以 [Architecture §4.3.2](Architecture.md#432-账户占用显式解绑与提交) 为准；不另设清仓门槛，也不假定静默迁仓。

理想主线由行情 event 唤醒 Session，主动提出开仓建议；订单仍须用户独立结构化确认，不自动开仓。换另一系统分叉时，旧 Session、轮次和有效跟进保留，旧系统相关 event 继续唤醒。每轮结束后自动提供简短 recap，也可主动请求或合并多轮，不阻挡下一轮。系统改进仍经独立 proposal 确认后才修改规则。默认交易通过 hrafn 执行；遇到外部人工操作等异常来源，主动请用户 human review 界定交易轮次，不自动归入当前或下一轮，也不忽略敞口。

现行技术基线见 [TechStack](TechStack.md)。独立 agent 后端规划在另一台个人电脑或云端常驻，负责工具、监控、memory、执行状态与权威数据。首版按只有 Telegram 也可独立使用设计，不以桌面交付为前置。保留独立后端 API，以及 Rust + Ely / GPUI 未来桌面方向；未来两端共享同一交易系统的 Session 和批准对象。

仓库保存产品与设计文档、历史样本，尚未实现完整产品。`docs/arch/architecture/` 保存归档方案。本地 `experiments/` 中的架构与模型工具循环实验不纳入版本控制。归档方案和本地实验均为可选历史参考，不是本轮已选实现基线，也不构成当前领域设计的前置或必做对照。归档中的交付、验收与验证状态只描述当时工作。

完整产品与真实模型、渠道及交易所接入仍未验证，局部实验不能替代产品验收。当前后端已确定为 TypeScript + Node.js，具体能力与待选依赖见 TechStack 0.11；归档仅供历史参考。

业务阅读入口为 [产品需求 PRD](PRD.md)、[领域模型 DomainModel](DomainModel.md)、[技术选型 TechStack](TechStack.md) 和 [演进方向 ROADMAP](ROADMAP.md)。[首个交易轮次的参考场景](UsageScenario.md) 区分真实历史证据、推导数据与模拟交互；其中 if 线是共同设计的假设分支，止于模拟批准，不能当作历史成交或真实接入验收。该场景的 BTC、ETH、SOL 三个空头仓位属于同一交易轮次，任意一个尚未平仓，整轮仍为 ongoing；单个仓位退出不代表整轮结束。

[用例分析 UseCaseAnalysis](UseCaseAnalysis.md) 已按 W01 至 W11 补齐本层关键交互的代表时序，并维护 PRD 对应表、实现设计问题与真实验证缺口。代表路径已写出不等于产品已实现或验收通过。[领域模型 DomainModel](DomainModel.md) 的 0.2 草稿接续这一层，定义稳定身份、生命周期、修改责任及跨对象约束。[后端系统设计稿 Architecture](Architecture.md) 继续提出模块职责、关键内部接口、事务与并发恢复方案，并保留[交互式架构总览 v0.2](docs/design/hrafn-architecture.html) 作为上一版参考图，本轮修改以文字稿为准。设计稿 0.5 保留 TypeScript + Node.js、精细接续、显式解绑、WS 生命周期、确认屏障与独立 reconciler，并在 [运行时协作协议](Architecture.md#42-run-生命周期与输入接续协议) 中细化单 Session 单非终态 Run、等待续接、执行中追加输入与 SQLite 事务交接。模块职责属于架构层，输入数据流、状态转换与恢复边界在该协议中展开。具体工程方案与两家交易所的接入保证仍待实现验证。原始业务文档与历史架构记录存档于 [docs/arch](docs/arch/README.md)，归档架构记录位于 `docs/arch/architecture/`。
