# 前端架构 v1.2 验证索引

2027-01-01，Asia/Shanghai。依据[设计原文](ArchitectFrontend.md)第 6、8 节与附录 B、C。本文只记录可追溯的路径与缺口。共享端 `feat/frontend-shared-runtime`。`7747cd33` 是 C07 修复前的基线。下表中的性能和早期集成计数沿用各自采样版本，C07 的基线及修后结果分列。跨树证据来自 Backend `feat/backend-client-sync` 的 `82ad808d` 及 iOS `feat/ios-native-client`。两端以各自日志时点为准。所有联合账户、会话及行情穿越均隔离。没有向交易所提交交易操作。

## 复验入口与五层证据

从仓库根运行。Rust 使用 1.100.0，Mac 需有 Metal、Xcode 与两个 iOS arm64 目标。下列命令中的 `$HRAFN_RECOVERY_BACKEND` 指向含 Session 消息、工作区路由的独立后端工作树。该变量只用于启动测试夹具。前端基线 Core 的会话历史路由会返回 404。

```sh
cargo +1.100.0 test --locked --manifest-path client/Cargo.toml --all-targets
cargo +1.100.0 test --locked --manifest-path desktop/Cargo.toml --features local-preview
cargo +1.100.0 test --locked --manifest-path desktop/Cargo.toml --features progress-replay,replay-gpu --example window
cargo +1.100.0 build --locked --manifest-path desktop/Cargo.toml --features progress-replay,replay-gpu --example window
mise exec -- node --import tsx --test desktop/scripts/replay-native-chart.mjs
mise exec -- node --test desktop/scripts/replay-workspace-undo.mjs
mise exec -- pnpm check
```

| 层 | 已验证 | 证据与界限 |
| --- | --- | --- |
| 1 业务规则 | 价格及精度、来源版本、跨周期锚点、指标截止、持久化和恢复 | [共享测试](../client/tests/)、[市场核心](../client/src/market.rs)、[会话断言](../client/src/conversation/tests.rs)。共享 25 个库测试、1 个行情页、1 个离屏、3 个普通入口、14 个工作区测试。合计 44 个 |
| 2 事件回放 | 同输入比较状态、请求身份、路径、操作数与帧 | [Test Shell](../client/examples/README.md) 的 `drag`、`duplicate`、`revoke`、`revoke-inflight`、`revoke-late-change` 和 `wrong-effect` 负例。迟到增量 15 步重放两次，每次 5 张图，差异为零。只有随机请求身份使用别名 |
| 3 绘制指令 | 行情、几何、裁剪、拖动预览、取消和命中 | [Chart Engine](../client/src/chart.rs)、[共享几何](../client/src/geometry.rs)、[Desktop 图层](../desktop/src/chart/plot.rs)。1080×1200 模拟器画面与同尺寸离屏位置对照。宿主仍处理字体、菜单、键盘、局部交互和部分装饰，不把覆盖图层等同于全画面像素一致 |
| 4 离屏 | 明暗、窄屏、缩放、选中、预览、放手和取消 | [离屏测试](../client/tests/offscreen.rs)。8 张 PNG、66 条帧记录，30 次预览绘制回放中位 4.361 ms、P95 4.467 ms。独立比较 42 对文件。不能据此推算原生刷新率 |
| 5 集成与原生 | 可见 GPUI 窗口、隔离 Core、iOS 模拟器、真实 SQLite，重启、断线、授权轮换和看盘 | [窗口测试](../desktop/scripts/replay-native-chart.mjs) 和下表。GPU 示例通过 301 项，预览通过 288 项，两者均排除依赖实时 BEA 历史导出的旧用例。模拟器、未签名设备构建与真机运行分开看 |

### 共享执行边界

