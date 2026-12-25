# Hrafn Desktop 本地试用

## 在离线示例里画图

双击 **Hrafn.app**。也可以打开 **Hrafn.dmg**，直接从镜像启动。默认显示两条离线示例会话。K 线由程序生成，发送只写入本次窗口的聊天记录，不访问网络，也没有 Agent 回复。

1. 选 **Long Position** 或 **Short Position**。在图上按下确定入场点，拖到另一端后松开。横向距离决定时间范围，纵向距离决定止盈幅度。单击可使用默认范围。初始止损距离是止盈距离的一半。
2. 拖动三条线分别调整止盈、入场、止损。拖动入场线两端调整时间。拖动填色区移动整个标注。
3. 输入框自动附上新标注。点附件的 **×** 仅移除附件。点图形后选 **Add to Chat** 可再次附加。垃圾桶会移除图形和它的草稿附件。
4. 输入问题，按 Enter 发送，Shift+Enter 换行。每条消息最多附加 8 个标注。也可以只发标注。发送前的改动会同步到附件。
5. 在 **Chat** 点历史附件，查看发送时的只读快照。点 **返回当前图表** 恢复之前的视口。切换会话不会串用草稿、附件或图形。

离线示例只显示本次打开窗口后发送的消息。退出会清空示例的草稿、图形和对话。

## 读图与缩放

- 将光标移到 K 线上。上方显示该根的开、高、低、收和相对开盘的涨跌。底轴显示开盘时间（UTC），右轴默认吸附收盘价。彩色虚线代表本次加载的最后一根已收盘 K 线，不是实时成交价。
- 拖动空白处或在触控板上横向滚动平移。用滚轮或双指捏合，以光标所在时间为中心缩放。左右拖动底轴可单独缩放时间。
- 价格轴默认适配可见 K 线和标注。上下拖动右轴切换为手动范围，此时可以上下平移图表。双击右轴恢复自动范围。双击绘图区或点 **回到最新** 恢复初始视口，不重新请求行情。
- 点右上角齿轮，切换网格、最新价线、开高低收、收盘吸附、空心阳线和自动价格范围。**恢复默认** 只重置显示设置，不删除标注。设置随当前会话保留到退出。

样式和操作参考 TradingView [Lightweight Charts v5.4.0](https://github.com/tradingview/lightweight-charts/tree/v5.4.0) 的[默认选项](https://github.com/tradingview/lightweight-charts/tree/v5.4.0/src/api/options)、[蜡烛图示例](https://github.com/tradingview/lightweight-charts/blob/v5.4.0/website/examples/series-types/candlestick.js)和[时间轴教程](https://github.com/tradingview/lightweight-charts/blob/v5.4.0/website/tutorials/customization/time-scale.mdx)。采用同色实体和影线，初始间距约 10 个逻辑像素，右侧留白便于画图。渲染仍用原生 Ely/GPUI，不加载 JavaScript 或 WebView。

## 连接已授权的开发 Session

只在隔离开发环境使用。先启动这个分支的 Core 和 Agent，配置模型。给 Core 设置 `HRAFN_MARKET=hyperliquid` 才能取到公开行情。桌面不读取数据库、交易所凭据或项目的 `.env`。

在已注入开发 API 的 `API_AUTH_TOKEN` 的终端里直接运行包内二进制。`API_PORT` 默认是 `8000`。默认后台发现可读 Session。也可通过 `HRAFN_DESKTOP_SESSIONS` 指定已有 Session 的 UUID，多条用逗号分隔。

```sh
./Hrafn.app/Contents/MacOS/Hrafn
```

只连接 `127.0.0.1`。图表展示加载时取得的 Hyperliquid MAINNET BTC 永续 1 小时已收盘 K 线，最多 100 根。时间为 UTC，行情不会自动刷新。不可用时只显示错误，不会混入示例数据。

在线 Session 首次打开和切换时读取最近 50 条。点 **加载更早消息** 向前翻页。关窗后 Core 和 Agent 可继续工作，重开时用同一 Session 查看已收件问题和可读回复。

带标注的消息使用 `POST /v1/messages?scope=session:<uuid>` 的 `discussion` 字段。快照含市场、周期、数据截止时间、两端时间、方向和三价。时间是 UTC 毫秒，标注价格以整数美元字符串表示。点旧附件会按原截止时间请求历史 K 线。行情缺失时仍可核对保存的标注。点 **返回当前图表** 恢复原视口。

Core 禁止该输入创建、替换或确认订单提案。**没有附件的普通消息仍沿用原 Session 权限。** 已收件和处理中分别显示。桌面按原请求 ID 核对结果。

## 恢复在线草稿和未决发送

每个在线 Session 保存已提交的输入文字、草稿标注和原行情截止时间。输入法尚在组合的文字在提交候选词后保存。默认保存在 `~/Library/Application Support/Hrafn/Desktop`，按本机 API 端口和 Session UUID 隔离。验收时可用 `HRAFN_DESKTOP_STATE_DIR` 指定另一个私有目录。状态文件保存草稿、待核实请求和被拒绝的原请求。API 令牌留在进程内存里。

先保存原请求和 `Idempotency-Key`，再发送。连接中断或超时后，桌面会查原回执，重开也会继续查。状态仍显示 **收件待核实** 时，可点 **重试原发送**。桌面先查回执，查到就合并到历史，查不到才用原请求和原键提交。Core 明确拒绝的请求显示 **发送被拒绝**，原正文和标注仍可单独重试。更改草稿后可继续写下一条，迟到的旧回执会保留新草稿。

## 在 Apple Silicon 上构建与验收

在本目录运行。需要 Rustup 和 Xcode Command Line Tools。项目固定 Rust 版本，启用运行时 Metal 着色器。Ely 的内置图表没有公开可写视口，桌面用 Ely 的 `Candle`、`Linear`、`nice` 和 `measure` 共享一套 K 线与标注坐标。输入框和发送按钮使用 Ely 组件。

```sh
cargo test --locked
cargo build --locked
./scripts/package.sh target/debug/hrafn-desktop target/trial
```

`target/trial` 必须不存在。脚本创建本地 ad hoc 签名的 App 和包含 Applications 链接的 DMG，不会安装或公证。下列命令在独立的原生窗口复验离线流程。先取消 `HRAFN_DESKTOP_SESSIONS` 和 `API_AUTH_TOKEN`，截图目录也必须不存在。

```sh
cargo run --locked --example window -- target/shots \
  move,700,100 shot,default move,756,338 shot,hover \
  wheel,756,338,3 pinch,756,338,0.6 shot,zoom hscroll,756,338,160 shot,pan \
  down,1100,309 drag,1100,200 up,1100,200 shot,manual double,1100,245 \
  click,836,94 click,1128,92 shot,settings click,1010,137 shot,no-grid \
  click,1060,338 click,602,100 shot,reset \
  click,929,92 down,404,336 drag,580,198 up,580,198 \
  click,1040,92 down,758,272 drag,940,420 up,940,420 \
  click,382,675 mark,zhisun shot,composition commit,止损放在哪里？ shot,draft \
  key,enter shot,chat click,414,158 resize,912,624 shot,history
```

验收入口按 1184 × 784 窗口的逻辑像素派发事件。`mark` 和 `commit` 调用 AppKit 文本输入接口，不选择系统输入法或操作候选窗。它不编入交付的 App。仓库检查在工作树根目录执行 `mise exec -- pnpm check`。

Geist 字体按 [OFL](assets/OFL.txt) 使用。Reicon 的 Outline 图标按 [MIT](assets/REICON-LICENSE) 使用。
