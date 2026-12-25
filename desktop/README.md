# Hrafn Desktop 本地试用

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

- 将光标移到 K 线上。上方显示该根的开、高、低、收和相对开盘的涨跌。底轴显示开盘时间（UTC），右轴默认吸附收盘价。水平虚线代表本次加载的最后一根已收盘 K 线的收盘价。
- 拖动空白处或在触控板上横向滚动平移。用滚轮或双指捏合，以光标所在时间为中心缩放。左右拖动底轴可单独缩放时间。
- 价格轴默认适配可见 K 线和标注。上下拖动右轴切换为手动范围，此时可以上下平移图表。双击右轴恢复自动范围。双击绘图区或点 **重置视图** 恢复初始视口，不重新请求行情。
- 点右上角齿轮，切换网格、最新价线、开高低收、收盘吸附、空心阳线和自动价格范围。**恢复默认** 只重置显示设置，不删除标注。设置随当前会话保留到退出。

图表使用原生 Ely/GPUI 绘制，参考 TradingView 网页和本地项目使用的 [Lightweight Charts 5.2.1](https://github.com/tradingview/lightweight-charts/tree/v5.2.1)。默认灰阶、阳线空心、网格关闭，右侧留出画图空间。齿轮里可关闭灰阶和空心阳线以使用彩色实心蜡烛。顶部 EMA 控制 9、26、52、104 周期收盘价均线，旁边的柱形图按钮控制成交量。均线以每段连续历史的第一个收盘价为初值，按 `2 / (周期 + 1)` 递推。连续样本未满对应周期时显示短横线，遇到缺口重新预热。不同数据源和更长的预热历史可能导致数值差异。

## 连接已授权的开发 Session

只在隔离开发环境使用。先启动这个分支的 Core 和 Agent，配置模型。给 Core 设置 `HRAFN_MARKET=hyperliquid` 才能取到公开行情。桌面不读取数据库、交易所凭据或项目的 `.env`。

在已注入开发 API 的 `API_AUTH_TOKEN` 的终端里直接运行包内二进制。`API_PORT` 默认是 `8000`。默认后台发现可读 Session。也可通过 `HRAFN_DESKTOP_SESSIONS` 指定已有 Session 的 UUID，多条用逗号分隔。

```sh
./Hrafn.app/Contents/MacOS/Hrafn
```

只连接 `127.0.0.1`。图表展示加载时取得的 Hyperliquid MAINNET BTC 永续已收盘 K 线。在 `15m`、`1h`、`4h`、`1d` 间切换，按相同截止时间向前读取最多四页，每页最多 100 根。最近 240 根之前的 160 根供均线预热。同一草稿的标注共用一个周期。切换前请发送或解除已有附件，图形留在原周期。时间为 UTC，行情不会自动刷新。不可用时只显示错误，不会混入示例数据。[行情后端计划](../docs/CHART_MARKET_PLAN.md)列出了实时更新和多标的后续工作。

在线 Session 首次打开和切换时读取最近 50 条。点 **加载更早消息** 向前翻页。关窗后 Core 和 Agent 可继续工作，重开时用同一 Session 查看已收件问题和可读回复。

带标注的消息使用 `POST /v1/messages?scope=session:<uuid>` 的 `discussion` 字段。快照含市场、周期、数据截止时间及各个图形的锚点。水平线保存一个时间和价格，趋势线和矩形保存两个端点，仓位保存时间范围、方向、入场、止盈和止损。时间是 UTC 毫秒，标注价格以整数美元字符串表示。点旧附件会按原截止时间请求历史 K 线。行情缺失时仍可核对保存的标注。点 **返回当前图表** 恢复原视口。

Core 禁止该输入创建、替换或确认订单提案。**没有附件的普通消息仍沿用原 Session 权限。** 已收件和处理中分别显示。桌面按原请求 ID 核对结果。

## 进度、回复和跟进

点 **刷新会话** 重新查询可读会话。消息会显示收件和处理状态。有工具记录时，点击工具名称展开时间与耗时。向上滚动或拖选文字会暂停跟随。点 **回到底部** 继续跟随。终态以 Core 返回的可读结果为准。网络中断后自动重查。失去访问权限时，桌面会从窗口移除对应会话的历史、旧图和跟进记录，保留本机草稿。

流式正文默认关闭。给这个分支的 Core 进程设置 `HRAFN_SESSION_MESSAGES_STREAM=true`，使用支持 Messages 流式响应的开发配置。断线后可继续查看当前预览或查回正式结果。预览只保存在内存，Core 重启可能丢失。遇到明确失败时，先查看提示和原输入状态。旧版 Core 若只提供普通结果，桌面会退回普通查询。

**跟进** 按当前会话读取 Watch 提醒。每条记录区分计划时间、实际记录时间和发布状态。**已发布** 只确认服务端发布，外部渠道的送达情况仍需另查。点 **技术标识** 展开完整编号。点 **刷新** 重新读取，同一条记录会保持展开。刷新失败时保留上次同步的记录和时间，失去访问权限则清空。面板仅供回看，关窗后需保持 Core 和 Agent 运行。

## 恢复在线草稿和未决发送

每个在线 Session 保存已提交的输入文字、草稿标注和原行情截止时间。输入法尚在组合的文字在提交候选词后保存。默认保存在 `~/Library/Application Support/Hrafn/Desktop`，按本机 API 端口和 Session UUID 隔离。同一端口若切到另一套库并复用相同的会话 UUID，请为两套环境分别设置状态目录。验收时可用 `HRAFN_DESKTOP_STATE_DIR` 指定另一个私有目录。状态文件保存草稿、待核实请求和被拒绝的原请求。API 令牌留在进程内存里。

先保存原请求和 `Idempotency-Key`，再发送。连接中断或超时后，桌面会查原回执，重开也会继续查。状态仍显示 **收件待核实** 时，可点 **重试原发送**。桌面先查回执，查到就合并到历史，确认没有回执时才用原请求和原键提交。已授权历史先到时也会按请求 ID、正文及附件确认收件。Core 明确拒绝的请求显示 **发送被拒绝**，原正文和标注仍可单独重试。更改草稿后可继续写下一条，迟到的旧回执会保留新草稿。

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

系统不能截图时，可在支持 Metal 的图形会话中用下面的命令保存 GPUI 客户区绘制结果。仅示例使用 `replay-gpu`。这条路径不含系统窗口按钮、输入法候选窗或显示器呈现时间，不能代替可见窗口的刷新基准。

```sh
cargo build --locked --features replay-gpu --example window
bash scripts/replay-workspace.sh --gpu
mise exec -- node scripts/replay-receipts.mjs --gpu
mise exec -- node scripts/replay-intervals.mjs
mise exec -- node scripts/replay-ui.mjs target/ui-check
mise exec -- node scripts/replay-ui.mjs target/ui-signature target/trial/Hrafn.app/Contents/MacOS/Hrafn
```

`replay-intervals.mjs` 用三组不同价位的本地行情延迟返回 `4h` 数据，依次验证切回 `1h`、改选 `15m` 和等待期间在当前图落笔。脚本检查响应顺序、草稿周期、价格、截止时间和零写请求，画面存入 `target/intervals-*/`。

这两条 `replay-ui.mjs` 命令要求新的输出目录。第一条使用临时回环服务，依次查看工具详情、跟进刷新、服务不可用、撤权和纯失败提示。打开 `service/frames`、`access/frames`、`status/frames` 核对内容。第二条会后台启动上文打包的应用，核对自动发现、历史、行情和结果读取，以及没有写请求。程序在 6.5 秒后由脚本关闭。

工作区回放覆盖单笔及双笔标注、旧图、长消息、滚动、侧栏收放、宽窄切换和组合输入。`mark` 和 `commit` 调用 AppKit 文本输入接口，未操作系统候选窗。收件回放在本机临时端口模拟回包顺序，核对重开前后的消息、附件和磁盘草稿。打开旧图的基准比较主干和当前代码，输出目录须为新路径。进度回放记录工具、正文和旧协议延迟，入口仅编进示例程序。详见[本轮实测](../docs/DESKTOP_VERIFICATION.md)。

Geist 字体按 [OFL](assets/OFL.txt) 使用。Reicon 的 Outline 图标按 [MIT](assets/REICON-LICENSE) 使用。
