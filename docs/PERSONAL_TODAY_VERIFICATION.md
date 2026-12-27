# Personal 主动简报验证

目标是让用户打开「今日」就能核对晨报、晚报、周复盘和新增进展，知道哪些来源仍有权限、哪些数据不足，并能反馈、回查和管理提醒。

## 原生 Today 撤销反馈

Today 在已保存的反馈旁显示「撤销反馈」，并提交该通知当前可见的 `feedback_revision`。来源失效的通知仍可撤销自己的反馈。若另一客户端已修改它，Today 显示「反馈已变化，请核对当前状态」，自动读取服务器上的反馈及来源，等待用户再次决定。旧 Core 响应缺少反馈版本时，原来的反馈和来源入口继续工作。

- GPUI/Ely 原生窗口访问隔离 Core。旧卡的撤销收到 `409`，无需手动刷新便看到另一客户端的「有用」。再次点击撤销后，Core 和窗口重启都保留撤销结果。重新点击来源回到原交易会话命中卡，仍显示 `First close` 和 `101 · 2026-12-26 00:00:00 UTC`。Watch 撤回后，另一个已保存反馈仍可撤销，原来源保持隐藏。行情收盘使用模拟 `Date`，窗口、Core 启停及等待使用自然时间。
- 旧版响应回放提交了原格式 `feedback`，保留原来源入口，画面中无「撤销反馈」。夹具记录 1 次反馈、0 次撤销和 0 次桌面聊天提交。另用真实旧 Core 读写无版本反馈，见下节。
- 本机先检查 Alma，再对本次 Hrafn 构建运行 Computer Use。两次均处于锁屏，AX 元素为 0，ScreenCaptureKit 返回 `No SCWindow with id 0`。交互由 Hrafn 窗口的 GPUI 客户区事件驱动并使用 Metal 截帧。此路径覆盖绘制和按钮行为，解锁桌面、实体输入及系统通知送达仍待真机交互验证。
- 2368 × 1568 原生帧 `05a-undo-conflict.png` 显示冲突提示、刷新后的「有用」和撤销按钮，SHA-256 为 `e4b9f1e3a9c90ff378520c0ae9c76db4c1d0e6f0049919a10a2bb94b1fd44c31`。`09-withdrawn-source-undo.png` 显示历史通知的撤销入口和不可复核的来源，SHA-256 为 `74fcae7de524f0daeaae4efaecb06b43aec2278e69cba568009f264c8f564300`。另外 17 项定向 Core 回归、5 项 Rust Today 单测、Rust 格式与定向严格 TypeScript 检查通过。

```sh
(cd desktop && mise exec -- cargo build -j2 --locked --offline --features replay-gpu,progress-replay --example window)
HRAFN_NATIVE_TODAY_FRAMES="$(mktemp -d)" NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test \
  --test-name-pattern='Native Today opens' tests/scenarios/watch-market.test.ts
(cd desktop && HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs "$(mktemp -d)/frames")
(cd desktop && mise exec -- cargo test -j2 --locked --offline --features replay-gpu,progress-replay --bin hrafn-desktop today::tests)
```

### 旧 Core 降级后的恢复

`8dba8ae` 对 `feedback_revision` 和降频记录的 `notice_id` 采用严格解析。遇到新版文件时，Today 的读取和已有写入动作都返回 `503 BRIEFING_UNAVAILABLE`。Core 在启动时加载 `${HRAFN_DB_PATH}.briefings.json`。

1. 停止旧 Core，等待进程退出并释放实例锁。
2. 使用支持 `undo_feedback` 的 `3f43274` 或后继 Core 启动同一实例。使用当前数据库路径及其现有 `.briefings.json`，保留停机前接受的新会话输入。恢复只切换 Core 版本。用降级前的 SQLite 和简报快照替换现有文件会丢掉之后接受的输入或反馈。
3. 以该实例现有凭据请求 `GET /v1/personal/today`，确认返回 `200`，核对已读位置、反馈值及版本。若降级期间仍接收会话输入，通过原会话历史核对该段输入。需要撤销时从恢复后的 Today 使用当前版本操作。

