# 运维与恢复

| 任务 | 操作与核对 |
| --- | --- |
| 启动和检查服务 | [部署与角色隔离](DEPLOYMENT.md) · [健康与故障恢复](CONTINUITY.md) |
| 首次练习备份和恢复 | [创建纯合成备份并测量积压清空时间](DRILL.md) |
| 接管原服务 | [先核对未决订单，再恢复 Watch 和批准入口](TAKEOVER.md) · [在目标机执行一次合成接管](TAKEOVER.md#在目标-linux-用户态-systemd-上运行) |
| 只交付指定会话的脱敏摘要 | [授权 Trace 导出](TRACE_EXPORT.md) |
| 查看各项已测范围 | [后端验收清单](../docs/BACKEND_ACCEPTANCE.md) |

## 用公开 K 线复查历史相似走势

从 Desktop 发起的[图表选区研究](../docs/MARKET_STUDIES.md)可直接[导出并离线复算](STUDY_EVIDENCE.md)。下方命令用于独立验证固定六根参考走势。

[研究命令](market-study.ts) 独立读取 Hyperliquid 主网 BTC 或 ETH 永续四小时 K 线。传入已收盘的 UTC 四小时边界和一个新文件名。命令保留 365 天的原始数据和结果，不读取交易账户或运行库。缺页、缺 K 线、重复或超出截止的时间段会中止计算。

```sh
mise exec -- node --import tsx ops/market-study.ts fetch BTC 2026-12-26T16:00:00Z btc-study.json
mise exec -- node --import tsx ops/market-study.ts replay btc-study.json
mise exec -- node --import tsx ops/market-study.ts fetch ETH 2026-12-26T16:00:00Z eth-study.json
mise exec -- node --import tsx ops/market-study.ts brief btc-study.json eth-study.json
mise exec -- node --import tsx --test ops/market-study.test.ts
```

把最后六个收盘到收盘的四小时收益率与同品种历史连续六段比较，按均方根差从小到大选取 20 段。每段连同后续七天不和其他样本或参考走势共享收益区间。报告给出入选时间、结束价、距离和后续 24 小时及 7 天简单收益分布。分位数按 `(n−1)×p` 线性插值。最近邻也可能相差很大，统计未计资金费、手续费和滑点。使用 `replay` 从已保存的 K 线重新计算，避免后来行情或修订影响复查。`baseline` 覆盖同期全部合格窗口，彼此重叠且包含匹配样本。`joint` 按第一天和第七天相对起点的跌、平、涨统计次数。`brief` 接受一份或两份同截止、不同品种的数据文件，从原始 K 线重算后只输出可粘贴到个人助手的文本，不自动发送。

## 本机离线备份、恢复和统计导出

`ops/sqlite-recovery.ts` 通过 `node:sqlite` 的在线备份 API 生成已提交数据的独立 SQLite 副本。备份、恢复副本、确认 ID 清单和暂存库含敏感数据，只允许本机授权用户访问。使用支持 POSIX 权限和硬链接的受信任本机文件系统。用当前用户独占的 `0700` 目录和仅所有者可访问的普通文件，确认 ACL 同样限制访问。命令以 `0600` 发布输出。恢复目录必须与备份目录分开。

1. 由独立观察端记录原入口持久接收后返回的 `inbox_events.id`。将这些唯一 ID 保存为 UTF-8 JSON 字符串数组。可以用 `[]` 表示观察端没有已确认的输入。
2. 在仓库根目录运行以下命令。将 `source_db` 和 `confirmed_ids` 设为本机私有文件。将 `backup_db`、`restored_db` 和 `summary_json` 设为已创建的私有目录中的新文件路径。

```sh
MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning ops/sqlite-recovery.ts backup --db "$source_db" --output "$backup_db"
MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning ops/sqlite-recovery.ts restore --backup "$backup_db" --confirmed-ids "$confirmed_ids" --output "$restored_db"
MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning ops/sqlite-recovery.ts export --db "$restored_db" --output "$summary_json"
```

`backup` 从只读连接取得 SQLite 快照，包括活跃 WAL 中的已提交数据。SQLite 读取源库时可能创建 WAL sidecar。三条命令接受当前结构和两种精确匹配的版本 1 旧库。第一种尚未加入行情工具，第二种已有行情工具但尚未分离 Watch 采样表。命令在私有暂存副本上运行 `integrity_check` 和 `foreign_key_check`。`restore` 和 `export` 要求输入是独立副本。`restore` 在查到清单中的每一个原始 ID 后发布副本。缺失任一 ID 时返回 `confirmed_id_missing`。`export` 只写固定键和全库整数计数。统计导出也限授权用途，计数可能透露活动量。

目的文件及其 SQLite sidecar 路径必须空闲。并发命令指向同一个路径时，只有一个能发布文件。成功和错误回执使用 JSON。退出码 `2` 表示参数错误，`1` 表示文件或校验错误。进程被强制终止时，输出目录中的 `.hrafn-recovery-*` 可能保留敏感暂存文件。

恢复副本保留未决状态。接入运行时之前，按运行协议核对账户和订单。入口授权、健康置顶、服务失联和模型故障下的接续属于运行时验证。[部署手册](DEPLOYMENT.md)提供 systemd 示例。目标机仍待部署验证。

## 首次升级与回滚

1. 停止旧版各角色。在新版首次开库前，用新版 `backup` 保存旧库。记录独立备份的 SHA-256。可用 `export` 核对备份中的计数。源库和备份都保留旧结构。
2. 保留旧数据目录和独立备份。用新版 `restore` 将备份恢复到另一个私有目录，逐条核对确认 ID。`restore` 只升级新副本。让新版各角色指向该副本。
3. 回滚前先停止新版各角色，备份新版数据，核对切换后新增的确认输入和未决外部操作。用旧版程序打开校验过的独立副本，逐条读回全部确认输入及其原回执，并核对会话归属。验证通过后才可切回。遇到旧版无法读取的库结构或会话内容，或候选副本缺少已确认输入，保留源库和全部备份，用新版从包含新增数据的备份恢复到独立目录。[Day 升级后有写入的实测](DAY_RECOVERY.md)

## 重跑合成恢复验证

```sh
MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning --import tsx --test tests/recovery/backup.test.ts
MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning --import tsx tests/recovery/backup.test.ts --five-rounds
```

合成演练每轮有 1,025 条已确认输入，其中一条仅在已提交 WAL 中，另有一条尚未提交。独立恢复命令逐条核对清单。测试两次重开副本，每次逐条查对原始 ID 和正文，再通过本机持久接收操作重投全部输入，核对原回执一致。未知 OrderAttempt、待决 ProposalItem、待核对 Job、未来 Watch 和未知 Outbox 逐行保持原状。五轮均通过，每轮独立核对与重投各 2,050 次。另有五项失败和并发边界用例通过。

本机为 macOS arm64，Node.js 24.13.1，SQLite 3.51.2。每轮备份为 1,740,800 至 1,744,896 字节。备份、恢复和导出耗时包含各自的命令进程。重开核对耗时包含两次本地重开、完整性和外键检查、逐笔核对及重投。计时开始前的一分钟负载为 17.03，主机有 10 个逻辑 CPU。数值只记录这次本机演练。

| 轮次 | 备份 ms | 恢复 ms | 导出 ms | 两次重开核对 ms |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 136.87 | 333.60 | 237.12 | 100.86 |
| 2 | 105.74 | 114.61 | 160.49 | 215.13 |
| 3 | 116.50 | 114.22 | 131.85 | 107.23 |
| 4 | 182.41 | 235.84 | 163.84 | 132.29 |
| 5 | 213.21 | 187.73 | 151.47 | 121.01 |
| 中位数 | 136.87 | 187.73 | 160.49 | 121.01 |
| 范围 | 105.74–213.21 | 114.22–333.60 | 131.85–237.12 | 100.86–215.13 |

本项证据覆盖 AC-16 的本机存储恢复及 AC-19 的本机文件权限与统计输出。多端权限、健康与重连、降级接续和积压清空另有上表所列本机演练。目标 Linux 主机、真实客户端和断电耐久性仍待验证。
