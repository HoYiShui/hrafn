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
