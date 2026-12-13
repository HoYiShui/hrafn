# Hyperliquid 公开行情

`HRAFN_MARKET=hyperliquid` 启用 Telegram General 和 Session 的公开行情工具。core 向 `https://api.hyperliquid.xyz/info` 发出匿名请求。账户查询仍由 `HYPERLIQUID_NETWORK` 和账户读授权决定。行情工具的合约范围为 Hyperliquid 主网原生 BTC、ETH、SOL 永续。

## `get_candles`

传入 `instrument`、`interval`，以及可选的 `limit` 和 `as_of_ms`。周期为 `15m`、`1h`、`4h`、`1d`，默认请求 20 根，最多 100 根。时间使用 UTC 毫秒。`as_of_ms` 省略时使用 core 开始查询的时间。K 线为交易所成交价 OHLC，成交量使用标的资产单位。结果按开盘时间升序排列，收盘边界为右开区间的末端。

截止时点之前已收盘的桶才可进入结果。`forming_excluded` 表示截止时点处于某根 K 线形成期间。`missing_count` 表示请求窗口内缺失的桶。最新预期桶缺失时，已有数据标为 `stale`。`source_time_ms` 是最后一根已收盘 K 线的收盘边界。历史查询读取交易所目前返回的 K 线，`observed_at_ms` 记录本次读取时间。该接口未提供历史版本或当时的发布时间。

## `get_market_snapshot`

传入 `instrument`。快照包含标记价、预言机价、资金费率、未平仓量，以及可得的最优买卖档。资金费率是交易所原始小数比例，未平仓量和盘口数量使用标的资产单位。标记、预言机、资金费率和未平仓量来自 `metaAndAssetCtxs`。该响应没有源时间，标记为 `source_time_unknown`。盘口来自 `l2Book`，按交易所时间判断时效，超过 30 秒标为 `stale`。两个组件分别记录观测时间，支持独立缺失。当前快照查询没有历史截止参数。

金融量以十进制字符串返回。禁用、未来截止或上游不可用时，结果包含结构化状态。两个工具的结果均通过 ToolRuntime 返回模型。

## SQLite 兼容性

运行时打开已知的旧 v1 库时，会在事务中更新 General 工具权限触发器。CLI `inspect` 可以读取旧库快照。`ops/sqlite-recovery.ts restore` 核对旧备份的完整 SQLite 目录，在暂存副本中升级触发器，验证已确认的输入 ID 后再发布恢复文件。源备份保持原样。
