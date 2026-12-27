![Hrafn 横幅，渡鸦俯瞰山脊与行情图](docs/assets/hrafn-banner.svg)

# Hrafn

[English](README.en.md) · 简体中文

Hrafn 是为个人主观交易设计的常驻 AI 助手。你可以在 Telegram 里记下为什么关注一次回撤，安排收盘后复查，再回到原话题，对照当时的判断和后来的成交。TypeScript 后端用 SQLite 保存会话、提醒和交易记录。即使你关闭客户端，后端仍能按时提醒你。

**默认不发单。** 在 General 或原话题里可以查询 Hyperliquid 主网公开行情。[测试网执行](docs/HL_TESTNET.md)需要单独启用和限时授权。逐项批准时，使用原提案上的确认按钮或[经认证的 HTTP 请求](docs/ORDER_PROPOSALS.md#在本机读取和选择)。文字回复无法批准测试网订单。

Hyperliquid 测试网已实测挂单、撤单、开仓和减仓。旧版曾漏记止盈成交。修复后五轮测试中，四轮止损平仓，一轮止盈平仓。十笔成交全部入账，原话题收到十条成交通知。部分成交后的保护数量和子单拒绝时的告警仍待实测。[主网子账户交易](docs/HL_MAINNET.md)需单独授权并在 Telegram 原卡逐项批准。已实测挂撤、开仓、只减仓平仓，账户 WS 收到两笔成交并送达原话题。公开盘口断流后能自动恢复，长期稳定性和正常关闭仍待验证。Backpack 仍处于离线订单回放阶段。[查看分项验收记录](docs/BACKEND_ACCEPTANCE.md#个人内测验收)

## 主要能力

- **持续对话**　在 General 里讨论市场。为一套交易系统创建专属会话，在同一话题里跟进多轮交易，保留每轮采用的规则和判断依据。
- **行情与账户**　启用[公开行情](docs/HL_MARKET.md)后可查 BTC、ETH 和 SOL 的已收盘 K 线和市场快照。查看持仓与挂单还需要[账户读取授权](docs/READ_ONLY_FACTS.md)和[会话绑定](docs/SESSION_BINDINGS.md)。
- **观察与复议**　用 [Watch](docs/SESSION_WATCH.md) 跟踪价位穿越或收盘。同一会话里同时收盘的周期合并评估，可以保持静默。开启测试网通知后，已核实的成交、保证金取消和保护单拒绝仍会独立通知。到期复议只重开讨论。
- **逐项确认**　对同一份[订单提案](docs/ORDER_PROPOSALS.md)中的不同项分别批准、拒绝或暂缓。你可以先用[本机模拟器](docs/SIMULATED_EXECUTION.md)演练，随后在原话题查看结果。
- **交易回顾**　一轮交易可以包含多个币种。Hrafn 核实所有仓位都已平仓后，会生成本轮回顾。在原话题问“最近结束的一轮交易表现如何？”，也可以[对照多轮交易](docs/TRADING_EPISODES.md)。

## 快速开始

先安装 [mise](https://mise.jdx.dev/getting-started.html)。[项目配置](mise.toml)固定了 Node.js 24.13.1 和 pnpm 10.29.2。下面的回放使用临时数据库和本机模拟器，无需模型密钥、Telegram 机器人或交易所账户。

```bash
git clone https://github.com/HoYiShui/hrafn.git
cd hrafn
mise trust mise.toml
mise install
mise exec -- pnpm install --frozen-lockfile
mise exec -- .cursor/skills/verify-hrafn/verify episodes
```

[三币回放](.cursor/skills/verify-hrafn/features/episodes.md)模拟在同一轮里做空 BTC、ETH 和 SOL，再分批平仓。只剩 SOL 时，这一轮仍在进行。全部平仓后才生成回顾。

输出包含 `episodes replay_pass=3 skipped=0 cancelled=0 cleanup=ok` 和 `scratch cleanup=ok`，表示三项检查通过，临时目录已清理。

想查一条提醒为什么没发，可以运行 `mise exec -- .cursor/skills/verify-hrafn/verify inspect`。这组[离线诊断](.cursor/skills/verify-hrafn/features/inspect.md)演示如何区分没有触发、主动静默和投递失败。

<a name="入口骨架"></a>

启动 Core 后，用[凭据 CLI](src/cli/README.md#manage-business-credentials) 添加 Messages Provider 并选模。Omarchy 上使用[本机 Magpie](https://github.com/yetone/magpie) 地址（通常为 `http://127.0.0.1:3425`），保留完整模型 ID 和 Remote 前缀。由 Magpie 沿原 Tailscale 路径转发到 Mac。直连 HTTPS 服务也使用同一个 Adapter。

要自己发消息，先按[启动配置](src/bootstrap/README.md)设置数据库、工具通道和模型认证。选择 [Telegram](src/adapters/telegram/README.md) 或 [CLI](docs/SESSION_CONVERSATION.md#在本机发送一条合成消息) 并配置对应入口，再运行 `mise exec -- pnpm dev --roles=core,agent`。在已授权的新普通 Topic 直接发“帮我分析这次回撤”，首条普通文本会自动建立 Session 并开始对话。General 用于全局对话。需要确认时，核对后点[原卡片的按钮](docs/SESSION_CONVERSATION.md#在-telegram-继续讨论)。

## 架构

```mermaid
flowchart TD
  Clients["Telegram · CLI / HTTP"] <--> Core["core · 收件、授权与投递"]
  Core <-->|ToolRuntime + Model Invoker| Agent["agent · 处理对话"]
  Core <--> DB[("SQLite · 会话、提醒与成交")]
  Core -->|已批准且启用模拟| Simulator["本机模拟交易所"]
  Core -->|限时授权并逐项批准| Testnet["Hyperliquid 测试网"]
  Testnet -->|只读查询结果| Reconciler
  Core <-->|Messages| Model["语言模型"]
  Agent <-->|输入与检查点| DB
  DB <-->|核对任务与结果| Reconciler["reconciler · 独立核对"]
  Simulator -->|只读查询结果| Reconciler

  classDef edgeNode fill:#FFF1D6,stroke:#B97727,color:#432E17
  classDef role fill:#142E40,stroke:#528D9A,color:#FFFFFF
  classDef state fill:#D8F2EB,stroke:#358679,color:#133E3A
  class Clients,Model,Simulator,Testnet edgeNode
  class Core,Agent,Reconciler role
  class DB state
```

`core` 先把消息写入 Inbox，再返回收件回执。`agent` 从检查点接续对话，通过 `core` 的受限工具提交结果，不持有业务凭据。`core` 通过 Outbox 向 Telegram 投递回复，CLI 可凭原请求 ID 查询结果。

模拟提交后如果回执丢失，`reconciler` 可以在 `core` 停机时按原订单标识查证。它只能查询和记录结果，不能补发订单。

[架构设计](docs/Architecture.md) · [持久化](docs/PERSISTENCE.md) · [运维与恢复](ops/README.md) · [文档索引](docs/README.md)

<a name="当前目录"></a>

<details>
<summary>代码目录</summary>

- 消息与工具　[入口配置](src/bootstrap/README.md) · [渠道适配](src/adapters/README.md) · [运行时](src/runtime/README.md) · [模型对话](src/agent/README.md) · [工具网关](src/tool_runtime/README.md) · [投递](src/delivery/README.md)
- 交易与数据　[交易逻辑](src/trading/README.md) · [提醒](src/watch/README.md) · [上下文](src/context/README.md) · [协议](src/contracts/README.md) · [SQLite](src/store/README.md)

</details>

### 本地调试

运行 `mise exec -- pnpm --silent hrafn --help` 查看[调试命令](src/cli/README.md)。断线后用 `receipt` 确认是否收件，用 `result` 查询回复与投递状态。排查单次会话时，可从独立备份[导出脱敏摘要](ops/TRACE_EXPORT.md)。

## 开发验证

```bash
mise exec -- pnpm check
```

`check` 依次执行类型检查、数据库、启动配置、CLI、[故障恢复](tests/recovery/README.md)和[场景测试](tests/scenarios/README.md)。真实 Telegram 投递、交易所接入和目标主机恢复的验证进度见[后端验收清单](docs/BACKEND_ACCEPTANCE.md)。

<a name="联调-general-对话"></a>

<details>
<summary>联调 General 对话</summary>

运行 `mise exec -- pnpm test:general`。测试启动独立的 `core` 和 `agent` 进程，使用临时库和本机 Messages、Telegram 替身，检查消息收发、下游失败和进程中断恢复。详见 [General 回放](tests/recovery/README.md#06-general-回放)。

手动联调时，先在干净的终端启动本机 Messages 回放服务，把 `REPLAY_PORT` 设为它的监听端口。以下配置只使用一次性测试值。

```bash
export HRAFN_DB_PATH="$(cd "$(mktemp -d)" && pwd -P)/general.sqlite"
export API_PORT=8000 TOOL_RUNTIME_PORT=8001
export API_AUTH_TOKEN="$(openssl rand -hex 32)"
export TOOL_RUNTIME_TOKEN="$(openssl rand -hex 32)"
export CONFIG_AUTH_TOKEN="$(openssl rand -hex 32)"
export HRAFN_CONFIG_DIR="${HRAFN_DB_PATH}.config"
mise exec -- pnpm dev --roles=core,agent
```

另开一个共享相同端口和两份 API 令牌的终端，按[选模步骤](src/cli/README.md#select-a-messages-model)添加并选择 Provider。基址填 `http://127.0.0.1:<REPLAY_PORT>`，填入一次性合成密钥，模型 ID 用 `synthetic-messages`。发送消息后可用原请求 ID 再查结果。

```bash
printf '%s' '服务状态怎么样？' | mise exec -- pnpm --silent hrafn send --request-id demo-1
mise exec -- pnpm --silent hrafn receipt --request-id demo-1
mise exec -- pnpm --silent hrafn result --request-id demo-1
```

</details>
