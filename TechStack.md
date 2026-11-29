# hrafn 技术选型

版本：0.5  
日期：2026-11-29  
状态：第一阶段选型基线，供交叉审查  
对应需求：[PRD.md](PRD.md)，版本 0.6

## 1. 文档边界与依据

本文决定采用哪些技术、选择理由、备选方案与适用限制。模块划分、状态机、数据表、事件路由、审批实现、并发控制和故障恢复属于后续架构设计，不在本文展开。

用户已确认采用讨论中的推荐方向，并明确：用户入口为 Telegram Bot；首版交易所为 Hyperliquid 与 Backpack；开发和调试优先 Hyperliquid。Backpack 不能因调试顺序而被默认推迟到第二版。

选型以单用户、单台 Linux 常驻主机为初始部署基线。macOS 用于本地开发，调试时将后端部署在 omarchy，通过已有 Tailscale 网络从 MacBook 访问。服务于两个交易所不意味着需要多实例部署。后续若改变为多主机、多实例或多用户运行，需要重新检查存储与部署选型。

“已定”表示用户已确认的方向；“本稿推荐”表示为落实该方向补充的具体依赖；“待定”表示缺少实际接入条件，不在本文虚构结论。官方文档确认的是上游能力，不等于 hrafn 已完成接入验证。

## 2. 选型总表

| 编号 | 决策项 | 首版选择 | 状态 |
| --- | --- | --- | --- |
| TS-01 | 主语言与运行时 | Python + asyncio | 已定；Python 小版本待依赖兼容性检查后固定 |
| TS-02 | 项目与依赖管理 | uv、pyproject.toml、uv.lock | 已定 |
| TS-03 | Agent harness | 自行实现范围有限的 harness，不引入通用 agent 框架 | 已定 |
| TS-04 | 模型接入 | 首个模型供应商的官方异步 SDK | 方式已定；供应商与模型待定 |
| TS-05 | 数据定义与校验 | Pydantic | 已定 |
| TS-06 | 持久化 | SQLite + aiosqlite | 已定 |
| TS-07 | 工具接入 | harness 内类型化工具优先；需要跨客户端复用时再引入 MCP | 已定 |
| TS-08 | Hyperliquid | 官方 API；hyperliquid-python-sdk 用于 HTTP 与签名，websockets 用于实时接入；首版交易仅覆盖永续合约 | 已定 |
| TS-09 | Backpack | 官方 REST / WebSocket API；HTTPX、websockets、cryptography | 交易所及官方接入方向已定；客户端依赖本稿推荐 |
| TS-10 | 数值与指标计算 | 金额与订单数量使用 Decimal；指标库按首套系统选择 | 数值方向已定；指标库待定 |
| TS-11 | 用户入口与通知 | Telegram Bot；python-telegram-bot | 渠道已定；Python 客户端本稿推荐 |
| TS-12 | 常驻部署 | Linux + systemd + uv 环境；omarchy 用于调试部署，Tailscale 用于远程访问 | 已定；具体部署配置待设计 |
| TS-13 | 开发质量与评估 | pytest、Ruff、Pyright；本地 trace/case 与人工评审起步 | 已定 |
| TS-14 | HTTP 服务 | FastAPI；独立客户端 API 与按需健康查询 | 已定；具体接口范围待设计 |
| TS-15 | 量化规则表达与求值 | Pydantic 结构化规则定义、持久化版本与确定性 Python 求值 | 已定；支持范围由首套系统确定，具体 Schema 待设计 |

## 3. 语言、运行时与项目工具

### 3.1 Python + asyncio

Python 承接已有异步编程和 agent harness 经验，减少首版开发中的语言切换。asyncio 适合模型调用、行情获取、账户查询和 IM 通信这类 I/O 工作。[S1]

选择异步运行时不代表所有第三方 SDK 都是异步的。接入时需要核查阻塞行为；具体隔离方式留给架构设计。当前不以高频交易、极低延迟撮合或重型回测为技术目标。

备选是 TypeScript + Node.js 或 Rust。若主要开发工作转向 Web 产品，可重新评估 TypeScript；若后续出现实测性能限制或明确的系统语言维护需求，再评估 Rust。首版不为可能出现的瓶颈同时引入多种主语言。

### 3.2 uv 与版本固定

