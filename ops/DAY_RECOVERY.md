# Day 升级后有写入的恢复演练

Day `ad3ba39` 的切换前备份可以由 Day 恢复到独立目录。升级到 `343347f` 并收到新输入后，现有运维命令没有能保留原回执的 Day 回退路径。恢复服务时，用 `343347f` 打开从最新备份恢复的副本。

## 本机实测

在 macOS arm64、Node.js 24.13.1、SQLite 3.51.2 上，从 Git 提取 `ad3ba39` 和 `343347f` 的源码、schema 及恢复命令。两个版本都以独立 Core 进程运行，经 `127.0.0.1` HTTP 写入和读回。数据库、配置和备份全在本次演练的私有临时目录中。健康接口确认 Telegram 已禁用。只启动 Core，合成输入均保持 `pending`。

| 数据状态 | Day 恢复实测 | `343347f` 恢复实测 |
| --- | --- | --- |
| 切换前，1 条已确认输入 | 从切换前备份恢复到独立目录，原回执和正文 HTTP 读回成功。归档历史查询参数返回 `400` | 从同一备份升级到独立目录，原 General UUID 和回执保持一致 |
| 升级后仍只有一个 General，新增 1 条输入 | 对升级后备份执行旧版 `restore` 得到 `unsupported_database`，独立试启动副本的旧 Core 退出码为 `1`。对切换前备份核对两条确认 ID 得到 `confirmed_id_missing` | 从新备份恢复到独立目录，原会话内两条输入的回执和正文均读回 |
| 归档原 General 并换主，新主会话新增 1 条输入 | 旧版 `restore` 仍返回 `unsupported_database`，旧 Core 仍退出 `1` | 恢复后主会话和归档列表的 UUID 一致，主会话读回 1 条，归档会话读回 2 条。三条输入的原请求键、事件 ID、回执序号和正文均匹配。用换主前的备份和三条确认 ID 恢复，得到 `confirmed_id_missing` |

`343347f` 的迁移移除了 Day 的 `one_general_scope` 唯一索引，并增加主会话指针表和触发器。两版的 `user_version` 都为 1，实际兼容性由 schema catalog 和 Core 开库决定。Day 已在单 General 阶段拒绝新版目录结构。换主后还需保留两个 General 的会话归属及主会话指针。清空或合并 General 会改变原会话归属，从缺记录的旧备份重发会生成新的事件 ID。恢复副本还经 HTTP 成功接收并读回一条新的主会话输入，恢复前已确认的三条输入仍可读回。两份源库和三份备份的 SHA-256 在各自验证前后保持一致。失败的 `restore` 均未发布目标库。

## 有新增输入时恢复

1. 停止相关角色。保留切换前备份、升级后的源库及其目录。对升级后的源库另做 `backup` 并记录 SHA-256，继续沿用私有目录和文件权限要求。
2. 用切换前及切换后已确认的 HTTP 回执生成完整 ID 清单，用 `343347f` 的 `restore` 将最新备份恢复到独立目录。出现 `confirmed_id_missing` 时，保留所有副本，找到包含缺失确认 ID 的备份再验证。
3. 启动 `343347f` Core 指向恢复副本。按原请求键检查回执，用 `/v1/sessions?navigation=1` 检查主会话和归档列表，再通过 `/v1/personal/messages` 读取各会话，与恢复前记录核对 UUID、输入归属和正文。接管前还需核对未决外部操作。[运维与恢复](README.md#首次升级与回滚)

## 复验

在已安装仓库锁定依赖且本地 Git 持有两个历史提交的检出目录运行下列命令。演练用实际 HTTP 回执构造清单，并在结束后清理本次创建的临时目录。

```sh
MISE_OFFLINE=1 mise exec -- node --disable-warning=ExperimentalWarning --import tsx --test tests/recovery/day-recovery.drill.ts
```

演练和备份、部署、Personal 归档定向回归共通过 19 项，`pnpm typecheck` 通过。[进程级演练](../tests/recovery/day-recovery.drill.ts)