- [工作区决策](../client/src/workspace/core.rs) 接收事件。`Runtime::dispatch` 在[存储适配](../client/src/workspace/store.rs)中通过存储接口执行 `persist`。事务提交后 `Core::saved` 才能令写操作具备提交资格。ADR-04/05 分别查 `Core::update`、`Core::next`、`Store::persist` 和 `Runtime::dispatch`。`workspace_c1_injected_pending_failure_replays_one_save_and_no_submit` 注入第二写失败，`workspace_c1_sqlite_pending_failure_restarts_at_v7_without_submit` 验真实 SQLite 回滚，`workspace_c1_commit_before_callback_restart_lost_receipt_and_duplicate_delta` 验提交后恢复。本地恢复和未知操作核对见 [workspace.rs](../client/tests/workspace.rs)。`commit-probe` 是独立编译的故障注入，模拟 COMMIT 后进程终止，未测断电耐久性。
- [Desktop 工作区](../desktop/src/desktop/workspace_sync.rs) 把完成的编辑送入核心，异步调用 [HTTP 适配](../desktop/src/api.rs) 的 `execute_workspace_effect`。响应应用前核会话、授权代次及在先本地释放。Swift 走 [C 接口](../client/include/hrafn.h) 与[工作区桥](../client/src/bridge/workspace.rs)。两个宿主共用操作与合并决策，实际请求、窗口与系统调度仍由宿主执行。没有为所有面板统一引入一套网络协议。
- 身份取回环端口与授权指纹，按设备、主体和 Session 分区。轮换到未知主体时没有可靠的身份映射，保留旧分区，不搬草稿。历史纯文本中无法区分手输入和旧客户端插入的引用，原字保留。新 HTTP 引用独立保存事件与片段身份，展示和提交重查可读历史，撤权时清掉结构化引用与待附图，保留可读输入。

## 附录 B 逐组核对

| 组 | 实际入口与观察 | 边界 |
| --- | --- | --- |
| M01 应用生命周期 | Desktop 重启、模拟器进程终止及冷启恢复原操作 | 系统挂起调度与真机后台待验 |
| M02 授权 | `clear_revoked_references` 与 `revocation_preserves_typed_citations_and_rejects_an_older_save_on_reopen`。同一授权轮换后仅留文字，旧回包无权恢复 | 拒绝工作区读取与会话撤权分别处理。跨主体不继承 |
| M03 连接 | `Connect`、`Refresh`、断线、回执与增量核对。旧身份 401 后网络连通仍不恢复 | 异机加密连接未验证 |
| M04 会话历史 | [历史投影](../desktop/src/desktop/conversation.rs) 与 `HistoryMerge` 核同一消息重复页、迟到历史和最终态 | 丢回执重开见 C02 |
| M05 草稿附件 | [Draft](../client/src/conversation/submission.rs)、[保存](../desktop/src/desktop/continuity.rs) 与 [chart_state](../desktop/src/desktop/chart_state.rs)。撤销不改已发副本，组字时不清后续稿 | 真机中文组字未验 |
| M06 输入提交 | 新请求冻结原文，接收后断开，原请求查回，保留下一稿 | 原生受理与查回见 C02，拒绝和重投另有回归 |
| M07 回复 | `ReplyState` 与 `result_poll` 保留正式状态；失权先隐藏；恢复后新读 | 模拟器 `testReconnectDuringSlowReply-375-j` 失败，后续 `375-k` 通过 |
| M08 预览正文 | `ordered_json_retired_attempts_and_switched_window` 验尝试替换、低版本与晚到旧尝试失效 | 事件输入来自回放 |
| M09 事件与工具 | `progress` 按序号和工具身份合并，`no_reply` 有尾事件时继续核对 | 后端执行与 UI 投影分别取证，见 C04 |
| M10 停止与插话 | [控制决策](../client/src/conversation/control.rs) 与 Desktop `generation_stop` 按原请求和事件回读，插话另立身份 | 双次序并发边界见 C05 |
| M11 前序文本 | `text_recovery` 与停止竞争测试只接受后端允许的处置 | 不推断执行撤回 |
| M12 行情 | `missing_windows`、修补、形成中蜡烛和迟到预热。公开行情 400 根 BTC 1h | 合成缺口与公开读分开 |
| M13 视口与帧 | 版本、借用帧、投影与绘制，实际标签和四条 EMA 见 Mac 拖动原图 | 未测物理屏幕呈现时刻 |
| M14 手势 | 生产图表的绘制、移动、拖动、端点和取消；模拟器双指缩放；Mac 35 次移动再撤销 | 输入自动化不能证明硬件触控时延 |
| M15 历史与回放 | `trade_replay` 按收盘和游标取值，缺口停步。十根 15m 测试恢复已平移的 1h 视口与后稿 | 不另存每次讨论的行情包 |
| M16 编辑保存 | `workspace_c1_*` 覆盖二次写故障、重启、提交后失联和另一端 v8 冲突 | 仅提交后的状态允许发出 |
| M17 撤销修订 | 删除冲突保留本地后撤销至 v10，未知删除先核对。`Link` 只补关联，不新增用户撤销项 | 删除重投由共享运行时驱动 |
| M18 工作区 | 快照、连续游标、重复页、缺口重建、过期写入与撤权 | 首轮 GET 缺原始参数，见 C01 |
| M19 来源 | `source_for_discussion`、`workspace_source_changed` 与 `recovered_receipt_matches_only_the_frozen_attachment` 核原稿版本、已发序号和冻结几何 | 没有冻结几何的旧回执不由当前线猜测。实模解释未通过 |
| M20 Watch | [关联提示](../desktop/src/desktop/workspace_sync/notice.rs) 按标注身份与原消息序号查询。确认条件不随改线或撤销变化 | 暂停、恢复和不确定结果的同身份重试有核心测试 |
| M21 选择 | [提案适配测试](../desktop/src/desktop/order_proposals/tests.rs) 覆盖旧展示拒绝、确认后刷新断线。分别 2 GET 加 1 POST、3 GET 加 1 POST | 真实客户端连合成 HTTP。批准只记待办，不改变渠道权限 |
| M22 执行 | `reads_original_testnet_execution_as_unknown_then_partial_without_writes` 同一展示 3 GET、0 POST。保留核实数量，待办完成不直接显示全部成交 | 隔离执行测试另计，未连交易所写接口 |
| M23 窗口跟随 | `workspace_follow` 验授权代次、用户接管、切会话和晚到行情。旧动作不得夺回窗口 | 与 M18 同步授权分离 |
| M24 资源 | `ResourceRead` 验 A→B→A 仍拒绝旧 A 请求。覆盖账户、研究、历史和来源的具体入口 | 搜索、Today、记忆、网页等未逐项进行原生撤权限时竞态 |
| M25 研究 | [切换测试](../desktop/src/desktop/studies/analysis/switch_tests.rs) 开 A、启动、关面板、开 B、交付 A 回调、返回 A。A 读 2 启动 1，B 读 1 启动 0 | HTTP 回环。断言回调应用时 B 已打开，不要求 B 先完成 |
| M26 并发操作 | [研究方法](../desktop/src/desktop/research_skills/conflict_tests.rs) 和 [主会话](../desktop/src/desktop/navigation/archive/conflict_tests.rs) 验 409 后读新值、保留旧输入和磁盘复读。已有目录请求在途时补读一次 | 新建请求另有 `lost_creation_receipt_reuses_request_then_discovers_returned_session`。未逐项验证所有设置面板 |

