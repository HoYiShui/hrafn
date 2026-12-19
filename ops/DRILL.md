# 生成并恢复纯合成演练备份

`ops/drill.ts` 从空库生成固定工作量的 General 对话备份。每轮有 9 条合成输入，其中 1 条已完成，8 条等待恢复后的 agent 处理。请求键、消息及回复固定，每轮的持久 ID 和时间由运行时生成。

1. 在仓库根目录创建私有工作目录，再运行演练。`--output` 指向一个尚不存在的子目录。在加载 `tsx` 前设置 `TMPDIR` 和 `TSX_DISABLE_CACHE`。

   ```sh
   drill_root=$(mktemp -d)
   chmod 700 "$drill_root"
   node_path=$(MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 mise which node)
   env -i TMPDIR="$drill_root" TSX_DISABLE_CACHE=1 \
     "$node_path" --disable-warning=ExperimentalWarning --import tsx ops/drill.ts \
     --output "$drill_root/bundle"
   ```

2. 保留 `bundle/backup.sqlite` 和 `bundle/confirmed-ids.json`。清单由 HTTP 客户端在备份前记录已确认的 Inbox ID。生成命令把备份恢复到独立的临时目录，查回首条回执并等待积压清空，再逐条查回和重投。成功输出包含备份大小、启动至首条回执可查询以及启动至积压清空的时间。

3. 如需再次恢复同一份演练备份，将 `expected_sha256` 设为原生成回执中的 `backup_sha256`。下列命令先核对备份指纹，再将副本恢复到独立的私有目录。SQLite 恢复在发布副本前再核对清单、完整性和外键。详见 [本机离线备份与恢复](README.md#本机离线备份恢复和统计导出)。

   ```sh
   printf '%s  %s\n' "$expected_sha256" "$drill_root/bundle/backup.sqlite" | shasum -a 256 -c - &&
   mkdir -m 700 "$drill_root/restored" &&
   env -i TMPDIR="$drill_root" TSX_DISABLE_CACHE=1 \
     "$node_path" --disable-warning=ExperimentalWarning --import tsx ops/sqlite-recovery.ts \
     restore --backup "$drill_root/bundle/backup.sqlite" \
     --confirmed-ids "$drill_root/bundle/confirmed-ids.json" --output "$drill_root/restored/drill.sqlite"
   ```

演练使用正式 core、agent 和 reconciler 启动入口。模型回复固定，所有 HTTP 限于回环地址，reconciler 没有待核对任务。Telegram 和交易发送均未配置。源库与恢复角色使用不同的临时通道令牌，共用演练私有目录里通过管理接口写入的合成 Provider，备份只含合成消息和相应运行记录。bootstrap 和各角色使用演练创建的私有临时目录，并禁用 `tsx` 磁盘缓存。运行结束后会清理该目录和临时库。强制终止时，父目录可能留有 `.hrafn-drill-*` 临时目录。

命令仅接受输出目录。生产备份脱敏、保留原交易含义、恢复原权限、订单或 Watch 接续、真实多端鉴权、目标 Linux 和断电都超出演练范围。完整备份和授权 Trace 摘要各自遵守原有流程。详见 [授权 Trace 导出](TRACE_EXPORT.md)。

## 重跑本地验证

```sh
(
  TMPDIR=$(mktemp -d) || exit
  trap 'rmdir "$TMPDIR"' EXIT
  export TMPDIR TSX_DISABLE_CACHE=1 MISE_OFFLINE=1 MISE_AUTO_INSTALL=0
  for round in 1 2 3 4 5; do
    mise exec -- node --disable-warning=ExperimentalWarning --import tsx \
      --test tests/recovery/drill.test.ts || exit
  done
  mise exec -- pnpm typecheck
)
```

五轮各通过 2 项测试。每份备份均为 671,744 字节。共查回并重投 45 条已确认输入，重投新增 Inbox 和 Outbox 数均为 0。五份截断备份和五份 ID 不匹配的清单均被拒绝。

macOS arm64，Node.js 24.13.1，SQLite 3.51.2。计时从启动恢复角色前开始，到首次通过 HTTP 查回原回执，或到 SQLite 中排队及运行中的 Job 归零。五轮计时包括进程启动和本机回环调用。

| 轮次 | 启动至可查回执 ms | 启动至积压清空 ms |
| ---: | ---: | ---: |
| 1 | 722 | 1,180 |
| 2 | 1,708 | 6,342 |
| 3 | 762 | 1,202 |
| 4 | 853 | 1,253 |
| 5 | 977 | 1,351 |
| 中位数 | 853 | 1,253 |
| 范围 | 722 至 1,708 | 1,180 至 6,342 |
