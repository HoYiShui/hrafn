# 在 Telegram 使用 Hyperliquid 主网子账户

主网发单默认关闭。先完成[服务和凭据配置](../src/bootstrap/README.md)，确认只有一个 Core 轮询这个 Bot。主网交易使用真实资金。停服务、关闭执行或授权过期都不会自动撤单或平仓。

## 接入账户

1. 按[账户接入命令](../src/cli/README.md#manage-exchange-connections)连接主钱包。预览和确认都用 `--network MAINNET`。同步子账户后，用 `hrafn account list` 核对子账户地址、角色和连接编号。
2. 用 `hrafn account-read "$account_ref"` 查询授权。需要开通时，运行 `hrafn account-read "$account_ref" grant --revision "$revision" --confirm`，再查询并记录生效后的版本号。
3. 在 Telegram 的独立话题发送 `/session 会话名`，再发送 `/bind 账户编号`，用实际 `account_ref` 替换账户编号。核对原卡并确认。通过 `/system` 提交交易逻辑、进出条件和仓位管理规则并确认。绑定和系统确认均不批准交易。
4. 在 Core 启动环境设置 `HRAFN_MARKET=hyperliquid`。把 `HRAFN_HL_MAINNET_READ` 设为包含以下字段的 JSON 对象。监控多个账户时用对象数组。

| 字段 | 取值 |
| --- | --- |
| `network` | 字符串 `MAINNET`，必须显式提供 |
| `account_ref` | 账户目录中的子账户 UUID |
| `account_address` | 小写子账户地址，包含 `0x` |
| `read_revision` | 生效的读取授权版本号，正整数 |

5. 需要原话题成交通知时设置 `HRAFN_HL_MAINNET_NOTIFY=true`。重启 Core，在原话题要求刷新可用 USDC、持仓、挂单和盘口。统一账户按交易所提供的可用额读取。缺少的保证金明细会标记为未知。

## 开通限时发单

Hrafn 在签名前检查目标子账户和限额。交易所授予 API Wallet 的权限可能覆盖同一主钱包的其他账户。结束试用后，如不再使用该代理，请在交易所撤销它。

1. 用[凭据命令](../src/cli/README.md#manage-business-credentials)登记已获该主钱包授权的 API Wallet。凭据 ID 为小写代理地址。用受保护的标准输入提供 `kind` 为 `hyperliquid_mainnet_signing` 的对象和 `signing_key`。不要把私钥写入授权 JSON、命令参数、聊天或 Agent 环境。
2. 为 `HRAFN_HL_MAINNET_GRANT` 创建独立 JSON 对象。复制上表四个字段并补齐下表。同一主钱包连接和代理管理多个子账户时，可传入每户一项的数组。为新授权生成新的 `grant_ref`。

| 字段 | 取值 |
| --- | --- |
| `connection_ref`、`grant_ref` | 账户目录中的连接 UUID、此次授权 UUID |
| `signer_address` | 与凭据 ID 一致的小写代理地址 |
| `starts_at_ms`、`expires_at_ms` | Unix 毫秒整数，结束时间晚于开始时间，间隔最多一小时 |
| `market` | 单个大写币种符号，例如 `BTC` |
| `max_order_usdc`、`max_total_usdc` | 单项和累计名义金额上限，正十进制字符串 |
| `max_actions` | 1 至 20 的整数，给撤单和退出预留次数与额度 |
| `allow_cancel`、`allow_protection` | 布尔值，分别允许撤单及保护单。保护单权限默认关闭 |

3. 只在 Core 上启用 `HRAFN_HL_MAINNET_EXECUTE=true`，关闭模拟和测试网发送。用原数据库重启。通过 Telegram 要求 Agent 创建指定品种、方向、数量和限价的提案。增仓支持 GTC 限价，只减仓还支持无保护单的 IOC 限价。保护单采用标记价格触发，数量与主单一致。
4. 逐项核对原卡上的主网标识、子账户、方向、数量、限价、授权和截止时间。只有原 Telegram 卡片的确认按钮可以批准对应主网订单。批准后 Core 复核账户、授权和市场再签名。查看成交回报并刷新挂单和持仓。要撤单，请让 Agent 按该会话挂单的 `order_ref` 创建撤单提案并单独确认。

## 停发和核对

先查看未决单和剩余仓位。停掉发送进程，移除主网执行开关和执行授权，保留 `HRAFN_HL_MAINNET_READ`。使用原库启动只读 Core，或在 Core 离线时运行 `mise exec -- pnpm start:reconciler`。独立核对进程只需要读取配置。提交结果未知时，按原订单标识核对，避免重复发单。

Core 为每个生效绑定独立订阅 `orderUpdates` 和 `userFills`。重连后唤醒未决订单核对，成交快照、增量和 REST 数据按成交身份去重。撤销账户读取权限或解除绑定后，旧订阅停止生效。恢复读取时核对新的授权版本。

撤单成功后，交易所的取消状态仍可能缺少最终累计成交量。此时 `reconcile_order` 会继续查询成交历史，不会重新发送订单。保护组依赖 REST 核对各腿归属。只减仓 IOC 也需要 REST 确认订单类型。

## 验证范围

已在主网通过 Telegram 和实际模型完成挂撤、开仓、只减仓平仓、两笔 WS 成交入账、原话题通知及最终空仓核对。保护组、分次减仓、断线补查、错户拒绝与多项批准由[执行测试](../tests/scenarios/hyperliquid-mainnet-execution.test.ts)和[对账测试](../tests/scenarios/hyperliquid-testnet-reconciliation-evidence.test.ts)覆盖。