## 附录 C 的 11 个场景

| 场景 | 可复核结果与未验部分 |
| --- | --- |
| C01 设备接续 | 原生 Mac 与 iOS 模拟器共用隔离库。v7、3470.5，已确认 Watch v2。手机断网后 30 次移动、1 次放手，落盘后进程中断，冷启保留 1 项。恢复后 E7 POST 1 次，回执截断，后端 1 行。Mac 先见 v8、3450.5，手机查回后 pending 0、undo 1，无 v9。独立复读 `after=7` 两次同页、`after=8` 空。首次自动追赶日志没有原始查询参数。第二写失败冷启仍为 v7。另一库由 Mac 提交 3460 成为 v8，手机保留基版 7、本地 3450.5 与冲突，未把别人的 v8 认作自己的回执 |
| C02 未确认发送 | 原生可见窗口向隔离 Core 提交，代理在 Core 接收后截断响应。退出前 pending 1，下一稿已保存。重新启动同一目录，原身份核对，历史 1 行，POST 共 1 次，pending 0，界面与磁盘均保留下一稿。该纯文字用例未启用行情；iOS 有引用的中断和重开以 `375-i` 两条独立通过为准，保留 `375-h` 失败记录 |
| C03 乱序与切会话 | A15、A12、B1、旧 A16、正式结果，只接纳 A15、B1、正式结果，切换窗口后旧动作无效 |
| C04 插话与收尾 | 共享原回复先 `no_reply` 且事件未齐，完成和跳过各留 1 条。Backend `session-progress-events.test.ts` 的 HTTP 快照与终态重开另验。`public-market.test.ts` 的 `Session steering during tools` 实际 4 个提议调用，2 个已启动并完成，2 个跳过，3 次研究端点访问，3 次模型夹具请求。两份测试初态不同，不把调用数合并 |
| C05 停止竞争 | `stop_race_reads_original_result_and_limits_recovery` 验正式结果先到与停止先到。Backend `Session preserves a completed research sibling across stopped input` 验已完成工具行不变、另一项失败、后续输入后没有重复执行。正式结果先到分支尚缺同一次端到端执行计数 |
| C06 改周期与回放 | 模拟器 `testTenCandleReplay-375-f` 选 10 根 15m，切 1h、平移、发送、另写草稿，按原附件回退 4 根再推进 4 根，返回验证原视口及下一稿。共享测试分别核对指标预热和缺口。Mac 旧图另验原截止和返回 |
| C07 改线与撤销 | 同价两线只按附件 0 关联。改线后消息 4→4、普通回复 5→5、提案 1→1、下单尝试、订单和提交任务均 0→0。受控 3480→3460 触发原 3470.5 一次，Watch completed v4。Desktop 另以序号 1 的反例验证身份。同一 Watch 下的双线原生操作和单次改线后的穿越见下方 C07 两组复验 |
| C08 撤权与迟到 | 工作区 401 后放行旧 200，原图和引用未恢复。同主体重新授权冷启只留手动文字、零引用与待发；跨身份旧目录隔离。搜索及跨会话来源的全部组合仍缺联合复验 |
| C09 确认与执行 | M21–22 的回环客户端请求和后端模拟生效分开。`order-proposals.test.ts` 验旧选择拒绝、新批准仅 1 待办、0 尝试；`hyperliquid-testnet.test.ts` 模拟订单接收 1 次、重启重放增量 0。未连真实资金账户，未在主网开启新审批入口 |
| C10 资源切换 | M25 用真实 Desktop 面板入口及受控 HTTP 验目标、原任务身份、结果与请求次数。没有把回环请求次数当成真实后台任务生效次数 |
| C11 并发设置 | M26 以 409 模拟另一端 v3 先写，本地 v2 提交 1 次、来源核对 1 次、读当前 1 次。归档 1 次、目录 1 次、新主历史 1 次，旧稿未迁移。另一条在途测试共读两次目录，零写入。还缺两个真实设备同时提交的记录 |

