# 跨周期 Watch 桌面复验

从 `6162bcc` 建立 `night24-cross-view` 独立工作树。本机 Alma 先经 Computer Use 检查，随后按 PID 检查当次构建的 Hrafn。macOS 报告 `CGSSessionScreenIsLocked=Yes`，两次探测的窗口 ID 都为 `0`，ScreenCaptureKit 均返回 `No SCWindow with id 0`。锁屏期间用 GPUI 客户区的鼠标按下和释放事件点击已绘制按钮，用 Metal `render_to_image` 捕获 2368 × 1568 原生帧。解锁后的实体点击未复验。[Computer Use 记录](computer-use.txt)

## 主网公开行情

生产 Core 读取 Hyperliquid 主网 BTC 永续成交 K 线，按受控时钟在隔离 HTTP 会话中触发观察。独立的公开 `candleSnapshot` 请求核对两个周期的完整 OHLC。`2026-12-27 16:00 UTC` 有两根收盘且条件未满足，`17:00 UTC` 两根条件同时命中并发布一条提醒。Desktop 点卡片后向 Core 各请求一次 `BTC` 历史窗口，`as_of_ms` 均为 `1798390800000`。[场景输出](public.log) · [取数记录](candle-reads.json)

| 周期 | UTC 开盘 | UTC 收盘 | 开 | 高 | 低 | 收 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 1h | 16:00 | 17:00 | 49919.0 | 50026.0 | 49827.0 | 49882.0 |
| 15m | 16:45 | 17:00 | 49919.0 | 49943.0 | 49857.0 | 49882.0 |

## 原生操作

| 操作 | 结果 |
| --- | --- |
| 从跟进面板打开原文 | 定位同一条登记输入，右侧仍是单图。[原文帧](03-original.png) |
| 从已触发的对话卡点一次「同刻双图」 | 两张只读图独立显示 OHLC，定位同一个 UTC 收盘。测试解码 Metal PNG 并在两个绘图区分别断言虚线标记像素。[双图帧](04-cross-interval-close.png) |
| 去掉确切的 15m 收盘，保留更早的 15m 行情，再复验 HTTP 503 | 两种结果都保留单图和原文入口，卡片提供重试。画面相同，两个读取结果分别保存在取数记录。[降级帧](05-missing-leg.png) |
| 复验「返回图表」和「返回原文」 | 恢复原单图，原文定位至同一登记输入。[返回原文帧](07-return-original.png) |
| 双图打开时切到独立会话，再切回来 | 两边都未保留临时双图，原会话恢复单图。[另一会话帧](08-other-session.png) |

[原生控件与状态](transitions.json)保留回放过程。Desktop 业务 POST、订单、提交尝试和非 HTTP Outbox 都为零。用进程私有数据库、临时桌面状态目录和回环模型替身运行。受控收盘场景、19 项 Rust Watch 单测、定向严格 TypeScript 检查均通过。整仓检查由主会话执行。

```sh
(cd desktop && CARGO_TARGET_DIR="$PWD/target" mise exec -- cargo build --locked --offline -j2 \
  --features replay-gpu,progress-replay --example window)
HRAFN_VERIFY_PUBLIC_WATCH=1 HRAFN_CROSS_INTERVAL_FRAMES="$PWD/desktop/target/watch-cross-replay" \
  mise exec -- node --import tsx --test \
  --test-name-pattern='Cross-interval close Watch through HTTP and Core .*public candles' tests/scenarios/watch-market.test.ts
```

`HRAFN_CROSS_INTERVAL_FRAMES` 须指向新目录。该场景每次从公开行情选择近期收盘，时间与价格会随执行时刻变化。
