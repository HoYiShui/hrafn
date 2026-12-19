# 只读行情与账户事实

## 在本机授权和撤销

1. 为每个要接入的账户选择一个固定的 UUID。按 Session 手册启动 core，按下表配置来源，管理命令使用 `CONFIG_AUTH_TOKEN`，读取授权用普通 `API_AUTH_TOKEN`。[启动独立服务](SESSION_BINDINGS.md#启动独立服务)

   | 来源 | core 配置 |
   | --- | --- |
   | Hyperliquid | `HRAFN_HL_READ_REF` 为选定的 UUID。`HYPERLIQUID_ACCOUNT_ADDRESS` 为账户地址。`HYPERLIQUID_NETWORK` 默认为 `TESTNET`，可设为 `MAINNET`。 |
   | Backpack | 用[管理 CLI](../src/cli/README.md#manage-business-credentials) 的 `credential exchange add` 注册 `backpack_read`。ID 是选定的 UUID。输入账号标识与交易所签发的只读密钥。当前 adapter 使用 `MAINNET`。 |
   | 公开 BTC 盘口 | `HRAFN_MARKET` 取 `hyperliquid`、`hyperliquid-testnet` 或 `backpack`。可独立于账户配置启用。 |

2. 将 `account_ref` 设为对应的 `HRAFN_HL_READ_REF` 或 Backpack 凭据 ID。在客户端环境中设置同一个 `API_AUTH_TOKEN` 和 `API_PORT`。查看授权状态，核对 `account_ref`、`exchange`、`network` 和 `can_grant`。

   ```sh
   mise exec -- pnpm --silent hrafn account-read "$account_ref"
   ```

3. 对空库中已配置的账户，预览给出 `revision: 0` 和 `account_facts: false`。确认授权。对已有账户，使用预览返回的版本作为 `--revision`。

   ```sh
   mise exec -- pnpm --silent hrafn account-read "$account_ref" grant --revision 0 --confirm
   ```

4. 在原 Session 提出 `account_bind`，再确认绑定展示。使用上述 `account_ref` 作为账户引用。把 `sid` 设为已绑定的 `session_ref`。刷新后读取账户与行情事实。[分别确认系统和绑定](SESSION_BINDINGS.md#分别确认系统和绑定)

   ```sh
   mise exec -- pnpm --silent hrafn facts "$sid" --refresh
   mise exec -- pnpm --silent hrafn facts "$sid"
   ```

5. 撤销时先重新查看当前版本。首次授权成功的版本为 `1`，可按下例撤销。撤权保留独占绑定和历史。要释放绑定，在原 Session 另行确认解绑。[显式解绑与查询历史](SESSION_BINDINGS.md#显式解绑与查询历史)

   ```sh
   mise exec -- pnpm --silent hrafn account-read "$account_ref" revoke --revision 1 --confirm
   ```

授权和绑定分别确认。core 在 SQLite 事务内核对当前授权版本，拒绝过时的确认。收到 `REVISION_CONFLICT` 或请求结果未知时，先用 `account-read` 查看实际状态。撤销和重新授权各自递增版本。core 在发起账户查询前和存储观察时重验授权与绑定。新版本只能使用本周期的观察记录。已有授权记录可继续查询。缺少授权版本的历史观察仅供保留，重新取得有效观察后才可返回当前值。

账户查询使用交易所来源时间。缺失、超前或过期时，返回 `unknown` 或 `stale`，相应金融值留空。Backpack 的有序盘口增量只补全尚未过期的快照。断档后，刷新需取得覆盖已见序号的快照。`facts --refresh` 可按需发起行情刷新。活跃的盘口观察也会由 core 采样，断流后撤下旧报价并尝试重连。缺样和过期时无法判断条件是否满足。通过回环 API 返回的账户事实属于请求的 Session，应保留在本机。

只看 Hyperliquid 主网 BTC 永续的已收盘 K 线时，给 core 配置 `HRAFN_MARKET=hyperliquid`，无需绑定交易账户。可以在 Session 中请求 15m、1h、4h、1d 数据。观察注册回执只确认请求已保存，实际采样和处理结果可用 [CLI 诊断](../src/cli/README.md#inspect-a-database) 核对。[测试网执行](HL_TESTNET.md)另查测试网的盘口、精度与账户状态。

## 重放 Backpack Mark

使用完整可见的 K 线和固定的毫秒截止时间计算 BTC、ETH 或 SOL 的 Mark。支持直接使用完整的一小时 K 线，或用连续 12 根五分钟 K 线合成小时。上一 UTC 日低点要求整日完整。样本中的未完成、缺失和冲突区间保留为事实缺口。

```sh
mise exec -- pnpm --silent hrafn mark-at 1769649900000 < tests/contracts/mark-replay.json
```

Session 入口使用 `POST /v1/sessions/<session_ref>/mark-replay?as_of_ms=<ms>` 导入合成样本，使用 `GET /v1/sessions/<session_ref>/mark-replay/<record_ref>?as_of_ms=<ms>` 检索同一 Session 的回放证据。原导入截止时间限定随后可查询的范围。证据随 core 进程退出释放。Session 实时事实继续将 Mark 与 SOL spot hedge 标为缺口，且 `monitoring` 为 `false`。连续观察、交易执行和获授权的私有环境交叉核对留待后续验收。

## 本机验收

```sh
mise exec -- pnpm install --offline --frozen-lockfile
mise exec -- pnpm test:facts
mise exec -- pnpm exec node --import tsx --test --test-reporter=spec --test-name-pattern=1000 tests/contracts/feed.test.ts
mise exec -- pnpm check
```

实进程测试启动隔离 SQLite、core 和回环 HTTP/WS 服务。案例覆盖空库授权、撤销、两次撤销后恢复、同周期读取、旧观察隔离、跨账户隔离、撤权解绑及重启。传输测试用节点内置 HTTP 和 `ws` 验证总期限、取消到达对端、重连和无隐式重试。价格、数量和交易所大整数以文本读取，金融运算使用 Decimal。

`f16d026` 只有交易所 adapter 目录说明，缺少可运行的事实入口和回放，按 08 的绝对条件验收。下表来自 macOS arm64 上的 Node.js 24.13.1 回环回放。每轮从断流开始计时，到首份可用的新盘口结束。每轮确认 1,000 条 WS 消息被处理，并核对 REST 请求、订阅和最终报价。Backpack 先收到无法覆盖断档的 REST，再收到覆盖断档的新快照。

| 来源 | 每轮恢复耗时（ms） | 中位数（ms） | 范围（ms） | 处理消息 | 旧值误标 current | 精度或序号错误 |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| Hyperliquid | 55.23、44.89、42.15、40.60、38.44 | 42.15 | 38.44–55.23 | 5,000 | 0 | 0 |
| Backpack | 27.05、23.05、20.82、20.25、21.87 | 21.87 | 20.25–27.05 | 5,000 | 0 | 0 |

两种回放使用各自的恢复场景。耗时包括回环传输、连接、解析和测试等待，不代表交易所时延。
