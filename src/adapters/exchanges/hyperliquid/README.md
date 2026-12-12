# src/adapters/exchanges/hyperliquid

Hyperliquid 只读 adapter 通过 `l2Book` 读取 BTC 盘口，通过 `clearinghouseState` 和 `openOrders` 读取已授权账户观察。回环测试验证来源时间、精度和断流恢复。私有环境和交易执行留待后续验收。[只读配置与验证](../../../../docs/READ_ONLY_FACTS.md)