统一使用 uv 管理 Python 环境、依赖和开发工具，项目依赖声明在 pyproject.toml，解析结果通过 uv.lock 固定。[S2]

Python 小版本与第三方包精确版本在初始化依赖、验证 Hyperliquid SDK 和 Telegram 客户端兼容性后记录并固定。本文不把文档页面的“latest”或开发版本直接作为部署版本。

## 4. 模型与 harness

### 4.1 自建 harness

保留对模型调用、工具请求、session 上下文和 trace 的直接控制。复用成熟的模型 SDK、网络库与数据库库，不把“自建 harness”扩展成自研所有基础组件。

Pydantic AI 保留为备选：当供应商适配和工具调用维护明显挤占产品开发时，再比较引入收益。目前不采用 LangGraph 等通用编排框架，也不将开发 hrafn 的 coding agent 直接作为生产执行后端。

### 4.2 供应商 SDK

首版先实现一个供应商的官方异步 SDK 接入。具体供应商、模型、API 服务可用性、预算和延迟目标尚未确定；采用 Anthropic 的架构文章作为参考，不意味着必须采用其模型。

兼容 API 是备选接入方式，工具调用、结构化输出、流式响应和错误行为需逐项验证，不能仅凭“兼容”标签承诺相同能力。

模型供应商与 judge 模型不要求相同。LLM-as-judge 不作为首版必须依赖的运行服务。

模型不可用时，已注册规则的确定性监控、已提交订单状态核对和固定格式通知不依赖 LLM 继续运行，前提是相应数据与通信可用。需要模型参与的注册和交易审议暂停并明确告知；恢复后仍按请求状态、当前事实和批准有效性处理，不自动重放交易请求。组件隔离和错误恢复机制留给架构设计。

### 4.3 Pydantic 与工具调用

使用 Pydantic 定义和校验工具参数、外部输入、结构化模型输出及配置。它提供数据结构和校验能力，不负责证明交易条件成立，也不替代用户批准。[S3]

首版工具以 harness 内可检查的类型化接口接入。若同一交易所能力需要供其他 agent 使用，再考虑 MCP。Skill 用于描述能力的使用方式；MCP 是连接协议，二者不作为互斥的执行技术。[S4]

工具接口、审批边界和交易执行权限在架构阶段设计，必须满足 PRD 的审议与二次确认要求。

### 4.4 规则表达与确定性求值

采用 Pydantic 定义可序列化的结构化规则，由实现并验证过的 Python 求值逻辑处理，生效定义与版本持久化。LLM 负责整理候选规则与澄清语义，用户确认后才启用；Pydantic 校验通过不等于规则成立，市场条件由确定性计算核验。

首版仅开放已实现的指标、条件与逻辑运算，不在运行时执行模型自由生成的 Python 或任意表达式代码。可以从已实现的系统模板和参数开始；尚不支持的条件明确拒绝启用，不静默近似。通用 DSL 或独立规则引擎仅在实际表达需求超出当前支持范围时重新评估，具体 Schema、运算集合与求值接口留给架构设计。

## 5. 存储、记录与检索

采用 SQLite 保存持久化业务状态，使用 aiosqlite 提供异步访问。选择依据是单用户、单机部署和降低运维成本。aiosqlite 使用每连接的后台线程执行数据库操作，异步接口不意味着数据库拥有无限写入并发。[S5][S6]

订单价格、数量及金额以十进制字符串存入 SQLite TEXT 列，读取时还原为 Decimal；不使用 REAL，也不将声明为 DECIMAL 的列当成原生十进制类型。序列化和 JSON 导出同样保留十进制字符串，避免经过 float 丢失精度；精确运算在 Decimal 层完成，不依赖 SQLite 对 TEXT 的隐式数值转换。[S25]

备选 PostgreSQL。出现多主机共享数据库、多实例运行或实际写入竞争超出 SQLite 适用范围时重新评估。交易审议的并发正确性不能仅靠更换数据库保证。

交易 trace、结构化档案与 memory 维持 PRD 中的语义区分；它们不因此必须使用三套数据库。首版采用普通结构化检索，本地 JSON/JSONL 和 Markdown 可作为 case 或档案导出格式，权威存储、索引和备份组织在架构阶段确定。

暂不引入向量数据库、独立记忆服务或知识图谱。是否需要语义检索，依据实际记录规模和查询失败案例再判断。

