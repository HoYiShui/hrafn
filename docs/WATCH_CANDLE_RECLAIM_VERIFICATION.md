# BTC / ETH 同根收盘扫回观察复验

## 定义与操作

`candle_reclaim` 为一条 Watch 登记一个 BTC 或 ETH Hyperliquid 主网永续成交 K 线条件。支持 `15m`、`1h`、`4h` 和 `1d`。`price` 是正十进制字符串，比较时保留完整精度。设价位为 `P`。

| `direction` | 条件 |
| --- | --- |
| `up` 跌破收回 | `open >= P`、`low < P`、`close >= P` |
| `down` 冲高跌回 | `open <= P`、`high > P`、`close <= P` |

触及价位但没有严格越过的影线不算。开盘或收盘等于 `P` 可以满足对应条件，已经开在错误一侧的 K 线不算。每次判断只用同一根已收盘 K 线。OHLC 提供开盘、区间极值及收盘，极值发生时间、高低先后和过线次数均未知。

在确认过系统版本的 HTTP 会话里，可要求「每次 BTC 15 分钟 K 线跌破 49750 后同根收回，冷却 30 分钟，提醒我」。模型调用 `register_watch`，登记 `trigger: {kind: "candle_reclaim", instrument: "BTC", interval: "15m", direction: "up", price: "49750", cooldown_ms: 1800000}`。Telegram 使用原 Topic 确认卡。通过 `list_watches` 查看精确条件、修订号、状态和最近有效回执。`pause_watch` 和 `resume_watch` 用单条 Watch 引用及当前修订号。`inspect watch <watch_ref> --db <isolated.sqlite>` 可查看回执历史和实际投递。

Core 检查注册或恢复之后的 UTC 收盘边界。首根合格 K 线可在注册前开盘。缺失、错过或无效样本记为未知。错过的边界不补报，下一根有效 K 线独立判定。冷却从上次实际触发的收盘时间起算，持久化并跨暂停、恢复和重启保留，正好到期可再次触发。冷却内的匹配、未匹配和未知各自保留回执。只有实际命中唤起跟进。同一会话同一槽的多条命中可以合并投递。HTTP 跟进包含原消息引用、UTC 收盘、精确 OHLC、观察条件和回执引用。控制修订使旧混合跟进退出当前会话视图，持久化回执和 CLI 投递历史仍可审计。

## 公开真实行情

2026-12-27 11:00:00 UTC 的 15 分钟边界，项目的 Watch 行情适配器与独立的单根 `candleSnapshot` 原始响应逐字段一致。两币的 K 线均于 10:45:00 UTC 开盘。

| 标的 | 开 | 高 | 低 | 收 | 量 | 适配器读取时间 UTC |
| --- | --- | --- | --- | --- | --- | --- |
| BTC | `49770.0` | `49803.0` | `49700.0` | `49775.0` | `148.1127` | `11:21:54.269` |
| ETH | `1592.0` | `1592.9` | `1590.4` | `1591.9` | `463.6668` | `11:21:54.160` |

来源为 [Hyperliquid Info API](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint) 的公开主网永续成交 OHLCV。直接请求扣住收盘前最后一毫秒 `1798369199999`，Core 将收盘边界记为 `1798369200000`。此项只核验数据可读性和字段一致性，不选价造命中，不生成提醒。此前实网请求中出现了 TLS 连接重置，复验在同一固定边界串行核对原始响应后完成。

```sh
HRAFN_VERIFY_PUBLIC_RECLAIM=1 HRAFN_PUBLIC_RECLAIM_CUTOFF=2026-12-27T11:00:00Z \
  mise exec -- node --import tsx --test --test-reporter=spec \
  --test-name-pattern='public Hyperliquid BTC and ETH' tests/scenarios/watch-candle-reclaim.test.ts
```

## 确定性结果

隔离 Core、Agent、SQLite 和本地模型替身通过真实 `register_watch`、`list_watches`、控制命令、HTTP 跟进和 CLI 路径执行。注册重放仍只有 BTC、ETH 两条 Watch。在 `100.00000000000000000001` 两侧使用只差最后一位的数值，覆盖相等影线、开盘或收盘落在错误侧、形成中 K 线和历史邻根干扰、反向镜像与无效 OHLC。

| 合成 UTC 收盘 | BTC | ETH | 新增本地 HTTP 跟进 |
| --- | --- | --- | --- |
| 2026-05-01 00:00 | 仅触线 | 仅触线 | 0 |
| 00:15 | 收回 | 跌回 | 1 |
| 00:30 | 匹配但仍在冷却 | 未匹配 | 0 |
| 00:45 | 缺目标 K 线 | 已暂停 | 0 |
| 01:00 | 重启后记录错过 | 已暂停 | 0 |
| 01:15 | 正好到冷却截止，触发 | 恢复后命中 | 1 |

隔离数据库最终保留两条 `api_available` 投递。两次命中之后重启都未重复投递，订单尝试为零。ETH 的图表锚点取自同一根合成收盘样本的最高价 `101`，并关联该次检查回执。下表是一次通过的隔离运行所记录的 ID，重跑会生成新 ID。原有用户成功证据见 [路线图](ROADMAP.md#构建-10-的端到端验证)。

| 证据 | BTC | ETH |
| --- | --- | --- |
| Watch | `e13e08f9-3bb0-48f3-a79d-902f006715c0` | `dde46f96-0efe-4d53-b800-870729f6ffd5` |
| 00:15 触发回执 | `f87ff33f-5eb6-47c2-aa54-641ed2d3c399` | `3c1eab71-fed0-4611-9192-91782949ceae` |
| 01:15 触发回执 | `2ccaf42a-d657-4d39-a060-79c926882f63` | `b48c549a-0a67-4a5c-bab9-25819ac104bf` |

两条跟进输入分别为 `ec4ddf36-5d2c-409e-a719-343e66c4a6a4` 和 `fe5160d1-45b5-4b83-9a43-9332b8e90068`。

```sh
mise exec -- node --import tsx --test --test-reporter=spec tests/scenarios/watch-candle-reclaim.test.ts
mise exec -- node --import tsx --test tests/scenarios/watch-crossings.test.ts \
  tests/scenarios/watch-chart-retest.test.ts tests/scenarios/watch-late-close.test.ts
mise exec -- node --import tsx --test \
  --test-name-pattern='same-close Watch|Core retries a late 15m candle|HTTP Agent pauses and resumes' \
  tests/scenarios/watch-market.test.ts
mise exec -- node --import tsx --test --test-name-pattern='inspect watch' tests/cli/inspect.test.ts
mise exec -- pnpm typecheck
```

工作树验证使用 mise Node 24.13.1。真实 Astra 对话和原生桌面操作留给主会话复验。
