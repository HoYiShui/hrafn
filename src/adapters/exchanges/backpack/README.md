# src/adapters/exchanges/backpack

Backpack 只读 adapter 使用 REST 快照与 `depth.1000ms.BTC_USDC` 增量归并盘口。REST 快照接受严格升序或严格降序的买档，卖档须严格升序。账户查询限于签名的余额和持仓请求。回环测试覆盖传输、盘口恢复和缺失的来源时间。私有环境和交易执行留待后续验收。[只读配置与验证](../../../../docs/READ_ONLY_FACTS.md)
