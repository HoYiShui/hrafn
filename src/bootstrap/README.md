# 启动 core 和 agent

用 `pnpm start:core` 启动 core。为 `HRAFN_DB_PATH` 指定隔离 SQLite 文件的绝对路径。父目录须已存在。core 缺少该变量时在创建角色进程前退出。

| 配置 | 默认与用途 |
| --- | --- |
| `HRAFN_DB_PATH` | 必填。core 打开这一个 SQLite 文件，首次启动创建空库和 General scope。 |
| `API_AUTH_TOKEN` | 只从环境读取。缺失时禁用 API。 |
| `API_HOST`, `API_PORT` | 调试 API 限定 `127.0.0.1`，端口默认 `8000`。 |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_IDS`, `TELEGRAM_ALLOWED_USER_IDS` | 同时配置才启用 Telegram。两份名单用逗号分隔。 |
| `TELEGRAM_API_BASE_URL` | 留空使用 Bot API。合成回放可显式设置 `http://127.0.0.1:<port>`。 |
| `TELEGRAM_HEALTH_CHAT_ID`, `TELEGRAM_HEALTH_TOPIC_ID` | 首次健康设置的可选目标。chat 必须在白名单内。省略 Topic 时使用 General。 |
| `TELEGRAM_PINNED_STATUS` | 健康目标明确时的首次启用默认值，默认为 `true`。重启使用 SQLite 中的持久选择。 |

本机命令见 [CLI](../cli/README.md)。服务接入限制见 [HTTP](../adapters/http/README.md) 和 [Telegram](../adapters/telegram/README.md)。

## 进程边界

运行 `mise exec -- pnpm dev --roles=core,agent` 启动两个子进程。也可分别运行 `pnpm start:core` 和 `pnpm start:agent`。`main.ts` 在创建进程前校验全部选定角色。停止 core 后，可用原 `HRAFN_DB_PATH` 启动 `pnpm start:reconciler`，按原账户和客户端标识查询未决订单。先选择核对来源。

- [本机模拟执行](../../docs/SIMULATED_EXECUTION.md)使用 `HRAFN_SIM_READ_PORT` 和 `HRAFN_SIM_READ_TOKEN` 核对。模拟发送另由 core 使用 `HRAFN_SIM_SEND_PORT` 和 `HRAFN_SIM_SEND_TOKEN`。
- [Hyperliquid 测试网](../../docs/HL_TESTNET.md#核对与恢复)使用 `HRAFN_HL_TESTNET_READ` 核对。不能同时配置模拟器读取。独立核对进程不持有签名权限。测试网执行默认关闭，只有显式启用的 core 才能在原授权范围内处理逐项批准的订单。

只观察公开行情时，给 core 设置 `HRAFN_MARKET=hyperliquid` 即可选择主网数据源。账户读取、绑定和测试网交易各有独立配置。不要将交易配置传给 agent。

要停止测试网发送，关闭启用了执行的 core，确认它已退出。从启动环境移除测试网签名和执行授权配置，将 `HRAFN_HL_TESTNET_EXECUTE` 设为 `false`。保留原库及独立的读取配置，按[核对与恢复](../../docs/HL_TESTNET.md#核对与恢复)运行核对进程。用 [CLI](../cli/README.md#inspect-a-database) 的 `inspect --execution --db <path>` 查看汇总计数。`order_attempts.unknown` 包含失联或核对结果未知的尝试。该命令不列出订单标识，逐单核对时请使用原订单记录中的标识查询交易所。停发不会撤销交易所已有挂单。提交结果未知时，保留原尝试并继续查询，避免重新提交。

General 和 [Session 对话](../../docs/SESSION_CONVERSATION.md)都需要 core 和 agent。只启动 core 时仍能收件、发送固定提醒和保存 `/discuss`。普通文本等 agent 纳入 Run 后才能查到模型处理进度。恢复时让两个角色使用原库，按原请求 ID 查结果。

两个角色共享 `HRAFN_DB_PATH`、`TOOL_RUNTIME_PORT` 和 `TOOL_RUNTIME_TOKEN`。core 单独运行时可同时省略后两项以禁用工具服务。工具端口与令牌须和外部 API 分开。只有 core 接收 API 与 Telegram 配置。

只有 agent 接收 `ANTHROPIC_API_KEY` 和 `LLM_MODEL`，两项都必填。可用 `ANTHROPIC_BASE_URL` 和 `LLM_MODEL` 指定兼容 Anthropic Messages 的服务和模型。接入 Magpie 时，`ANTHROPIC_API_KEY` 填非敏感客户端标识。直连需要 `max_tokens` 的服务时，由操作者设置 `ANTHROPIC_MAX_TOKENS` 为正整数。该项可省略，无默认值。`LLM_TIMEOUT_MS` 默认 30000，范围为 1 至 300000 毫秒。离线测试必须指向本机回放服务，见 [General 联调](../../README.md#联调-general-对话)。

`build_role_env` 按角色筛选环境变量。core 接收已选择的只读交易所配置。agent 接收自身运行和模型配置。角色进程还接收显式设置的 `TMPDIR` 和 `TSX_DISABLE_CACHE`。角色启动时省略 `NODE_OPTIONS` 和 `NODE_V8_COVERAGE`，凭据经环境传入。[只读账户和行情配置](../../docs/READ_ONLY_FACTS.md#在本机授权和撤销)

同一个数据库文件只允许一个 core。core 和 agent 都解析数据库的真实路径，拒绝悬空链接和有多个硬链接的数据库。core 持有独立的 `.core-lock` 文件锁，直到 HTTP、轮询、Outbox 和数据库线程全部退出。

启用工具服务时，core 在同一目录排他创建 `<数据库名>.core-<随机 UUID>` 空文件，并在监听前取得该文件的 SQLite 独占锁。文件权限为 `0600`。独立启动的 agent 也只需同一数据库路径和原有工具通道配置。agent 按回包中的 UUID 只读探测对应文件的锁，不打开 `.core-lock`。这要求两个角色使用支持本机 SQLite 文件锁的同一文件系统。请保留运行中的数据文件和锁文件。

`SIGINT`、`SIGTERM` 或分发者的 IPC 断开会先释放实例锁，再等待在途调用结束。正常关闭仅清理本次创建且身份未变的空文件。强杀可能留下空文件，操作系统已释放其锁。下次启动使用新 UUID，不扫描或覆盖旧文件。
