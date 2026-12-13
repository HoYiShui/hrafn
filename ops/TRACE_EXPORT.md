# 本机脱敏 Trace 导出

`trace-export.ts` 从已有的独立 SQLite 备份导出单个 TradingSession 的 Trace 摘要，供本机授权评审。SQLite 恢复使用受保护的完整备份，操作见 [本机备份与恢复](README.md)。Trace 摘要不具备恢复或重放交易的能力。

导出支持当前结构和[备份手册](README.md)列出的两种旧版结构。授权摘要必须对应原备份的确切字节。导出在私有副本上读取旧结构，不升级数据库。未知结构会被拒绝。

## 授权和运行

1. 由有权读取备份的本机操作员确认本次导出的 Session。使用 `shasum -a 256 "$backup_db"` 计算已有备份的 SHA-256。使用 [`sqlite-recovery.ts backup`](README.md) 生成的独立备份，确保执行时原文件保持静止。
2. 操作员在其独占的 `0700` 目录中保存 `0600` 的 UTF-8 JSON 授权清单。填入小写 SHA-256 和明确授权的 Session ID。清单只适用于该份备份的 Trace 导出。授权以本机文件所有者和受保护清单为信任边界，操作员负责核准范围并控制本机文件访问。每次调用仍须从清单中显式选择一个 Session。

   ```json
   {
     "format_version": 1,
     "purpose": "trace_export",
     "backup_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
     "session_ids": ["synthetic-session"]
   }
   ```

3. 从仓库根目录运行以下命令。将 `trace_json` 指向已存在的私有目录中的新文件。备份、清单和输出使用支持 POSIX 权限和硬链接的受信任本机文件系统。确认 ACL 同样限制访问。

   ```sh
   MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning --import tsx ops/trace-export.ts \
     --backup "$backup_db" --authorization "$authorization_json" --session "$session_id" --output "$trace_json"
   ```

清单缺失、不可访问、格式错误、指纹不匹配、Session 未授权或不存在时返回 `unauthorized`。命令在打开 SQLite 前核验清单范围和暂存文件指纹。原备份只读，带 WAL 或 SQLite sidecar 的库会被拒绝。命令在私有暂存副本上校验 schema、完整性及外键，然后以只读查询导出。正常结束会清理暂存文件。若进程被强制终止，输出目录内可能留下含完整备份内容的 `.hrafn-trace-*` 目录，按原备份的访问要求处理。

成功以 `0600` 原子发布 JSON。已有文件、符号链接或对应的 SQLite sidecar 会阻止发布。标准输出和错误输出只有固定完成状态和错误码。参数错误退出 `2`，授权、文件或校验失败退出 `1`。所有读写均在本机，命令没有传输入口。

## 摘要范围

- `records` 按 `at` 的 UTC 毫秒时间排列。同一时刻的 Inbox、Run 事件、步骤和成员保留各自的 `ordinal`。`details` 保留结构化时点和状态，包括确认动作及受理结果、提交核对结果和投递状态。未知结果仍为未知。
- `ref` 和 `links` 使用每次导出独立生成的匿名引用。可沿 Inbox、Run、输入边界、模型及工具步骤查到记录的关联，也可沿展示、决定与成员查到原提案项和相应执行状态。证据保留记录、观测和可知时点、核实状态及同范围修订、依赖引用。缺失或未知的证据时点省略。
- 仅包括选中 Session 所有的记录、该 Session 批准的系统版本，以及归属该 Session 的 Order 和 Fill。跨 Session、General 和未归属记录不进入输出，指向它们的引用也省略。账户、操作者和系统仅以引用表示。正文、自由文本、URL、原始身份、原请求与回执、财务数值和配置均不写入摘要。时间与行为模式仍可能敏感，摘要继续按授权范围保管。

本地合成测试覆盖 AC-19 的离线拒绝路径和 Q-12 的脱敏时序与关联。测试入口见 [Trace 导出用例](../tests/recovery/trace-export.test.ts)。目标 Linux 文件系统、桌面／Telegram／API 鉴权、真实反馈及完整 Trace 回放仍需在对应环境验证。
