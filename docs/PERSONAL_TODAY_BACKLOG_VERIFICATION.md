# Personal Today 离线积压复验

基线 `73abade`。按[既有 Today 验收](PERSONAL_TODAY_VERIFICATION.md)、[W02-e](UseCaseAnalysis.md#path-w02) 及 [W11-c](UseCaseAnalysis.md#path-w11) 复验。恢复时合并多个错过的时段，重新核对来源时效和权限，保留独立重要变化、反馈和已读位置。

## 跟进新结论时的合并补报

基线 `50437ec` 同时开启「定时简报」和「跟进新结论」时，会用新证据筛选普通进展，却在跨时段恢复时将几乎整份当前来源放进补报。用同一回归加载基线的 `briefings.ts`，补报有 3 个 Watch 来源，其中 1 个仍在等待日线收盘。修复后只合并本次原本会收到的普通进展。降频、静音或没有新结论的观察仍可在当前来源核对。来源撤回或被替换后，旧入口按原规则失效。关闭普通进展时，补报保留时段计数和空态。重要变化独立提醒，单独运行的晨报、晚报、周复盘仍提供原有摘要。此项复用原有状态字段。

| 隔离回放 | HTTP 与原会话对照 |
| --- | --- |
| 跨 8 日恢复 | 静默中保持原已读游标 `1`，另有一条待确认独立出现并保持未读。释放一张补报，晨报 8 次、晚报 8 次、周复盘 1 次。补报只合并两条普通变化，没有同时发送普通进展卡。 |
| 核对两条新证据 | 两条来源均回到原 BTC TradingSession 的对应 Watch。生产 HTTP 中的收盘时点为 `2025-11-01T20:15:00Z`，价格为 `110365`，与公开历史成交聚合一致。两条原会话记录的观察条件一致，尚未采样的日线 Watch 继续在当前来源。 |
| 来源撤回 | 一条待释放的普通变化在静默中撤回，未进入补报。释放后分别撤回两个剩余 Watch，来源入口从 2 个减到 1 个，再变为「原始来源无法复核」。 |
| 调频后再恢复 | 对下一条普通进展选「不相关」并重启，同会话的 BTC 15 分钟 Watch 继续采样。下一次错过晨报、晚报、周复盘后，只新增一张计数各 1 次的空补报。原反馈和已读游标保留，再启 Core 的 Today 响应一致。观察条件和固定系统版本一致，订单尝试及非 HTTP Outbox 都是 0。 |

回放使用隔离 Core、临时 SQLite 和回环 HTTP。8 日是 Core 的可控 `Date`，原始行情日期是 2025-11-01，数据库工作线程和等待使用本机时钟。每次恢复重建 Core 实例并继续读取同一份隔离状态。读取的是先前隔离实测保留的 [Tardis Hyperliquid BTC 永续公开归档](CHART_WATCH_REPLAY.md#用公开历史成交和买一复走)，本轮从 `history.json` 只读复用 15 分钟成交聚合。该文件 SHA-256 为 `125caf243cac7ad404b9efd17cdb921b841a33458fe99aa73b9ab929470fdcea`，源成交压缩档为 `cde1e12d6ba09fe027a8e5ea3ae67dce6d094521a9b56e65366ea59d741322b0`。

2026-12-28 自然时钟复验（UTC+08:00）在 04:27:00 正常停止 Core 子进程。04:29 晨报、04:29:30 审批截止和 04:30 晚报均发生在停机期间，回环连接仍被拒绝。04:30:02 启动后只有独立到期通知 `2`，旧审批反馈返回 409，已读仍为 `1`。04:31:02 静默结束后新增空补报 `3`，计数 `1 / 1 / 0`。提交「有用」并标为已读，04:31:04 再启动仍只有原 3 条通知，保留两条反馈及已读至 `3`。Watch、订单尝试和非 HTTP Outbox 均为 0。此项验证分钟级停机和重启，跨周证据来自上面的受控回放。

```sh
mise exec -- node tests/scenarios/prepare-subprocess-cache.ts
HRAFN_TODAY_WATCH_HISTORY="$PWD/../night23-chart-gap/.local/market-source/history.json" \
  NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-reporter=tap \
  --test-name-pattern='Core Today merges only new conclusions' tests/scenarios/watch-market.test.ts
```

未设置 `HRAFN_TODAY_WATCH_HISTORY` 时，同一回归使用本地合成行情运行。21 项定向测试通过，覆盖旧状态、降频及撤销、来源授权和重要执行回执。TypeScript 类型检查通过。

## 发现与修改

周日 08:00 至周一 00:10 的一次停机共 16 小时 10 分钟，跨过不同时间的晨报和晚报，并碰上同晚的周复盘。基线经 00:20 再启动，在 07:00 静默结束时生成 3 张定时卡，事件列表为 `5 weekly / 4 evening / 3 morning / 2 update / 1 update`。三张定时卡都取自同一份恢复快照。

一次检查新跨过不同时间的晨报和晚报时，Core 现在将这些时段按各类型计入一条合并补报，静默时持久保存待释放状态。同一时刻的多种简报仍可分别显示，持续运行期间各次检查分别积下的同一静默窗口时段也保留原有释放规则。原有整天间隔、同类型累计多次和旧状态恢复条件继续有效。补报匹配恢复时可核对的来源，离线期间已被覆盖或短暂出现的来源仍可能遗漏。

## 进程与持久化观测

新回归启停真实 Core 角色进程共 7 次，复用同一临时 SQLite 和 `.briefings.json`。通过鉴权回环 HTTP 提交设置、审批与反馈，直接读取持久状态确认计数。停机使用 `SIGTERM` 并等待正常退出，启动后等待生产心跳写入游标，再读 Today。

| 回放 UTC | HTTP 和持久状态 |
| --- | --- |
| 5 月 3 日 08:00 | 创建原会话的复议审批，截止 08:20。当前审批 `due`，重要通知 ID 1。将已读游标设为 1 后停机。 |
| 5 月 4 日 00:10、00:20 | 待释放计数为晨报 1、晚报 1、周复盘 1。当前审批 `expired`，新增重要通知 ID 2，旧 ID 1 的来源入口和反馈能力消失。原确认命令被拒绝，旧反馈 HTTP 409。对 ID 2 的「不相关」跨重启保留，降频状态为空。 |
| 5 月 4 日 07:00 | 仅新增 ID 3 合并补报，三类时段各 1 次。已读游标仍为 1，待释放计数清空。对 ID 3 提交「有用」后停机。 |
| 5 月 12 日 00:10、07:00 | 静默时保留已有 3 条通知，待释放计数为晨报 8、晚报 8、周复盘 1，当前审批来源为 0，ID 2 的旧反馈返回 409。静默结束仅新增 ID 4 合并补报，ID 3 的「有用」仍可读。 |
| 5 月 12 日 07:01 | 再次启动后仍是 ID 1 至 4，已读游标为 4。SQLite 中 Watch、订单尝试、非 HTTP Outbox 各 0 条。 |

关联的 Watch 回归保留 24 小时、48 小时、七天的降频判据。在第 6 天后停 Core，第 9 天恢复，释放一张 `3 / 3 / 1` 合并补报，普通进展累计仍为 3 条。第 10 天到期恢复至 4 条，提交「有用」后到第 11 天为 5 条。定时简报仍统计观察，静默中的重要变化仍独立显示，原 Watch 意图和固定系统版本一致，订单尝试和非 HTTP Outbox 均为 0。

进程回归只在隔离 Core 和 SQLite 工作线程预加载固定 `Date`，每次重启更换回放时点。HTTP、进程退出和等待使用自然计时。Watch 回归沿用原夹具，在 `start_core` 所在进程推进 `Date`，SQLite 工作线程继续使用自然时间，行情是合成数据。原有自然时钟用例另外验证了真实秒级审批截止，以及通过回拨临时状态游标构造的离线恢复。这些用例提供可重放的时段证据。自然连续多日、设备休眠、原生窗口、系统通知权限和送达仍需各自的验收。此次只改 Core 调度，复跑没有启动桌面或外部投递通道，未改系统时钟。

## 自然时间分钟级复验

独立 Core 进程使用临时 SQLite、配置目录及回环端口。通过现有 Today 设置接口安排接下来两个不同分钟的晨报和晚报，静默覆盖停机和恢复。复议待确认项由原会话的 HTTP 命令生成，原定截止时间设在两个简报时点之间。复跑保留系统时钟、Node `Date` 和持久游标的自然推进。只在需要落盘对账时读取 `.briefings.json`。普通测试默认跳过这一项，显式开启后约需四分钟。

```sh
set -o pipefail
mise exec -- pnpm install --offline --frozen-lockfile
HRAFN_LIVE_TODAY=1 NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test \
  --test-reporter=tap tests/recovery/today-live.test.ts | tee /tmp/hrafn-today-live.tap
```

2026-12-28 本机时间（UTC+08:00），基线 `eb419f4` 的隔离 Core 在同一回环端口 `50620` 完成三次启动。原始 HTTP 响应、进程 PID、退出状态和持久状态快照见 [Core TAP](evidence/personal-today-live-core.tap)。

| 本机时间 | 实际观测 |
| --- | --- |
| 01:05:54.990–01:05:55.075 | 设静默 01:05–01:09、晨报 01:07、晚报 01:08，周复盘安排到周四。原会话审批 `due`，重要通知 ID 1，HTTP 已读至 1。PID 68745 收到 `SIGTERM` 后以 0 退出。 |
| 01:07:00、01:07:30、01:08:00 | 停机依次跨过晨报、审批截止、晚报。01:08:00.893 回环连接拒绝，持久文件解析结果与停机时相同。 |
| 01:08:06.030–01:08:06.103 | PID 72175 重启。确认项从 `due` 转为 `expired`，在静默中独立新增重要通知 ID 2。仍只有 ID 1、2，已读至 1，待释放计数 `1 / 1 / 0`。ID 1 的旧反馈返回 409，ID 2 的「不相关」返回 200。 |
| 01:09:06.046–01:09:06.198 | 静默在 01:09 自然结束，下一次生产心跳只新增 ID 3「恢复检查 · 合并补报」，晨报 1 次、晚报 1 次、周复盘 0 次，清空待释放状态。补报未重复引用已单独展示的审批。HTTP「有用」和已读至 3 均返回 200，随后正常停机。 |
| 01:09:09.140–01:09:09.188 | PID 74835 启动并完成一次新心跳，HTTP 仍是 ID 3、2、1，保留 ID 3「有用」、ID 2「不相关」、已读至 3。最后正常退出。Watch、订单尝试、非 HTTP Outbox 均为 0。 |

如需连同原生展示和提交入口复跑，先用 Computer Use 查看本机 Alma，再构建并连接本工作树的后台窗口。锁屏时用 Metal 记录 GPUI 客户区事件和渲染，窗口请求仍指向本次隔离 Core。`HRAFN_LIVE_TODAY_CU=1` 会在 Metal 操作前对该窗口调用 Computer Use。`HRAFN_LIVE_TODAY_FRAMES` 指向一个新目录。

```sh
set -o pipefail
alma cu get_app_state com.yetone.alma
(cd desktop && CARGO_PROFILE_DEV_DEBUG=0 mise exec -- cargo build --locked --offline -j 2 \
  --example window --features replay-gpu,progress-replay)
frames="$(mktemp -d)"
HRAFN_LIVE_TODAY_FRAMES="$frames" HRAFN_LIVE_TODAY_CU=1 HRAFN_LIVE_TODAY=1 \
  NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-reporter=tap \
  tests/recovery/today-live.test.ts | tee /tmp/hrafn-today-live-metal.tap
shasum -a 256 "$frames"/*/*.png
```

01:05:29，Computer Use 先探测本机 Alma。`CGSSessionScreenIsLocked=Yes`，Alma 窗口 ID 0，元素 0，ScreenCaptureKit 返回 `No SCWindow with id 0`。首次原生复验在 01:14:04 按 PID 探测时，Computer Use 尚未识别 Hrafn 窗口。增加就绪等待后的复验中，01:19:24 再次对正连接隔离 Core 的 Hrafn PID 93943 取样，同样得到窗口 ID 0、元素 0 和 `No SCWindow with id 0`。两端解锁后的实体点击和同路径对照仍待验。见 [Alma 探测](evidence/personal-today-live-alma.txt)、[Hrafn 探测](evidence/personal-today-live-hrafn.txt)和 [首次原生复验 TAP](evidence/personal-today-live-metal.tap)。

| 本机时间 | 本工作树 Hrafn 原生窗口与隔离 Core |
| --- | --- |
| 01:11:02.500–01:14:03.683 | 启动、保存静默 01:11–01:15 和两个简报时点后干净停机。错过 01:13 和 01:14，审批在 01:13:30 到期。回环端口 `55662` 在两时点后仍拒绝连接，重启后在静默中读到独立提醒 ID 2。 |
| 01:14:09.049 | Today 在静默中显示 ID 2 的到期证据及「不相关」，此时 1 条未读。见 [静默帧](evidence/personal-today-live-metal/before-restart/quiet-important.png)。 |
| 01:15:04.080–01:15:24.920 | 静默结束后窗口只新增 ID 3，计数为 `1 / 1 / 0`。在窗口点「有用」及「全部标为已读」，实际 HTTP 返回 ID 3 的反馈为 `useful`，已读至 3。见 [释放帧](evidence/personal-today-live-metal/before-restart/released-catchup.png)。 |
| 01:15:27.528–01:15:31.744 | Core 重启后的 HTTP 和重启后的窗口均读到原来的三条通知、两种反馈及已读状态。窗口显示 0 条未读。Core 正常退出，SQLite 中 Watch、订单尝试和非 HTTP Outbox 仍为 0。见 [重启帧](evidence/personal-today-live-metal/after-restart/feedback-and-read-restored.png)。 |

第二轮原生复验已在 HTTP 读到唯一补报及 `1 / 1 / 0`，但窗口等待期间「刷新」控件离开可见状态，Metal 夹具按旧控件 ID 点击时退出。第三轮尝试重开面板时，闲置窗口仍停在「重试历史」状态，个人助手的「今日」入口不可用。夹具现在在三个阶段分别打开连接同一隔离 Core 的窗口，覆盖静默提醒、补报与反馈，以及 Core 重启后的读取。保留 [刷新失败 TAP](evidence/personal-today-live-metal-refresh-failure.tap)及 [重开失败 TAP](evidence/personal-today-live-metal-reopen-failure.tap)。

最终复验通过。01:26:00 正常停机，错过 01:27 和 01:28 后在 01:28:02 重启。01:29:02 自然释放唯一补报，三类计数 `1 / 1 / 0`。01:29:07 从新窗口读到补报并提交反馈和已读，01:29:12 再次重启 Core 与窗口后读到原来的三张通知、两种反馈和已读至 3。三类 SQLite 计数仍为 0。见 [最终原生 TAP](evidence/personal-today-live-metal-fresh-window.tap)。

此项验证分钟级自然停机、静默和重启。上文固定时钟的八日结果继续覆盖多日计数和跨周分支。自然连续多日、物理休眠及系统通知送达仍各需独立证据。

## 定向复跑

从本工作树根目录运行。使用 mise 的 Node `24.13.1` 和 pnpm `10.29.2`。18 项定向测试全部通过，严格 TypeScript 检查通过。全仓检查由主会话执行。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-concurrency=1 --test-reporter=spec --test-name-pattern='Core Today|private briefing|matching authorized|frequency feedback|quiet hours|revoked deferred|HTTP and the CLI process can read|timer needs its own' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/scenarios/execution-notifications.test.ts
mise exec -- pnpm exec tsc --noEmit --pretty false --target ES2024 --lib ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess src/runtime/briefings.ts tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts
git diff --check 73abade HEAD
```
