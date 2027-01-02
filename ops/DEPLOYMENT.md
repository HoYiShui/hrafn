# 离线部署与接管 hrafn

本手册用于单主机、单实例的 Linux 演练。只使用合成库、合成凭据和回环服务。受控的异机恢复复用同一应用契约，须先隔离旧主机；同一数据库的本机锁无法隔离另一台主机上的副本。需求和实现入口见 [后端计划 15](../docs/BACKEND_PLAN.md#15-重启恢复与连续使用评审)、[架构 §1.4 与 §4.6](../docs/Architecture.md) 和 [bootstrap](../src/bootstrap/README.md)。

## 准备离线实例

在获准的目标主机上，预置包含源码、锁文件和目标平台依赖的只读 `/opt/hrafn/app`。使用 mise 固定的 Node.js `24.13.1` 和 pnpm `10.29.2` 准备离线包。unit 直接用 `/opt/hrafn/node/bin/node` 和包内的 `tsx` 执行现有 `start:<role>` 的 Node 命令，无需在启动时解析 pnpm 或下载依赖。运行手册中的 CLI 前，在操作者的 shell 导出 `MISE_OFFLINE=1` 和 `MISE_AUTO_INSTALL=0`。预置 `hrafn` 用户和组，将 `/var/lib/hrafn` 设为本机文件系统上的 `hrafn:hrafn` 私有目录（`0700`）。三个角色使用同一数据库绝对路径。保留 SQLite 的 WAL、SHM、`.core-lock` 和运行中的 `.core-<UUID>` 文件，避免硬链接、悬空链接和网络共享目录。

目标主机的演练获准后，将 [systemd 样例](systemd/) 的 `.service` 文件放到 `/etc/systemd/system/`。为各角色创建 `/etc/hrafn/*.env`，由 root 管理并设为 `0600`。只填相应模板中的配置，按需添加下表列出的可选项。空值代表未配置。bootstrap 不加载仓库 `.env`。临时合成令牌由操作者生成，填写到私有环境文件或客户端私有环境，避免命令行参数、journal 和交接记录。数据文件及实例锁 `0600` 的契约要求共用 UID。独立 unit、专属环境和 bootstrap 白名单隔离配置与故障。把同 UID 的进程及共享 SQLite 视作同一信任域。

| 角色 | 样例和启用条件 |
| --- | --- |
| core | [core.env.example](systemd/core.env.example)。用 `API_AUTH_TOKEN` 启用 `127.0.0.1:8000` 的应用认证 API。与 agent 使用同一 `TOOL_RUNTIME_PORT` 和 `TOOL_RUNTIME_TOKEN`，工具通道端口和令牌分别与 API 区分。只运行 core 时可同时省略工具通道两项。默认不配置模拟发送、Telegram、交易所读取或行情。 |
| agent | [agent.env.example](systemd/agent.env.example)。只配置库和工具通道。确保 Core 已启用工具通道和独立管理令牌 `CONFIG_AUTH_TOKEN`，用[管理 CLI](../src/cli/README.md#manage-business-credentials)在 Core 的 `HRAFN_CONFIG_DIR` 登记回环模型并选模。 |
| reconciler | [reconciler.env.example](systemd/reconciler.env.example)。仅在演练有模拟订单待核对时启动。保留原模拟器账本，使用会话发放的 `HRAFN_SIM_READ_PORT` 与 `HRAFN_SIM_READ_TOKEN`。它能在 core 停止时查询并回填，无发送权限。此离线演练只使用模拟核对器。 |

需要制造模拟未知结果时，单独在 core 环境加入夹具给出的 `HRAFN_SIM_SEND_PORT` 和 `HRAFN_SIM_SEND_TOKEN`，可指定 `HRAFN_SIM_FAULT=drop_reply`。核对时取同一模拟器账本的读取授权。只在 Telegram 回放演练中登记合成 Bot 并配置测试白名单。显式填写回环 `api_base` 和模型 `base_url`。升级前请阅读[旧配置迁移](../src/bootstrap/README.md#从旧配置迁移)。恢复时要单独恢复私有配置目录及引用，数据库备份不含业务密钥。配置白名单内的 `TELEGRAM_HEALTH_CHAT_ID` 及可选 `TELEGRAM_HEALTH_TOPIC_ID` 可初始化置顶。持久化选择优先于重启时的初始配置。两个回放入口见 [模拟执行](../docs/SIMULATED_EXECUTION.md) 和 [Telegram 接入约束](../src/adapters/telegram/README.md)。

三个 unit 都按需启动，互不拉起，也不自动重启。core 异常退出后先走接管流程。回环网络限制依赖目标 systemd 与内核的 cgroup BPF 支持。目标演练须独立验证出站隔离。API 和 ToolRuntime 固定绑定回环。异机操作者继续使用目标主机上的本机 CLI 和应用认证。网络连通或转发本身不提供应用授权。

## 验证启动、健康与退出

1. 在尚未启动实例时，用 `systemd-analyze verify /etc/systemd/system/hrafn-{core,agent,reconciler}.service` 检查 unit 和目标路径。通过后执行 `systemctl daemon-reload`，再用 `systemctl start hrafn-core.service` 启动 core。确认 journal 有 `core_ready`，并检查 `api_enabled`。启用模型时再启动 `hrafn-agent.service` 并检查 `agent_ready`，用合成请求的原请求 ID 查模型结果。`Type=exec` 的 `active` 只说明启动命令已执行。出现 `service unavailable` 时核对库路径、文件锁、端口及入口配置。
2. 在 `/opt/hrafn/app` 用已配置私有 API 环境执行 `mise exec -- pnpm --silent hrafn health`。记录查询时的 UTC 时间、`core`、`telegram.enabled`、`connected`、`last_poll_at` 和 Outbox 计数。`last_poll_at` 是本次 core 生命周期内最近成功轮询的 Unix 毫秒时间，未成功时为 `null`。记录时间差可识别旧轮询，不能用它证明投递成功。API 只报告 core、轮询和交付视图，不汇总模型、行情或订单核对健康。验证无令牌请求得到 `401`，与 CLI 已授权请求的成功结果对照。
3. 启用 Telegram 回放时用 CLI `hrafn health` 或认证 API `GET /v1/health` 查看健康。修改置顶前读取 `pin.revision`，用新请求 ID 和当前 revision 调用 `hrafn health-pin`。比较 `pin.enabled` 和实际 `actual`、`pending`、`failures`。待处理、回包未知和失败都无法证明已置顶或撤顶。置顶文本是静态查询入口，没有持续的状态时间戳；停止后可能仍可见。消息发送时间、查询时间、最后轮询时间和事实来源时间各自记录。不要把任何一项当作持续监控证明。[HTTP 契约](../src/adapters/http/README.md) · [CLI](../src/cli/README.md)
4. 停止前用 `systemctl show hrafn-core.service -p ControlGroup` 记录旧控制组。先停 agent，再停 core。用 `systemctl show hrafn-core.service -p ActiveState -p SubState -p Result -p MainPID` 核对停止结果。等待 unit 为 `inactive` 或 `failed` 且 `MainPID=0`。用 `systemd-cgls --all --no-pager <原控制组>` 确认旧组无进程或已移除。检查 journal 的退出结果和是否触发超时强杀。用回环探针确认原 API 与工具端口已关闭。用独立的进程及端口检查排除手工启动的旧角色。`KillMode=mixed` 先向 dispatcher 发送 SIGTERM，由它通知角色子进程；超过 60 秒时 systemd 清理整个控制组。健康请求超时、心跳消失、租约到期或 wrapper PID 消失均不能证明旧 core 已退出。

## 先核对未知 attempt，再恢复接管

1. 保留旧库和原模拟器账本。冻结旧启动入口，并取得上节的退出证据。跨主机时先隔离旧主机的启动入口和发送能力，再接触新副本。旧进程仍活跃、暂停或退出情况不明时暂停接管。不要删除锁文件、换库路径或用旧备份绕过唯一 core。
2. 使用下方的受限备份流程保存当前库。如从副本恢复，逐一比对可恢复日志、独立记录的已确认输入 ID、原 Session、待决提案、Watch、批准与 attempt。记录确实缺失的对象和时间段，限制涉及授权或执行缺口的操作。外部成交不能补造原批准，旧备份也无法证明其后没有发生提交。
3. core 和 agent 保持停止。执行 `mise exec -- pnpm --silent hrafn inspect --execution --db "$DB"` 记录基线。`running` 与 `response_lost` 都要看，`unknown` 聚合不会计入所有刚进入 `running` 的记录。用原只读配置手动启动 `hrafn-reconciler.service`，再记录 `reconciler_ready`、核对待办进度和实际结果。有权限的演练者在私下核对原 attempt 对应的账户、绑定、原生客户端标识、订单历史及逐笔成交。`history_unknown` 按退避补查；`read_authorization_unavailable` 需要恢复原读取授权。无挂单或空历史不能证明从未执行。保留原 attempt；禁止重放按钮确认、重置发送状态或补发订单。
4. 已完成首轮核对并记录剩余未知后，保持模拟发送配置关闭，启动接管 core。用原身份和原请求 ID 读取回执、上下文、待决提案、Watch 和未投递通知。有效 Watch 和待办沿原身份接续，记录缺失监测时段。待决提案仍须经过现有展示与授权流程。用 `hrafn facts <session_ref> --refresh` 读取当前绑定的账户和可用行情，核对 `account.status`、`binding_ref`、`generation` 和 `source.record_ref`、`source.revision`。分别记录来源时间 `source_time_us`（Unix 微秒）和观测时间 `observed_at_ms`（Unix 毫秒）。时效以来源时间为准。刷新完成、入库、健康查询或主机重启都不会使旧事实变新。依赖返回 `unknown`、`stale`、旧绑定或缺少来源时间时，保留缺口并阻止依赖这些事实的操作。恢复历史判断沿原截止时点及引用读取，避免用后来观测改写当时可知事实。[事实契约](../docs/READ_ONLY_FACTS.md) · [模拟账户快照](../docs/SIMULATED_EXECUTION.md)
5. 按需恢复 agent，确认原未完 Run 或新输入的处理进度。仍未知的订单继续由核对角色跟进。需要恢复模拟发送时，先核实队列、原批准和已验证事实，再显式恢复合成发送配置。`prepared` 或其他尚未进入发送段的合格待办可能被发送 worker 继续处理，因此存在历史或授权缺口时保持发送关闭。记录模拟器在只读核对与接管阶段的提交计数，核对没有新增提交。重连用原 Session 及授权身份读取，避免复制对象或用客户端旧展示批准变化后的操作。

## 保存受限备份并恢复副本

`hrafn inspect` 是本机诊断导出。经授权才读取所需库或 ConversationScope，只交付约定范围的计数、枚举和时间。它省略标识、正文和凭据，没有用户自助授权端点，范围参数也不提供授权。记录授权、导出范围和结果。`inspect` 退出 `4` 时等写入稳定或改查一致备份。输出仍按业务数据保护。[CLI 快照约束](../src/cli/README.md#inspect-a-database)

SQLite 备份用于恢复，含对话、上下文、账户引用、授权与 trace 等敏感记录。仅写入受限目录。环境文件、令牌、日志和锁文件单独管理，避免进入库备份或诊断导出。库中已有的业务文本可能含敏感内容，禁止把原始备份当成脱敏材料。用合成库演练恢复。共享评审材料使用经过复核的诊断输出。完整授权业务导出和可恢复的脱敏副本仍待实现与验收。

演练前，由独立观察端把原入口确认的 `inbox_events.id` 逐条保存为 JSON 字符串数组。将 `CONFIRMED_IDS` 指向该私有文件。停完所有角色后，按[备份与恢复要求](README.md#本机离线备份恢复和统计导出)核对文件权限。`DB` 指已存在的源路径，`BACKUP_ROOT` 和 `RESTORE_ROOT` 分别指向预先准备的私有目录。在应用根目录执行以下命令。

```sh
set -eu
umask 077
snapshot_dir=$(mktemp -d "$BACKUP_ROOT/snapshot.XXXXXXXX")
restore_dir=$(mktemp -d "$RESTORE_ROOT/restore.XXXXXXXX")
snapshot="$snapshot_dir/hrafn.sqlite"
restored="$restore_dir/hrafn.sqlite"
node=/opt/hrafn/node/bin/node
"$node" ops/sqlite-recovery.ts backup --db "$DB" --output "$snapshot"
(cd "$snapshot_dir" && sha256sum hrafn.sqlite > SHA256SUMS)
(cd "$snapshot_dir" && sha256sum -c SHA256SUMS)
"$node" ops/sqlite-recovery.ts restore --backup "$snapshot" --confirmed-ids "$CONFIRMED_IDS" --output "$restored"
```

恢复命令在私有副本上检查库结构、完整性和外键，逐条核对清单后才发布目标库。遇到 `confirmed_id_missing`，保留原清单，核对快照截止时刻和缺失区间，暂停接管。只在观察端确实没有已确认输入时使用空清单。

保留备份及校验值，记录快照时刻、确认记录覆盖范围和未恢复区间。将验证后的副本放到新的受限数据目录，核对所有权及文件权限，再将各角色指向同一目标库。从当前授权来源配置令牌和 Telegram 白名单。验证无权查询、提交和确认均被拒绝，并验证授权身份只取回原 scope 可见的数据。校验值证明副本内容一致。事务耐久性、权限和外部订单结果须另用各自的证据核对。不要单独复制正在使用的 SQLite 主文件。

## 查询模型调用诊断

已派发的模型调用返回失败结果时，Core 向 stderr 写一行 `model_invocation_error` JSON。在 systemd 主机上可按时间窗口从 Core 的 journal 查询。

```sh
journalctl -u hrafn-core.service --since '1 hour ago' --grep='"kind":"model_invocation_error"'
```

用 `model_call_ref` 对照 SQLite 的 `model_calls.id`。日志只含已核对的调用引用、`scope`、`reason`、原有 `outcome` 和已收到的 `upstream_status`。HTTP 200 后仍可能出现 `response_too_long`（既有回复或流长度限制）、`stream_interrupted`（读取中断或 SSE 缺少终止帧）、`invalid_protocol`（解析、校验或凭据回显检查失败）、`timeout` 或 `max_tokens`。`upstream_http_status` 表示收到非成功状态，`transport_error` 表示请求在取得状态前失败，`cancelled` 表示调用方中止。查询窗口取决于 journal 保留策略。

## 按依赖界定故障范围

| 状态 | 能力与处置 |
| --- | --- |
| API 未启用或入口不可达 | 没有回环健康查询；用进程、journal、本地诊断和已启用的 Telegram 核对。API 认证失败也不能推断 core 已退出。 |
| agent 未启用、模型不可用或 ToolRuntime 不可达 | 自然语言及定性观察待处理或按 Run 结果失败，避免表述为无事件。core 的持久收件和已实现的确定性工作可各自推进，模拟核对器可独立工作。保留确认前序文本屏障。恢复模型不会产生新交易授权。 |
| Telegram 未启用或断流 | 无实时频道收件或投递保证，查看实际 Outbox 待办、未知或失败。启用的 API 和其他正常依赖仍可用。全后端停机时没有新上报，旧置顶可能保留，样例没有独立失联告警。 |
| 行情、账户来源或模拟发送未启用 | 缺失或过期的来源限制相关 Watch 和新提交。保留原引用与时刻。样例默认无发送，也不提供真实交易所核对。 |
| 存储写入失败或核对读权限失效 | 依赖持久记录的动作停在提交前；未知结果留待原授权恢复。可分别检查独立依赖，避免把全局 `ready` 当作全部恢复。 |

## PRD 与 W11 证据索引

在本机 macOS 上用 Node.js `24.13.1`、合成 SQLite 库和回环回放运行定向测试。下表列出已通过的场景以及仍缺的证据。[PRD 验收表](../docs/PRD.md#8-验收场景与真实使用评审) · [W11-a 至 W11-e](../docs/UseCaseAnalysis.md#path-w11)

```sh
MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 mise exec -- node --import tsx --test tests/recovery/deployment*.test.ts
```

| 验收 | 本机证据 | 仍需验证 |
| --- | --- | --- |
| AC-15、W11-b | 认证健康、未启用项、同库别名互斥、SIGTERM 关闭监听、失败轮询和重启的时间语义，以及合成置顶启停与定向撤顶。[部署](../tests/recovery/deployment.test.ts) · [置顶](../tests/scenarios/core-telegram.test.ts) | 目标 systemd 退出、真实 Telegram 置顶和断连、桌面重连及按依赖汇总的健康时间。 |
| AC-16、W11-a/d | 在 core 离线时核对原 attempt，回填部分成交和撤余，再启动 core。模拟器提交数保持 1。另有进程强杀后保持未知、旧展示不可借恢复首份账户快照执行、Watch 与原 Session 的合成接续。[接管](../tests/recovery/deployment-execution.test.ts) · [强杀](../tests/recovery/simulated-execution.test.ts) · [账户](../tests/scenarios/execution.test.ts) · [Watch](../tests/scenarios/watch-replay.test.ts) | 目标主机同机及异机对照、在同一备份中联验未决订单、Watch 和提案、真实多端重复批准和用户评阅。 |
| AC-19、W11-a/e | 备份和恢复库完整性及外键检查，恢复后旧令牌失效，未授权读、写和确认被拒，原回执可查，诊断输出省略合成敏感字段。另有角色实际环境、WAL 诊断和合成入口鉴权。[备份](../tests/recovery/deployment.test.ts) · [角色](../tests/recovery/general.test.ts) · [诊断](../tests/cli/inspect.test.ts) · [接入](../tests/recovery/ingress.test.ts) | 真实 Telegram/API 同异机和未来桌面的授权矩阵、面向用户的授权业务导出、实际凭据排除复核。 |
| AC-20、W11-c | 无 agent 时独立核对及只读令牌验证，合成固定提醒报告模型分析暂停，来源时间不随断流或到达时间更新。[核对](../tests/contracts/reconciler-process.test.ts) · [固定提醒](../tests/scenarios/watch-replay.test.ts) · [时间](../tests/contracts/facts.test.ts) · [断流](../tests/contracts/facts-process.test.ts) | 目标主机分依赖注入模型、行情和通知故障，验证有效确定性 Watch、固定通知、普通积压重评和恢复告知。 |

目标主机记录运行版本、文件系统、挂载参数、写缓存策略和系统调用同步证据。在固定大小的合成备份上记录服务启动至认证可查询、待办扫描清空的耗时及计数。用独立观察端保存已确认输入 ID，恢复后逐项核对和检查完整性及外键。进程退出、SQLite 快照和回环回放仅覆盖这些本机故障范围。断电、磁盘丢失、真实账户权限、真实投递和连续使用均须另验；此处未执行。