## C07 撤销的独立判据

依据第 5.3 节、M16、M17、M20、附录 C 及第 6 节。已提交的改线通过带独立 `op_id` 的新修订补偿。两次拖动和两次撤销各产生一个服务端操作，按 ID 查回全部四个结果。服务端 `workspace_operations` 保留每次提交。客户端 `workspace_state.state.history` 记录本地可撤销项，测试中没有隐藏或冲突项，深度预期为 `0 → 1 → 2 → 1 → 0`。`workspace_pending` 在每步确认后须为空。按钮可用性另外检查，重启后再次按快捷键、点击禁用按钮都应保持操作数、深度与原附件不变。

[⌘Z](../desktop/src/chart/drawing_controls.rs) 和[两种布局的工具栏](../desktop/src/desktop/studio.rs) 都调用 [Chart::undo](../desktop/src/chart.rs)。[分栏备用按钮](../desktop/src/desktop/workspace_sync/notice.rs) 只在图表没有可撤销项、工作区仍可撤销时提供，直接发 `Event::Undo`。修复前，图表还原快照后只传几何差分，工作区将补偿记成了新编辑。修后，图表记录显式撤销，Desktop 核对栈顶标注 ID 与还原几何，匹配后走同一 `Event::Undo`。手动拖回原价、样式修改和其他标注不应消费这个栈顶。旧版本落盘记录缺少用户意图，不能靠相同价格自动删栈。

### 修复前的 7747cd33

