# mark-at

从标准输入读取 Backpack Mark 合成或已脱敏 K 线，按毫秒截止时间重放 BTC、ETH 和 SOL 的可见事实。命令离线运行。

## 调用

```sh
pnpm --silent hrafn mark-at 1769649900000 < tests/contracts/mark-replay.json
```

截止时间须为 13 位正整数。输入上限为 2 MiB，格式须符合 Mark 回放协议。用十进制字符串提供价格。回放解析器也接受等值的 JSON 数字字面量，输出保留十进制字符串。已结束且在截止时间可见的小时 K 线可直接读取，也可用连续 12 根五分钟 K 线合成小时。上一 UTC 日低点要求完整日数据。缺失或冲突的区间返回 `unknown`。

## 验证

- 运行 `verify`。真实 CLI 在两个截止时间分别读取旧、新的已完成 K 线，断言收盘价保持字符串、缺失区间为 `unknown`、重复执行结果相同。秒级时间、`Last` 价格类型和无效价格文本均退出 2，返回 `INVALID_ARGUMENTS`。
- 同一回放验证连续五分钟 K 线合成、日低点和冲突区间。Session 的 HTTP 回放证据有独立范围和截止时间，随 core 退出释放。
- Mark 回放证明输入样本在给定时间内的计算结果。实时 Mark 仍为事实缺口。[回放协议](../../../../docs/READ_ONLY_FACTS.md#重放-backpack-mark)
