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

个人内测使用 BTC 永续 15m EMA 趋势做多。常驻实例已升级至 `186f431`，仅观察。下列复选框按整项验收，已完成的分项和各自限制见[观察版升级验收](BACKEND_ACCEPTANCE.md#观察版升级验收)。公开行情和测试网成交分别核验。[五轮测试网保护组](BACKEND_ACCEPTANCE.md#保护单与原话题成交回执)的十笔成交与原 Telegram 话题的十条成交通知逐笔对应，已覆盖止盈和止损。17B 仍需证明零成交和部分成交后均能安全收尾，再实测保护数量、子单拒绝与失败通知。

- [x] 16 扩展原有 `inspect` 只读快照。按实际请求查看已保存的 Context 结构、工具调用、处理结果、用量和投递状态。Watch 缺少采样记录时标出证据不足。见[诊断回放](../.cursor/skills/verify-hrafn/features/inspect.md)。
- [ ] 17A 先验证公开数据的来源、时间和价格口径，再接通对话工具。主网只读分析和测试网账户分别配置。行情中断时保留缺口，恢复后核对连续性。
- [ ] 17B 先验证禁写、账户绑定与独立核对，再在明确授权后验证测试网签名、提交、撤单、成交和 TP/SL。用测试网本身的盘口、精度和抵押事实检查可执行性。发送结果不明时禁止自动重发。
- [ ] 18 先验证同一范围内的检索和引用，再做 Telegram 追问。查询、工具缓存和后续回复遵守当前权限。旧批准不产生新决定。
- [ ] 19 按价位穿越与已收盘 K 线触发。先判定事件，再决定普通观察是否投递。复议定时器、成交和保护异常独立处理，保留原 Topic 路由。
- [ ] 20 先按 [参考场景](UsageScenario.md) 的时点做对照，再从日常使用积累 15 至 20 条经授权、脱敏的样本。逐条记录用户判断和程序结果。
- [ ] 21 先以合成输入演练，后按[接管手册](../ops/TAKEOVER.md)核实授权副本。正式启用前确认旧实例退出、待办归属以及发单开关。
- [ ] 22 单独确认网络、账户、品种、额度、操作和停止条件。测试网通过不开放主网发送。主网分别记录获准、实测和仍未知的行为。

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
