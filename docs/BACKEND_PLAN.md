# Hrafn v0.1 后端实施计划

让用户在 Telegram 持续跟进一套交易系统，入口离线后能从独立后端恢复，再验证独立批准、模拟执行和两家交易所的实际能力。本计划基于 `e2f0f43`。P0 是本地技术实验，以下编号表示实施顺序，实际 GitHub PR 号单独记录。产品范围按 [PRD 第 10 节](PRD.md#10-交付顺序) 执行。

## 个人内测 16 至 22

在一个 Telegram Topic 维护一套交易系统。用户能看主网盘面、引用过去的判断，在收到有依据的提醒后决定是否操作。先在 Hyperliquid 测试网验证交易。主网交易另行授权。以下编号接续 `ce3f05d`，只表示开发和验收顺序。[个人内测验收](BACKEND_ACCEPTANCE.md#个人内测验收)单列运行证据和使用反馈。

| 编号 | 前置 | 改动范围 | 用户可验证的结果 |
| --- | --- | --- | --- |
| 16 | 02a、09b | `src/cli/`、`tests/cli/` | 从时间范围或输入定位 Run，区分未触发、静默、处理失败和消息未送达。 |
| 17A | 08、16 | `src/adapters/exchanges/`、`src/tool_runtime/`、`src/contracts/` | 在 General 和 Topic 查询 Hyperliquid 主网 K 线和市场快照，能辨别未收盘与缺失数据。 |
| 17B | 10、11、13、16 | `src/trading/`、`src/adapters/exchanges/hyperliquid/`、`src/bootstrap/reconciler.ts` | 独立确认测试网操作，查到订单、成交与保护结果。重启后先核对未知请求。 |
| 18 | 09b、12、16 | `src/context/`、`src/tool_runtime/`、`src/agent/` | 从同一 Session 找回早于最近对话的依据、交易轮次和 Watch。 |
| 19 | 17A、18 | `src/watch/`、`src/runtime/`、`src/agent/`、`src/delivery/` | 同时收盘只唤醒一次，无新增信息可静默，关键通知仍能送达。 |
| 20 | 09b 起可做回放，17A 起评阅 | `tests/scenarios/`、`docs/` | 按发生时点复核提醒，积累真实对话，改动后用同样输入复查。 |
| 21 | 复用 15 的隔离演练工具，无需 14 实测。接管依赖 17B、19 | `ops/`、`tests/recovery/` | Omarchy 上的常驻角色重启后接续原任务，重投已确认输入不会再发单。 |
| 22 | 17B、19、20、21 和单独授权 | 运行配置、[验收记录](BACKEND_ACCEPTANCE.md#个人内测验收) | 在获准范围内独立核实主网行为，保留停止发送和人工接管路径。 |

17A 与 17B 分支独立。18、19 无需等待测试网成交。共享工具目录按合入顺序复测。20 的回放与 21 的隔离演练可以提前做。实际交互和真实数据的结论按当时版本记录。Backpack 仍保留 14 的未验项，本轮暂缓接入。桌面、多系统通知汇总和自主研究留待后续。

### 实施顺序

个人内测使用 BTC 永续 15m EMA 趋势做多。12 月 17 日上午[复验](BACKEND_ACCEPTANCE.md#2026-12-17-上午复验utc8)时常驻实例运行 `0f4be60`，仅观察。下列复选框按整项验收，已完成的分项和各自限制见[观察版升级验收](BACKEND_ACCEPTANCE.md#观察版升级验收)。公开行情和测试网成交分别核验。[五轮测试网保护组](BACKEND_ACCEPTANCE.md#保护单与原话题成交回执)的十笔成交与原 Telegram 话题的十条成交通知逐笔对应，已覆盖止盈和止损。17B 仍需证明零成交和部分成交后均能安全收尾，再实测保护数量、子单拒绝与失败通知。

- [x] 16 扩展原有 `inspect` 只读快照。按实际请求查看已保存的 Context 结构、工具调用、处理结果、用量和投递状态。Watch 缺少采样记录时标出证据不足。见[诊断回放](../.cursor/skills/verify-hrafn/features/inspect.md)。
- [ ] 17A 先验证公开数据的来源、时间和价格口径，再接通对话工具。主网只读分析和测试网账户分别配置。行情中断时保留缺口，恢复后核对连续性。
- [ ] 17B 先验证禁写、账户绑定与独立核对，再在明确授权后验证测试网签名、提交、撤单、成交和 TP/SL。用测试网本身的盘口、精度和抵押事实检查可执行性。发送结果不明时禁止自动重发。
- [ ] 18 先验证同一范围内的检索和引用，再做 Telegram 追问。查询、工具缓存和后续回复遵守当前权限。旧批准不产生新决定。
- [ ] 19 按价位穿越与已收盘 K 线触发。先判定事件，再决定普通观察是否投递。复议定时器、成交和保护异常独立处理，保留原 Topic 路由。
- [ ] 20 先按 [参考场景](UsageScenario.md) 的时点做对照，再从日常使用积累 15 至 20 条经授权、脱敏的样本。逐条记录用户判断和程序结果。
- [ ] 21 先以合成输入演练，后按[接管手册](../ops/TAKEOVER.md)核实授权副本。正式启用前确认旧实例退出、待办归属以及发单开关。
- [ ] 22 单独确认网络、账户、品种、额度、操作和停止条件。测试网通过不开放主网发送。主网分别记录获准、实测和仍未知的行为。

### CLI 优先的账户与配置管理

C1 至 C5 均纳入本轮开发。先交付 CLI，后续 GUI 复用同一套后端管理 API。用户可以独立添加模型供应商、切换模型、接入交易所和配置消息渠道。日常变更无需编辑 `.env` 或重启整个后端。已实现的命令见 [CLI 使用说明](../src/cli/README.md#manage-preferences)。[分项验收记录](BACKEND_ACCEPTANCE.md#账户与配置管理)区分了本机操作、合成回执和仍待授权的真实操作。复选框按整项验收。

1. 并行推进 C1 和 17B。17B 要覆盖零成交撤单、部分成交撤余、保护触发和拒绝。每次仅减仓都要重新核对账户、成交、挂单和批准。结果未知时先独立核对，禁止自动重发。两次核实空仓且无挂单后才确认清场。
2. C1 通过后并行推进 C2、C4 和 C5。一个连接的更新或失败不得中断无关连接。
3. C2 和对应退出路径通过后实施 C3，在测试网完成 17B 逐笔核对和原话题实收。
4. 全程积累 17A 和 18 至 21 的证据，再集中核验长期观察、会话隔离、对话质量和恢复接管。
5. 22 的主网操作须单独授权。发现账户、授权读取、修改偏好、通过测试网验收均不开放主网交易。

| 顺序 | 依赖 | 改动范围 | 首个可验结果 |
| --- | --- | --- | --- |
| C1 配置管理 | 02、02a、05 | `src/contracts/`、`src/store/`、`src/adapters/http/`、`src/cli/`、`src/bootstrap/` | CLI 和 API 看到同一份全局默认值、Session 覆盖、来源与生效版本。 |
| C2 子账户发现和读取 | C1、07、08 | `src/adapters/exchanges/hyperliquid/`、`src/tool_runtime/`、`src/trading/`、`src/cli/` | 两个普通 Session 各自只读到所绑定子账户的当前事实。 |
| C3 子账户测试网执行 | C2、17B 的对应安全路径 | `src/trading/`、`src/adapters/exchanges/hyperliquid/`、`src/bootstrap/` | 两个 Session 共用一个获授权的 API Wallet，逐笔核对订单归属。 |
| C4 模型切换 | C1、06，可与 C2 并行 | `src/bootstrap/agent.ts`、`src/adapters/llm/`、`src/runtime/`、`src/cli/` | 新 Run 采用新配置，在途 Run 保留原版本。 |
| C5 Telegram 接入 | C1、05、09b，可与 C2 并行 | `src/bootstrap/core.ts`、`src/adapters/telegram/`、`src/delivery/`、`src/cli/` | 一个 Bot 服务多个 Topic。General 预留给 Super Session，其余 Topic 各自映射到普通 Session。 |

#### C1 全局默认配置与 Session 级覆盖

- [x] 后端按字段解析全局默认值和 Session 显式覆盖。只保存覆盖项，清除后立即继承最新全局值。查询返回每项的生效值、来源和版本。CLI 与 GUI 不各自计算继承。
- [x] 语言、显示时区、普通通知偏好、模型选择和允许的调用参数支持覆盖。时区只影响显示。默认交易所或连接只用于预选，切换它不改变已有绑定。Bot 属于实例，Topic 路由、账户绑定、读取与执行授权、批准和密钥均不继承。
- [x] 让 A 继承、B 覆盖同一项，改变全局默认后只有 A 跟随。清除 B 的覆盖后两者相同，重启后再次核对。验证显式关闭与未设置能区分，其他字段和既有绑定不变。

- [ ] 启动配置保留数据路径、监听地址和服务间认证入口。SQLite 按资源保存非敏感配置、版本和变更记录。[私有 JSON](../src/bootstrap/README.md#业务凭据与升级)保存密钥，业务库只存引用及非敏感元数据。交易签名密钥仅允许通过隐藏输入或受保护的 stdin 交给 Core，禁止写入参数、回包、Agent、Trace 或普通备份。
- [x] 在[现有 CLI 客户端](../src/cli/api-client.ts)和后端管理 API 上扩展分类型命令，复用请求标识、版本检查和结构化错误。GUI 复用请求、响应和错误契约。管理权限与普通对话权限分离，ToolRuntime 和 Telegram 不提供管理入口。仅允许后端管理端通过隐藏输入或受保护的 stdin 接入服务密钥，命令行参数和回包不含密钥。保留原有绑定和逐项批准流程。
- [ ] 涉及连接切换的操作在提交前展示目标、影响范围和当前版本。用户确认后，后端在同一事务记录请求标识、期望版本和待应用的变更。负责角色按版本准备连接，切换前重验权限和期望版本，回报实际版本。乱序到达的旧结果不得覆盖新选择。
- [ ] `hrafn config import exchange --dry-run` 由后端预览旧交易所启动配置，列出来源、冲突和待确认项。确认时核对预览版本，保留已有 Account 身份、授权历史和绑定。迁移后每项只有一个生效来源。缺少凭据时停用对应能力，禁止从旧环境恢复已撤销的授权。迁移不启用交易。
- [ ] `hrafn config status` 分开显示期望版本、生效版本、负责角色及失败原因。各角色只重建变化的连接。候选验证失败保留仍获授权的旧版本。停用或撤权先阻断新的使用，禁止回滚恢复权限。进程中断后按持久记录核对，外部结果未知时不重发。
- [x] 用 CLI 和直接 API 请求核对同一份状态。重复提交同一请求只生效一次，过期版本返回冲突。模拟角色离线、候选失败与重启，验证未生效的修改可见，原服务仍可用，输出无密钥。

C1 的 CLI 和 API 用法见[配置管理](../src/cli/README.md#manage-preferences)。C2 的连接选择器读取 `effective.default_connection`，已有 AccountBinding 和授权继续由原接口核验。C4 将供应商目录中的目标解析为 Messages `model_selection`，Core 同步保存已确认的全局选择、Session 覆盖和清除，Run 固定原选择及参数。C5 的普通提醒沿用 `ordinary_reminders` 偏好。旧启动配置按[迁移说明](../src/bootstrap/README.md#从旧配置迁移)处理。

本机回环基线以 `fb4fbc9` 为对照。各预热 4 次后顺序采样 20 次，Session 偏好 CLI 的端到端 p95 为 511 → 328 ms，HTTP 消息进入至 AgentRun 终止的 p95 为 179 → 148 ms。两轮使用相同的合成 Messages 服务和独立 SQLite 库。

#### C2 多连接和多主钱包，普通 Session 只用一个账户

- [ ] 按交易所、网络和主钱包管理独立连接。首版实现 Hyperliquid，其他交易所沿用同一接口扩展。可添加、列出、同步、停用多个主钱包的连接。按连接隔离同步结果、错误和凭据引用。使用两个钱包的同名子账户验证身份不混淆，停用其中一个后另一个仍能刷新。

- [x] `hrafn exchange connect hyperliquid` 选择网络并登记主钱包公开地址。`hrafn exchange sync` 用 `subAccounts` 获取子账户，核对归属，按交易所、网络和规范化地址去重。`hrafn account list` 展示别名、网络、授权和占用状态。只向管理端展示候选，丢弃未授权的资产详情。新发现的账户不自动取得读取、绑定或交易权限。主账户默认禁交易。
- [x] 沿用 [account-read](READ_ONLY_FACTS.md#在本机授权和撤销) 和 [AccountBinding](SESSION_BINDINGS.md#分别确认系统和绑定)。普通 Session 未绑定时可看公开行情，绑定后仅能读取该账户获授权的当前事实。读取与执行分开确认。保留原 Session 的历史归属和访问检查。禁止通过检索、缓存、Watch 或恢复绕过限制。
- [ ] [PRD](PRD.md) 的 P-09 和 ACC-02 描述跨账户观察需求。普通 Session 不提供跨账户汇总。未来的 Super Session 沿用 General 入口。跨账户只读汇总的范围、授权和撤权留待单独设计，本期不扩大 General 的权限。既有跨账户风险约束仍由后端检查。
- [x] 从 CLI 同步两次并重命名一个子账户，确认身份和绑定不变。让两个 Session 分别刷新账户事实，再用另一账户的引用请求读取，确认拒绝。撤权后旧结果不可作为当前事实。新增第三个子账户无需重启，已有 Session 不获得新权限。

#### C3 后端根据绑定选择签名目标

- [x] 按实际子账户查询账户模式。统一账户沿用[测试网预检](HL_TESTNET.md)的抵押资产、现货可用量和对应市场可交易额度核验。仅凭现货余额或永续账户权益不能决定能否增仓。缺少依据时拒绝增仓，保留符合条件的退出路径。
- [ ] 首版允许同一连接共用一个获授权的 API Wallet。按网络和签名者持久分配 nonce。独立核验主钱包、签名授权、到期时间和禁止提现及划转的实际权限。无法核实时保持只读。主钱包私钥不进入 Hrafn。
- [x] 执行工具不接受 Agent 指定目标账户、签名者或 `vaultAddress`。ToolRuntime 从当前 Session 解析绑定。发送前重验绑定代次、授权版本和逐项批准。用实际子账户地址查询，将同一地址写入签名输入和发送请求的 `vaultAddress`。下单、撤单和保护单均适用。目标缺失、变更或不匹配时拒绝，绝不回退主账户。
- [ ] 先用合成请求验证串户拒绝、旧批准失效和并发 nonce。再在获准的测试网范围内分别核对两账户的订单、成交和挂单，确认主账户无误单，重启后无重复发送。撤权后保留独立获准的只读核对路径。沿用[测试网核对与恢复](HL_TESTNET.md#核对与恢复)。

#### C4 多供应商与按 Run 生效的模型选择

- [x] `hrafn provider add` 一次登记协议、服务地址、模型、参数和 Key。首版沿用 Messages 协议，按目标地址绑定凭据。`hrafn provider test` 经确认发送最小合成请求，不带用户历史。`hrafn provider list` 和 `hrafn model list` 分别列出供应商及其模型。`hrafn model use` 设置全局默认或单个 Session 的模型。一次选择同时确定供应商和模型，参数按目标模型校验。支持清除覆盖，恢复继承。
- [x] 用两个 Session 验证全局切换、独立覆盖和恢复继承，逐次核对真实请求目的地、模型和参数。被停用的显式选择标为不可用，禁止静默改用其他供应商。
- [x] Agent 在 Run 开始时固定配置版本和超时预算，恢复仍用原版本。Core 每次调用重新读取密钥，凭据缺失后停止派发。切换前明确提示新服务将收到哪些历史上下文。用两个可区分的服务核对在途、后续和恢复请求的去向。失败时不将原请求自动转交其他服务。

#### C5 Telegram 单 Bot 与 Topic 路由

- [x] 普通提醒支持全局默认和 Session 覆盖。一个 Topic 静默时，核对另一个 Topic 的普通提醒仍按原偏好发送。成交、保护异常与必要的接管通知不受普通静默影响，仍须检查投递权限。

- [x] 一个实例使用一个 Bot。General 固定路由到现有的全局 `general` scope，为 Super Session 预留。无需另建 Topic 或 TradingSession。`hrafn channel route` 仅为 General 以外的 Topic 配置普通 Session 映射，未映射时不回退到 General。
- [x] 支持在线启停、更新用户和群白名单、轮换凭据。核对 Bot 身份并交接轮询，确保同时最多一个接收者。Outbox 固定原投递目标，发送前重验权限。停用后阻断旧路由，未决消息不自动改投。
- [ ] 用同一 Bot 在 General 和两个普通 Topic 分别收发消息。核对 General 不产生普通 Session 绑定，两个普通 Topic 各自回到原 Session。轮换凭据和重启后检查旧确认按钮、消息去重和原话题投递，验证无串投、无重复。

每项先记录主干同负载下的 CLI 响应时间和既有消息处理延迟，再比较变更后的 p95。通过 `config status` 核对生效耗时，检查未受影响角色的进程和连接。整机重启、未授权调用、重复发送或跨账户泄露任一发生即失败。单独记录合成测试、实际 CLI 操作与外部服务回执。

## 合入顺序与依赖

从已合入前置项的 `main` 开始各自分支。01 和 02 可以并行，03 完成后 04 和 05 可以并行，12 完成后 13 和 14 可以并行开发。按表中编号合入，依次处理共享文件。03 验收消息接收，06 验收第一轮真实对话，09 让用户评阅持续跟进体验。

| 编号 | 前置 | 单项结果 | 主要改动路径 |
| --- | --- | --- | --- |
| 01 | main | 文件连接与短写事务 | `src/store/`、`tests/db/` |
| 02 | main | 输入校验与角色配置 | `src/contracts/`、`src/bootstrap/`、`tests/contracts/` |
| 02a | main | 供开发者和 Agent 使用的只读调试 CLI | `src/cli/`、`tests/cli/` |
| 03 | 01、02 | Inbox 持久接收 | `src/runtime/`、`tests/recovery/` |
| 04 | 03 | Run 认领、接续与收尾 | `src/runtime/`、`src/agent/`、`tests/recovery/` |
| 05 | 03 | 已授权的 Telegram 与 HTTP 入口、Outbox 投递 | `src/adapters/`、`src/bootstrap/`、`src/delivery/` |
| 06 | 04、05 | 模型请求和受限工具完成真实对话 | `src/agent/`、`src/tool_runtime/`、`src/adapters/llm/` |
| 07 | 06 | 确认交易系统，显式绑定与解绑 | `src/trading/`、`src/context/` |
| 08 | 07 | 已授权的只读行情与账户事实 | `src/adapters/exchanges/`、`src/context/` |
| 09 | 08 | 主动观察、证据修订与复议 | `src/watch/`、`src/context/`、`src/delivery/` |
| 09b | 09 | 同一 Session 的自由对话与失败恢复 | `src/agent/`、`src/runtime/`、`src/tool_runtime/`、`src/adapters/`、`src/delivery/` |
| 10 | 09b | 具体提案、确认屏障与独立批准 | `src/trading/`、`src/tool_runtime/` |
| 11 | 10 | 可控模拟执行、未知结果核对 | `src/trading/`、`src/bootstrap/`、`tests/scenarios/` |
| 12 | 11 | 交易轮次归属与 recap | `src/trading/`、`src/context/` |
| 13 | 12 | Hyperliquid 接入验收 | `src/adapters/exchanges/hyperliquid/` |
| 14 | 12，验收排在 13 后 | Backpack 独立验收 | `src/adapters/exchanges/backpack/` |
| 15 | 13、14 | 多端恢复、备份与连续使用评审 | `ops/`、`tests/recovery/`、`tests/scenarios/` |

## 02a 调试 CLI

02a 与 01、02 可并行开发，03 可借此检查接收结果。以下是该项的交付要求。

- [x] 在 `src/cli/` 实现调试入口，接入 `package.json`。运行 `mise exec -- pnpm --silent hrafn --help` 应列出支持的命令。合成实进程执行了该入口。见合入提交 `817752b` 和 [CLI 帮助用例](../tests/cli/inspect.test.ts)。
- [x] `inspect --db <path>` 只读检查指定库的 Inbox、Run、Job 和 Outbox，支持按 scope 筛选。正在运行的 WAL 库应能看到已提交的记录，无法安全获取快照时应明确报错。缺失库不得初始化。合成实进程核对已提交记录、源文件与 sidecar 不变，并复现复制竞态和损坏 WAL。见 [inspect 回放](../tests/cli/inspect.test.ts)。
- [x] 在 `tests/cli/` 用独立进程验证结构化结果、敏感字段排除、无效参数、缺失库和未知库版本。失败时返回可区分的非零退出码。输出不得包含原始消息、账户、渠道身份或凭据。合成实进程覆盖 14 项 `inspect` 用例，缺失库退出码为 3。`23bfc12` 加入 CLI 自测，`620a2da` 更新已合入命令的验证。见 [inspect 自测](../.cursor/skills/verify-hrafn/features/inspect.md)。

接通输入后，合成数据仅进入隔离的演示库。05 的客户端命令通过已授权的 HTTP 入口接收消息、查回回执。重投沿用原请求 ID，不提供任意 SQL、批准或交易发送捷径。`inspect` 在正常退出和已处理错误时清理副本，进程被强杀时可能留下私有临时副本。见 [inspect 使用说明](../src/cli/README.md#inspect-a-database)。

## P0 观察到的行为和驱动取舍

三种候选都满足这次实验的调度和事务要求，测量范围重叠。选择 `node:sqlite` 的理由是减少原生依赖和构建维护成本。每个进程按角色拥有自己的连接，由专用 Worker 执行整笔本地操作。跨线程只传可序列化的操作参数与结果。禁止把一笔事务拆成允许其他请求插入的多条消息。不能把 Worker 隔离当成凭据隔离。

2026 年 12 月 12 日在 macOS arm64、Node.js 24.13.1 和项目初始 DDL 上，三种候选与同步对照各轮换五次。另一进程持写锁，竞争连接临时设置 200 毫秒等待。主线程每 10 毫秒调度一次。只计入 `BEGIN IMMEDIATE` 发起到收到 BUSY 之间的回调。

| 方案 | 回调中位数 | 五轮范围 | 取舍 |
| --- | --- | --- | --- |
| `node:sqlite` 加 Worker | 22 | 20 至 22 | 无第三方原生依赖，当前 Node 版本仍提示实验性 API |
| `better-sqlite3` 加 Worker | 22 | 21 至 22 | 同样需要 Worker，额外管理原生构建 |
| `sqlite3` 异步接口 | 21 | 21 至 22 | 需要确保异步请求不会混用同一事务 |
| `node:sqlite` 主线程同步对照 | 0 | 0 至 0 | 持锁等待阻塞主线程 |

四种实现都在释放锁后首次重试提交成功。合成延迟外键令 COMMIT 失败，显式回滚后同连接可再写。每次试验分别在提交前后强杀独立子进程，40 次重开均只保留已提交行。驱动内置的 SQLite 版本不同，实验不支持吞吐排名或断电保证。

另用 General 输入和唤醒 Job 做了回执中断实验。先设置其他 PRAGMA 再设超时的组有 3 轮失败，留存的首份错误栈指向连接初始化，扩展码为 261。把等待上限提前到构造时，20 轮均通过。故障注入只覆盖两个确定的切断点。生产实现仍需处理超时耗尽、异常退出与取消。原型在本机 `experiments/sqlite-p0/`，未纳入版本控制。01 和 03 必须把相应行为验证纳入仓库，以便其他环境独立复现。

## 通用验收方法

每项均须核对 [项目约定](../AGENTS.md)、[术语表](glossary.md)、[事务归属](PERSISTENCE.md#3-本地事务核对) 和 [运行协议](Architecture.md#42-run-生命周期与输入接续协议)。每次改动跑 `mise exec -- pnpm check`，把新测试接进相应命令。涉及新依赖时，安装前先用最小样例核对取消、兼容性和错误传播，再更新 `package.json` 与 `pnpm-lock.yaml`。现有类型、约束和触发器不能为通过测试而削弱。

- 每项先确认表中的前置已合入、路径边界与场景，再分别收集单测、实际运行、性能三类证据。挂接测试、类型和启动入口时，只改该项用到的文件。涉及业务接口的改动先定类型、状态所有者和提交边界。
- 涉及交互的 PR 附脱敏对话、通知、恢复结果或操作回执供独立审查。代码合并与用户体验评阅、交易授权分别记录，代码审查不能代替后两项。
- 性能栏是拟议的工程回归标准。先在已合入前置的 `main` 上跑同一探针，再在分支上交替跑至少五轮，记录中位数、范围、错误和实际完成量。已有路径的耗时或积压中位数超过基线 20% 且范围不重叠则失败。范围重叠则加测，仍无法区分就不声称有差异。零基线看绝对失败条件。新路径先记录主干缺失，再按本项的绝对条件验收，首次通过后留基线。阈值用于发现回归，不承诺外部服务时延。压测只用本地合成输入或脱敏回放。
- 所有外发消息和私有写操作都要有相应授权。实际订单、撤单与保护单验证逐家明确环境、账户、金额和步骤。没有授权或适用环境，实测栏保持未勾选。每条证据分清本地运行、模拟、测试环境和实盘。

## 后端基础与输入恢复

### 01 文件连接与事务

- [x] 从 `main` 开始，在 `src/store/db.ts`、同目录 Worker 与 `tests/db/` 实现连接生命周期。新库只初始化一次。并发打开不能重放 DDL，未知版本明确拒绝。保留 `schema.sql` 为唯一 DDL。沿用 [mise.toml](../mise.toml) 锁定的 Node.js 24.13.1。记录运行时 Node 与 SQLite 版本。`c58a21b` 合入。合成实进程验证并发初始化和版本拒绝，基线为 Node.js 24.13.1、SQLite 3.51.2。见 [Worker 测试](../tests/db/worker.test.ts)。
- [x] 在同一台 macOS arm64 主机上对照 Node.js 24.13.1 和 24.24.0，连接、竞争、取消、提交失败、进程强杀与重开测试各通过 55 项。项目继续锁定 24.13.1。`node:sqlite` 仍属实验性 API，实际升级时按目标版本重跑。见[数据库复跑说明](../src/store/README.md#等待与恢复)。
- [x] 单测覆盖初始化失败关闭连接、关闭后拒绝请求、回滚失败废弃连接。构造连接时设置等待上限，每次显式设置并读回 WAL、FULL、外键、递归触发器与 `busy_timeout`。最后一项返回列名 `timeout`。单测与合成实进程分别验证故障和连接设置。见 [Worker 测试](../tests/db/worker.test.ts)。
- [x] 实测用两个进程抢写同一文件。`BEGIN IMMEDIATE` 失败先辨别主码和扩展码。等待耗尽要返回失败。只对仍开启的事务回滚，重读后有界重试整笔本地操作。让延迟外键在提交时报错，再用原连接提交有效数据并重开核对。模拟取消、Worker 退出和丢回执，结果未知时按业务身份查证。网络调用始终在事务外。合成实进程核对 BUSY、原连接继续写入、强杀重开和原业务身份。单测核对 `BUSY_SNAPSHOT` 和整笔重试。见 [Worker 测试](../tests/db/worker.test.ts)及[事务边界](../src/store/README.md#注册本地操作)。
- [x] 性能用独立持锁进程重复 P0。竞争连接等待超过 150 毫秒且确实收到 BUSY 时，主线程 10 毫秒回调少于 2 次即失败。无冲突的 100 笔短事务另外记录总耗时和成功数，少一笔即失败。合成实进程探针用 `mise exec -- pnpm test:db` 跑五轮，逐轮核对 BUSY 时间窗回调、100 笔确认和重开后记录，并输出耗时。见 [Worker 探针](../tests/db/worker.test.ts)。

### 02 协议边界与角色配置

- [x] 从 `main` 开始，在 `src/contracts/` 独立实现已用到的 parser，在 `src/bootstrap/` 按角色解析最小配置。`protocols.ts` 保持纯声明。未装配的角色组合继续整体拒绝。`8bd0601` 合入。合成实进程验证未装配组合在启动任何角色前整体拒绝。见 [bootstrap 测试](../tests/contracts/bootstrap.test.ts)。
- [x] 单测在 `tests/contracts/` 覆盖非法时间、代次、revision、十进制字符串、重复角色与脱敏错误。金融值不得经 JS `number` 中转。单测包含超出安全整数的精确十进制文本与字段级错误。见 [parser 测试](../tests/contracts/parsers.test.ts)和 [bootstrap 测试](../tests/contracts/bootstrap.test.ts)。
- [x] 实测用合成配置启动子进程，缺项时不打开库或网络。验证 `agent` 无交易所凭据。独立进程不得继承不属于自己的环境变量。合成实进程覆盖启动前校验、各角色配置白名单和父进程覆盖率环境排除，并检查运行中 core 与 agent 的环境。见 [bootstrap 测试](../tests/contracts/bootstrap.test.ts)和 [General 进程回放](../tests/recovery/general.test.ts)。
- [x] 已在模拟环境用正式入口启动独立 `reconciler`，用只读能力核实撤单与两笔成交，拒绝误用发送凭据和调度写操作。见[角色装配](../src/bootstrap/assembled.ts)、[启动入口](../src/bootstrap/reconciler.ts)和[进程契约](../tests/contracts/reconciler-process.test.ts)。两家交易所的实际权限仍需分别验证。
- [x] 性能用同一组 1000 份合成输入测解析总耗时，任一条错误接受、错误拒绝或发生外部 I/O 即失败。单测探针跑五轮，每轮正确接受 500 份、拒绝 500 份，文件、SQLite 和网络 I/O 探针均为 0，并输出每轮耗时。见 [parser 探针](../tests/contracts/parsers.test.ts)。

### 03 消息持久接收

- [x] 依赖 01、02。在 `src/runtime/` 和 `tests/recovery/` 将已认证输入的来源去重、scope 内 seq 分配、Inbox 写入和唤醒 Job 创建或合并放进同一事务。提交后才确认接收，暂不绑定 Run。`feb2fdd` 合入。合成 CLI 实进程查到 2 条 Inbox 与 1 个唤醒 Job，Run 与 Outbox 均为 0。见 [Inbox 演示](../tests/recovery/README.md#检查合成输入)。
- [x] 单测覆盖 General 与 Session 隔离、同文新事件、同来源重投和中途失败。未经授权的输入不得创建任务。同一来源身份携带不同内容要拒绝。上一轮唤醒任务结束后，新任务使用独立去重键。单测核对原回执、独立 seq、回滚后可用的 seq 和新 Job 去重键。见 [Inbox 测试](../tests/recovery/ingress.test.ts)。
- [x] 实测让 Worker 在提交前和提交后回执前分别退出。重开先看到 0 或 1 对记录。并发重投同一来源两次，只保留一条输入和一个活跃待办。再发相同文本的新事件，得到两个 seq 和一个待办。合成实进程在两个切断点各强杀 5 次，结果均符合预期。见 [Inbox 故障回放](../tests/recovery/README.md#重放故障)。
- [x] 性能用 20 对并发重投记录确认耗时与待办数，同一来源重复入库、已确认输入丢失或出现多个活跃待办，任一发生即失败。合成负载回放五轮，每轮 40 次确认、20 条 Inbox、1 个活跃 Job，重开查回全部 20 个回执。见 [Inbox 回放记录](../tests/recovery/README.md#重放故障)。

### 04 Run 认领与恢复

- [x] 依赖 03。在 `src/runtime/`、`src/agent/` 和 `tests/recovery/` 实现短 Run、领取代次、持久扫描、checkpoint 和收尾时的 Inbox 重查。先将输入先提交与收尾先提交两种顺序写成可执行用例。`3acf78a` 合入。两种顺序均有合成实进程用例。见 [Run 接续回放](../tests/recovery/README.md#04-接续同一会话)。
- [x] 单测覆盖失效 claim、待澄清输入、重复唤醒、并发认领与终态不可重开。待决提案允许跨 Run 保留。未决原调用与工具失败别名也有单测回归。见 [Run 单测](../tests/recovery/run-lifecycle.test.ts)和[别名回归结果](../tests/recovery/README.md#04-工具别名回归)。
- [x] 实测双进程交换提交顺序。输入先提交则原 Run 继续，收尾先提交则新 Run 承接。杀掉 Worker 后沿原 Run 和检查点接续，旧代次再写必须失败。合成实进程验证两个顺序各 500 对。5 次强杀均沿原 Run 接续，只追加结果 checkpoint，旧代次写入均被拒。见 [Run 实测](../tests/recovery/README.md#04-本地实测)。
- [x] 性能并发注入 100 对输入与收尾，记录积压清空时长。任何 scope 出现 2 个非终态 Run，或两次完整扫描后仍有可处理输入无待办，均失败。合成实进程每种顺序及自由竞争各跑五轮，每轮 100 对。全部 15 批积压归零，两类失败均为 0。见 [Run 五轮测量](../tests/recovery/README.md#04-本地实测)。

## 从对话到持续跟进

### 05 授权入口与消息投递

- [x] 依赖 03。在 `src/adapters/telegram/`、`src/adapters/http/`、`src/bootstrap/core.ts`、`src/bootstrap/main.ts` 与 `src/delivery/` 装配 core，按需提供健康查询。通过 `tests/scenarios/` 验证白名单和 Outbox。HTTP 框架先用取消和请求期限样例选定。`node:http` 的本机合成样例先验证请求期限与断开取消，五轮通过。`de31224` 合入后，仓库中的合成实进程用例可重放半包断连、期限、取消写入和提交后丢回包。见 [HTTP 场景](../tests/scenarios/core-http.test.ts)。
- [x] `a25f2c4` 的 [Telegram 投递单测](../tests/scenarios/telegram-delivery-units.test.ts)覆盖 Topic 映射、未授权回调、重连、发送回执丢失与迟到的置顶回执。`response_lost` 保留未知结果，Outbox 恢复后不盲目重发。明确收到限流拒绝时，等到指定时间再重试。[Telegram 进程回放](../tests/scenarios/core-telegram.test.ts)另核对置顶快速替换、第三方置顶和旧版回执恢复。
- [x] 实测对受控测试会话发消息并从 API 查回同一 scope 的持久记录。未授权请求在读取保护数据及模型调用前拒绝。拒绝的聊天不能查询健康详情。检查实际投递和开关置顶后的最终状态。对应 AC-15、19。`de31224` 的历史真实授权联调中，`/health` 与 API 回执一致，独立健康消息投递、置顶、定向撤顶各 1 次，最终无置顶。该次联调中首条 `/hrafn_receipt` 的发送结果未知，未重发。合成实进程另核对未授权 HTTP 和 Telegram 请求、无健康回复，以及撤权后无模型请求。见 [入口场景](../tests/scenarios/README.md#本机消息场景)和 [General 故障回放](../tests/recovery/README.md#06-故障复现)。
- [x] 性能用本地 HTTP 客户端重放 100 个已授权和 100 个未授权请求，记录入口确认耗时。越权访问次数必须为 0。模拟断网恢复后，已确认输入缺失数必须为 0。合成实进程回放五轮，每轮确认 100 条、拒绝 100 条、重启查回 100 条。另用本机代理切断已提交请求的回包，查回原回执。见 [05 回放记录](../tests/scenarios/README.md#05-回放记录)和 [断连场景](../tests/scenarios/core-http.test.ts)。

### 06 首次真实对话

- [x] 依赖 04、05。在 `src/agent/`、`src/bootstrap/agent.ts`、`src/adapters/llm/`、`src/tool_runtime/`、`src/adapters/http/` 与 `tests/recovery/` 接通 General 对话。用最小请求验证供应商 SDK 的工具调用、取消与错误传播。内部通道只接受已认证工作身份。`a9f1ed1` 合入。真实授权联调验证供应商工具调用，合成实进程经相同 SDK 验证超时取消、断连、429 和鉴权。见 [Messages 客户端](../src/adapters/llm/README.md)和 [General 回放](../tests/recovery/README.md#06-general-回放)。
- [x] `a25f2c4` 的 [同名工具恢复单测](../tests/recovery/general-tool-batch-units.test.ts)让同一回复两次调用同名工具。两次调用有独立的 `ToolCallRef`，都绑定原 Active Input。首项完成、次项未登记时不能切换输入。恢复后拒绝旧代次，按同一业务去重键只生成一条回复，并追加保存两项结果的 checkpoint。工具清单不提供交易发送能力。[Run 单测](../tests/recovery/run-lifecycle.test.ts)另核对不同工具的批次边界。[General 进程回放](../tests/recovery/general.test.ts)覆盖真实进程中的工具派发与恢复。
- [x] 实测完成一次 Telegram 对话，按 API 查回原记录。让 core 提交效果后丢掉内部回包，分别重启 core、agent。原调用查回同一结果，拒绝旧代次或伪造输入。记录实际模型请求、持久化步骤、回复和外部投递，隐藏凭据。对应 W10、W11。`a9f1ed1` 的历史真实授权联调中，一条 Telegram 健康问题的输入正文内有重复文字，共收到 1 条回复。模型请求 2 次，分别为 686 和 1172 毫秒，持久化 4 步、2 个工具调用、6 个 checkpoint，实际投递 1 次。恢复原快照并重启后，原 API 查回同一结果，与数据库一致，未重发。合成实进程分别重启 core 和 agent，复用原调用结果，拦截旧代次、伪造输入与撤权后迟到的放行回包。见 [General 回放](../tests/recovery/README.md#06-general-回放)和 [core 实例换代记录](../tests/recovery/README.md#06-core-实例换代)。
- [x] 性能用固定模型回放 20 轮双工具回复，记录每轮从接收到 Outbox 提交的耗时。每轮应有 2 个独立调用，因恢复重复产生的业务效果必须为 0。真实模型耗时单列。合成实进程分别回放查询加完成、两次同名查询后再完成。两组各跑五轮，每轮 20 条输入。每个双工具回复记录 2 个独立调用，同名查询组另记后续的完成调用。共 200 条回复，重复效果为 0。故障回放另核对重启后无重复提交。真实模型耗时见上一项。见 [五轮测量与逐条延迟](../tests/recovery/README.md#06-本机测量)。

合入版本在新模型请求交给网络前检查 core 实例和授权。已交给网络的请求无法撤回。见 [core 实例换代记录](../tests/recovery/README.md#06-core-实例换代)。

### 07 交易系统和独占绑定

- [x] 依赖 06。在 `src/trading/`、`src/context/`、`src/tool_runtime/`、`tests/scenarios/` 接入系统、系统版本与持久 Session。建会话即提示选择账户，系统和账户绑定分别结构化确认。先用合成账户验证独占关系，08 再接实际观察。
- [x] 单测验证版本保留、同一系统至多一个活跃 Session、账户和 Session 双向排他。显式解绑在 `closing` 阶段仍占用，空仓不释放。General 无确认权。
- [x] 实测对同一合成账户并发确认两个 Session，展示唯一归属。非空账户不强制清仓。用户显式解绑后再绑定，旧任务失效，历史仍可查。11 再验在途发送。对应 AC-01、08、W03、W06。
- [x] 性能用两个进程重复 50 次抢绑，报告事务完成时长。每轮有效绑定超过 1 个，或持久记录与用户收到的结果不符即失败。

PR #10 的本机验收覆盖回环 HTTP、Telegram Topic 回放、双进程抢绑和进程恢复。前序文本会阻止确认。误发时，原发送者可以放弃本人尚未纳入 Run 且未关联澄清的一条文本，再重新确认。真实渠道、Session 自然语言处理和实际交易留待后续验收。[操作手册与本机实测](SESSION_BINDINGS.md#本机实测)

已授权 Topic 可用 `/binding` 查当前绑定，再单独确认解绑。core 在首次发送和重试 Session 用户回执前，按原 Inbox 核对当前授权与 Topic 路由。绑定状态回执还核对绑定编号、代次和状态。core 保留送达未知的原回执。[断连与限流回放](SESSION_BINDINGS.md#断连与限流回放) · [撤权后重启](SESSION_BINDINGS.md#撤权后重启)

### 08 只读行情和账户事实

- [x] 依赖 07。core 提供只读 BTC 盘口及已授权账户事实。Node HTTP 和 `ws` 的期限、取消及重连已通过回环测试。金融运算使用 `decimal.js`。
- [x] 回放覆盖 REST 与 WS 乱序、断线、缺失、来源时间、旧账户数据和跨账户隔离。实进程验证本机确认、撤权、重新授权及撤权后解绑。持仓和余额来自交易所观察。角色配置测试验证 `agent` 无交易所凭据。
- [ ] 在获授权的只读环境交叉核对一个账户和行情快照，断流后展示过期或未知。无权查询时保留缺口。对应 AC-02、17、21、25。
- [x] 两个行情来源各回放五轮，每轮 1,000 条重复和乱序消息。旧值误标 current 和精度错误均为 0。[操作手册与回放结果](READ_ONLY_FACTS.md#本机验收)

### 09 持续导航与证据修订

- [x] 依赖 08。已接入 Watch、复议 timer、证据更正、未来分支和 Memory。后台整理使用受限 Job。09 保存结构化讨论，普通 Session 自由文本的模型消费由 09b 单独交付。[操作手册](SESSION_WATCH.md)
- [x] 本机测试覆盖观察注册失败、取消与替换、复议单独确认、到期中断、证据依赖、后台失效代次和模型停机时的固定提醒。历史保留旧证据和当前反证。
- [x] 在同一 Session 按[参考场景](UsageScenario.md)两段截止时刻回放当时可知信息。第一段零提醒。退出本机 Telegram 客户端后回放第二段，原 Topic 收到一条合成提醒。分别核对客户端重新打开后的提醒和 core 强杀重启后的 trace，并用同一 Session 的 HTTP 接口补充讨论和未来分支。复议只重开讨论。[联调记录](../tests/scenarios/README.md#telegram-客户端退出联调与用户评阅)
- [ ] 用户评阅提醒是否有用并记录反馈。订单批准留待 10 和 11 验证。09 对应 AC-03、04、05、09、10、20、22、24 至 29。
- [x] 五轮各回放 100 个事件和 10 个到期项，核对到期至 Outbox 的延迟。取消项误触发、同一期 timer 重复生效和合格触发遗漏均为零。[负载与恢复记录](../tests/scenarios/README.md#09-持续跟进)

### 09b 同一 Session 自由对话

- [x] 依赖 09。`e8a3819` 接通 Session 对话。按[对话与恢复手册](SESSION_CONVERSATION.md)核对 CLI、HTTP 和 Telegram 收件与结果。原生回复只关联本机器人在原话题送达的固定提醒。仅运行 core 时，固定提醒和 `/discuss` 仍可用。`845cbc8` 加入[离线 CLI 自测](../.cursor/skills/verify-hrafn/features/session-conversation.md)。
- [x] [单测](../tests/db/neon-active.test.ts)和恢复场景覆盖[连续输入、撤权和代次](../tests/recovery/session-access.test.ts)、[失效 Watch](../tests/recovery/session-watch-access.test.ts)、[阻塞澄清](../tests/recovery/session-clarification.test.ts)与[失败恢复](../tests/recovery/session-effects.test.ts)。[对话进程回放](../tests/recovery/session-conversation.test.ts)核对旧确认保留原拒绝、新确认重验。09b 的[工具清单](../tests/contracts/conversation.test.ts)不含订单批准和发送。
- [x] 本机分进程交错运行两个 Session 和 General。七轮完成 21 条输入。另做五轮模型断连，完成 15 条输入。工具回包丢失后分别重启 core、agent 或两者，每种完成 5 轮。未发现串话、遗漏或重复写入。见[测试范围与计时](SESSION_CONVERSATION.md#09b-验证记录)。
- [x] 早期候选 `9682fcc` 在已授权 Telegram 群完成一次真实模型联调。核对原话题的引用、回复和重启后回执。最终版本用隔离回放复核，未重复发群消息。
- [ ] 用户评阅原话题中的提醒、回复和失败引导，记录实际使用反馈。

## 模拟执行与交易轮次

### 10 提案与独立批准

- [x] 依赖 09b。core 封存不可变提案项和当前展示，支持部分替换。批准和所选项的 `submit_order` 待办同事务保存。发送和核对属于阶段 11。
- [x] 本机回归覆盖同批撤回、模型发出后新输入、较早未处理文本、阻塞澄清、模型失败、陈旧回调、原项身份、异参重放和全删拒绝。订单、系统、绑定和复议时间分别核对所选项的 kind。
- [x] 在合成原 Topic 与 HTTP 实测旧回调稳定拒绝、更新展示后重新选择、三笔空仓按比例买入减仓、拒绝终止旧项和暂缓取消旧待办。五轮各 100 对重复确认共 500 次批准和 500 条唯一待办，逐项核对身份，0 次订单提交。覆盖提交前及提交后回包前的恢复。[操作与实测证据](ORDER_PROPOSALS.md)
- [x] 独立运行 [CLI 专项](../.cursor/skills/verify-hrafn/features/order-proposals.md)，检查历史展示、部分选择、回执重投和重启后的待办身份。真实模型经本机 CLI 在合成账户上另试六条未写入提示的口语，核对了条件句、混合决定、撤回、复述和拒绝后停止建议。
- [ ] 在已授权的真实 Telegram Topic 验收订单交互，记录用户评阅。09b 的真实提醒引用只证明对话链路。对应 AC-05 至 07、12、23、W05。

### 11 模拟发送与独立核对

- [x] 依赖 10。已接入[可观察的本机模拟交易所](SIMULATED_EXECUTION.md)。只有 core 的确定性执行者能发送。`reconciler` 有独立的只读授权和受限的核对事实写入口。
- [x] [数量与账户](../tests/scenarios/execution-sizing.test.ts)覆盖三币步长、半仓、组合等待、冻结、过期、可减量、独立抵押和保护不足。先登记发送生命周期，再核对有效绑定、批准和 attempt。[恢复测试](../tests/recovery/simulated-execution.test.ts)覆盖进程强杀、跨租约、解绑、重绑和原身份归属。
- [x] [正式进程演练](../tests/scenarios/simulated-execution.test.ts)覆盖受理后丢回包、取消请求后迟到受理、重复成交、部分成交和保护失败。core 停止后由独立核对进程补查。[事件与历史](../tests/scenarios/execution-events.test.ts)共同缺失时保留未知。原始事件足以证明终态和成交明细时，可在历史接口不可用时完成核对。对应 AC-06 至 08、11、12、16、18、20、21、23、25 的本机模拟部分。
- [x] `8230b2c` 五轮各 50 个独立意图逐项丢回执，共 250 次原始请求、250 张订单和 250 笔成交。逐项比对未见重复。启动核对进程至清空每批积压用时 1460、1070、1066、1079、887 毫秒，中位数 1070 毫秒。

- [x] `475e5e2` 重跑五轮，250 次原始请求、250 张订单和 250 笔成交逐项一致。每批清空用时 1017、743、1033、1043、1016 毫秒，中位数 1017 毫秒。[独立账户调度](../tests/scenarios/execution-parallel.test.ts)另验一个账户等待受理时另一账户可继续。

### 12 交易轮次和回顾

- [x] [交易轮次与回顾](TRADING_EPISODES.md)连接成交归属、用户界定、全平依据与独立回顾任务。支持指定单轮或合并查询。系统改进经单独提案确认，历史版本保持不变。
- [x] [生命周期](../tests/scenarios/episode-lifecycle.test.ts)覆盖部分退出、全部核实平仓、余单和迟到成交。每 Session 至多一轮进行中。单个标的平仓不结束整轮。[仓位变化](../tests/scenarios/position-review.test.ts)由用户核对，不能追认批准。
- [x] [人工界定](../tests/scenarios/episode-manual-close.test.ts)和[旧绑定核对](../tests/scenarios/episode-former-binding.test.ts)保留原始事实及其代次。缺少订单和成交时可[单独记录仓位说明](POSITION_EXPLANATION.md)。[回顾更正](../tests/scenarios/episode-recap-correction.test.ts)核对修订、读权和投递依据。
- [x] [本机三币演练](../tests/scenarios/episodes.test.ts)独立构造 BTC、ETH 和 SOL 开仓、分别减半和逐币全平成交。核对同轮归属、回顾、后续轮次及系统版本。原始对话的 U9 和 U12 只记录模拟批准。对应 AC-13、14、22 至 24、27 的本机部分。原话题投递使用回环替身。
- [x] `mise exec -- pnpm test:episodes-load` 挂起首轮回顾，逐轮核对新输入的接收、提交回执和独立连接查回时间。20 轮均在恢复回顾前收到新输入。强杀后每轮只有一份回顾和一条 HTTP 投递，再次重启无重复。[复验方法](../.cursor/skills/verify-hrafn/features/episodes.md)

## 两家交易所与恢复验收

### 13 Hyperliquid

- [ ] 依赖 12。改 `src/adapters/exchanges/hyperliquid/` 和 `tests/scenarios/`，在明确授权的环境验证选定交易路径。
- [x] [合成回放](../src/adapters/exchanges/hyperliquid/README.md)覆盖签名输入、精度、标识、超时、撤单、部分成交和保护状态。回放入口只接受合成输运，未接入正式发送调度。
- [ ] 在获准的环境确认实际签名、输运和 SDK 不会隐式重发。
- [ ] 实测分列鉴权、提交、撤单、保护单建立、触发、成交与核对证据。按逐项授权执行，未发生的状态保持待验。记录实际订单数、抵押边界和部分成交后的保护情况。对应 AC-08、11、12、18、21。
- [x] [本机核对](../tests/scenarios/hyperliquid-reconciliation.test.ts)五轮各 100 对 REST 和 WS 回执。逐笔比对两个账户的成交，重复入账、额外发送、跨账户归属错误均为 0。[计时和范围](../src/adapters/exchanges/hyperliquid/README.md#本机合成证据)
- [x] [离线回归](../tests/scenarios/hyperliquid-reconciliation.test.ts)覆盖撤单回执早到、迟到和丢失时原订单新增的 0.2 成交，以及同批冲突时原订单和成交保持原值。提交回执与已核实的订单 ID 冲突时，两种到达顺序均保留事实并要求复核。`inspect --execution` 验证两种顺序的计数一致。

### 14 Backpack

- [ ] 依赖 12，可与 13 分支独立开发，实际验收在 13 后。改 `src/adapters/exchanges/backpack/` 和 `tests/scenarios/`。先核实可用环境及其限制。
- [x] [离线适配器](../src/adapters/exchanges/backpack/README.md)用合成样本核对签名输入、精度、客户端标识、撤单和保护关联。缺少覆盖量依据时保留未知。
- [ ] 验证真实签名和适用的测试环境。未确认可用沙箱。
- [ ] 实测以本交易所独立记录鉴权、下单、撤单、触发、成交、保护数量、抵押及断线后核对。无合适测试环境时保持未验证，未经另行明确授权禁止转实盘。对应 AC-08、11、12、18、21。
- [x] [本机核对](../tests/scenarios/backpack-offline.test.ts)五轮各 100 对乱序及重复回执。重复累计、误报保护和未知结果自动重发均为 0。[计时和范围](../src/adapters/exchanges/backpack/REPLAY.md)

### 15 重启恢复与连续使用评审

- [x] [运维手册](../ops/README.md)列出最小部署、健康查询、备份恢复和脱敏导出。[后端验收清单](BACKEND_ACCEPTANCE.md)按 PRD 逐项登记证据、环境和缺口。两家交易所仅完成离线演练。
- [x] 本机覆盖[授权导出与字段排除](../tests/recovery/trace-export.test.ts)、[备份完整性](../tests/recovery/backup.test.ts)、[恢复后的权限和双端重投](../ops/TAKEOVER.md)以及[轮询与服务故障](../ops/CONTINUITY.md)。置顶指向健康查询，轮询成功时间与行情、账户观测时间分别核对。
- [ ] 实测在目标 Linux 主机用脱敏备份恢复。带未决订单、Watch 和待决提案重启，先核对账户与订单，禁止重放交易。比较同机与异机的 Telegram、API 权限及上下文。用户评阅真实对话，模拟分支和历史证据分列。对应 AC-15、16、19、20、W11。

  另列存储耐久证据。在目标 Linux 环境记录文件系统、挂载参数和设备写缓存策略，追踪提交与同步系统调用。仅在明确批准的隔离测试机和合成数据上做断电恢复试验。由独立观察端记录已确认的输入 ID，恢复后逐项查对并执行完整性与外键检查。缺少环境时标记断电未验证。不得在用户设备或生产主机上断电。
- [x] [固定大小合成备份](../ops/DRILL.md)五轮分别记录启动至首次查回原回执和待办清空的时间。另用同一备份核对 HTTP 与 Telegram 回放，重复批准新增发送 0 次。
- [ ] 在目标环境以固定大小脱敏备份复测。双端重复批准导致新增发送、已提交记录丢失或实际凭据出现在导出中，任一出现即失败。

桌面、独立失联告警与向量检索均不作为首版前置。两家交易所分别保留验收状态，一家通过不会改变另一家的状态。
