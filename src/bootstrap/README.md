# 启动 core 和 agent

用 `pnpm start:core` 启动 core。为 `HRAFN_DB_PATH` 指定隔离 SQLite 文件的绝对路径。父目录须已存在。core 缺少该变量时在创建角色进程前退出。

| 配置 | 默认与用途 |
| --- | --- |
| `HRAFN_DB_PATH` | 必填。core 打开这一个 SQLite 文件，首次启动创建空库和 General scope。 |
| `API_AUTH_TOKEN` | 普通 API 认证。缺失时禁用普通请求。 |
| `API_HOST`, `API_PORT` | 调试 API 限定 `127.0.0.1`，端口默认 `8000`。 |
| `CONFIG_AUTH_TOKEN` | 单独启用管理接口，须与普通 API 及工具令牌不同。 |
| `HRAFN_TELEGRAM_CREDENTIAL_REF`, `TELEGRAM_ALLOWED_CHAT_IDS`, `TELEGRAM_ALLOWED_USER_IDS` | 可选启动配置。使用时同时设置三项，名单用逗号分隔。也可用管理命令配置渠道。 |
| `TELEGRAM_HEALTH_CHAT_ID`, `TELEGRAM_HEALTH_TOPIC_ID` | 首次健康设置的可选目标。chat 必须在白名单内。省略 Topic 时使用 General。 |
| `TELEGRAM_PINNED_STATUS` | 健康目标明确时的首次启用默认值，默认为 `true`。重启使用 SQLite 中的持久选择。 |

本机命令见 [CLI](../cli/README.md)。服务接入限制见 [HTTP](../adapters/http/README.md) 和 [Telegram](../adapters/telegram/README.md)。

## 进程边界

运行 `mise exec -- pnpm dev --roles=core,agent` 启动两个子进程。也可分别运行 `pnpm start:core` 和 `pnpm start:agent`。`main.ts` 在创建进程前校验全部选定角色。停止 core 后，可用原 `HRAFN_DB_PATH` 启动 `pnpm start:reconciler`，按原账户和客户端标识查询未决订单。先选择核对来源。

