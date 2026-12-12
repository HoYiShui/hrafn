# Inbox 恢复验收

## 检查合成输入

从仓库根目录运行以下命令。`demo:inbox` 在系统临时目录下新建 `hrafn-inbox-demo-*`，并在 stdout 打印库的完整路径。目录权限为 `0700`，库文件权限为 `0600`。脚本仅接受无参数调用，并删除失败时创建的目录。

```sh
demo_db=$(mise exec -- pnpm --silent demo:inbox)
printf '%s\n' "$demo_db"
mise exec -- pnpm --silent hrafn inspect --db "$demo_db" --scope general
```

预期看到 2 条 pending Inbox，`seq` 为 1 和 2，1 个 queued `session_driver`，以及 0 个 Run 和 Outbox。两条事件文本相同，第一条重投复用原回执。检查完成后，删除这次演示的文件和目录。

```sh
rm -- "$demo_db"
rmdir -- "$(dirname "$demo_db")"
```

## 重放故障

```sh
mise exec -- pnpm test:recovery
mise exec -- pnpm check
```

在 macOS arm64、Node 24.13.1 和 SQLite 3.51.2 上，每个切断点各实跑 5 次 `SIGKILL`。Worker 在提交前和提交后回包前分别暂停，父进程确认子进程被强杀后才重开数据库。提交前每次读到 0 对 Inbox 与 Job，提交后每次读到 1 对。重开后并发重投共用 `seq=1` 回执，同文新事件获得 `seq=2`，每次保留一个活跃 Job。两种切断点均通过数据库完整性和外键检查。

主干 `817752bfd44fd19e327966da853f05002021c7e9` 尚无这两个入口。新路径在两条 Worker 连接上运行 5 轮，每轮并发提交 20 对请求。下表的耗时单位为毫秒，计时覆盖调用到 ACK，在库打开且 scope 建好之后开始。每轮重开后均查回全部 20 个回执。

| 轮次 | ACK | Inbox | 活跃 Job | 单次 ACK 中位数 | 单次 ACK 范围 | 整轮耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 40 | 20 | 1 | 11.30 | 3.62 至 15.03 | 15.85 |
| 2 | 40 | 20 | 1 | 11.47 | 3.41 至 15.74 | 16.16 |
| 3 | 40 | 20 | 1 | 10.96 | 3.29 至 14.59 | 14.92 |
| 4 | 40 | 20 | 1 | 11.48 | 3.75 至 15.95 | 16.26 |
| 5 | 40 | 20 | 1 | 9.71 | 3.20 至 13.25 | 13.64 |

200 次 ACK 的中位数为 10.28 ms，范围为 3.20 至 15.95 ms。整轮中位数为 15.85 ms，范围为 13.64 至 16.26 ms。两次独立演示的真实 `hrafn inspect` 均返回预期计数，数据库的 SHA-256 保持一致，原目录未出现 WAL 或 SHM 文件。

解析回归使用同一段合成 JSON 验证 Node 取重复键的末值、SQLite `json_extract` 取首值。接收回归覆盖嵌套和转义重复键、畸形原文及大数字重投。以上记录覆盖本地进程故障。外部渠道和断电耐久性留待后续验收。