SQLite 的持久化范围须覆盖待处理事件、定时提醒与后续跟进，使其跨 run 和重启延续。不引入独立队列产品不等于将这些事项仅保存在内存；调度器、事件收件箱及恢复机制的具体组织留给架构设计。

长 session 的单次模型输入应有明确预算，历史检索与摘要策略在架构阶段确定，不默认每次加载完整 transcript。摘要用于组织上下文，不替代生效规则、批准记录与原始证据；当前订单和仓位仍以同步核对的事实为准。

## 6. 交易所与网络接入

### 6.1 Hyperliquid：优先开发与调试

采用官方 API 与官方 Python SDK 作为接入基线。官方开发者文档明确链接 hyperliquid-python-sdk，并提供 mainnet 和 testnet API 地址。[S7][S8]

SDK 当前 HTTP 实现使用 requests.Session，不能直接视为原生 asyncio 客户端。保留官方签名与协议实现的收益，同时需要在后续设计中处理同步调用适配，并验证其对监控与 Telegram 响应的影响。[S9]

实时行情与账户订阅统一使用 websockets 直接接入官方 WebSocket API。Hyperliquid SDK 自带 WebsocketManager 基于线程和 websocket-client，本稿不启用该路径；保留 SDK 的 HTTP 与签名能力。[S13][S24] 运行时仍包含 aiosqlite 后台线程及同步 HTTP 的适配需求，不能描述为纯单线程异步；具体隔离方式留给架构设计。

优先使用专用 API / agent wallet 签名，账户查询使用实际主账户或子账户地址，不能将两者混用。[S10] 不以主账户私钥作为常规接入凭据；实际允许的操作范围按 §6.3 验证，不把签名密钥作为模型上下文。

本稿建议：先用固定 case 与模拟回执验证产品行为，再优先在 Hyperliquid testnet 验证适用的交易接口；mainnet 与 testnet 明确区分。测试网支持不代表全部功能或真实市场条件相同；进入实盘仍遵守 PRD 中的用户审批，不因“调试优先”获得任何自动交易授权。

### 6.2 Backpack：首版必需接入

采用 Backpack 官方 REST / WebSocket API。当前核对的官方 API 文档足以支持直接接入路线，本稿不假设某个第三方 Python SDK 具有官方身份。[S11]

本稿推荐 HTTPX 用于自行实现的异步 HTTP 请求，websockets 用于原生 WebSocket 接入，cryptography 用于 Backpack 要求的 Ed25519 签名。复用密码学库，不自行实现签名算法。[S11][S12][S13][S14]

Backpack 的账户、交易品种、保证金模式与可用测试环境仍需核验。本文不假定存在与 Hyperliquid 等价的公开测试网。调试顺序可以晚于 Hyperliquid，但需完成自身接入与验收后才能称为首版完成。

模拟行为验收、真实鉴权查询与真实订单路径验证分别记录，不能用模拟通过替代实际签名、下单、撤单与 TP/SL 验证。若没有适用测试环境，受控小额实盘是候选验证路径，须先明确金额与步骤，并逐次满足用户审批要求；文档修订不授权任何交易。未验证路径保持未验证状态，具体验收边界遵循 PRD §8。

### 6.3 两家交易所的共同约束与备选

统一技术栈不意味着两家交易所的订单、保证金和仓位语义相同。接入需保留交易所及账户身份，独立验证余额、IMR/MMR 或对应保证金指标、精度、订单状态和 TP/SL 能力。两家余额不能作为一个保证金池使用。

按各账户实际抵押范围分别核验保证金；跨账户组合约束仅按用户注册的规则启用，不能将组合净敞口或合并余额用作单账户保证金充足的替代证据。规则作用范围与共享账户事实均须保留，具体并发协调在架构阶段确定。

所选 TP/SL 路径需验证部分成交、继续成交、剩余挂单撤销时的生效时点、保护数量与订单关联，区分交易所原生附带订单行为与 hrafn 后续修改订单。提交前须说明并批准整组订单行为；不能假设两家交易所会自动按成交量调整保护，也不能默认由 agent 自行补单、改量或撤单。尚未定义或验证的组合不作为已支持能力。

