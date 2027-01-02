# 原生拖线到 Watch 的对照回放

基点为 `85180be`。本轮使用独立 Core、Agent、SQLite、Desktop 状态和回环端口。真实 Astra 及正式渠道由主会话单独验收。

[产品首次整体验证](PRODUCT_DIRECTION.md#第一次整体验证)与[早期实价记录](ROADMAP.md)的分界是修订的输入来源。早期 BTC 15m 原线 49,660、实体 49,762，真实买一 49,782 → 49,761 只命中新线。旧记录的价格经隔离 HTTP 提交，原生鼠标修订在另一场回放核对。本轮将框选、工具落笔、原生拖线、用户确认、Core 检查和提醒回跳放进同一次运行。

Computer Use 依次读取本机 Alma 和本轮构建的独立 Hrafn 窗口。锁屏状态为 `CGSSessionScreenIsLocked=Yes`，两次返回窗口 ID `0`、零控件，ScreenCaptureKit 无对应窗口。Alma 的会话切换、忙时插话、结果回跳，以及 Hrafn 可见桌面的物理鼠标操作待解锁复测。GPUI 客户区事件和 Metal 帧覆盖下列 Hrafn 路径。

## 运行回放

在工作树根目录安装项目依赖后运行。帧目录须为新目录。`HRAFN_NATIVE_WINDOW` 可指定本次独立构建的 `window` 示例绝对路径。需要一并保留 Hrafn Computer Use 结果时设置 `HRAFN_NATIVE_COMPUTER_USE=1`。

```sh
(cd desktop && cargo build --locked --features replay-gpu --example window -j 2)
HRAFN_NATIVE_CHART_WATCH_FRAMES="$PWD/.local/chart-watch-replay" \
  mise exec -- node --import tsx --test \
  --test-name-pattern='Native chart Watch compares' tests/scenarios/watch-market.test.ts
```

两个 HTTP Session 使用同一 BTC 永续 15 分钟图、同一选区、同一提问和确认语句。原线场景采纳原图上的 Agent 水平线。修订场景从发布线拖至 K 线实体下沿，提交引用同一笔 Agent 绘图的第 1 版。Desktop 经真实 Core HTTP 提交框选、修订及随后独立的确认消息。Agent 进程调用生产读图、绘图和登记工具，模型请求由本机脚本应答。用错价及跨会话来源尝试登记均被 Core 拒绝。

`price_cross` 的 `line` 引用锁定已提交消息和附件下标。确认可以在后续消息，Watch 卡片仍返回提交线所在的原图。`once:true` 在首次命中时完成该 Watch，并保留对应检查、提醒与绘图资格。

退出 Desktop 与 Agent 后，Core 对两条 Watch 采相同的分钟买一序列。前两价 49,782 → 49,761 沿用早期归档中的实价，时间重映射到隔离时钟。后续 49,780 → 49,762 和图表 OHLC 是可复跑的边界夹具。买一和蜡烛成交价分开取证，首次触线时 K 线尚未收盘。复跑中原线维持 0，修订线生成 1 个持久事件并完成，之后同段再次触及实体时没有第二条提醒。Agent 重开后由真实 Outbox 发布本地 `api_available` 回执。重启 Core 与 Desktop 后通过同一提醒 ID 回到对话及前后线位，再从提醒里的采样标注定位收盘后的触发 K 线。它的低点为 49,762，收盘为 49,775。

## 证据及真 Astra 输入

回放目录中的 `evidence.json` 保存两场 Session、消息和 Watch ID、原始绘图修订、实际模型请求、Core 采样、Outbox 回执及重启状态。`desktop-transitions.json` 与 `restart-transitions.json` 保存原生操作和相应读数。`desktop/1-03-submitted-line.png` 是修订提交前，`restart/06-restarted-reminder.png` 是重开后的提醒，`restart/07-original-and-revision.png` 是原位和修订比较，`restart/10-trigger-candle-closed.png` 是事后触发 K 线。

主会话可用修订组 `sources[1]` 重走三条输入，以原线组 `sources[0]` 作对照。`first.input_ref` 是框选提问，`revision.input_ref` 是保留原图引用的修订与澄清，`confirmation.input_ref` 是无附件的显式确认。每条的 `text` 是实际存储输入。`model_requests` 中按 `messages[0].content` 的 `inputs[]` 查 `active:true` 和对应 `input_ref`。独立 Astra 运行需用各自新 Session 生成的引用。

| 轮次 | 真模型接入时核对的输入与工具 |
| --- | --- |
| 框选提问 | 用户框选 BTC 15m 后提交「这个区间下破后收回，你怎么看这里？请标出你采用的支撑和依据。」看 `get_chart_context` 是否采用该附件的区间与 cutoff，再从工具回执取 K 线低点调用 `draw_chart`。 |
| 修订和澄清 | 拖动已发布线后提交「用我提交的这条支撑线先帮我看着。你怎么看影线和实体的差别？」核对 `context.verified_adjustments` 的原图 ID／修订、修改后价格及 `price_delta`。核对回复读出实际差异，并确认买一触碰与 K 线收盘的选择。 |
| 用户确认 | 在原会话发送「确认 Hyperliquid 主网 BTC 永续采样买一，从上方首次触及这条线就提醒一次。先不等 15 分钟收盘。」核对 `register_watch` 的 `line.event_ref` 指向上一条提交，且附件下标、价位、方向和 `once` 均正确。 |
| Core 触线 | 从 `delivery.input_ref` 找到原生通知的市场事件与模型请求。核对激活输入的 `chart_evidence[].submitted_line`、实际买一采样与源时间。提交线的原 K 线锚点和事件所在的 15 分钟 K 线是两处位置。 |

本回放只向本机回环发布，模型回应、实时链路与真实渠道送达由主会话独立验证。

## 用公开历史成交和买一复走

从 `4fdb07c` 建立的独立回放使用 Tardis 的 Hyperliquid BTC 永续 2025-11-01 UTC 公开 `trades` 和 `quotes` 归档。脚本校验两个压缩文件的 SHA-256，按成交的交易所时间聚合 OHLCV，按归档接收时间为每次模拟检查选取当时已收到的最新报价。买一的交易所时间、归档接收时间、检查时钟和 K 线收盘时间分别保留。相同交易所时间的成交按归档行顺序确定开收盘。

| UTC 时间 | 归档事实 |
| --- | --- |
| 19:15–19:30 | 开 110250，高 110323，低 110249，收 110295 |
| 19:30–19:45 | 开 110296，高 110310，低 110244，收 110309。打穿前一根低点后收回，原线取影线低点 110244，修订线取实体下沿 110296。 |
| 19:45:20.892 | 归档中的逐条报价已出现买一 110293，早于首个分钟检查。 |
| 19:46:10.270 | 交易所买一 110301，用作两组首次检查的共同基线。 |
| 19:47:10.501 | 交易所买一 110294，19:47:11 模拟检查只触发修订组。 |
| 19:45–20:00 | 触发所在 K 线收盘后可读，开 110310，高 110343，低 110293，收 110322。 |

两个会话使用同一段选区、同一确认语句和相同的 Watch 条件。修订组在原生窗口按鼠标拖动、按 ⌘Z 撤销，再拖至实体下沿。回放先关闭 Desktop 和 Agent，再推进隔离 Core 的 15 个分钟检查；触发前和触发当分钟逐笔比对两组的实际采样。两组读取同一条行情，修订组完成后停止检查。原线为 0 次，修订线为 1 次，区间内归档买一最低为 110293。Agent 重开后发布本地 `api_available` 回执。重启 Core 和 Desktop 后，同一提醒跳回已提交的线和理由，可看原线，也可独立跳到触发 K 线。

缺口对照单独运行，两次读取均停在 20:45。第二次只从源响应移除开于 20:00 的真实 K 线，HTTP 的近 16 根缺失数由 0 变为 1。20:15 和 20:30 两根仍可见。EMA 单线和均线组、SMA、BOLL、滚动 VWAP、成交量均线、RSI、MACD 和 ATR 的受影响读数在连续档有值，缺口后留空，原始成交量仍可显示。按 UTC 锚定的 VWAP 沿用缺口后重新累计的规则。界面分别说明历史长度不足和实际时间缺口，并标明预热计数针对初始图表窗口之前的行情。

先在本机用 Computer Use 检查 Alma，再检查当次构建的 Hrafn。锁屏时两者均返回窗口 ID `0`，ScreenCaptureKit 无对应窗口。回放通过 AppKit 窗口的 GPUI 客户区输入路径记录操作，通过 Metal 捕获帧。锁屏下 Alma 的会话切换、忙时插话和结果回跳仍待可见桌面验证。该回放使用生产 Core、Agent、工具、SQLite 和本地发布链，模型回复由回环 Messages 脚本提供。公网行情采样及行情自然到达时的调度和渠道回执需要独立验证。回放只推进 Core 的 Date 时钟，Desktop 操作及 Agent 发布仍用本机时钟，`finished_at` 与历史源时间因此可以不同。

在工作树根目录安装锁定依赖后运行。`history.json` 和帧目录均需是新路径。

```sh
archive="$PWD/.local/historical-chart-watch-source"
mkdir -p "$archive"
for kind in trades quotes; do
  curl --fail --location --silent --show-error \
    "https://datasets.tardis.dev/v1/hyperliquid/$kind/2025/11/01/BTC.csv.gz" \
    --output "$archive/$kind.csv.gz"
done
mise exec -- node tests/scenarios/chart-watch-history.mjs "$archive" "$archive/history.json"
mise exec -- node tests/scenarios/prepare-subprocess-cache.ts
(cd desktop && cargo build --locked --features replay-gpu --example window -j 2)
HRAFN_NATIVE_COMPUTER_USE=1 \
HRAFN_NATIVE_CHART_WATCH_HISTORY="$archive/history.json" \
HRAFN_NATIVE_CHART_WATCH_FRAMES="$PWD/.local/historical-chart-watch" \
  mise exec -- node --import tsx --test \
  --test-name-pattern='Native chart Watch compares archived' tests/scenarios/watch-market.test.ts
```

`evidence.json` 保存归档地址和哈希、选区及触发 OHLCV、真实报价、两组 Core 检查、提醒 ID、原对话理由、重启后的图面状态及缺口前后读数。`desktop-transitions.json` 记录鼠标、键盘和用户提交的附件。`desktop/1-02a-dragged.png`、`desktop/1-02b-undone.png`、`desktop/1-03-submitted-line.png` 对应初拖、撤销和重拖。`restart/06-restarted-reminder.png`、`restart/07-original-and-revision.png`、`restart/10-trigger-candle-closed.png` 显示重开的提醒、两条线和触发 K 线。`continuous/11-continuous-studies.png` 与 `gap/12-gap-studies.png` 使用同一截止时间。

## 分钟内实时买一首触

从 `50437ec` 建立的工作树使用同一份 2025-11-01 UTC 公开归档，选取按归档接收时间落在 19:56:00–19:56:59 的 108 条 BTC 永续报价。19:45:20.892 的买一 110293 是前一轮记录的早期触线。该分钟末的买一仍低于旧修订线 110296，因此分钟内短触后恢复的对照选用 19:56 的独立样本。

| 对照 | 结果 |
| --- | --- |
| 同一分钟首尾 | 19:56:00.238 收到 110340，19:56:59.832 收到 110341。交易所时间 19:56:00.556 和 19:56:59.653 的首尾价也分别为 110340 和 110341。两种时钟下的首尾均高于修订线 110337。 |
| 分钟内触线并恢复 | 买一 110338 → 110337 → 110338。触线交易所时间 19:56:26.004，归档接收时间 19:56:26.543。 |
| 旧 Core 检查 | 19:56:11 和 19:57:11 仅取当时已收到的最新买一，分别为 110340 和 110342，提醒 0 次。 |
| 实时 Core | 原线 110336 维持 0 次。经原 HTTP 协议提交并替换为 110337 后，第一次有效触线完成 Watch，写入 1 条触发回执及 1 个提醒事件。重启后，同一提醒由本地 Agent 和 HTTP Outbox 发布，关联用户提交线。 |
| 成交对照 | 同分钟 78 条归档成交的最低价为 110338。触发依据是 110337 的公开买一。 |
| 断流对照 | 断线、暂停后恢复或 Core 重启，首笔位于另一侧的报价只重建基线。重新出现同一条连续穿越后才触发。 |

历史回放把真实归档报价封装为 Hyperliquid `bbo` 报文送入隔离 WebSocket，再由生产 Core 消费。实时实验则由另一个隔离 Core 直连 `wss://api.hyperliquid.xyz/ws`，记录真实订阅确认、BTC 买一报文和 Watch 能力状态。交易所公开更新有自己的节奏，网络到达间隔随连接变化。涨跌发生在两次已收到更新之间时无法补证。逐条报价只在内存比较，分钟诊断和能力状态变化保留，SQLite 不写逐笔报价。

```sh
mise exec -- node tests/scenarios/prepare-subprocess-cache.ts
archive="$PWD/../night23-chart-gap/.local/market-source"
mkdir -p .local/evidence
HRAFN_WATCH_QUOTES="$archive/quotes.csv.gz" \
HRAFN_WATCH_TRADES="$archive/trades.csv.gz" \
HRAFN_WATCH_EVIDENCE="$PWD/.local/evidence" \
HRAFN_WATCH_LIVE=1 \
  mise exec -- node --import tsx --test --test-concurrency=1 \
  tests/scenarios/watch-price-intraminute.test.ts
```

`archive.json` 包含原始报价行、哈希、两种 Core 检查、图上引用及本地送达回执。`continuity.json` 保存断流状态和重建基线后的唯一事件。`public-live.json` 保存真实订阅与原始报文。未设置压缩归档环境变量时，测试可用提交内的原始报价摘录复跑。公网用例由 `HRAFN_WATCH_LIVE` 单独启用。