隔离实测使用 `8dba8ae` 和新版 Core 子进程，按自然时间顺序退出和启动，复用同一个临时 SQLite 与简报文件。测试包含旧版写入无版本反馈、新版写入有版本反馈、降级后的读写 `503`、退出旧版后逐字节比对简报文件，以及重新升级后读取全部原反馈和降级期间新增的会话原话。恢复后的撤销返回 `200`。

```sh
legacy_today_dir=$(mktemp -d "$PWD/../night21-legacy.XXXXXX")
git worktree add --detach "$legacy_today_dir" 8dba8ae
HRAFN_LEGACY_CORE_ENTRY="$legacy_today_dir/src/bootstrap/role-process.ts" \
  NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test \
  --test-name-pattern='Core Today recovers after downgrade' tests/recovery/today.test.ts
git worktree remove "$legacy_today_dir"
```

## Night 21 反馈撤销与跨会话恢复

基线 `8dba8ae` 已完成积压恢复及逐次延长降频。用户选「有用」可提前恢复，但要求原样本仍能复核。同主题 Watch 后续采样替换原证据后，原通知继续显示「不相关」，用户无法撤销。旧定时简报配置只设 `updates=false` 时，Core 也会漏掉独立重要变化。

| 路径 | 隔离运行结果 |
| --- | --- |
| 反馈实际影响下一次提醒 | 第一场 TradingSession 的 BTC Watch 产出首条通知。反馈「不相关」后重启 Core。下一次收盘两个会话都取得样本，只有第二场的通知新增。第一场原通知已无法回查，新反馈返回 409。 |
| 撤销与再次恢复 | 用原通知的 `feedback_revision` 撤销返回 200，旧样本依然不可回查。未鉴权请求返回 401，重放同一撤销返回 409。第二场随后提交的降频继续有效。再次重启后两个 Watch 都取得样本，只有第一场恢复新增通知。两场原会话分别返回对应 Watch，逐项比对其意图与固定系统版本一致。同会话同主题另测先撤销旧卡，较新卡的降频继续生效。 |
| 无模型时的重要变化 | 旧设置关闭普通进展、静默期间显式允许重要变化时，Core 启动心跳仍显示一条独立待确认，来源与第一场的原提案展示 ID 匹配。该运行的模型调用、订单尝试及非 HTTP Outbox 都是 0。关联的模拟执行回归也通过，保护不足回执的 `message_ref` 与原会话一致，撤权后从 Today 隐藏。 |
| 纠正与跨会话来源 | General 的纠正经真实工具写入第 3 版 `judgment`。保持权限不变，以 `SIGTERM` 停止 Core 和 Agent，并以新 PID 启动。另一 TradingSession 的首轮模型请求、后续 `build_session_context` 回执继续使用第 3 版。支持原话、两条反例和 General 纠正全文均返回 200。归档两个来源并再次重启后，被撤权入口返回 404，依赖该来源的笔记和旧回复从后续请求移除，仍授权的独立反例可打开。显式删除独立笔记后再重启，复问和 Recall 省去该笔记，独立反例仍返回 200。 |

Today 的收盘和静默边界使用进程内模拟 `Date`，调用生产 `start_core`、回环 HTTP 和同一临时 SQLite 旁的简报状态文件。等待、数据库线程和 Memory 子进程重启使用自然时间。Memory 的模型响应由回环夹具脚本提供，证据覆盖模型实际收到的上下文、成功工具行和来源 HTTP 响应。真实模型选择工具的质量、系统通知送达和自然等待多日的调频仍待验证。