还需独立验证客户端订单标识及查询语义：Hyperliquid 的 cloid 可用于订单状态查询；Backpack 使用 clientId，但其单笔未完成订单查询不覆盖已成交或已撤销订单，需结合订单历史与成交记录核对。[S11][S26] 验证应覆盖标识唯一性范围、重复提交行为、历史可查范围及查询时效。客户端 ID 本身不构成幂等保证，查不到当前挂单也不代表请求未执行；结果未明时不得盲目重下。

凭据采用所需的最小查询与交易权限，不授予提现或资金转移权限。Backpack 官方资料确认可创建只读密钥，但尚未据此确认交易密钥可以独立关闭提现权限；两家平台的实际权限边界须在接入前验证。[S10][S27] 若无法落实既定限制，应记录缺口并调整接入范围，或由用户明确修改该约束后再启用对应真实交易能力。独立小资金账户或子账户、限额、IP 白名单仅作为待验证的风险降低候选，需核对实际支持及隔离边界，不能等同于凭据已禁止提现或划转。应用不暴露相关工具也不构成凭据权限隔离。凭据保存与轮换的实现留给部署设计。

监控与账户同步须遵守各交易所的请求权重、速率和订阅限制，监控范围不能耗尽执行与结果核对所需能力；具体配额按接入时官方规则核验，不在本文固定易变数值。[S11][S28]

CCXT 是备选，不列为首版必需依赖。即使覆盖两个交易所，账户与条件订单的准确性仍优先于统一接口的便利；只有完成目标功能对照后才考虑替换或补充。CCXT 官方手册也保留交易所特定参数。[S15]

### 6.4 行情与指标的数据来源

首版默认使用执行交易所自己的官方行情和 K 线，不增加外部行情供应商。同一标的在两家交易所交易时，分别绑定对应市场的数据；需要跨交易所信号时，由用户在系统注册中显式确认数据源与执行市场的关系，不静默替换。

每项规则须明确交易所、市场或合约、价格类型（如成交价、标记价或指数价）、K 线周期及是否只使用已收盘数据。实际可取得的字段与历史长度须验证；缺失时报告无法核验，不默认用另一价格口径补足。指标值和核验结论须保留来源、时间、规则版本及足以重算的输入依据，具体存储与留存策略另行设计。

内部时间存储与比较统一使用 UTC，保留事件或数据观测时间与本地接收时间的区别；Telegram 等展示按用户配置的时区转换并标明口径。K 线开闭区间与日线边界按数据源及已注册规则明确，跨交易所不能仅凭日期标签认定对齐；单日回撤等规则的日界线也须单独确认。时间格式统一不改变数据源原有的分桶语义。

## 7. 数值与指标计算

订单价格、数量及金额采用 Python Decimal，避免将二进制浮点误差直接带入订单数值处理。Decimal 仍需结合交易所精度、最小数量和舍入规则使用；SDK 的输入转换需要单独验证。[S16]

技术指标的计算精度与实现库在第一套交易系统明确后确定。NumPy、pandas 或专门指标库可以作为候选，不预先加入整套量化框架。EMA 初值、数据周期、缺失值和未收盘数据的处理属于策略与指标口径，不能由库的默认行为静默决定。

整数最小单位保留为订单数值的备选表示，不在首版同时维护两套等价的主要数值体系。

## 8. Telegram Bot 与 HTTP 接入

Telegram Bot 是首版已确定的交易交互与主动通知渠道，主入口为仅包含用户与 Bot、开启 Topics/Forum 的私密超级群组。[S17] General 承接系统注册、全局账户查询、未归属机会提醒及可选置顶健康状态；独立 Topic 与交易 session 一一对应，进入话题即可定位上下文。置顶状态展示最后成功上报时间和当时可获得的相关健康状态；更新频率、具体字段与展示细节待后续验证和设计。

Bot 具备管理话题与置顶消息权限；删除话题还需删除消息权限。[S17] Topic 的创建、标题更新、关闭和清理遵循 PRD §6.4，本地 trace 留存不依赖 Telegram 话题是否保留。

本稿推荐社区客户端 python-telegram-bot；其基于 asyncio，符合主运行时方向。[S18] 它不是 Telegram 官方 SDK。若其版本未覆盖实际需要的 Bot API 能力，可评估通过 HTTPX 补充所需官方接口，不为未使用的新特性更换整个接入方案。

