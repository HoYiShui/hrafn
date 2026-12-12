# hrafn

hrafn 是服务个人主观交易的持续协作 agent。它围绕用户的交易系统与交易轮次理解意图、整理并确认交易系统，获取可用行情与账户 context，主动提醒相关变化，记录讨论理由和未来分支。市场分歧与证据不足需要如实分析，由用户知情决定；具体账户操作仍须独立批准，并检查必要执行事实。

交易系统（TradingSystem）是有独立业务身份的可复用方法，SystemVersion 归属该系统；Session 是持久会话与确认入口，一个系统对应一个活跃 Session。相关 event 唤醒 Session，恢复上下文并处理，再经 sendmessage API 向用户发消息。这里描述产品行为，不代表已核实 Claude Code 的具体 API 实现。每个 Session 同时至多一个 ongoing 交易轮次（Trading Episode），可保留多个历史已结束轮次。一轮可包含多个 open positions 及多次订单和成交，本轮所有 positions 已核实全平即结束；后续同 Session 的新 position 通常开始下一轮。轮次结束无需关闭或重新激活 Session，也无需在结束 Session 前转交研究事项。概念定义见 [PRD 核心概念与职责](docs/PRD.md#4-核心概念与职责)。

按 PRD 文档 0.16（产品仍为 v0.1），新建交易 Session 时，hrafn 即主动用自然语言询问选择账户，再结构化确认，不等首份订单提案才绑定。可观察多个账户，但一个交易 Session 只绑定一个独占账户或子账户，同一账户不能双重绑定。允许非空账户接入，说明已有仓位和订单对执行分析的影响，不另设清仓门槛或逐仓审批。空仓不自动释放绑定。按本轮确认的规则，占用账户的新绑定请求直接拒绝，用户须显式解绑后再绑定，不提供自动抢占或原子换绑。transcript 与持久记录保留历史账户交易 context，旧单继续按原归属跟进。带仓或余单的历史讨论见 [W06 代表路径](docs/UseCaseAnalysis.md#path-w06)，本轮收敛后的流程以 [Architecture §4.3.2](docs/Architecture.md#432-账户占用显式解绑与提交) 为准；不另设清仓门槛，也不假定静默迁仓。

理想主线由行情 event 唤醒 Session，主动提出开仓建议；订单仍须用户独立结构化确认，不自动开仓。换另一系统分叉时，旧 Session、轮次和有效跟进保留，旧系统相关 event 继续唤醒。每轮结束后自动提供简短 recap，也可主动请求或合并多轮，不阻挡下一轮。系统改进仍经独立 proposal 确认后才修改规则。默认交易通过 hrafn 执行；遇到外部人工操作等异常来源，主动请用户 human review 界定交易轮次，不自动归入当前或下一轮，也不忽略敞口。

现行技术基线见 [TechStack](docs/TechStack.md)。独立 agent 后端规划在另一台个人电脑或云端常驻，负责工具、监控、memory、执行状态与权威数据。首版按只有 Telegram 也可独立使用设计，不以桌面交付为前置。保留独立后端 API，以及 Rust + Ely / GPUI 未来桌面方向；未来两端共享同一交易系统的 Session 和批准对象。

仓库保存产品与设计文档、参考场景，尚未实现完整产品。本地 `experiments/` 中的架构与模型工具循环实验不纳入版本控制，也不构成当前实现基线。场景原始附件不随当前版本提供，既有验证记录只描述当时工作。

[运行时](src/runtime/README.md) 已实现 Inbox 持久接收、Run 认领、续租和收尾。[模型步骤](src/agent/README.md) 已支持固定输入、保存回复和按 checkpoint 恢复工具批次。[恢复验收](tests/recovery/README.md) 使用合成输入和离线步进器。真实模型、ToolRuntime、渠道和交易所尚未接入。当前后端已确定为 TypeScript + Node.js，具体能力与待选依赖见 TechStack 0.14；归档仅供历史参考。

业务阅读入口为 [产品需求 PRD](docs/PRD.md)、[领域模型 DomainModel](docs/DomainModel.md)、[技术选型 TechStack](docs/TechStack.md) 和 [演进方向 ROADMAP](docs/ROADMAP.md)。[首个交易轮次的参考场景](docs/UsageScenario.md) 区分真实历史证据、推导数据与模拟交互；其中 if 线是共同设计的假设分支，止于模拟批准，不能当作历史成交或真实接入验收。该场景的 BTC、ETH、SOL 三个空头仓位属于同一交易轮次，任意一个尚未平仓，整轮仍为 ongoing；单个仓位退出不代表整轮结束。

[用例分析 UseCaseAnalysis](docs/UseCaseAnalysis.md) 已按 W01 至 W11 补齐本层关键交互的代表时序，并维护 PRD 对应表、实现设计问题与真实验证缺口。代表路径已写出不等于产品已实现或验收通过。[领域模型 DomainModel](docs/DomainModel.md) 的 0.2 草稿接续这一层，定义稳定身份、生命周期、修改责任及跨对象约束。[后端系统设计稿 Architecture](docs/Architecture.md) 继续提出模块职责、关键内部接口、事务与并发恢复方案，以文字稿为准。旧版交互图仅在保留该文件的本机可查看，不纳入版本化文档，也不是权威依据。设计稿 0.7.3 确定 TypeScript + Node.js、精细接续、显式解绑、WS 生命周期、确认屏障与独立 reconciler，并在 [运行时协作协议](docs/Architecture.md#42-run-生命周期与输入接续协议) 中规定短 Run、跨 Run 待决状态、执行中追加输入及 SQLite 事务交接。模型工具经 core 内的 ToolRuntime 提交，后台整理 Job 使用独立受限身份。[持久化与协议设计](docs/PERSISTENCE.md) 接续这一层，给出取舍、全表读写矩阵和逐事务核对；[SQLite schema](src/store/schema.sql) 与 [TypeScript 协议](src/contracts/protocols.ts) 是本轮可检查的设计产物，尚无 ORM、Repository 或完整服务实现。角色间的工具调用与两家交易所接入仍待实现验证。现行词汇映射见[术语表](docs/glossary.md)。

General 的全局讨论、账户查询与健康使用独立 conversation scope，不为普通查询创建交易 Session。当前 persistence v0.1.3 提供 30 张 STRICT 表、证据/更正领域协议、用户界定新轮次的归属协议，以及持久健康置顶选择与 Outbox 操作。当前补丁另补静默/非提案完成、保留原项身份的删除、模型 active input 持久绑定与恢复、Watch 取消/替换及固定后台结果入口；外部事实首次归属与原发送来源分别说明。General 不获得交易确认、绑定或归属权限；业务 handler 尚未实现。

现行文档的分工与阶段见 [文档索引](docs/README.md)，开发规则见 [CLAUDE.md](CLAUDE.md)。

## 开发验证

[mise.toml](mise.toml) 固定 Node.js 24 与 pnpm；[package.json](package.json) 和 [pnpm-lock.yaml](pnpm-lock.yaml) 固定开发依赖。在仓库根目录执行：

```sh
mise trust mise.toml
mise install
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm check
```

`pnpm typecheck` 检查源码、协议声明及类型正负样例，保留 NodeNext ESM、strict、exactOptionalPropertyTypes 与 noUncheckedIndexedAccess。`pnpm test:db` 执行 SQLite schema、文件竞争和恢复测试。`pnpm test:bootstrap` 验证协议解析与角色配置。`pnpm test:cli` 验证[只读调试命令](src/cli/README.md)。`pnpm test:recovery` 验证 Inbox 和 Run 的并发与故障恢复。`pnpm check` 运行类型检查和这四组测试。tsx 只负责运行 TypeScript，不代替类型检查。

## 入口骨架

Node.js 24.13.1、pnpm 10.29.2、TypeScript 5.9.3、tsx 4.23.15 保持不变。init 新增的 Zod 固定为 4.6.7。当前直接运行 TS 源码，不提供 dist 构建或可部署服务。

```sh
mise exec -- pnpm dev --help
mise exec -- pnpm dev --roles=core,agent
mise exec -- pnpm start:core
mise exec -- pnpm start:agent
mise exec -- pnpm start:reconciler
```

`--help` 输出用途与骨架状态并以 0 退出。`--roles=` 接受 `core`、`agent` 和 `reconciler` 的任意非空、无重复组合。`dev` 和 `start:*` 先校验所选角色的配置。配置合法时，当前所有组合仍会在创建任何角色进程前整体报 `bootstrap not implemented`，以 1 退出。环境变量和子进程的约定见[角色启动配置](src/bootstrap/README.md#进程边界)。

## 当前目录

```text
src/
  contracts/          protocols.ts：唯一纯类型与 declare 协议
  store/              schema.sql：唯一 DDL；db.ts：SQLite 文件连接
  bootstrap/          main.ts、options.ts、core.ts、agent.ts、reconciler.ts
  cli/                只读 inspect 命令
  runtime/            Inbox 接收与 Run 生命周期
  tool_runtime/       core 内受限工具
  trading/            交易领域
  agent/              模型步骤与 checkpoint 恢复
  watch/              观察与 timer
  context/            证据、读取视图与整理
  delivery/           Outbox 与交付
  adapters/
    telegram/
    http/
    exchanges/
      hyperliquid/
      backpack/
    llm/
desktop/              未来独立 Rust + Ely / GPUI 工程说明
ops/                  运维边界说明，引用根 .env.example
tests/
  contracts/          类型正负例与 bootstrap 测试
  db/                 schema、SQLite Worker 和故障恢复测试
  cli/                只读调试命令测试
  recovery/           Inbox 与 Run 双进程及故障恢复测试
  scenarios/          后续真实场景回放说明
```

[SQLite 文件连接](src/store/README.md) 说明如何打开数据库、注册本地事务和恢复未知结果。角色装配和业务工具仍待实现。HTTP 框架、Decimal 与 SDK 仍待选。agent 可以有 LLM 配置但不能持交易所凭据；reconciler 只读交易所，但须通过业务接口写核对事实。runtime 负责编排，trading 和 delivery 保留各自职责。

持久化说明位于 `docs/PERSISTENCE.md`，旧图仅本地保留并忽略。SQL 与协议按原字节迁入 src，原 37 项验证仍对应既有 SHA，bootstrap 检查另计。场景目录尚无测试。U1–U12 是用户消息编号。检查通过不等于真实模型、渠道或交易所接入验收。
