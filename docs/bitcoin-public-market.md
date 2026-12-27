# TradingSession 的 BTC 链上公开研究

## 复跑

在从 `d87c8fc` 建立的独立工作树根目录执行。测试使用临时数据库、独立 Core 和 Agent 进程、回环 HTTP 与脚本化模型。实网开关只启用本组 BTC 公开读取。无需钱包、交易密钥或消息渠道。

```sh
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm typecheck
mise exec -- node --import tsx --test tests/contracts/{model-prompt,conversation,public-market,public-research}.test.ts tests/scenarios/{public-market,public-research}.test.ts
HRAFN_TEST_BITCOIN_LIVE=1 mise exec -- node --import tsx --test --test-name-pattern='Bitcoin research' tests/scenarios/public-market.test.ts
```

最后一条命令应通过 `outage` 和 `live` 两项，输出三个 URL、各自的 UTC 观测时间和动态读数。实网不可用时 live 会失败。离线场景在 Core 的 HTTPS 层注入 503，逐条检查 `source_unavailable`、URL、尝试时间与工具名，拒绝附带读数。契约测试另覆盖畸形数据、真实零值和小数精度。

## 复核路径

在允许公开研究的会话里可问“BTC 现在拥堵吗？查最近区块时间、交易笔数和费用。按我给的费率上限判断，能证明昨天同一时间也如此吗？”

1. `tool_search` 查询 `BTC 链上` 可找到三种方法，`BTC 现在拥堵吗` 命中待确认池和费率。只接受可选 `known_at_ms`。有历史决策截止时传同一 UTC Unix 毫秒值。
2. `get_bitcoin_blocks` 读取 [最近区块](https://blockstream.info/api/blocks)。`header_time_ms` 来自矿工写入的秒级时间。`get_bitcoin_mempool` 读取 [待确认池](https://blockstream.info/api/mempool)，记录笔数、虚拟字节和待确认总费用 sat。`get_bitcoin_fees` 读取 [费率估计](https://blockstream.info/api/fee-estimates)，按 1、3、6 块确认目标保留原始十进制 sat/vB。
3. 每条成功回执都有自身的 `retrieved_at_ms`。接口没有提供快照生成时间，`source_after_cutoff` 为 null。`observed_after_cutoff` 为真表示事后读取。当前积压、费率或较早的区块头时间均无法证明过去某刻能看到什么。各节点的待确认池可能不同，按约一百万 vB 折算满块容量仅用于描述积压，无法承诺确认时间。
4. 测试核对下一轮模型输入、SQLite `tool_calls` 和授权 HTTP 会话历史 `evidence.bitcoin_sources`。历史只附带最终答复已回放且仍可访问的工具回执。未授权读取返回 401。在临时库模拟来源批次撤权后，结构化证据消失。已发送的正文保留。调用状态 `succeeded` 表示工具完成，仍需检查 `receipt.error`。下一轮上下文保留用户原判据，公开研究不产生交易授权。

## 一次实网样本

2026-12-27 UTC，脚本化模型按发现结果发起调用，并用回执构造测试答复。该测试覆盖工具协议、真实数据、答复保存与权限，未测外部模型自主选工具的表现。

| 观测时间 | 来源 | 读数 |
| --- | --- | --- |
| 21:08:39.995 | Blockstream mempool | 171,484 笔，44,947,861 vB，6,322,026 sat |
| 21:08:40.001 | Blockstream blocks | [981888](https://blockstream.info/api/block/00000000000000000001c8fce22c29b074dd24677b04a2a56c1fa9fd8138711e)，矿工时间 21:06:34，3,414 笔，3,994,097 WU |
| 21:08:40.004 | Blockstream fee-estimates | 1、3、6 块目标约 1.068、1.003、0.175 sat/vB |

该节点有约 45 个满块容量的积压。测试用户指定一块目标超过 5 sat/vB 才算贵，本次未超过。该阈值只属于测试输入。样本不能验证测试指定的 2026-02-06 01:00 UTC 网络状态。
