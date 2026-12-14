# 本机脱敏 Trace 导出

`ops/trace-export.ts` 从独立 SQLite 备份导出单个 TradingSession 的业务记录摘要。用摘要检查时序、关联和状态。恢复和接管使用受保护的完整备份，操作见[本机备份与恢复](README.md)。

## 授权和运行

1. 由获准读取完整备份的本机操作员确认导出目的和 TradingSession。使用 `sqlite-recovery.ts backup` 生成独立备份。保持文件静止，并用 `shasum -a 256 "$backup_db"` 计算快照指纹。详见[备份手册](README.md)。
2. 在当前用户独占的 `0700` 目录中，以 `0600` 保存 UTF-8 JSON 授权清单。填入小写 SHA-256，并在 `session_ids` 中填写唯一获准的 Session ID。`purpose` 固定为 `trace_export`。授权依据是本机文件所有者和操作员明确填写的清单。桌面、Telegram 和 API 身份的核验由各自入口负责。

   ```json
   {
     "format_version": 1,
     "purpose": "trace_export",
     "backup_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
     "session_ids": ["synthetic-session"]
   }
   ```

3. 为 `trace_json` 和可选的 `receipt_json` 各选一个新文件名。使用支持 POSIX 权限和硬链接的受信任本机文件系统，确保直接父目录由当前用户所有且权限为 `0700`。确认目录的祖先和 ACL 同样限制访问。备份与清单须为当前用户所有、仅所有者可访问、只有一个硬链接的普通文件。

   ```sh
   MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning --import tsx ops/trace-export.ts \
     --backup "$backup_db" --authorization "$authorization_json" --session "$session_id" --output "$trace_json" \
     --receipt "$receipt_json"
   ```

去掉 `--receipt` 即使用原有四参数入口。它仍支持清单列明多个 Session，每次调用选其中一个。请求回执时清单必须只列出本次选中的 Session。两个入口的 Trace 格式版本均为 `1`。

命令在打开 SQLite 前核验清单、范围和 SHA-256。指纹匹配后，命令把独立备份复制到输出目录下的私有暂存目录，再核验即将打开的副本。带 WAL 或 SQLite sidecar 的备份会被拒绝。全库结构、完整性及外键检查在暂存副本上执行，业务查询限定为选中的 Session。命令接受当前结构和[备份手册](README.md)列出的两种已知旧结构，按原结构读取并拒绝未知结构。

## 解读审计回执

回执记录固定的请求范围类型 `session`、目的 `trace_export` 和授权结果。`granted` 表示清单及源快照指纹已匹配。`denied` 表示清单、范围或指纹被拒绝。`unverified` 表示文件等本机故障阻止授权核验完成。回执仅记录枚举、计数和已发布 Trace 的摘要，省略原始快照指纹、清单内容、身份和路径。

| `status` | 含义 |
| --- | --- |
| `denied` | 在打开 SQLite 前拒绝。`coverage` 和 `artifact` 为 `null`。 |
| `not_delivered` | 本次未发布 Trace，例如备份结构未知、授权 Session 在备份中缺失或目标已占用。`coverage` 和 `artifact` 为 `null`。 |
| `partial` | 已发布 Trace。`missing` 标明哪类行情 Watch 采样状态未能投影。 |
| `complete` | 已发布 Trace，`missing` 为空。完成范围限于下述脱敏投影。 |

`missing` 中的 `unsupported_snapshot` 表示已知旧结构缺少 `market_watch_state` 表。当前结构中，`legacy_state_not_projected` 计入仅在旧版注册字段中保留了采样状态的 Watch，`no_persisted_state` 计入两处均无采样状态的 Watch。

`coverage.records_by_type` 计数以实际发布记录为准。`artifact` 包含 Trace 的格式版本、记录数、字节数和 SHA-256。用 `shasum -a 256 "$trace_json"` 与 `artifact.sha256` 核对。本次失败时 `error` 记录固定原因。授权清单选中的 Session 在库中不存在时，回执为 `not_delivered`，原因是 `session_unavailable`，命令仍沿用 `unauthorized` 错误码。发布完整或部分 Trace 且回执成功时，退出码为 `0`。参数错误退出 `2`，授权、处理或发布错误退出 `1`。标准输出和标准错误仅输出固定状态和错误码。

## 摘要覆盖

- `records` 按 `at` 的 UTC 毫秒时间排列。Inbox、Run 事件、步骤和提案成员保留各自的 `ordinal`。可以沿匿名引用检查输入、Run、输入边界、模型和工具步骤，也可以沿展示、决定和成员检查提案项、执行尝试、订单、成交及投递状态。存储为未知的结果仍为未知。
- 证据保留记录、观测和可知时点、核实状态及同范围修订和依赖引用。缺失或未知的证据时点省略。每次导出重新生成匿名 `ref` 和 `links`。账户、操作者和系统仅保留匿名引用。
- Watch 保留状态、能力状态、到期时间、修订和触发代次。当前结构的行情 Watch 持久状态通过匿名 Watch 引用关联，包含最近检查时隙、已记录的最近触发来源时点，以及基准是否存储。行情采样凭据的同 Session Watch 引用也可用于关联。旧版注册字段中的采样基准和时点保持原样留在备份中。已存基准仅表明库中有值，行情新鲜度或完整采样历史须另行验证。
- 仅投影选中 Session 所有的记录、该 Session 批准的系统版本，以及归属该 Session 的 Order 和 Fill。General、其他 Session、未归属记录及指向它们的引用均省略。输出只含白名单字段和枚举、匿名引用及结构化数值。正文、模型输入输出、自由文本、实际身份、账户明细、凭据、原始请求与回执、财务数值和配置均排除。重放和恢复能力须通过完整备份演练另行验证。

## 发布、故障与留存

命令在授权检查前独占预留回执目标，在暂存快照前独占预留 Trace 目标。两处预留持续到回执发布结束。回执目标已预留时，另一个请求以 `destination_reserved` 退出。仅共享 Trace 目标的请求可以把失败记录写入自己的回执。已有目标返回 `destination_exists`，保留原文件。

Trace 和回执各自通过硬链接以 `0600` 原子发布，文件发布前会同步内容。等价的 Trace 和回执路径，以及以任意大小写拼写的 `-wal`、`-shm` 或 `-journal` 结尾的目标，都返回 `unsafe_path`。对应的现存 SQLite sidecar 也会阻止发布。两个文件之间存在进程中断窗口。收到 `receipt_publication_failed` 或发现进程中断时，检查两个目标。若有回执，核对 Trace 摘要。重试使用新路径。目录项的断电耐久性仍待目标环境验证。

正常结束会释放预留并清理暂存文件。强制停止或清理失败时，目标父目录可能残留 `.hrafn-trace-reservations`，其中与目标同名的空目录会继续阻止导出。确认使用这些目标的进程均已退出后，再移除相应的预留目录。`.hrafn-trace-*` 暂存目录中的 `snapshot.sqlite` 是完整备份副本，`.hrafn-trace-receipt-*` 中只暂存回执。按批准的期限保管并清理暂存文件、已发布文件和授权清单。摘要的时间、状态和计数仍可能透露业务活动。

本机离线合成验证覆盖 AC-19 和 Q-12 中的授权拒绝、投影、缺项和发布行为。目标 Linux 文件系统、在线身份鉴别、真实业务数据与断电恢复仍待对应环境验证。重跑入口见 [Trace 导出用例](../tests/recovery/trace-export.test.ts)。