Topic 与交易 session 的一一映射及导航方式已定；长轮询或 webhook、按钮或文本确认及映射的具体实现留给架构和交互设计。客户端库不代替审批记录持久化。用户身份与操作对象必须可核验，具体方式遵守 PRD 的二次确认语义。

Telegram 入口按预先配置的数值 user_id 和允许的 chat_id 校验发送者与会话，覆盖消息及确认按钮回调，不以用户名或显示名称授权。校验在模型调用、受保护信息读取和审批处理前完成；无法确认身份或会话不在允许范围时拒绝访问。后端 API 同样要求授权身份，Tailscale 网络可达性不替代应用授权；具体凭据形式留给架构设计。

首版采用 FastAPI 提供独立于 Telegram 的后端 API，支持不同客户端接入以及前端或用户按需查询健康信息，不要求通过 Telegram 斜杠命令触发检查。[S29] 通过已有 Tailscale 网络进行远程访问，具体监听与访问控制在部署设计中确定。不同入口遵守同一套身份校验、交易审议与二次确认要求。首版不因此要求建设完整 Web 前端或多个客户端；具体接口及执行生命周期设计后置。

## 9. 部署、开发质量与评估

### 9.1 部署

采用单台 Linux 常驻主机、systemd 进程管理与 uv 环境。systemd 提供进程监督能力，业务状态恢复和订单结果核对仍需由应用设计完成。[S19]

主机启用 NTP 时间同步，并验证系统时间满足交易所签名时间戳与窗口要求；Backpack 请求签名包含时间戳和有效窗口，不能假设主机时钟始终准确。[S11]

健康信息通过 FastAPI 按需查询，并可选地更新到 Telegram 置顶消息。最后成功上报表示消息更新成功，不代表所有组件均健康；已知异常与无法确定的状态须如实表达。v1 不要求独立看门狗、外部心跳服务或失联主动告警。完全离线后置顶消息保留最后成功上报的内容，由用户依据时间戳判断是否过期；不承诺离线后自动更新状态。健康信息的展示不替代交易审议所需的市场与账户数据时效核验。

Docker Compose 保留为后续打包与迁移方案，首版不将容器平台作为运行前提。omarchy 的部署配置、资源安排、凭据保存和备份方式待部署设计确定。凭据不得进入 Git、模型对话、普通 trace 或诊断输出。

数据库、相关日志与备份仅允许授权运行及维护身份访问。持久化数据须定期备份到运行主机之外，并验证能够恢复；备份同样包含敏感交易信息，需要访问控制与传输、存储保护。具体工具、频率、保留周期、加密及脱敏方式留给部署设计。恢复后遵守 PRD 的账户核对与禁止盲目重放交易要求。

### 9.2 开发质量与 trace

采用 pytest 执行测试，Ruff 进行格式与 lint 检查，Pyright 进行静态类型检查，所有工具通过 uv 管理。[S20][S21][S22]

初始评估使用构造 case、模拟执行结果和真实使用 trace。明确规则使用程序化检查；对话质量、语义一致性和实际帮助由用户评审，LLM judge 后续按需要补充。

本稿推荐标准库 logging 输出诊断日志，结构化 trace 独立遵循 PRD 的记录要求。首版不要求引入完整远程观测或评估平台；具体事件格式、关联标识与脱敏设计留给架构阶段。

## 10. 暂缓决策与架构参考

