# 交易 Agent 公开市场研究实测

在 .local/ac-build 运行以下命令。联网测试使用本地模型夹具驱动真实 Session Agent 和 Core，先调用 tool_search，再按返回的方法名读取公开网络。它验证调用链路与回执，未评估模型自主选工具的能力。普通测试默认跳过联网场景。

```sh
HRAFN_TEST_PUBLIC_MARKET=1 mise exec -- node --import tsx --test tests/contracts/public-{research,market}.test.ts tests/scenarios/{tool-search,public-research,public-market}.test.ts
mise exec -- pnpm exec tsc --noEmit --strict --skipLibCheck --exactOptionalPropertyTypes --noUncheckedIndexedAccess --target ES2024 --module NodeNext --types node src/bootstrap/session-runtime.ts src/runtime/session-progress.ts tests/scenarios/public-market.test.ts tests/contracts/public-{research,market}.test.ts
```

## Binance 现货与 Bybit 永续

在 `feat/night17-spot` 工作树中重跑双来源和离线 Session 测试。

```sh
HRAFN_TEST_PUBLIC_MARKET=1 mise exec -- node --import tsx --test tests/scenarios/public-market.test.ts
mise exec -- node --import tsx --test tests/contracts/public-market.test.ts tests/contracts/conversation.test.ts
mise exec -- node --import tsx --test --test-name-pattern='spot depth call' tests/recovery/session-access.test.ts
```

2026-12-27 的 Session 联网测试以本地模型夹具驱动。Agent 通过 `tool_search` 找到两种方法，Core 分别读取 BTCUSDT 盘口并持久化模型收到的回执。两份回执均为五档买盘和五档卖盘，价格为 USDT，数量为 BTC，买价降序，卖价升序。以下两笔读取都晚于输入指定的 `2026-02-06T01:00:00Z`（北京时间 09:00）。

| 来源 | 买一价格 × 数量 | 卖一价格 × 数量 | 价差（USDT） | 快照生成 UTC | 抓取 UTC |
| --- | --- | --- | --- | --- | --- |
| Binance 现货 | `49972.11000000 × 3.58041000` | `49972.12000000 × 4.00607000` | `0.01` | 未知，更新编号 `106132278509` | `15:35:36.613` |
| Bybit USDT 永续 | `49950.00 × 1.886` | `49950.10 × 2.808` | `0.1` | `15:35:39.921`，撮合引擎 `15:35:39.918` | `15:35:38.190` |

