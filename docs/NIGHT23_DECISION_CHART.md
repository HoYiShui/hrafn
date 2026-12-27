# 从成交回到原图

基线 `4fdb07c` 已有 Personal 跨会话复盘、按可知时间截断的决策时间线、逐项订单对照和独立的 K 线回放。「当时图表」此前从时间线行的标的与时间重建一小时行情，无法恢复原讨论的周期、标注和视口。Build 21 的 U10／U11 记录验证了计划、模拟数量换算与公开行情口径，其中两序都止于排队，成交数为零。[产品方向](PRODUCT_DIRECTION.md) · [使用场景](UsageScenario.md#story-two) · [Build 21](NIGHT21_TRADING_DECISION.md)

## 操作路径

在原 TradingSession 的附图讨论选择「引用」，接着用普通消息提出订单。引用带有原图事件编号。Core 只在同一会话当前可读的更早附图讨论中解析该编号。订单沿用原来的提案、批准和执行链路。没有明确引用的旧单仍可打开原有时间线和「当时图表」。

Personal 里的轮次复盘链接，在该轮次首笔可见成交能连到原图时直接进入原图盲判。其他成交可在时间线使用「盲判原图」。页面显示原话、标注、原周期、批准计划、可查的系统版本及批准时点。市场截面使用原图记录的时点，读取已经收盘的 K 线。点「揭晓后续」后追加同一公开市场的后续已收盘 K 线，并显示所选成交的回执。订单业务截面按其可知时点读回，行情与成交各自标注来源。

## 2026-12-27 原生复验

先用 Computer Use 检查本机 Alma，再按 PID 检查本次构建的 Hrafn。macOS 处于锁屏，两次均返回窗口 ID `0`、零控件及 `No SCWindow with id 0`。窗口验收通过 GPUI 客户区事件点击 Personal 回复里的复盘链接、揭晓和返回，并用 Metal 保存各阶段帧。可见桌面的实体鼠标仍待验证。

| 阶段 | 同次运行的证据 |
| --- | --- |
| 跨会话、跨进程 | 隔离 Core 在 PID `21831` 写入原讨论和模拟执行，正常停机。PID `21971` 复读同一 SQLite 后，所选轮次、批准截面和原标注一致。Personal 回复链接回到 `d60ad64b-bcc1-457a-9624-c1600c895387`。 |
| 盲判 | 读取批准截面 `20:20:13.641 UTC`。显示原话 `46b5f904-7197-4d37-ab3b-b9694534794e`、系统 v1 `ddececb4-b4d0-4c02-8c1b-2ef3288c9847` 和原横线 `50,137`。BTC 15 分钟图有 100 根已收盘 K 线，最晚收于 `19:00 UTC`，无形成中 K 线和成交。视口保留原宽度，右侧空白超出时点时沿用图表回放的截止约束。 |
| 明确揭晓 | 新读取从 `19:00 UTC` 开始，追加 5 根已收盘 K 线至 `20:15 UTC`。原横线保留，出现同一批准 `2afd3a78-9915-41a8-bb22-78eeb9fc63d5` 的模拟卖出 `0.02 BTC @ 100.00`，成交 `0e89f128-77d7-42b3-8289-ffff886c1710`。模拟成交价由本地模拟器产生，与公开 K 线价格分开。 |
| 授权与副作用 | 先读取带轮次的截面以定位已获授权的成交，初次响应未渲染为时间线。盲判页随后重读批准截面，之后写入的解释与成交均未进入该截面。窗口零写入，模拟器记录一次提交、一次成交，非 HTTP 外发零。 |

本地证据位于 `.local/night23-evidence/replay`，包括 `review-evidence.json` 和 4 张 Metal 帧。`02-blind.png` 的 SHA-256 为 `cfae1a5f443417ceb3073d81ac83f5f1e8d27740c661a39bcfc0b7412e233aec`，`03-revealed.png` 为 `76e9c582b30053a412a7deeee16a36359a4a220102ecc15290f82fb5f3cf37d7`。

严格 TypeScript 检查、5 项 Core 定向场景、3 项 Rust 复盘测试及原有 Metal 决策时间线回放均通过。原有回放保留 13 次读取、零写入、图表读取和迟到响应保护断言。工作树中保留 `targeted.log`、`rust-review.log`、`legacy-metal.log` 和 `native-replay.tap`。全仓检查由主会话统一执行。

## 复跑

从独立工作树根目录执行。测试使用新 SQLite、独立 Core、独立 reconciler、回环模型替身和模拟交易所。加上帧目录后，Desktop 使用与该 Core 相连的真实 GPUI 窗口，并启用 Hyperliquid 主网永续的公开行情读取。回环代理转发真实 Core 的 GET 响应并记录读截面。

```sh
mise exec -- node tests/scenarios/prepare-subprocess-cache.ts
(cd desktop && mise exec -- cargo build --locked --offline -j 2 --example window --features replay-gpu,progress-replay)
HRAFN_DECISION_CHART_FRAMES="$PWD/.local/night23-evidence/replay" \
  NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test \
  --test-name-pattern='decision chart restores' tests/scenarios/episodes.test.ts
```

覆盖的原图证据为用户随消息封存的标注与时间视口。旧消息只有附图而无视口时，图围绕标注定位。只用公开历史接口重建已收盘 K 线，无法验证当时的未收盘形态、行情服务事后修订前的原始像素，或未封存的助手标注。验证中的成交属于模拟交易所。UsageScenario 的 Backpack Mark 与 Binance 现货另有来源，本轮图表使用 Hyperliquid 永续成交 K 线。