- `.local/evidence/pnpm-mac-1922.log` 于 19:36:43 退出 0，原并发和限时下 2044/2044。`latest-shared-mac-19.log` 共享 44、窗口 301、预览主程序 288 通过。窗口和主程序各忽略同一条 BEA 历史测试，另有需要 Metal 示例的导航测试未执行。这些结果没有覆盖 C07 的本地可撤销深度。
- `.local/evidence/equal-first.log` 保留最初全零小数尾的字符串断言失败。`equal-second.log`、`equal-split.log` 的 BTC 双线各自使用隔离 Core 和模拟的附件 1 Watch。全图 `lines-RwtP2Z/` 与分栏 `lines-uLYnqp/` 两库均为 `cursor=6`、`pending=0`，四次新操作后价格恢复 49557，**可撤销深度错误地变成 4**。分栏 `gpu/undo-linked.png` 仍有备用按钮。
- `c07-7747cd33-controlled-first.log` 在原二进制上复现。两条 ETH 线起点不同、同价 3470.5，只有附件 0 确认 Watch。第一次撤销后服务端已新增 3 条，SQLite 可撤销深度却为 3，断言期望 1。保留 `desktop/target/workspace-undo-SNDYqp/` 下的数据库和画面。

### 修复 82dcb7ea 与回归 fd5eba14

[原生用例](../desktop/scripts/replay-workspace-undo.mjs) 通过 GPUI 窗口注入按键、点击和拖动，逐步读取 SQLite、隔离 Core 的操作表和 HTTP 回执。检查关联线的「暂停观察」可见，未关联线无此操作，栈空后无分栏备用撤销。原图及日志保留在各自测试目录。

- 第一次改动只解决栈增长。`c07-controlled-after.log` 中分栏通过，全图先点击撤销再按 ⌘Z 仍停在第三笔，深度 1。工具栏现将焦点交回它操作的图表。`c07-controlled-focus.log` 按反序复验通过。另一次加严冷启的 `c07-controlled-cold.log` 中，预览构建覆盖了同名 GPU 窗口，启动失败。最后一次在所有重链后构建 GPU 示例，复验前后可执行文件 SHA-256 一致。
- `c07-btc-split.log` 和 `c07-btc-full.log` 分别只读提取首败两库各自的标注 ID、起点、价格和截止。各用新库、新消息重走原轨迹，模拟 Watch 只关联附件 1。首败两库哈希在复验前后相同。新库都是 `cursor=6`、深度 0、待发 0、消息 1，四个不同操作 ID，冷启后按键和点击均无新增操作。
- `c07-controlled-final.log` 与 `desktop/target/workspace-undo-C9DaK7/` 保留同一对 ETH 线和同一条已确认 Watch 的 16 张原图。两种布局的附件序号均依次为 0、1、1、0。`.local/evidence/c07-final-buttons.png` 左分栏右全图，每列依次为开始、两次拖动、两次撤销、冷启、点选线后按 ⌘Z、点击禁用的撤销。各布局新建独立本地目录，原 Core 与两条标注不变。

| 布局 | 先后撤销 | 服务端新增游标 | SQLite 深度 | 冷启再按键和点击 |
| --- | --- | --- | --- | --- |
| 分栏 | ⌘Z、工具栏 | 9 至 12 | 0、1、2、1、0 | 游标 12，撤销禁用，重做可用，待发 0 |
| 全图 | 工具栏、⌘Z | 13 至 16 | 0、1、2、1、0 | 游标 16，撤销禁用，重做可用，待发 0 |

每步按 ID 查原回执，两个布局分别新增四次提交，均无第五次。原消息两条线保持 3470.5，工作区附件 0 对应线临时移到 3450.5，附件 1 对应线到 3487.5。Watch 在所有改线和补偿期间保持 active v2、跌破 3470.5。两轮复位后再触发一次。

**第 6 节单独复验。** `c07-active-cross.log`、`desktop/target/workspace-watch-T2QFiD/` 与 `.local/evidence/c07-active-cross.png`。另一独立 Core 的两个 Desktop 进程先同时读入原线，仅一个进程拖动附件 0。等另一个客户端实际同步后，两端均显示 3450.5 v8、提醒 3470.5 v2。游标同为 9，本地深度分别 1 和 0。只新增一条服务端操作，原消息、提案、尝试、订单和提交任务数不变。线仍在 3450.5 时模拟 3480 下穿至 3460，同一 Watch 仅触发一次，completed v4，阈值 3470.5，快照不变。本轮使用同机独立进程，跨平台证据另见 C01。

### 末版补验