原生 Today 读取通知的反馈版本并调用撤销接口。已有「有用」入口适用于仍可复核的来源。[Today HTTP API](../src/adapters/http/README.md#个人助手与-general)

卡片反馈已实测影响下一次普通提醒，私有自然语言纠正也已实测影响后续 Memory 读取。W09-a 的聊天路径仍待接续，包括理解提醒反馈的自然语言范围、保存其 Memory 来源并据此调频。[W09-a](UseCaseAnalysis.md#path-w09)

使用 Node `24.13.1`，17 项 Today 检查和 3 项 Memory 与执行回执回归均通过，定向严格 TypeScript 检查通过。全仓 `mise exec -- pnpm check` 由主会话统一运行。在 `.local/night21-personal` 中复跑，只读取隔离实例的合成样本。

```sh
NODE_NO_WARNINGS=1 mise exec -- env -u TEST_PERSONAL_EMBEDDING_SOCKET node --import tsx --test \
  --test-concurrency=1 --test-reporter=tap \
  --test-name-pattern='briefing|matching authorized|frequency feedback|undoing old feedback|quiet hours|revoked deferred|Core Today|Trader-aware Session requests|Private trader memory|HTTP and the CLI process can read' \
  tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/trader-memory.test.ts \
  tests/scenarios/personal-memory.test.ts tests/scenarios/execution-notifications.test.ts
mise exec -- node ../../node_modules/typescript/bin/tsc --noEmit --pretty false --target ES2024 --lib ES2024 \
  --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess \
  src/adapters/http/today.ts tests/recovery/today.test.ts tests/scenarios/trader-memory.test.ts tests/scenarios/watch-market.test.ts
```

## 关闭定时简报时跟进新结论

基线 `858adf0` 的主动进展由定时简报总开关驱动。普通进展开关也会关掉独立的审批与执行提醒。Watch 在每次触发时增加修订号，即使连续收盘的观察结论一致，Today 也会将每次采样当作新进展。

在「今日 → 时段与通知」开启「跟进新结论」，早间简报、晚间回顾和周复盘可保持关闭。普通进展可单独关闭。「不相关」仅减少首条来源同一会话、类别和主题的普通进展，期限依近期反馈为 24 小时、48 小时或七天。同一反馈的重试不顺延，原证据仍可复核时可选「有用」提前恢复。重要变化的反馈只作记录，审批、执行回执和其他重要变化继续按静默设置判断何时显示。系统通知保留独立开关及原有静默规则。停用后停止跟进，当前来源仍可随时手动查看。

结论去重使用 Watch 注册、固定依据和恢复时间，同一结论的新样本仍可在当前来源查看。通知绑定当时的证据指纹。静默期间若同一待发结论有新样本，释放使用仍授权的最近样本。已发原样本被替换、过期或撤权后，Today 收起旧证据和反馈操作，保留通知记录。合并通知可按来源编号逐条核对，首条来源失效时反馈不会转给其他来源。继续使用既有的 100 条当前来源和 64 条通知上限。只在两次检查之间出现的短暂状态，以及替换后的旧 Watch 快照，可能无法在 Today 复核。

使用 mise Node `24.13.1`，最终串行运行 14 项定向测试，全部通过。较早并行验证中本地 Core 启动一次超时，独立重试和最终串行批次均通过。测试都使用独立临时 SQLite 和回环 HTTP。Watch 对照在生产 `start_core` 中推进时间，账户回执对照由独立 Core 进程和本地模拟执行器实际生成。现有跨周用例独立复查定时补报。没有连接正式实例或外部投递渠道。

```sh
NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-concurrency=1 --test-reporter=spec --test-name-pattern='Core Today|private briefing|matching authorized|frequency feedback|quiet hours|revoked deferred|HTTP and the CLI process can read' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/execution-notifications.test.ts
mise exec -- pnpm exec tsc --noEmit --pretty false --target ES2024 --lib ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess src/adapters/http/today.ts tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/execution-notifications.test.ts
cd desktop
CARGO_PROFILE_DEV_DEBUG=0 cargo build -j1 --locked --offline --features replay-gpu,progress-replay --example window
HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs target/today-personal-checkin-final
CARGO_PROFILE_DEV_DEBUG=0 cargo test -j1 --locked --offline --bin hrafn-desktop desktop::today::tests
```

- 生产 Core 时间对照中，静默期 0 条，释放时 1 条。BTC 降频时新同类结论 0 条，ETH 新结论 1 条。选择「有用」后新 BTC 结论 1 条。同一 Watch 再收盘，样本由 101 变为 102，新增通知仍为 0 条。撤回前 ETH 证据与反馈有效，撤回后响应无 ETH 来源，旧反馈返回 409。静默期显式允许重要变化时，普通进展关闭仍收到 1 条审批。定时简报 0 条，停用后重启无新增。逐项比较 Watch 意图与固定版本一致，非 HTTP Outbox 记录和订单尝试均为 0 条。
- 独立 Core 与本地模拟执行器在普通进展关闭时产生 1 条待确认与匹配原会话消息 ID 的保护不足回执。重复检查不增加通知。账户撤权后回执详情和来源索引消失，旧反馈返回 409。跨周回归仍生成含晨报 8 次、晚间回顾 8 次、周复盘 1 次的补报，独立审批与已读游标均保留。
- Computer Use 依次读取本机 Alma 和 Hrafn。`CGSSessionScreenIsLocked=Yes`，两者均返回 `No SCWindow with id 0`。修复回放夹具后，740 × 635 客户区在原生 GPUI Metal 回放中走完重要变化模式、撤回隐藏旧动作、停用、反馈与原会话返回。回环夹具有 23 次读取、5 次设置、1 次已读、1 次反馈及 0 次桌面聊天提交。3 项 Rust Today 单测、`rustfmt --check` 和定向严格 TypeScript 检查通过。
- 1480 × 1270 的回放帧 SHA-256 分别为 `today-quiet-importance.png` 的 `4d138d8cd34a68831c1908fd238972da26ef94c78acbf278b5abcb99fddb8c5d`、`today-important-only.png` 的 `c0e26a00f6da45f5cc95f0b067acbfe0f87446c2aa25fc7125cd1d7c0387a293`、`today-proactive-revoked.png` 的 `4a1a7b700586347923d5db30d57fa057dc974ceec307557596d7a548e2942c6d`。系统通知送达、解锁窗口操作、实盘成交与全仓检查不在本次验证范围内。

## 跨周静默、多日积压和反馈调频

基线 `ae3649c` 的 Core 在跨日休眠后只保留补报标记。当恢复时唯一来源已单独生成重要提醒，补报也被跳过。普通进展的「不相关」每次只设置 24 小时，重复提交同一反馈还会重置期限。

| 路径 | 隔离 Core 的观测结果 |
| --- | --- |
| 跨周静默与晚到 | UTC 周日 23:00 至周一 00:31 静默。两条日线 Watch 在周一零点触发，ETH 首次行情读取缺失，Core 在原收盘时点重试后得到样本。静默期间通知为 0。撤回 ETH Watch 后重启，00:31 读到晨报、晚报、周复盘与一条普通进展，共 4 条。普通进展只引用 BTC。 |
| 休眠与未读 | 在周一释放后停 Core，将时钟推进 8 天。静默内两次启动仍只有原来的 4 条记录，已读游标维持在 3。静默结束后新增一条合并补报，列出晨报 8 次、晚报 8 次、周复盘 1 次，另有一条独立的待确认重要变化。再次启动时通知及已读游标一致。 |
| 撤权与重授权 | BTC Watch 撤回后重启，旧通知的来源索引及样本消失，旧反馈返回 409。账户读授权撤回后重启，来源数为 0。重新授权并重启后产生新通知，旧通知仍无来源索引，旧反馈仍为 409。 |
| 三轮调频 | 固定同一 BTC 日线 Watch 和同一收盘值。首轮「不相关」降频 24 小时，同卡重试保留原期限。第二轮跨重启降频 48 小时，第三轮跨重启降频 7 天。在第 4、6、9 天采样时，累计普通进展仍为 3 条，第 10 天恢复。对仍可复核的原进展选择「有用」后，下一次收盘正常进入 Today。调频期间晨报仍显示 1 条观察，静默期间独立重要变化出现 1 次。Watch 意图和固定版本经逐项比对一致。 |

补报累计的是固定时区偏移下经过的简报时点。内容使用恢复时仍可核对的来源，已被覆盖的采样或离线期间短暂出现的来源仍可能遗漏。旧状态中的待处理时点和数字格式的降频截止时间可继续读取。反馈作用域仍为首条来源的会话、类别和提醒主题。降频结束后七天内再收到「不相关」会升一级，最高七天。「有用」清除降频，重要变化始终按现有静默设置判断是否显示。

跨周和调频场景调用生产 `start_core`，通过已鉴权的回环 HTTP、临时 SQLite 和同一路径的 `.briefings.json` 反复关闭及启动 Core。测试推进 Core 所在进程的 `Date`，工作线程和等待计时器使用自然时间，晚到重试实际等待约三秒。模拟的八天表示 Core 停止后推进时钟。另有独立 Core 子进程的 `SIGTERM` 和启动验证，使用自然时间，以回拨临时简报文件的游标构造离线间隔。行情为测试夹具，证据止于应用内 HTTP 可读和重启恢复。操作系统通知送达、物理休眠和真实跨周属于独立的验证路径。跨周场景中外部渠道 Outbox 记录和订单提交记录均为 0。

使用 mise 的 Node `24.13.1` 和 pnpm `10.29.2`。12 项 Today 检查和 5 项关联回归串行通过，定向严格 TypeScript 检查通过。

```sh
NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-concurrency=1 --test-reporter=spec --test-name-pattern='Core Today|private briefing|matching authorized|frequency feedback|quiet hours|revoked deferred' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts
NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-concurrency=1 --test-reporter=spec --test-name-pattern='retries a late 15m candle|HTTP chart retest with simulated market data|CAS appends corrections|timer needs its own|core isolates accounts' tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/contracts/facts-process.test.ts
mise exec -- pnpm exec tsc --noEmit --pretty false --target ES2024 --lib ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess src/adapters/http/today.ts tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts
```

## 持仓风险、研究待办与分级静默

- `facts-process` 通过本地回放行情和独立 Core 子进程核对交易所来源时间、Core 观察时间、SOL 空头方向及 12.5% 强平距离。过期行保留时间，移除持仓和强平距离。撤回账户读授权后移除来源，读取 Today 未触发账户刷新。
- `watch` 在相同的独立 SQLite 文件上重启 Core。依据复议原始 `due_at_ms`，同一提案展示从即将到期转为已到期，各出现一条重要变化。旧摘要失效、到期确认被拒绝，创建的 Watch 和订单尝试均为 0。
- `watch-market` 用同一生产 Core 和本地市场夹具核对两条触发的 Watch。普通变化延迟到跨夜静默结束再合并，待办和采样时间可按 Watch ID 对照原会话历史。账户撤权测试同时核对重新授权不会恢复旧摘要或旧反馈。
- `tests/recovery/today.test.ts` 验证开启进展提醒并显式允许时，重要变化可在静默期出现在应用内。重启后普通变化只释放一次，恢复补报和当批独立的重要变化具有不同来源。系统通知依旧受桌面静默约束。
- 定向 Node 测试通过 15 项，包括 Chart Retest、复议来源退役和授权变化。定向 TypeScript 严格检查、3 项 Today Rust 单测及 Rust 格式检查通过。按集成要求停止本工作树的 `pnpm check`，全检由集成分支负责。
- Computer Use 对照 Alma 和 Hrafn 时，`CGSSessionScreenIsLocked=Yes`，两者的窗口截图均不可用。GPUI Metal 的 740 × 635 回放验证了静默开关、保存请求、简报反馈和原会话返回，回环服务记录 20 次读取、4 次配置、1 次已读、1 次反馈、0 次桌面聊天提交。设置帧 `today-quiet-importance.png` 为 1480 × 1270，SHA-256 `2d5e43abd3773b0f5f08f74b46f5363f508dbd129ac8c1d572febd3502bb3e73`。
- 回放使用合成来源，真实 Core 使用隔离 SQLite 单独验证。未验证解锁桌面、签名应用、系统通知权限或送达、Testnet 签名授权到期、正式群和实盘。

```sh
mise exec -- node --import tsx --test --test-reporter=tap --test-name-pattern='briefing|matching authorized|frequency feedback|quiet hours|revoked deferred|Core Today|core isolates accounts|running core retires|timer needs|HTTP chart retest with simulated market data' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/contracts/facts-process.test.ts
cd desktop
cargo build --locked --offline --features replay-gpu,progress-replay --example window
HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs target/today-frames
```

## feat/day-briefing 从 90a8986 起的 Core 验证

本次改动在 TypeScript 和 Node.js 后端。沿用现有 Rust GPUI/Ely 的「今日」「当前来源」「不相关」「有用」和原会话入口。系统通知开关、系统设置、正式实例和原会话投递配置均未改动。以下证据来自隔离 SQLite、回环 HTTP 和生产 Core。行情由测试拦截并返回合成数据，账户为临时别名。没有真实外发或交易。

### 真实 Core 与隔离时间

`tests/scenarios/watch-market.test.ts` 中两个 `Core Today` 用例调用 `start_core`。测试只在用例进程内推进 `Date`，数据库工作线程仍使用自己的时钟。测试用配置 POST 触发指定时点的检查，重启后先通过 GET 等待生产心跳推进 `checked_at_ms`，不改状态文件。时间为 UTC。

| 路径 | 可复查的结果 |
| --- | --- |
| 23 时至次日 00 时 01 分勿扰 | 新建一份待确认的系统版本，两条独立 BTC 15 分钟 Watch 在零点触发。勿扰期 0 条，重启到结束边界得到 1 条待确认和 1 条普通进展。后者含两个 `source_indices`，逐一对照 Desktop 历史的会话和 Watch ID。 |
| 降频与定时 | 对普通进展选「不相关」后重启，00 时 15 分再次触发 2 条，新增普通通知 0 条。00 时 16 分晨报统计 2 条观察，00 时 31 分晚报和指定星期的周复盘各 1 条。 |
| 恢复 | 次日 00 时 15 分恢复 1 条合并进展。再选「不相关」和「有用」，下一轮收盘再次产生 1 条合并进展。比对全部 Watch 的 `intent_json` 和 `pinned_version_id` 不变。撤回两条 Watch 后旧反馈为 409。跨两日重启只增加 1 条补报，再查无新增，订单尝试数为 0。 |
| 撤权 | 通过账户读取授权和原会话绑定确认产生一条缺少有效持仓观察的独立提醒。撤权后来源数由 1 变 0，再授权后为 1。两次旧摘要均无法复核、无来源索引，提交旧反馈均返回 409。 |

`tests/scenarios/watch.test.ts` 另用真实 Core 子进程验证证据更正和反证各产生一条重要变化，不复制原文，撤回依赖后均失效。两个复议和两种复查的 Today 消息 ID 与原会话已发布记录一致，系统版本失效后全部移除。此组使用本机自然计时和临时数据库。

`tests/recovery/today.test.ts` 的运行时用例另测同一批中的不同会话、不同标的、静音、失效、执行和复议分级，以及仅剩次要来源时拒绝将反馈转给它。该组的执行回执是合成条目。已有子进程恢复测试手动回拨临时状态文件的游标，和上述启动心跳测试分开计证。

### 当时的规则与覆盖范围

- 该阶段的「不相关」对普通进展的首条来源生效。同会话同类进展 24 小时内不再单独提醒，仍可在当前来源和定时简报查看。Watch 另按触发类型和标的区分。有效原通知选「有用」提前恢复。重要变化及定时简报的反馈只作记录。调频只影响 Today，未修改 Watch、原会话发信或交易确认。
- 合并摘要列出当前可核对的编号，现有快捷按钮仍指向一个来源，其他来源从编号对应的当前来源进入。内容更替、撤权或过期后重新匹配，无法复核的原文不保存。Today 仍是快照，检查之间消失的短暂触发、被后续采样覆盖的旧证据及超出页面上限的内容可能遗漏。补报不保证重建完整离线历史。
- 执行读取沿用 Desktop 历史的账户和路由校验，只纳入近七天本地 HTTP 已可用的回执。本次没有构造订单或检验真实成交、保护单、交易所、Telegram、签名应用、系统通知或原生窗口点击。没有修改桌面代码，下文 Metal 记录来自先前验证。
- 仅跑定向，合计 13 个测试通过，严格 TypeScript 检查覆盖改动的测试入口及依赖。未运行全仓 `pnpm check`。

```sh
mise exec -- node --import tsx --test --test-concurrency=1 --test-name-pattern='briefing|matching authorized|frequency feedback|revoked deferred|Core Today|HTTP chart retest with simulated market data|CAS appends corrections|Session dialogue pages|running core retires obsolete' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/scenarios/session-dialogue.test.ts
mise exec -- pnpm exec tsc --noEmit --pretty false --target ES2024 --lib ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts
```

## Watch 分组到原生会话

独立验收复用 `Core Today groups actual Watch hits` 的 Core、临时 SQLite、时钟和模拟行情。GPUI/Ely 窗口直接访问同一个回环端口，Today、会话列表、跟进和反馈都走生产 HTTP 路由。两条 Watch 在同一会话和同一个 BTC 15 分钟收盘触发，各有独立的观察目的与条件。定时确认仍是独立通知。

今日分组中的编号按钮打开原会话的对应 Watch 卡片。卡片显示原观察条件与该命中的价格和 UTC 时间。验收还会通过窗口提交「不相关」，重启 Core 与窗口后再读反馈，撤回首条来源后点击刷新前的旧按钮，最后刷新并显式打开同组仍有效的来源。常规 Core 场景保留原 35 秒时限，Metal 验收单独启用。

本次 Metal 帧中，「核对来源 2」定位到 `First close`（`15cf34fe`），原条件为 `Review the close above 100`。「核对来源 3」定位到 `Second close`（`8aa313d4`），原条件为 `Review the close below 102`。两张卡片的触发样本均为 `101 · 2026-12-26 00:00:00 UTC`。撤回第一条后，旧按钮留在个人助手，刷新后仅剩第二条可核对，分组反馈入口消失。帧 `01-grouped-today`、`02-watch-source`、`03-watch-source`、`05-feedback-after-restart`、`07-stale-source-refused` 和 `08-remaining-source` 对应上述结果。复跑的 Watch ID 与模拟日期会变化。

在工作树根目录运行，帧输出使用全新目录。

```sh
(cd desktop && mise exec -- cargo build --offline --example window --features replay-gpu,progress-replay)
HRAFN_NATIVE_TODAY_FRAMES="$(mktemp -d)" mise exec -- node --import tsx --test \
  --test-name-pattern='Native Today opens' tests/scenarios/watch-market.test.ts
```

本次 macOS 会话锁屏。Computer Use 已获授权，Alma 返回窗口 ID 0、无控件，ScreenCaptureKit 无对应窗口。验收使用后台原生窗口的 GPUI 客户区鼠标事件与 Metal 截帧。正式实例、系统通知、桌面实体鼠标、真实行情和交易执行均在本次验证范围之外。

## 先前的原生回放与验证

- 锁屏下使用原生 GPUI 客户区事件与 Metal 帧，独立回环服务提供合成来源，摘要调用生产 `record_briefing_check` 和 `get_briefing_inbox` 生成。各类通知分别展示，回放没有模拟连续收件顺序。最终运行有 19 次今日读取、4 次设置、1 次已读、1 次有用反馈，无聊天提交。轮询次数会随运行时间变化。
- 740 × 635 窗口中，晨报显示盘中观察待确认、账户数据缺口和回查提案的询问。周复盘显示 1 轮、来源 2、结束时间、未统计盈亏和执行偏差问题。对应帧为 `today-brief`、`today-weekly`，另有 `today-evening`、`today-update`。
- `today-feedback` 保留未读并显示已选反馈。`today-denied` 对应 HTTP 403，回放断言核对和反馈按钮消失。重新读取成功后点击核对来源进入原会话。`today-revoked` 与延迟响应断言覆盖来源撤回和关闭面板后旧请求返回。
- 隔离 Core 测试独立验证了 401、配置冲突、离线补报、已读及反馈的重启持久性。运行时测试验证静默跨夜、过期和来源替换、旧通知无指纹、撤回及关闭进展提醒。模拟 Watch 场景验证从采样到撤回。Rust 测试覆盖未读、静默边界、显式开启系统通知及首次读取不补发。

## 定向复跑

在仓库根目录运行下列命令。最后一个命令的末参数为本地帧输出目录。

```sh
mise exec -- pnpm typecheck
mise exec -- node --import tsx --test tests/recovery/today.test.ts
mise exec -- node --import tsx --test --test-name-pattern='HTTP chart retest with simulated market data' tests/scenarios/watch-market.test.ts
cd desktop
mise exec -- cargo test --offline today
mise exec -- cargo build --offline --example window --features replay-gpu,progress-replay
HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs target/today-frames
```

## 尚未验证

系统持续锁屏，未在解锁桌面从 Alma 逐步操作到 Hrafn，未验证真实鼠标、签名应用和系统通知权限或送达。回放构建排除了真实通知调用。系统通知默认关闭，依赖桌面端 Personal 轮询，只提供通用提示。Core 重启测试与原生回放分开进行。未连接正式实例，未对外发送，未跑全检。