- [本机模拟执行](../../docs/SIMULATED_EXECUTION.md)使用 `HRAFN_SIM_READ_PORT` 和 `HRAFN_SIM_READ_TOKEN` 核对。模拟发送另由 core 使用 `HRAFN_SIM_SEND_PORT` 和 `HRAFN_SIM_SEND_TOKEN`。
- [Hyperliquid 测试网](../../docs/HL_TESTNET.md#核对与恢复)使用 `HRAFN_HL_TESTNET_READ` 核对。不能同时配置模拟器读取。独立核对进程不持有签名权限。测试网执行默认关闭，只有显式启用的 core 才能在原授权范围内处理逐项批准的订单。

- [Hyperliquid 主网子账户](../../docs/HL_MAINNET.md)使用 `HRAFN_HL_MAINNET_READ` 开启账户订阅与核对。发单另需 `HRAFN_HL_MAINNET_EXECUTE=true` 和限时 `HRAFN_HL_MAINNET_GRANT`。成交回报用 `HRAFN_HL_MAINNET_NOTIFY=true` 送回原话题。

只观察公开行情时，给 core 设置 `HRAFN_MARKET=hyperliquid` 即可选择主网数据源。账户读取、绑定和交易各有独立配置。不要将交易配置传给 agent。

要停止测试网发送，关闭启用了执行的 core，确认它已退出。从启动环境移除测试网执行授权配置，将 `HRAFN_HL_TESTNET_EXECUTE` 设为 `false`。保留原库及独立的读取配置，按[核对与恢复](../../docs/HL_TESTNET.md#核对与恢复)运行核对进程。用 [CLI](../cli/README.md#inspect-a-database) 的 `inspect --execution --db <path>` 查看汇总计数。`order_attempts.unknown` 包含失联或核对结果未知的尝试。该命令不列出订单标识，逐单核对时请使用原订单记录中的标识查询交易所。停发不会撤销交易所已有挂单。提交结果未知时，保留原尝试并继续查询，避免重新提交。

General 和 [Session 对话](../../docs/SESSION_CONVERSATION.md)都需要 core 和 agent。只启动 core 时仍能收件、发送固定提醒，并通过 HTTP 或 CLI 保存结构化讨论。Telegram 聊天和用户获授权后，新普通 Topic 的首条独立文本会自动创建 Session，无需预先配置路由。普通文本等 agent 纳入 Run 后才能查到模型处理进度。恢复时让两个角色使用原库，按原请求 ID 查结果。

两个角色共享 `HRAFN_DB_PATH`、`TOOL_RUNTIME_PORT` 和 `TOOL_RUNTIME_TOKEN`。core 单独运行时可同时省略后两项以禁用工具服务。工具端口与令牌须和外部 API 分开。只有 core 接收 API 与 Telegram 配置。

模型 Worker 只接收数据库路径和内部通道配置。它领取 Run、续租、维护 Checkpoint、编排工具。每次调用前，Worker 把领取信息、`model_call_ref` 和 `core_instance` 交给 [Core Model Invoker](model-invoker.ts)。Core 用实例锁、当前渠道授权、输入快照和 Run 绑定校验该请求，从 [Provider Registry](../config/providers.ts) 读取当次密钥，再交给 [Messages Adapter](../adapters/llm/README.md)。Worker 无法通过此接口提交 URL、认证头或管理命令。

三个角色仍信任同一 UID 下的代码。环境白名单和受限 IPC 约束正常调用。能以该 UID 任意运行代码的进程仍能读文件或修改共享 SQLite。只将管理令牌交给获授权的本地客户端或外部管理 Agent。不要交给模型 Worker 或放入对话。

## 业务凭据与升级

Linux 默认目录为 `$XDG_CONFIG_HOME/hrafn`，变量未设或为相对路径时用 `~/.config/hrafn`。macOS 使用 `~/Library/Application Support/Hrafn`。服务端可给 Core 设置规范绝对路径 `HRAFN_CONFIG_DIR`。目录及用途子目录须为当前用户所有、权限 `0700`。上级须归当前用户或 root 所有，共享可写上级须有 sticky bit。路径不接受符号链接。每个 `provider/<name>.json`、`exchange/<id>.json`、`telegram/<id>.json` 是单链接、权限 `0600` 的明文文件。目录与 SQLite 分开保护和备份，勿加入版本库。写入使用同目录临时文件和原子替换。

1. 新安装先配置数据库、API 与内部通道，启动 Core。用[凭据 CLI](../cli/README.md#manage-business-credentials) 添加 Provider、需要的交易所账号和 Telegram Bot。一次添加 Provider 即包含地址、协议、完整模型 ID、参数和 Key。Omarchy 上把地址指向本机 Magpie，保留经 Tailscale 到 Mac Remote 的既有转发和完整模型前缀。直连使用 HTTPS。两者都用 `messages`。
2. 用 [model use](../cli/README.md#select-a-messages-model) 预览并确认全局选择，可给 Session 单独选择或清除覆盖。确认立即保存，无需等待 Worker。检查 `config status model` 后启动 agent。只有显式确认 `provider test` 才请求测试。Telegram 另用 [channel](../cli/README.md#manage-the-telegram-channel) 选择引用、配置许可并启用。交易所保留[独立读取授权](../../docs/READ_ONLY_FACTS.md)和[测试网授权](../../docs/HL_TESTNET.md)。
3. 换钥用同一标识执行 `rotate`。下一次相关请求重新读取文件。在途请求已交给网络层。下游拒绝时只返回脱敏结果，由用户决定修正、重试或换模型。删后重建同名 Provider 会生成新引用，不能接管旧 Run。

### 从旧配置迁移

1. 先让只绑定旧环境指纹的 Run 完成。停止全部旧角色，分别保护数据库及旧私有文件。升级所有角色后再启动，禁止混版。自动迁移只保留 SQLite 中已采用的选择和历史回执，未采用的旧候选不会生效。没有自动读取旧密钥的过程。
2. 移除旧 Agent 的 `ANTHROPIC_*`、`LLM_*`、`HRAFN_AGENT_SECRET_DIR`、`HRAFN_MODEL_CREDENTIAL_REF` 和两端的 `HRAFN_AGENT_CONFIG_PORT`。用新 Core 的管理入口重新添加 Provider，确认全局和 Session 选择。若须接续已有引用的 Run，在启动 Worker 前由所有者离线迁入完整的 [Provider 文件](../config/providers.ts)，在 `provider/<name>.json` 中使用[新增 Provider 的输入结构](../cli/README.md#select-a-messages-model)，补上与文件名相同的 `name`、原 UUID `credential_ref`、正整数 `version` 和布尔值 `enabled`。原地址、协议、对应模型和参数范围须能匹配原绑定。保留已停用状态。已绑定的旧目标无法匹配时停止派发，不能用新默认替代。只剩环境指纹的旧绑定不能还原。
3. 将原 `HRAFN_BP_READ_REF` 作为 Backpack 凭据 ID，用原账号标识和只读密钥创建记录。移除 `BACKPACK_ACCOUNT_ID`、`BACKPACK_API_KEY`、`BACKPACK_API_SECRET` 和旧引用变量。把原 `HRAFN_HL_TESTNET_SIGNING_KEY` 迁入对应签名地址的记录并从环境移除。核对进程仅使用自己的读取授权。无签名权限的 Hyperliquid 地址查询仍可沿用原启动配置或通过 `config import exchange` 导入。
4. 将旧 `TELEGRAM_BOT_TOKEN` 或原 `<数据库路径>.telegram-secrets/<ref>` 文件迁入同 Bot 的记录，回放地址用 `api_base`，移除旧 Token 和 `TELEGRAM_API_BASE_URL` 环境项。已有渠道保留原引用。首次启用可用 `channel rotate` 选择新引用并配置许可。用 `channel status` 检查投递配置。核实迁移结果后按自己的密钥保管流程处理旧副本。