**末版代码 `fd5eba14b0ae88bdfe860d836b1729bed0be1117`。** 2027-01-01 20:01:48 至 20:16:29 +0800，在 `feat/frontend-shared-runtime` 执行 `mise exec -- pnpm check`。保留默认并发与原超时，退出 0。`.local/evidence/pnpm-fd5eba14.log` 的六组分别为 69/69、74/74、21/21、47/47、393/393、1440/1440，合计 2044/2044，失败、取消、跳过均为 0。下列 Rust、Swift、窗口和旧脚本结果独立统计。后续验证文档提交不改变该源码树。

`c07-final-rust-swift.log` 中共享 44、窗口 302、预览主程序 289 项通过，忽略项同基线。Mac Swift 实际读入一页 ETH 1h，返回 153 条绘制指令，借用 4896 字节。iOS 模拟器和 iphoneos 两种 arm64 目标均重新链接，未运行真机。iOS 树独立的 `c234c6fd` 在 19:51:22 复查 `pnpm check` 通过 2044 项，原失败另存。该提交尚未包含本轮新增的 Rust 只读匹配方法 `Runtime::matches_drawing_undo`。最终共享源码为 `fd5eba14` 的 `client` 树 `e4b19a84ece47d0c6dd327bf1f1e97a6564eaf3c`，Swift 使用的 C 头文件未改动。iOS 应用的隔离重链另行验收。

`c07-native-chart-final.log` 实测 400 根 BTC 1h，35 次移动均为不同价。去前 5 次，派发到 paint 的 P50、P95、最大值为 15.946、16.258、16.391 ms，相邻 paint 为 16.663、16.930、17.084 ms。RSS 两点 112768 和 112928 KiB。纯文字消息丢回执后冷启，历史和原回执各一次成功读取，POST 一次、历史一行、待发 0、保留新稿。

`fd5-attachment-201.log` 使用同一末版窗口、隔离 Core 与可截断或延迟响应的回环代理。直收和截断后冷启各 1 次消息提交、1 行消息、0 待发，成功查回分别为 0 次和 1 次，均挂到原消息的附件 0。第三例受理后延迟回执，期间原线从 50219 移到 49787，已发消息仍为 50219，改价后的线未误挂旧回执。首轮 `fd5-attachment-cases.log` 中代理误将新建消息的 201 当作失败，保留该轮。

### 旧窗口脚本与当前行为的差异

2027-01-01 20:04 至 20:10，在 `fd5eba14` 下使用同一 GPUI 示例。三份原脚本均失败，单独列出，未计入 `pnpm check`、Rust 测试或 C07。原始记录在 `.local/evidence/`。另用独立回环夹具补齐工作区快照、增量、回执和提交，按实际轴换算部分输入坐标，记录为 `supplement-*`。未改原脚本、生产协议或交易功能。补充通过只覆盖实际执行到的断言。

| 原脚本和首败 | 对照结果 | 尚未证明的范围 |
| --- | --- | --- |
| [图表状态](../desktop/scripts/replay-chart-state.mjs) 的 `before-quit` 在 [layout 检查](../desktop/src/window.rs) 中止。`fd5-chart-state.log` 的绘图区实测左界 750 px，旧断言 766 px | 1184 px 宽的窗口中，480、530 px 分栏的价格图横轴分别是 `[750,1108]`、`[700,1108]`。旧断言在 46 px 工具栏外又算了 16 px。脚本还使用已消失的 `ema-toggle`，每次启动更换授权。固定授权、改走 `indicator-trigger`、`study-ema`、`study-vol` 后，补充脚本误把 `counts` 行当作图表 JSON，见 `supplement-chart-state.log` 与 `supplement-chart-state-2.log` | 未走完这条脚本的视口、指标、盘中刷新、撤权及跨会话复开组合。当前撤权会清除结构化引用及待附图，不能把旧脚本中整个旧稿文件逐字不变的要求套到新策略 |
| [Agent 标注](../desktop/scripts/replay-agent-drawings.mjs) 的 `--adjustments`。`fd5-agent-drawings.log` 首拖固定 y=329，原断言只移动止盈，实测入场和止损也分别由 49340、49250 移至 49411、49321 | 当时止盈和支撑线投影约为 y=322.92、585.18。按轴重算后通过首拖、取消、撤销及恢复，窄屏固定 y=356 又未命中。第二轮按脱离草稿后的坐标重算，完成重新附回、发送、历史比较和切标的。再次采用原线并按旧 y=558 拖动后 `discussion.adjustments` 缺失，见 `supplement-agent-drawings.log` 和 `supplement-agent-drawings-2.log` | 末次缺少来源的原因未确认，重新采用后的二次调整与再发送尚未验通。不能把全部差异都归为坐标问题 |
| [绘图控件](../desktop/scripts/replay-drawing-controls.mjs) 第 169 行，`fd5-drawing-controls.log` 发送后重开预期 2 个图形，实际 1 个，保留了文字，缺已发送的支撑线 | 旧回环对工作区 GET 返回 503，已绑定来源的线重启后须重新确认可读。仅补齐回环工作区，保留绘图动作和业务断言，`supplement-drawing-controls.log` 的风险收益预览、非法止损、斐波那契双端点、平行通道、撤销重做、切标的、历史副本及 9/8 附件边界均通过 | 仅证明提供工作区路由时的本机交互。未把受控回环当作真实网络或交易执行，也未将缺路由的原脚本改判为通过 |

