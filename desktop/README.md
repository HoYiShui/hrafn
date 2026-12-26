# Hrafn Desktop 本地试用

## 日常工作区

| 操作 | 入口 |
| --- | --- |
| 找会话 | ⌘K，输入名称后回车。右键会话或打开行尾菜单可置顶、改名和归档。底部「已归档」可恢复 |
| 查聊天内容 | ⌘F 搜索已加载的消息，回车和 ⇧回车切换命中。查看更早的内容可先加载历史 |
| 回到输入框 | ⌘L。回车发送，⇧回车换行。输入框随内容增高 |
| 切换明暗 | ⌘, 或标题栏半圆图标，可跟随系统 |
| 编辑图形 | 选中后可调色、线宽、虚线和透明度。双击或回车打开坐标。图表获得焦点后按 T 加文字，L 打开图层，⌘D 复制，⌘Z 撤销，⇧⌘Z 重做 |

置顶、改名和归档仅影响本机列表。归档后，服务端仍会继续执行已登记的观察。未读数对应已发布的 Watch 跟进。打开原文或收起跟进卡片会记为已读。新提醒会出现在两轮对话之间，连续提醒合在一起。按时间查找旧提醒时，可从原文定位到对应的标线。后台会话有新消息时，当前输入框和图表保留原状。

在回复上悬停可复制、引用或再生成。在线点「再生成」后，先生成可编辑的讨论草稿，核对原始语境，再点「重新回答」。服务端只允许这次输入用于讨论。新回答单独保留，原有输入框里的普通草稿和附件不随它发送。普通消息仍使用原会话权限。

点 **停止生成** 会中断当前生成，保留已有的工具操作和交易记录。下一条消息可以照常发送。若看到「交易确认暂缓」，请由原发送者回到这条消息，核对记录后点 **放弃本条消息**，或在已有操作时点 **结束本条讨论并保留效果**。第二次确认只处理这条消息。旧的交易确认仍会被拒绝，需要另外发起新的确认。

联机时，在图表下方点 **逐根回放**，播放、暂停或手动前进一根。回放从已收盘数据计算指标，只显示可读取并已到达游标时间的成交。退出后返回原来的图、视口和聊天草稿。成交数据来自该会话已授权且已收录的记录，空白不代表账户没有成交。若成交时段缺少 K 线，桌面会禁用 **从此处回放**。此时可从其他可用的 K 线开始。

打开 **跟进** 可查看当前会话授权范围内的执行进度。记录标明来源、提案项、状态、累计成交、剩余数量及 UTC 通知时间。数量为「—」表示尚不明确。「待人工复核」需要另查凭据。模拟执行和测试网均有标识，执行进度不计入 Watch 未读。面板只提供查看和刷新。

## 在离线示例里画图

双击 **Hrafn.app**。也可以打开 **Hrafn.dmg**，直接从镜像启动。默认显示两条离线示例会话。K 线由程序生成，发送只写入本次窗口的聊天记录，不访问网络，也没有 Agent 回复。

1. 拖动对话和图表之间的分隔线。用标题栏的 **隐藏对话** 保留会话列表，或用 **专注图表** 临时铺满工作区。选左侧横线工具，单击放置支撑或阻力位。趋势线和矩形用拖动绘制。
2. 选 **多头** 或 **空头**。在图上按下确定入场点，拖到另一端后松开。横向距离决定时间范围，纵向距离决定止盈幅度。单击可使用默认范围。完全重合的重复绘制会重新选中已有图形。初始止损距离是止盈距离的一半。
3. 拖动三条线分别调整止盈、入场、止损。拖动入场线两端调整时间。拖动填色区移动整个标注。选中图形可复制、锁定、删除或改变它的附件状态。左侧可撤销和重做。测量尺仅用来读数。
4. 点 **恢复布局** 回到刚才的分栏。也可以直接点底部的 **回对话**，核对输入框里自动附上的标注。点附件的 **×** 仅移除附件。点图形后选 **加入对话** 可再次附加。垃圾桶会移除图形和它的草稿附件。
5. 输入问题，按 Enter 发送，Shift+Enter 换行。每条消息最多附加 8 个标注。也可以只发标注。发送前的改动会同步到附件。切换布局不会发送。
6. 在对话中点历史附件，查看发送时的只读快照。点 **返回当前图表** 恢复之前的视口。切换会话不会串用草稿、附件或图形。

点标题左侧的侧栏图标可以收起或展开会话列表。收起后，宽度 912 像素的窗口也能同时看到对话和图表。拖动中间的分隔线调整宽度。点 **收起图表**，对话和输入框会在剩余空间居中。空间不足时用 **对话** 与 **图表** 切换。点历史附件时会保留输入焦点和已读位置。