| 内容 | 当前结论 | 后续决策依据 |
| --- | --- | --- |
| 模型供应商、模型与具体 SDK | 接入方式已定，具体服务待定 | 实际账号、工具调用表现、预算与延迟 |
| Python 与依赖精确版本 | 初始化时验证后锁定 | 两家交易所及 Telegram 依赖兼容性 |
| 指标库 | 暂缓 | 第一套真实交易系统的指标范围 |
| 规则 Schema 与支持的指标、运算集合 | 结构化规则与确定性 Python 求值已定 | 首套系统所需表达能力与可重算 case，不预建通用 DSL |
| 长 session 上下文管理 | 需要输入预算与历史组织，具体策略待设计 | 实际会话长度、检索与摘要质量；关键规则和审批不由摘要替代 |
| 各系统的数据源与指标口径绑定 | 默认执行交易所官方数据，具体绑定待注册 | 可用字段、历史长度、价格类型及收盘条件 |
| HTTP 接口范围与访问控制 | FastAPI 已定，具体接口与接入配置待设计 | 独立客户端接入、按需健康查询与统一授权要求 |
| 调度、队列与工作流产品 | 暂不引入 Redis、Celery 或持久化工作流平台 | 架构阶段明确执行与恢复需求后评估 |
| ORM、数据库迁移工具与 WAL 配置 | 暂缓，不影响 SQLite 方向 | 数据模型、事务与部署方案 |
| Memory 语义检索、独立评估平台 | 暂不引入 | 实际检索或评审需求 |
| 凭据保护、订单恢复、并发与 session 路由 | 不在本文设计 | PRD 行为约束与交易所能力验证 |
| 入口鉴权与数据保护实现 | 白名单、统一授权及异机备份约束已定 | Telegram/API 接入形式、文件权限、备份恢复与凭据保护 |
| 健康信息与置顶状态展示 | FastAPI 按需查询，Telegram 置顶状态由用户配置启用 | 更新频率、具体字段、时间口径和用户体验；v1 不要求失联主动告警 |
| 交易所接入验收环境与范围 | 两家独立验证，Backpack 测试环境待核验 | 所选订单与 TP/SL 路径；必要的实盘验证须另获明确批准 |

后续架构设计参考 Anthropic 的 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)。其 event inbox、timers、memory、permissions 与 outbox 用于检查持续工作需要解决的问题，不直接规定 hrafn 必须部署五个服务，也不预定模块数量。[S23]

交叉审查重点是：上述技术是否支撑 PRD；已定选择与工作假设是否分清；官方 SDK 的同步行为和交易所差异是否被低估；是否存在应当删除的无需求依赖。审查产生的新架构建议，应与本阶段选型结论区分。

## 11. 官方与维护者资料

资料核对日期：2026-11-28 至 2026-11-29。链接可能随上游变化，实际接入以锁定版本及其对应文档为准。

- [S1 Python asyncio](https://docs.python.org/3/library/asyncio.html)
- [S2 uv 项目与锁定](https://docs.astral.sh/uv/concepts/projects/sync/)
- [S3 Pydantic Models](https://docs.pydantic.dev/latest/concepts/models/)
- [S4 MCP 架构概述](https://modelcontextprotocol.io/docs/learn/architecture)
- [S5 SQLite 适用场景](https://www.sqlite.org/whentouse.html)
- [S6 aiosqlite](https://aiosqlite.omnilib.dev/en/stable/)
- [S7 Hyperliquid API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api)
- [S8 Hyperliquid Python SDK](https://github.com/hyperliquid-dex/hyperliquid-python-sdk)
- [S9 Hyperliquid SDK HTTP 实现](https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/api.py)
- [S10 Hyperliquid API wallets](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets)
- [S11 Backpack Exchange API](https://docs.backpack.exchange/)
- [S12 HTTPX 异步支持](https://www.python-httpx.org/async/)
- [S13 websockets](https://websockets.readthedocs.io/en/stable/)
- [S14 cryptography Ed25519](https://cryptography.io/en/latest/hazmat/primitives/asymmetric/ed25519/)
- [S15 CCXT Manual](https://github.com/ccxt/ccxt/wiki/Manual)
- [S16 Python Decimal](https://docs.python.org/3/library/decimal.html)
- [S17 Telegram Bot API](https://core.telegram.org/bots/api)
- [S18 python-telegram-bot](https://docs.python-telegram-bot.org/en/stable/)
- [S19 systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
- [S20 pytest](https://docs.pytest.org/en/stable/)
- [S21 Ruff](https://docs.astral.sh/ruff/)
- [S22 Pyright](https://github.com/microsoft/pyright)
- [S23 Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)
- [S24 Hyperliquid SDK WebSocket 实现](https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/websocket_manager.py)
- [S25 SQLite 数据类型与类型亲和性](https://sqlite.org/datatype3.html)
- [S26 Hyperliquid Info endpoint](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint)
- [S27 Backpack API 密钥创建](https://support.backpack.exchange/exchange/api-and-developer-docs/generate-api-keys-for-backpack-exchange)
- [S28 Hyperliquid 速率与用户限制](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)
- [S29 FastAPI](https://fastapi.tiangolo.com/)