## 第 8 节工程取舍与测量

- 连接仍使用隔离回环。设备配对、异机加密、凭据保管和撤销需要配对设备与对应后端入口。`noPairing` 的设备入口未运行跨机闭环。
- 当前用窄 C ABI，串行实例、事件 JSON 和批量借用命令。`hrafn_frame` 返回的内存受实例生命周期和下一次更新约束。Swift 自行释放响应字符串。借用字节数与宿主实际复制量分列，未测 UniFFI 对照或端到端分配次数。
- Mac 可见 GPUI 示例，调试构建，公开 BTC 1h 400 根。合成鼠标输入驱动生产交互，图层 paint 后再发下一次移动，不在计时段截图。35 个不同线价，前 5 次预热，余 30 次按最近秩统计。派发至图层 paint 的 P50、P95、最大值分别 15.786、16.284、16.327 ms。相邻 paint 间隔 16.628、17.049、17.103 ms。进程 RSS 两次采样 112800→112944 KiB，不能据此判断泄漏或峰值。可见图中 EMA 9、26、52、104，撤销还原初始标注。未取得 GPU 完成与屏幕呈现时刻。
- iOS 独立 Debug 测量构建，三次拖线、两次平移、一次缩放。按每次手势的首末输入裁剪原始 `draw` 和 `CADisplayLink` 样本再取 P95。375 点宽共 460 次绘制，绘制 0.850 ms，回调间隔 17.201 ms，超过 25 ms 有 12/571。430 点宽共 495 次绘制，绘制 0.972 ms，回调间隔 36.753 ms，超过 25 ms 有 142/472，最长 64.697 ms。测量时仓库检查也在运行，430 档长间隔原因未定。回调和绘制耗时不能换算为真机触摸到显示的延迟。真机功耗、后台和中文输入待验。
- 同步协议保留操作 ID、基版、快照和增量。`3460` 异常案首次 404 原业务码未知。后续查回该操作为 404，库中 0 行。另次应用前控件已有 `346060`，队列 0。未直接复现首次 `3460460` 的完整输入序列。截止漂移已由 `completed_edits` 改为继承原值，回归同时核最终请求体和服务端版本。实际模型收到了调整副本及提示，但工具参数出错，未正确回答两种画法差异，该质量项未通过。

### 原始记录定位

原始图和日志只在隔离证据目录。前端 `.local/evidence/` 下的 `latest-shared-mac-19.log`、`native-chart-19-backend.log`、`c1-cursor.md`、`desktop-reauth.md`、`late-16/`、`offscreen/`。窗口日志列出 `desktop/target/chart-native-*` 下的 `drag/drag.csv`、前后与撤销截图、`reopen/restored.png`。后端 `.local/client-sync/REPORT.md`、`check-default.log` 中的工具收尾和已提交顺序用例。iOS `.local/ios/evidence/` 下的同名 `.xcresult`、`ordinary-checked.json`、`change-checked.json`、`inspect04/testFrames-*-measure-samples.json` 和 `inspect04/frame-native-k.log`。这些路径指向各自工作树，未将个人配置或原始会话文件纳入版本控制。