离线示例只显示本次打开窗口后发送的消息。退出会清空示例的草稿、图形和对话。

## 读图与缩放

- 将光标移到 K 线上。上方显示该根的开、高、低、收和相对开盘的涨跌。底轴显示开盘时间（UTC），右轴默认吸附收盘价。水平虚线表示最新一根可用蜡烛的价格。在线时留意下方的实时状态与收盘时间。
- 拖动空白处或在触控板上横向滚动平移。用滚轮或双指捏合，以光标所在时间为中心缩放。左右拖动底轴可单独缩放时间。
- 价格轴默认适配可见 K 线和标注。上下拖动右轴切换为手动范围，此时可以上下平移图表。双击右轴恢复自动范围。双击绘图区或点 **重置视图** 恢复初始视口，不重新请求行情。
- 点右上角齿轮，切换网格、最新价线、开高低收、收盘吸附、空心阳线和自动价格范围。**恢复默认** 会重置显示设置、指标开关和参数，保留当前时间范围和标注。在线设置按会话、标的和周期保存在本机，离线示例只在当前窗口有效。

图表使用原生 Ely/GPUI 绘制，参考 TradingView 网页和本地项目使用的 [Lightweight Charts 5.2.1](https://github.com/tradingview/lightweight-charts/tree/v5.2.1)。默认灰阶、阳线空心、网格关闭，右侧留出画图空间。齿轮里可关闭灰阶和空心阳线以使用彩色实心蜡烛。顶部 EMA 控制 9、26、52、104 周期收盘价均线，旁边的柱形图按钮控制成交量。均线以每段连续历史的第一个收盘价为初值，按 `2 / (周期 + 1)` 递推。连续样本未满对应周期时显示短横线，遇到缺口重新预热。不同数据源和更长的预热历史可能导致数值差异。

点图表左上角的标的名称切换 **BTC / ETH / SOL**，再选 `15m`、`1h`、`4h` 或 `1d`。离线示例也可以这样操作。回到已经看过的图时，会恢复该图上次的画线、视口、指标和布局。如果输入框隐藏，点 **恢复布局** 返回对话。

在 **指标** 里点名称开关图层，点右侧数字循环切换参数。SMA 与布林带共用一条均线。副图沿用主图的时间轴。移动光标查看同一根 K 线的数值，左右拖副图可以回看历史。

| 指标 | 默认值 | 其他预设 | 计算方式 |
| --- | --- | --- | --- |
| SMA | 20 | 10、50 | 最近 N 根收盘价的算术平均值 |
| 布林带 | 20、2σ | 周期随 SMA，宽度可选 1.5σ 或 2.5σ | 中轨加减收盘价的总体标准差乘以倍数 |
| RSI | 14 | 7、21 | 首 N 次变动取平均涨跌，再按 Wilder 方法平滑。连续持平且无涨跌时取 50 |
| MACD | 12 / 26 / 9 | 6 / 13 / 5、19 / 39 / 9 | 快慢 EMA 之差、信号 EMA 和两者差值。各 EMA 以首个完整窗口的算术平均值为初值 |

这些读数只使用已收盘的 K 线。预热期间显示短横线，遇到行情缺口时从下一段重新计算。默认 RSI 需要 15 根连续收盘价，MACD 线需要 26 根，信号线和柱体需要 34 根。最新价可以在收盘前变化，指标仍停留在最近一次收盘。

## 连接已授权的开发 Session

只在隔离开发环境使用。先启动这个分支的 Core 和 Agent，配置模型。给 Core 设置 `HRAFN_MARKET=hyperliquid` 才能取到公开行情。桌面不读取数据库、交易所凭据或项目的 `.env`。

在已注入开发 API 的 `API_AUTH_TOKEN` 的终端里直接运行包内二进制。`API_PORT` 默认是 `8000`。默认后台发现可读 Session。也可通过 `HRAFN_DESKTOP_SESSIONS` 指定已有 Session 的 UUID，多条用逗号分隔。

```sh
./Hrafn.app/Contents/MacOS/Hrafn
```

桌面只连接 `127.0.0.1`。Core 按需订阅 Hyperliquid MAINNET 的 BTC、ETH 和 SOL 永续公开行情。支持 `15m`、`1h`、`4h`、`1d`，时间统一为 UTC。首次打开取最多 400 根已收盘 K 线，包含计算均线所需的预热数据。向左浏览接近历史边缘时，客户端自动向前补页，每页最多 100 根。重置视图回到最新行情。最早可读时间受交易所历史保留范围限制。

正在形成的 K 线会随公开推送更新，价格仍可能变化。收盘后用已收盘行情核对。历史快照始终使用原截止时间。连接失效时请看行情状态，保留在图上的旧报价可能已经过时。在线图表不会混入离线示例数据。同一条草稿的标注共用一个标的和周期。切换前请发送或解除已有附件，图形留在原图。更多说明见[行情与图表计划](../docs/CHART_MARKET_PLAN.md)。

在线 Session 首次打开和切换时读取最近 50 条。点 **加载更早消息** 向前翻页。关窗后 Core 和 Agent 可继续工作，重开时用同一 Session 查看已收件问题和可读回复。

带标注的消息使用 `POST /v1/messages?scope=session:<uuid>` 的 `discussion` 字段。快照含市场、周期、数据截止时间及各个图形的锚点。水平线保存一个时间和价格，趋势线和矩形保存两个端点，仓位保存时间范围、方向、入场、止盈和止损。时间是 UTC 毫秒，标注价格以十进制美元字符串传输。桌面按万分之一美元保存。BTC、ETH、SOL 分别最多有 1、2、4 位小数，非整数价格还需满足最多 5 位有效数字。比如 SOL 在 61 附近可以标到 61.354，在 9 附近可以标到 9.1234。整数美元沿用旧格式。历史消息里超出桌面数值范围的标注会显示提示，同组其他可读标注仍可打开。点旧附件会按原截止时间请求历史 K 线。行情缺失时仍可核对保存的标注。点 **返回当前图表** 恢复原视口。

Core 禁止该输入创建、替换或确认订单提案。**没有附件的普通消息仍沿用原 Session 权限。** 已收件和处理中分别显示。桌面按原请求 ID 核对结果。

## 让 Agent 在图上画

把图表留在右侧，输入“用最近十二根已收盘 K 线的最低价画一条水平线，再画一个假设回踩多头，给两笔标注加上理由”。可以直接发文字。桌面随消息传递可见图表的标的、周期、截止时间和横轴范围。Agent 通过工具读取已收盘行情，它看不到未附加的私人画线和正在编辑的草稿。

- 回复下方的图表链接可定位某一笔标注。点图上的紫色 Agent 标签可看理由和来源，点图层数量可以临时隐藏或重新显示整层。
- 点 **采纳到草稿** 才会得到一份可编辑的用户图形。拖动止损，再问“与原图相比，每枚风险增加了多少”，可将改动作为讨论附件发送。只想留图时移除对应附件即可。
- 可以继续说“保留价格，给支撑线改个说明，撤下你画的多头”。已采纳的副本独立保留。绘图工具不创建交易提案。工具和结果以已授权的正式回执为准，离线示例没有这项能力。
- 重开后图层从已加载的回复恢复。早期画过的图形不在最近 50 条消息里时，点 **加载更早消息**。回复变为不可读时，桌面会移除对应的 Agent 标注和采纳入口。
- K 线按开盘时间定位，连接收盘价时也落在对应蜡烛的开盘时刻。

## 让 Watch 主动带图来讨论

在已确认系统版本的 HTTP 会话里说「每根 SOL 永续 15 分钟 K 线收盘后，告诉我比上一根涨跌多少，在图上标出这根收盘价，问我接下来想看什么。仅讨论，不交易。」到 **跟进** 确认已启用。后台需要同时运行 Core 和 Agent，并给 Core 设置 `HRAFN_MARKET=hyperliquid`。支持的行情和采样限制见 [Watch 说明](../docs/SESSION_WATCH.md)。

- 桌面自动读取跟进。行情提醒按发生顺序插入对话，点 **展开** 查看详情。图表标的和周期匹配时，图层显示最近一次有图的跟进。你正在查看其他图时，卡片保留跳转入口，不会强制切图。
- 点标注可定位到对应图表、查看理由。点 **原文** 或 带条数的 **查看** 按钮 回到跟进面板，查看完整讨论。若下一条消息紧接着该提醒，直接问「刚才为什么画这条线」即可。要讨论更早的线，从跟进里点开，选 **采纳到草稿** 并附图发送。副本可以调整，原始样本保持不变。
- 普通会话约每 8 秒检查一次，有多页记录时约每 30 秒检查一次。服务中断时自动延长重试间隔。关窗后由后台继续观察，重开桌面恢复仍可读取的提醒。

## 进度、回复和跟进

点 **刷新会话** 重新查询可读会话。消息会显示收件和处理状态。有工具记录时，点击工具名称展开时间与耗时。向上滚动或拖选文字会暂停跟随。点 **回到底部** 继续跟随。终态以 Core 返回的可读结果为准。网络中断后自动重查。失去访问权限时，桌面会从窗口移除对应会话的历史、旧图和跟进记录，保留本机草稿。

流式正文默认关闭。给这个分支的 Core 进程设置 `HRAFN_SESSION_MESSAGES_STREAM=true`，使用支持 Messages 流式响应的开发配置。断线后可继续查看当前预览或查回正式结果。预览只保存在内存，Core 重启可能丢失。遇到明确失败时，先查看提示和原输入状态。旧版 Core 若只提供普通结果，桌面会退回普通查询。

**跟进** 按当前会话读取 Watch 提醒。每条记录区分计划时间、实际记录时间和发布状态。**已发布** 只确认服务端发布，外部渠道的送达情况仍需另查。点 **技术标识** 展开完整编号。点 **刷新** 重新读取，同一条记录会保持展开。暂时断线会保留上次同步的 Watch 记录和时间，执行进度会立即清空。失去会话权限后两者都会清空。面板仅供回看，关窗后需保持 Core 和 Agent 运行。

## 恢复在线草稿和未决发送

每个在线 Session 保存已提交的输入文字、草稿标注和原行情截止时间。输入法尚在组合的文字在提交候选词后保存。默认保存在 `~/Library/Application Support/Hrafn/Desktop`，按本机 API 端口和 Session UUID 隔离。同一端口若切到另一套库并复用相同的会话 UUID，请为两套环境分别设置状态目录。验收时可用 `HRAFN_DESKTOP_STATE_DIR` 指定另一个私有目录。状态文件保存草稿、待核实请求、被拒绝的原请求，以及布局、当前周期、各周期的视口与显示设置、用户图形和锁定状态。Agent 图层从已加载的可读消息恢复。API 令牌留在进程内存里。

先保存原请求和 `Idempotency-Key`，再发送。连接中断或超时后，桌面会查原回执，重开也会继续查。状态仍显示 **收件待核实** 时，可点 **重试原发送**。桌面先查回执，查到就合并到历史，确认没有回执时才用原请求和原键提交。已授权历史先到时也会按请求 ID、正文及附件确认收件。Core 明确拒绝的请求显示 **发送被拒绝**，原正文和标注仍可单独重试。更改草稿后可继续写下一条，迟到的旧回执会保留新草稿。

## 复测收件、停止和成交

在隔离的开发工作树中，从仓库根目录逐项执行。窗口由 GPUI 驱动，使用临时状态和回环服务。成交与执行通知是合成的测试数据。

```sh
(cd desktop && cargo build --locked --features progress-replay,replay-gpu --example window)
(cd desktop && mise exec -- node scripts/replay-inbox.mjs)
(cd desktop && mise exec -- node scripts/replay-watch-charts.mjs)
mise exec -- node --import tsx --test desktop/scripts/replay-generation-stop.mjs
HRAFN_TRADE_REPLAY_EVIDENCE="$PWD/desktop/target/review-$(date +%s)" \
  mise exec -- node --import tsx --test tests/scenarios/chart-fills.test.ts
HRAFN_DISCUSSION_REPLAY_DIR="$PWD/desktop/target/answer-$(date +%s)" \
  mise exec -- node --import tsx --test tests/scenarios/session-discussion-answer.test.ts
```

## 在 Apple Silicon 上构建与验收

在本目录运行。需要 Rustup 和 Xcode Command Line Tools。项目固定 Rust 版本，启用运行时 Metal 着色器。Ely 的内置图表没有公开可写视口，桌面用 Ely 的 `Candle`、`Linear`、`nice` 和 `measure` 共享一套 K 线与标注坐标。输入框和发送按钮使用 Ely 组件。

```sh
cargo test --locked
cargo build --locked
./scripts/package.sh target/debug/hrafn-desktop target/trial
```

`target/trial` 必须不存在。脚本创建本地 ad hoc 签名的 App 和包含 Applications 链接的 DMG。未安装或公证。

在工作树根目录执行 `mise exec -- pnpm check`。下列回放在 `desktop/` 下运行。程序会打开后台原生窗口，使用独立的输出目录。需要已解锁且能绘制的图形会话。

```sh
cargo build --locked --example window
bash scripts/replay-workspace.sh
mise exec -- node scripts/replay-receipts.mjs
bash scripts/benchmark-d02.sh target/bench-workspace
cargo build --locked --features progress-replay --example window
(
  unset API_AUTH_TOKEN HRAFN_DESKTOP_SESSIONS
  export HRAFN_DESKTOP_BACKGROUND=1
  export HRAFN_DESKTOP_STATE_DIR="$PWD/target/local-progress-only"
  target/debug/examples/window --progress-replay
  target/debug/examples/window --progress-replay --narrow
  target/debug/examples/window --progress-replay --legacy
)
```

消息阅读回放使用合成会话，检查 Markdown、选字复制、悬停操作、工具分组、草稿和焦点隔离、查找与历史问题跳转，以及输入框随行数伸缩。指定新目录即可保存宽窗、窄窗和流式选字画面。进度回放使用本地回环服务。

```sh
cargo build --locked --features progress-replay,replay-gpu --example window
target/debug/examples/window --reading-replay target/reading-wide
target/debug/examples/window --reading-replay target/reading-narrow --narrow
target/debug/examples/window --progress-replay --capture=target/reading-stream
```

锁屏时，只要 Metal 仍可用，就能保存 GPUI 客户区绘制结果。`replay-gpu` 仅供示例使用。画面只覆盖应用客户区，显示器呈现时间和系统输入法候选窗需在可见窗口另行验证。

```sh
cargo build --locked --features replay-gpu --example window
bash scripts/replay-workspace.sh --gpu
mise exec -- node scripts/replay-receipts.mjs --gpu
mise exec -- node scripts/replay-intervals.mjs
mise exec -- node scripts/replay-instruments.mjs
mise exec -- node scripts/replay-market.mjs
mise exec -- node scripts/replay-market.mjs --history
mise exec -- node scripts/replay-chart-state.mjs
mise exec -- node scripts/replay-agent-drawings.mjs
mise exec -- node scripts/replay-watch-charts.mjs
mise exec -- node scripts/replay-ui.mjs target/ui-check
mise exec -- node scripts/replay-ui.mjs target/ui-signature target/trial/Hrafn.app/Contents/MacOS/Hrafn
```

`replay-market.mjs` 在回环行情里检查形成中价格变化、跨界、断线补齐、草稿截止和左缘补页。加 `--history` 会在同一条消息中点击第二笔附件，验证能查看 450 根之前的 K 线，保留消息的时间边界并返回实时图。`replay-chart-state.mjs` 重开原生窗口核对本机状态。`replay-agent-drawings.mjs` 检查图层、来源和采纳操作。这些脚本使用可控数据。要核实真实工具调用，还要让同分支的 Core 与 Agent 执行上面的读图请求，核对工具回执、图上价格及原始行情。

`replay-watch-charts.mjs` 在原生窗口中留下一条未发送的草稿，再让回环服务发来一条新讨论、它的重复项和一条旧讨论。它核对自动出现的线、视口和草稿，切换周期和会话，测试从专注模式回到原文、选中旧线、隐藏后恢复最新线、窄窗定位、短暂断网、撤回与撤权。测试结束时检查写请求数和未授权请求数均为零。

`replay-intervals.mjs` 用三组不同价位的本地行情延迟返回 `4h` 数据，依次验证切回 `1h`、改选 `15m` 和等待期间在当前图落笔。脚本检查响应顺序、草稿周期、价格、截止时间和零写请求，画面存入 `target/intervals-*/`。

这两条 `replay-ui.mjs` 命令要求新的输出目录。第一条使用临时回环服务，依次查看工具详情、跟进刷新、服务不可用、撤权和纯失败提示。打开 `service/frames`、`access/frames`、`status/frames` 核对内容。第二条会后台启动上文打包的应用，核对自动发现、历史、行情和结果读取，以及没有写请求。程序在 6.5 秒后由脚本关闭。

`replay-instruments.mjs` 在回环服务上延迟 ETH 响应，验证请求乱序、切换时发消息、快照返回后的分栏宽度及失败后的重试。它还检查四位小数从吸附、拖动、保存、重开到 POST 的完整路径，以及手动价格轴下的副图平移和 12 张离线图。

工作区回放覆盖单笔及双笔标注、旧图、长消息、滚动、侧栏收放、宽窄切换和组合输入。`mark` 和 `commit` 调用 AppKit 文本输入接口，未操作系统候选窗。收件回放在本机临时端口模拟回包顺序，核对重开前后的消息、附件和磁盘草稿。打开旧图的基准比较主干和当前代码，输出目录须为新路径。进度回放记录工具、正文和旧协议延迟，入口仅编进示例程序。详见[本轮实测](../docs/DESKTOP_VERIFICATION.md)。

Geist 字体按 [OFL](assets/OFL.txt) 使用。Reicon 的 Outline 图标按 [MIT](assets/REICON-LICENSE) 使用。
