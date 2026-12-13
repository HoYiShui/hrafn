# hrafn

hrafn 是服务个人主观交易的持续协作 agent。它围绕用户的交易系统与交易轮次理解意图、整理并确认交易系统，获取可用行情与账户 context，主动提醒相关变化，记录讨论理由和未来分支。市场分歧与证据不足需要如实分析，由用户知情决定；具体账户操作仍须独立批准，并检查必要执行事实。

交易系统（TradingSystem）是有独立业务身份的可复用方法，SystemVersion 归属该系统；Session 是持久会话与确认入口，一个系统对应一个活跃 Session。相关 event 唤醒 Session，恢复上下文并处理，再经 sendmessage API 向用户发消息。这里描述产品行为，不代表已核实 Claude Code 的具体 API 实现。每个 Session 同时至多一个 ongoing 交易轮次（Trading Episode），可保留多个历史已结束轮次。一轮可包含多个 open positions 及多次订单和成交，本轮所有 positions 已核实全平即结束；后续同 Session 的新 position 通常开始下一轮。轮次结束无需关闭或重新激活 Session，也无需在结束 Session 前转交研究事项。概念定义见 [PRD 核心概念与职责](docs/PRD.md#4-核心概念与职责)。

按 PRD 文档 0.16（产品仍为 v0.1），新建交易 Session 时，hrafn 即主动用自然语言询问选择账户，再结构化确认，不等首份订单提案才绑定。可观察多个账户，但一个交易 Session 只绑定一个独占账户或子账户，同一账户不能双重绑定。允许非空账户接入，说明已有仓位和订单对执行分析的影响，不另设清仓门槛或逐仓审批。空仓不自动释放绑定。按本轮确认的规则，占用账户的新绑定请求直接拒绝，用户须显式解绑后再绑定，不提供自动抢占或原子换绑。transcript 与持久记录保留历史账户交易 context，旧单继续按原归属跟进。带仓或余单的历史讨论见 [W06 代表路径](docs/UseCaseAnalysis.md#path-w06)，本轮收敛后的流程以 [Architecture §4.3.2](docs/Architecture.md#432-账户占用显式解绑与提交) 为准；不另设清仓门槛，也不假定静默迁仓。

理想主线由行情 event 唤醒 Session，主动提出开仓建议；订单仍须用户独立结构化确认，不自动开仓。换另一系统分叉时，旧 Session、轮次和有效跟进保留，旧系统相关 event 继续唤醒。每轮结束后自动提供简短 recap，也可主动请求或合并多轮，不阻挡下一轮。系统改进仍经独立 proposal 确认后才修改规则。默认交易通过 hrafn 执行；遇到外部人工操作等异常来源，主动请用户 human review 界定交易轮次，不自动归入当前或下一轮，也不忽略敞口。

现行技术基线见 [TechStack](docs/TechStack.md)。独立 agent 后端规划在另一台个人电脑或云端常驻，负责工具、监控、memory、执行状态与权威数据。首版按只有 Telegram 也可独立使用设计，不以桌面交付为前置。保留独立后端 API，以及 Rust + Ely / GPUI 未来桌面方向；未来两端共享同一交易系统的 Session 和批准对象。

仓库保存产品与设计文档、参考场景，尚未实现完整产品。本地 `experiments/` 中的架构与模型工具循环实验不纳入版本控制，也不构成当前实现基线。场景原始附件不随当前版本提供，既有验证记录只描述当时工作。

[交易轮次和回顾](docs/TRADING_EPISODES.md)说明如何查询一轮或多轮交易、核实成交归属并处理更正。两家交易所的交易写入只做了本机合成回放。用[运维手册](ops/README.md)演练备份恢复和服务重连，在[后端验收清单](docs/BACKEND_ACCEPTANCE.md)查看各项实测范围。

[运行时](src/runtime/README.md) 已实现 Inbox 持久接收、Run 认领、续租和收尾。[General 对话](src/agent/README.md) 通过 Anthropic Messages 请求模型，用 core 的 [ToolRuntime](src/tool_runtime/README.md) 查询健康或完成输入。Telegram 经 Outbox 投递，HTTP 客户端按请求 ID 查回结果。[恢复验收](tests/recovery/README.md) 使用本机合成服务。06 用真实模型和 Telegram 验证过一次 General 健康查询，重启后仍能查回原回复。09 验证了客户端退出后固定提醒仍能送达原话题。[09 联调记录](tests/scenarios/README.md#09-持续跟进)

业务阅读入口为 [产品需求 PRD](docs/PRD.md)、[领域模型 DomainModel](docs/DomainModel.md)、[技术选型 TechStack](docs/TechStack.md) 和 [演进方向 ROADMAP](docs/ROADMAP.md)。[首个交易轮次的参考场景](docs/UsageScenario.md) 区分真实历史证据、推导数据与模拟交互；其中 if 线是共同设计的假设分支，止于模拟批准，不能当作历史成交或真实接入验收。该场景的 BTC、ETH、SOL 三个空头仓位属于同一交易轮次，任意一个尚未平仓，整轮仍为 ongoing；单个仓位退出不代表整轮结束。

[用例分析 UseCaseAnalysis](docs/UseCaseAnalysis.md) 已按 W01 至 W11 补齐本层关键交互的代表时序，并维护 PRD 对应表、实现设计问题与真实验证缺口。代表路径已写出不等于产品已实现或验收通过。[领域模型 DomainModel](docs/DomainModel.md) 的 0.2 草稿接续这一层，定义稳定身份、生命周期、修改责任及跨对象约束。[后端系统设计稿 Architecture](docs/Architecture.md) 继续提出模块职责、关键内部接口、事务与并发恢复方案，以文字稿为准。旧版交互图仅在保留该文件的本机可查看，不纳入版本化文档，也不是权威依据。设计稿 0.7.3 确定 TypeScript + Node.js、精细接续、显式解绑、WS 生命周期、确认屏障与独立 reconciler，并在 [运行时协作协议](docs/Architecture.md#42-run-生命周期与输入接续协议) 中规定短 Run、跨 Run 待决状态、执行中追加输入及 SQLite 事务交接。模型工具经 core 内的 ToolRuntime 提交，后台整理 Job 使用独立受限身份。[持久化与协议设计](docs/PERSISTENCE.md) 接续这一层，给出取舍、全表读写矩阵和逐事务核对；[SQLite schema](src/store/schema.sql) 与 [TypeScript 协议](src/contracts/protocols.ts) 是本轮可检查的设计产物，尚无 ORM、Repository 或完整服务实现。General 和 Session 均通过 core 调用受限工具。core 已接入 Session 的结构化确认和合成账户绑定。08 已提供只读行情和账户事实。交易所真实接入仍待验收。现行词汇映射见[术语表](docs/glossary.md)。

General 的全局讨论、账户查询与健康使用独立 conversation scope，不为普通查询创建交易 Session。当前 persistence v0.1.3 提供 30 张 STRICT 表、证据/更正领域协议、用户界定新轮次的归属协议，以及持久健康置顶选择与 Outbox 操作。当前补丁另补静默/非提案完成、保留原项身份的删除、模型 active input 持久绑定与恢复、Watch 取消/替换及固定后台结果入口；外部事实首次归属与原发送来源分别说明。General 只拥有非交易权限。系统确认和账户绑定由 Session 的结构化入口处理。

现行文档的分工与阶段见 [文档索引](docs/README.md)，开发规则见 [CLAUDE.md](CLAUDE.md)。

## 开发验证

[mise.toml](mise.toml) 固定 Node.js 24 与 pnpm；[package.json](package.json) 和 [pnpm-lock.yaml](pnpm-lock.yaml) 固定开发依赖。在仓库根目录执行：

```sh
mise trust mise.toml
mise install
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm check
```

`pnpm typecheck` 检查源码、协议声明及类型正负样例，保留 NodeNext ESM、strict、exactOptionalPropertyTypes 与 noUncheckedIndexedAccess。`pnpm test:db` 执行 SQLite schema、文件竞争和恢复测试。`pnpm test:bootstrap` 验证协议解析与角色配置。`pnpm test:cli` 验证[只读调试命令](src/cli/README.md)。`pnpm test:recovery` 验证 Inbox 和 Run 的并发与故障恢复。`pnpm test:scenarios` 验证本机 HTTP、Telegram 与投递。`pnpm check` 运行类型检查和以上五组测试。tsx 只负责运行 TypeScript，类型检查由 tsc 执行。

## 在本机确认交易系统和独占账户

在独立 core 上分别确认系统和合成账户绑定，再显式解绑并查询历史。运行 `mise exec -- pnpm test:bindings` 验证回环 HTTP、Telegram Topic 回放、抢绑与恢复。[07 操作手册](docs/SESSION_BINDINGS.md)

在原 Telegram Topic 发送 `/binding`，可查当前绑定和代次。复制回复中的 `/unbind <binding_ref>` 查看解绑展示，核对后单独确认。[找回绑定并解绑](docs/SESSION_BINDINGS.md#找回绑定并解绑)

同一 Session 内未处理完的前序文本会阻止确认。原发送者按提示处理后，重新核对展示并确认。[处理被拒绝的确认](docs/SESSION_CONVERSATION.md#处理被拒绝的确认)

## 在本机读取行情和账户事实

已配置的账户可以通过 `hrafn account-read` 预览、授权和撤销。确认独占绑定后，使用 `hrafn facts <session_ref> --refresh` 读取 Session 事实。用 `mise exec -- pnpm test:facts` 验证授权、盘口恢复、精度和合成 Mark 回放。[08 操作手册](docs/READ_ONLY_FACTS.md)

## 在同一 Session 持续跟进

启动 core 和 agent 后，在原 Telegram Topic 发文字或直接回复固定提醒。CLI 用 `send` 提问，`receipt` 查收件，`result` 查回复。[09b 对话示例与失败恢复](docs/SESSION_CONVERSATION.md)

通过 `hrafn session <session_ref>` 读取观察、提醒和讨论历史。用同一命令提交结构化 Watch、证据和讨论。Telegram Topic 也支持 `/watches`、`/watch` 和 `/discuss`。只运行 core 也可保存结构化讨论。运行 `mise exec -- pnpm test:watch` 检查本机回放和恢复。[09 操作手册及 CLI 响应限制](docs/SESSION_WATCH.md)

## 联调 General 对话

06 的本机回放命令为 `mise exec -- pnpm test:general`。它分配临时数据库和回环端口，启动真实角色子进程和合成 Messages、Telegram 服务。无需提供凭据。

手动联调时，在干净环境准备本机 Anthropic Messages 回放服务。将 `REPLAY_PORT` 设为它监听的端口。以下命令生成一次性测试配置。不要向回放服务提供真实密钥。

```sh
export HRAFN_DB_PATH="$(mktemp -d)/general.sqlite"
export API_PORT=8000 TOOL_RUNTIME_PORT=8001
export API_AUTH_TOKEN="$(openssl rand -hex 32)"
export TOOL_RUNTIME_TOKEN="$(openssl rand -hex 32)"
export ANTHROPIC_API_KEY="$(openssl rand -hex 32)"
export ANTHROPIC_BASE_URL="http://127.0.0.1:${REPLAY_PORT:?set local replay port}"
export LLM_MODEL=synthetic-messages LLM_TIMEOUT_MS=30000
mise exec -- pnpm dev --roles=core,agent
```

分开启动可在共享上述配置的两个终端分别运行 `mise exec -- pnpm start:core` 和 `mise exec -- pnpm start:agent`。两者共用数据库和内部工具配置。core 可单独运行 05 入口，省略两个 `TOOL_RUNTIME_*` 变量即关闭内部监听。外部 API 和内部工具均只监听 `127.0.0.1`，使用不同端口和令牌。[本机模拟执行与独立核对](docs/SIMULATED_EXECUTION.md)默认关闭。`pnpm start:reconciler` 需要同一隔离数据库和模拟器查询配置。

在继承相同 API 配置的终端发送消息。保留请求 ID。`receipt` 返回接收回执。`result` 查询该请求的回复与交付进度，未完成时可稍后再查。

```sh
printf '%s' '现在可以查询账户吗？' | mise exec -- pnpm --silent hrafn send --request-id demo-1
mise exec -- pnpm --silent hrafn receipt --request-id demo-1
mise exec -- pnpm --silent hrafn result --request-id demo-1
```

Telegram 回放另设 `TELEGRAM_API_BASE_URL=http://127.0.0.1:<端口>`、合成机器人凭据和用户及聊天白名单。用 `result --request-id=<聊天ID>:<更新ID> --telegram-user <用户ID>` 查询原输入。详见 [CLI](src/cli/README.md) 和 [角色启动配置](src/bootstrap/README.md)。General 讨论和查询健康。账户与行情通过独立的 Session 事实入口读取。

## 当前目录

```text
src/
  contracts/          protocols.ts：唯一纯类型与 declare 协议
  store/              schema.sql：唯一 DDL；db.ts：SQLite 文件连接
  bootstrap/          main.ts、options.ts、core.ts、agent.ts、reconciler.ts
  cli/                只读 inspect 与 HTTP 调试客户端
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
  scenarios/          本机 HTTP、Telegram 和投递回放
```

[SQLite 文件连接](src/store/README.md) 说明如何打开数据库、注册本地事务和恢复未知结果。core 使用 `node:http` 提供本机入口。只读 adapter 使用 Node HTTP、`ws` 和 `decimal.js`。agent 仅接收自身运行和模型配置。reconciler 只读交易所，通过业务接口写核对事实。runtime 负责编排，trading 和 delivery 保留各自职责。

持久化说明见 [PERSISTENCE](docs/PERSISTENCE.md)。可运行的本机会话和断线恢复验证见 [场景说明](tests/scenarios/README.md)。真实模型、Telegram 群和交易所接入另行验收。