- Binance 只读官方 Market Data Only API。先匹配现货代码，再请求深度。盘口回执保留原始十进制字符串，按买一和卖一计算报价币价差。任一侧无档位时价差未知。快照生成时刻和来源相对截止均为 `null`，抓取相对截止为 `true`。[Binance 深度端点](https://data-api.binance.vision/api/v3/depth?symbol=BTCUSDT&limit=5)
- Bybit 保留交易所时间与本地抓取时间。本次两者都晚于截止，且来源时钟领先本地抓取时钟。回执中的档位是两次独立观察，可用于描述当前挂单。U10 所述历史收盘、大单是否成交、价位是否一直被守住仍需当时的独立来源。[Bybit 深度端点](https://api.bybit.com/v5/market/orderbook?category=linear&symbol=BTCUSDT&limit=5)
- 离线 Session 场景验证 Binance HTTP 503 返回 `source_unavailable`，成功和失败回执都落库。下一轮读回的 Session Memory 源自用户原话，保留场所、现货口径、截止及未核实状态。Core 拒绝在归因输入的工具目录外注册现货调用。
- 原联网场景的截止断言在续做时复跑通过，扩展场景也核对了原 Bybit 跨币比较、盘口、未上市代码和 Blockstream 路径。公开行情实测证明了这些读取成功。Astra 的自主选择、答复与记忆归因留待主会话对照。

## 原永续与链上实测

原有 12 项通过，定向类型检查通过。以下 JSON Lines 来自同一轮模型收到的四条回执。重跑时数值、顺序和时间随市场变化。

## 读取口径与失败分析

- Bybit V5 linear 的 USDT 永续合约在一次 tickers 响应内按 price24hPcnt 降序比较，缺值排末尾。fundingRate 是该周期的费率小数，未结算，不能当成年化或已付费用。周期取 fundingIntervalHour。openInterest 和 openInterestValue 分别沿用来源报告的标的数量和 USDT 价值，不替换为 singleOpenInterest，也不跨币直接比较原币数量。数值字符串原样保留。
- 盘口单独读取，每侧最多五档，依次为 USDT 价格和标的数量。ts 为生成时间，cts 为撮合引擎时间。盘口与 ticker 分时采集。交易所时钟可能领先本机，保留两者，任一对应的截止标记为真都应当作事后信息。known_at_ms 不触发历史回放。
- Blockstream 返回比特币主网最近区块。区块头时间不能证明该时点观察到了区块，因此来源快照截止标记为 null。初选 mempool.space 请求失败，单独请求 /api/blocks 在 6 秒时超时，无法据此判定服务整体不可用。采用实测可用的 Blockstream，不推算清算量。
- 未上市测试代码只在本地匹配。比较保留其他币种并列出缺口，盘口在查询合约列表后返回 symbol_unavailable。单字段缺失为 null。网络异常、超时、格式错误分别返回 source_unavailable、timeout、invalid_response，不生成零值。定向测试另覆盖超浮点精度排序、错币盘口、空盘口、取消和诊断脱敏。

```jsonl
{"url":"https://api.bybit.com/v5/market/tickers?category=linear","retrieved_at_ms":1798355019385,"known_at_ms":1577836800000,"observed_after_cutoff":true,"source_after_cutoff":true,"untrusted":true,"research_tool":"compare_perpetuals","source":"bybit_linear","server_time_ms":1798355020684,"ranked_by_24h_change_desc":[{"symbol":"ETHUSDT","funding_rate":"-0.00000497","funding_interval_hours":"8","next_funding_at_ms":1798358400000,"open_interest_base":"750381.95","open_interest_value_usdt":"1188800108.11","price_change_24h_fraction":"0.01707"},{"symbol":"BTCUSDT","funding_rate":"0.00004077","funding_interval_hours":"8","next_funding_at_ms":1798358400000,"open_interest_base":"71729.16","open_interest_value_usdt":"3542934180.30","price_change_24h_fraction":"0.008761"},{"symbol":"SOLUSDT","funding_rate":"-0.00006517","funding_interval_hours":"8","next_funding_at_ms":1798358400000,"open_interest_base":"5112751.2","open_interest_value_usdt":"307588224.94","price_change_24h_fraction":"0.006523"}],"missing_symbols":["UNLISTEDTESTUSDT"]}
{"url":"https://api.bybit.com/v5/market/orderbook?category=linear&symbol=BTCUSDT&limit=5","retrieved_at_ms":1798355024403,"known_at_ms":1577836800000,"observed_after_cutoff":true,"source_after_cutoff":true,"untrusted":true,"research_tool":"get_order_book","source":"bybit_linear","symbol":"BTCUSDT","generated_at_ms":1798355026321,"matching_engine_at_ms":1798355026318,"bids":[["49390.20","0.400"],["49390.10","0.002"],["49390.00","0.052"],["49389.90","0.265"],["49389.20","0.001"]],"asks":[["49390.30","3.494"],["49390.40","0.004"],["49390.50","0.054"],["49390.70","0.001"],["49390.80","0.001"]]}
{"url":"https://blockstream.info/api/blocks","retrieved_at_ms":1798355028603,"known_at_ms":1577836800000,"observed_after_cutoff":true,"source_after_cutoff":null,"untrusted":true,"research_tool":"get_bitcoin_blocks","source":"blockstream_bitcoin_mainnet","blocks":[{"hash":"000000000000000000014ea3886fe928d3c9c69edee70c6004d5fc5ca7452b19","height":981803,"header_time_ms":1798354985000,"transaction_count":6900,"size_bytes":1618089,"weight_units":3993063},{"hash":"000000000000000000006b774861c1062bc142dda6f87fac8aab99754bdb54fd","height":981802,"header_time_ms":1798354779000,"transaction_count":5019,"size_bytes":1502492,"weight_units":3997406},{"hash":"000000000000000000010163da2d67d1f4219e73d264688505935f1f80d1d43f","height":981801,"header_time_ms":1798353873000,"transaction_count":5418,"size_bytes":1578484,"weight_units":3992776},{"hash":"000000000000000000013124f5766e7b432ad6c605f69c405fd94f5cd4d21294","height":981800,"header_time_ms":1798353408000,"transaction_count":3547,"size_bytes":1673388,"weight_units":3993918},{"hash":"000000000000000000009fa6923ce2799bac5d7e90548cb5c721014bd1501390","height":981799,"header_time_ms":1798351318000,"transaction_count":1614,"size_bytes":993427,"weight_units":2404303},{"hash":"0000000000000000000098f81ddb944bbb7fddf9f71105ec3de074ed7ce0759e","height":981798,"header_time_ms":1798350385000,"transaction_count":7278,"size_bytes":1629234,"weight_units":3996279},{"hash":"00000000000000000001fedb5793bd05cda55c1e2f0e6323c084bf9c9d757335","height":981797,"header_time_ms":1798350244000,"transaction_count":10718,"size_bytes":1181967,"weight_units":3993885},{"hash":"000000000000000000020e501a2fc7f9ecc0ff14812253d561bcaeab6d74d341","height":981796,"header_time_ms":1798350152000,"transaction_count":6727,"size_bytes":1601799,"weight_units":3994086},{"hash":"000000000000000000005f8e92c2c302d1d866ae33f1ded787d38493260f9538","height":981795,"header_time_ms":1798349715000,"transaction_count":3975,"size_bytes":1751964,"weight_units":3997797},{"hash":"00000000000000000001a6196666af4494e3d819822a15234c174bfdeabb7934","height":981794,"header_time_ms":1798348571000,"transaction_count":633,"size_bytes":529297,"weight_units":1154902}]}
{"research_tool":"get_order_book","url":"https://api.bybit.com/v5/market/tickers?category=linear","attempted_at_ms":1798355028647,"error":"symbol_unavailable"}
```
