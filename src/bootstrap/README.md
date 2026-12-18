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

从启动环境选择模型时，agent 需要 `LLM_MODEL`。旧配置使用 `ANTHROPIC_API_KEY`，可用 `ANTHROPIC_BASE_URL` 指定兼容 Anthropic Messages 的服务，省略时沿用 SDK 默认地址。接入 Magpie 时，`ANTHROPIC_API_KEY` 填非敏感客户端标识。直连需要 `max_tokens` 的服务时，将 `ANTHROPIC_MAX_TOKENS` 设为正整数。该项可省略，无默认值。`LLM_TIMEOUT_MS` 默认 30000，范围为 1 至 300000 毫秒。离线测试须指向本机回放服务，见 [General 联调](../../README.md#联调-general-对话)。

`build_role_env` 按角色筛选环境变量。core 接收已选择的只读交易所配置。agent 接收自身运行和模型配置。角色进程还接收显式设置的 `TMPDIR` 和 `TSX_DISABLE_CACHE`。角色启动时省略 `NODE_OPTIONS` 和 `NODE_V8_COVERAGE`。选用凭据引用时，父进程校验配置形状，agent 子进程在打开业务库和报告 `agent_ready` 前检查登记记录。[只读账户和行情配置](../../docs/READ_ONLY_FACTS.md#在本机授权和撤销)

同一个数据库文件只允许一个 core。core 和 agent 都解析数据库的真实路径，拒绝悬空链接和有多个硬链接的数据库。core 持有独立的 `.core-lock` 文件锁，直到 HTTP、轮询、Outbox 和数据库线程全部退出。

启用工具服务时，core 在同一目录排他创建 `<数据库名>.core-<随机 UUID>` 空文件，并在监听前取得该文件的 SQLite 独占锁。文件权限为 `0600`。独立启动的 agent 也只需同一数据库路径和原有工具通道配置。agent 按回包中的 UUID 只读探测对应文件的锁，不打开 `.core-lock`。这要求两个角色使用支持本机 SQLite 文件锁的同一文件系统。请保留运行中的数据文件和锁文件。

`SIGINT`、`SIGTERM` 或分发者的 IPC 断开会先释放实例锁，再等待在途调用结束。正常关闭仅清理本次创建且身份未变的空文件。强杀可能留下空文件，操作系统已释放其锁。下次启动使用新 UUID，不扫描或覆盖旧文件。

## Agent 模型凭据引用

在运行 agent 的主机上，以 agent 服务账号执行本机管理命令。先在业务库目录之外建立私有目录，将绝对路径设为 `HRAFN_AGENT_SECRET_DIR`。目录须由该账号拥有、权限为 `0700`，其上级须由该账号或 root 拥有。上级若允许其他用户写入，须有 sticky bit。路径各层须为真实目录。凭据文件使用 `0600`，读取时拒绝符号链接、硬链接和权限不符的文件。

1. 在后端主机的受信任终端中，运行 `mise exec -- pnpm --silent agent:credential register --interactive`。依次输入 Messages 服务基础地址和密钥，每项按 Enter 提交。两项均隐藏输入。按 Ctrl-C 或 Ctrl-D 可取消，提交密钥前取消会退出且不写记录。命令要求标准输入和标准错误连接到 TTY。请等待对应提示再输入，且只使用不会记录键盘输入的终端。
2. 自动部署可继续运行 `mise exec -- pnpm --silent agent:credential register <&3`，其中 FD 3 已接到受控输入。此模式从非终端标准输入读取一个 UTF-8 JSON 对象，字段为 `purpose`（固定为 `messages`）、`base_url` 和 `api_key`。密钥不得放入 shell 历史、参数、环境或部署日志。
3. 两种方式均在本机登记，无需联系模型服务，并返回随机 `credential_ref`、用途和服务地址。地址须为 HTTPS，合成回环可用 `http://127.0.0.1:<port>`。使用服务的基础地址和可选路径前缀，客户端会追加 `/v1/messages`。地址不得含认证信息、查询串或片段。原始地址、归一化地址及其百分号解码结果均不得包含该密钥。
4. 为 agent 设置 `HRAFN_MODEL_CREDENTIAL_REF` 及 `HRAFN_AGENT_SECRET_DIR`，移除 `ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN`。使用原启动命令。引用模式使用登记的服务地址，混合来源会在启动时被拒绝。
5. 运行 `mise exec -- pnpm --silent agent:credential get <credential_ref>` 查询元数据，或用 `revoke <credential_ref>` 撤销。撤销移除本地记录，可重复执行。撤销后的查询失败。已交给网络的请求和已产生的回复仍可能完成，下一次派发会重查。没有旧环境回退，模型步骤按既有不可用路径结束。

交互输入使用单行地址和单行密钥，支持退格。超长输入或包含非法控制字符的粘贴会保持隐藏，并在按 Enter 后失败。强杀进程或终端断开时，进程可能无法恢复终端模式。如果终端仍打开且输入不可见，可运行 `stty sane`。

Secret Store 在本机文件系统中以文件权限保护明文。将该目录和输入管道的访问限制在 agent 服务与受权运维账号，排除在普通数据库备份之外。默认 systemd 示例使用同一 UID；如需 OS 层角色隔离，部署时用独立的文件系统视图或服务身份，使 core、reconciler 和普通 CLI 无法访问该目录。root 和能读取 agent 内存或文件的同 UID 进程处于同一信任边界。普通 CLI、HTTP、ToolRuntime 和 Telegram 没有凭据登记或撤销入口。模型请求正文和 Trace 不携带凭据引用。SQLite 中的模型配置与 Run 绑定只记录非敏感元数据和已登记引用。

从旧明文环境迁移时，先按上述步骤在部署端登记原服务凭据，再替换 agent 启动配置并重启 agent。撤销只影响本地使用，供应商密钥的销毁或禁用需在供应商处完成。恢复业务库时保持当前凭据授权，勿恢复已撤销的凭据文件。

## 首次导入 Messages 模型

1. 为 core 和 agent 设置相同的 `HRAFN_AGENT_CONFIG_PORT`，选择独立于 API 和 ToolRuntime 的本机端口。两角色继续共用数据库路径和 ToolRuntime 令牌。该端口由 agent 监听，只提供凭据元数据和就绪状态查询。管理命令使用 core 的 `CONFIG_AUTH_TOKEN`。
2. 运行 `mise exec -- pnpm --silent hrafn config import --dry-run`。预览显示全局 Messages 模型的来源、模型、地址、超时、凭据引用和待确认范围。Token 预算由 `max_tokens` 显示。预览不提交配置或调用模型。

   看到 `ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE` 时，保留当前 agent 配置。若旧 Run 已暂停，先查原输入的 `result` 和 `notice`，按提示处理暂停原因。等使用旧明文凭据或缺少可信引用的 Run 结束，再重新预览。[Session 输入恢复](../../docs/SESSION_CONVERSATION.md#处理被拒绝的确认)

   看到 `CONVERT_PLAINTEXT_ON_AGENT` 时，在部署端完成上一节的凭据转换。若两项冲突同时出现，先处理暂停原因并等旧 Run 结束。
3. 使用同一次预览返回的 `expected_version` 和 `preview_id` 确认。预览绑定到当前库。命令返回持久提交的版本，Agent 按版本校验凭据和地址后记录生效结果。用 `config status model` 核对结果。断线重试使用同一个请求 ID 和参数。配置或预览已过期时重新查询。

```sh
mise exec -- pnpm --silent hrafn config import --confirm --expected-version <version> --preview-id <preview-id> --request-id <id>
mise exec -- pnpm --silent hrafn config status model
mise exec -- pnpm --silent hrafn config disable model --confirm --expected-version <version> --request-id <id>
```

导入后，agent 可保留秘密目录和运行配置，移除启动模型、地址、引用和调用参数后重启。新 Run 从 SQLite 使用导入版本。若恢复到没有已导入模型的数据库，且 agent 只配置了秘密目录，待处理工作会保留在库中，直到启动模型或导入配置可用。已经固定登记引用的 Run 继续使用自身记录的地址、模型和调用参数，重启恢复时仍使用这份绑定。已经开始且没有历史绑定的 Run 无法继续模型派发。停用与原生 `fetch` 的交接由同一把 SQLite 写锁排序。停用提交后，后续派发均被阻断，包括旧 Run。agent 在模型调用时限内重试锁竞争，交接后立即释放锁。已交给网络的请求仍可能完成。凭据撤销会阻断使用该引用的后续派发。

全局 Messages 资源还支持确认并应用候选。预览和确认可以在 agent 离线时提交，agent 恢复后从 SQLite 核对最新期望版本。停用与凭据撤销继续阻断后续派发。供应商目录、Session 模型覆盖、交易和频道配置属于后续工作。[候选命令与管理 API](../cli/README.md#apply-a-candidate-to-the-global-messages-model)

从 #66 分步升级时，先升级 Core 可保留正在运行的旧 Agent。旧 Agent 的新 Run 继续使用已采用的首版，升级后的 Agent 核验并采用最新候选。先升级 Agent 时，正在运行的旧 Core 仍可停用模型。两种顺序下，停用提交都会阻断两版 Agent 的后续派发，原有 Run 绑定保留。分步兼容适用于旧角色已打开的连接。迁移后，如需重启仍在运行的旧角色，须先升级该角色。
