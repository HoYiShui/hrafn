# Inbox 与 Run 恢复验收

## 04 接续同一会话

从仓库根目录运行本地重放。`pnpm test:recovery` 已通过通配符注册这两个测试文件。

```sh
mise exec -- node --import tsx --test tests/recovery/run-lifecycle.test.ts
mise exec -- node --import tsx --test tests/recovery/run-process.test.ts
mise exec -- pnpm check
```

`open_database` 返回的 `db` 用于 `db.execute` 和 `advance_run`。[数据库 Worker](../../src/store/db-operations.ts) 在独立的 `BEGIN IMMEDIATE` 事务中执行每个写操作。模型和工具调用在事务外执行。

[运行时](../../src/runtime/run_lifecycle.ts)的 `verify_run_claim(sql, claim)` 和 `has_approval_barrier(sql, claim, model_call_ref)` 是同步函数。`sql` 必须是当前写事务使用的 `node:sqlite` `DatabaseSync` 连接。调用方式见[合成工具提交](run-fixtures.ts)。

1. 在启动、周期扫描和收到唤醒时调用 `db.execute("scan_ready_scopes", undefined)`。扫描覆盖未分配的 pending 输入、到期 Job、queued 或过期 Run，以及仍指向终态 Run 的活跃 Job。扫描只返回候选，领取时重新检查并清理失效的 Job。
2. 对每个候选调用 `db.execute("claim_scope_work", { scope_ref, lease_owner, lease_ms })`。返回 `null` 时跳过。`RunClaim` 包含 `run_ref`、`scope`、`lease_owner`、`claim_generation`、`lease_expires_at_ms`。过期接管保留原 Run，代次加一。`session_driver` 合并唤醒，代次始终为零。需续期时在步骤之间调用 `db.execute("renew_run_claim", { claim, lease_ms })`，用返回值替换原 claim。迟到写入失败后停止使用旧身份。
3. 调用 [`advance_run(db, claim, stepper)`](../../src/agent/loop.ts)。`continue` 表示同一领取者继续原 Run，`unfinished` 表示需恢复原调用或处理错误，`succeeded` 表示 Run 和 Job 已一起结束。`finalize_run_if_idle` 在持锁后检查整批工具、结果 checkpoint 和 Inbox。先提交的输入留给本 Run，后提交的输入由新 Job 唤醒。已失败或取消 Run 的旧输入保留原归属，需要显式处理。

### 06 General 回放

从仓库根目录运行 `mise exec -- pnpm test:general`。重复验收用 `for i in 1 2 3 4 5; do mise exec -- pnpm test:general || break; done`。[测试](general.test.ts) 启动独立 core 和 agent 子进程，使用临时 SQLite 文件、本机 Messages 和 Telegram 替身。无需真实凭据。

- [General 步进器](../../src/bootstrap/agent.ts) 每次处理一条输入。[模型步骤](../../src/agent/loop.ts) 先保存 `run_input` 和请求，再发起网络调用。回复、整批 ToolCallRef 映射和 `model_result` 在同一事务保存。`tool_result` 只在整批完成后追加。超时、断连和重定向保留未完成输入，按原绑定恢复请求。
- 合成 Telegram 输入 `connected?` 触发一次模型请求。替身收到一条“账户和行情尚未接入。”。`result` 按原聊天、更新与用户查回同一 `event_ref` 和 `sent`。`/health` 和 `/hrafn_receipt` 各产生一条确定性回复，未授权输入没有回复。另一个用例检查后续请求只带同一用户、同一聊天的历史。
- 代理丢弃 [core](../../src/tool_runtime/general.ts) 首次提交后的工具回包。分别重启 core、agent，后者在停止后将租约设为过期。恢复沿用原 ToolCallRef，查回相同结果，拒绝伪造绑定和旧代次。第二个工具仍绑定原输入，追加整批结果后才接续新输入。两条输入共两条 Outbox 消息。
- 向结果写入注入失败，原调用意图保留，输入仍为 `pending`，Outbox 为空。解除故障后，两个完成调用只产生一条回复。静默完成保存理由，不发消息。

[04 离线步进器](run-fixtures.ts) 模拟 core 保存合成工具结果。06 的进程回放不验证真实模型时延、真实 Telegram 投递、交易所或断电耐久性。

#### 06 本机测量

前置版本 `de31224` 尚无 General 模型循环。本次在 macOS arm64、Node.js 24.13.1、SQLite 3.51.2 上记录新路径。`mise exec -- pnpm check` 通过 230 项，跳过 0 项。另跑五轮 General，每轮 16 项全过。每轮分别重启 core 和 agent 一次，10 次丢回包恢复均未重复提交回复。

两组每轮各发 20 条合成 HTTP 输入，按顺序等待回复。A 组每个模型回复含一次健康查询和一次完成调用，共 200 个独立 ToolCallRef。B 组每个首轮回复含两次同名查询，第二次模型请求带回对应结果，纯文本回复另记一次完成调用。B 组共 200 次查询和 100 次完成。两组各产生 100 条正确的 Outbox 消息，漏发和重复写入均为 0。

计时从 Inbox 的 `received_at` 到独立 SQLite 连接首次读到关联的已提交 Outbox 行，单位为毫秒。读取间隔设为 1 毫秒，结果包含调度和轮询等待。A 组范围 15 至 104，B 组范围 24 至 155。另一次分段采样每组 20 条，接收到首个模型记录的中位数分别为 54 和 55 毫秒，首个模型记录到 Outbox 行创建分别为 10 和 19 毫秒。[agent](../../src/bootstrap/agent.ts) 空闲扫描间隔为 50 毫秒。真实模型与外部投递耗时未测。

| 轮次 | 查询并完成，中位数 | 两次查询后回复，中位数 |
| --- | ---: | ---: |
| 1 | 69 | 78 |
| 2 | 67 | 76 |
| 3 | 68 | 79 |
| 4 | 66.5 | 82 |
| 5 | 67 | 73.5 |
| 全部 100 条 | 67.5 | 78 |

<details>
<summary>逐条耗时，按接收顺序排列，单位为毫秒</summary>

```text
1A  104 23 78 69 71 72 71 69 71 70 68 67 70 64 68 67 68 72 66 66
1B  124 33 81 78 88 79 79 75 31 78 84 78 75 79 82 29 26 75 79 29
2A  100 72 71 69 72 72 67 66 66 67 66 68 64 63 64 67 67 15 66 65
2B  147 36 77 85 83 92 82 85 84 78 71 73 74 71 72 75 75 73 73 79
3A  102 34 71 73 71 73 74 18 20 70 71 72 68 68 68 68 15 63 64 67
3B  125 38 81 81 81 96 92 85 35 86 31 72 79 77 79 80 77 76 79 78
4A  99 27 70 69 67 67 16 67 70 78 23 73 65 64 65 68 66 64 64 63
4B  109 90 79 84 89 91 80 86 77 76 132 82 80 75 72 83 82 75 79 82
5A  92 22 74 73 26 68 66 70 21 71 67 64 69 67 69 68 67 63 65 66
5B  155 36 83 83 76 78 77 75 30 29 32 24 80 72 73 73 25 75 74 25
```

</details>

### 04 工具别名回归

```sh
mise exec -- node --import tsx --test --test-name-pattern=alias tests/recovery/run-lifecycle.test.ts
```

[别名约束](../../src/store/schema.sql)允许同工具、同参数原文和同摘要的 `failed` 别名。改动原文或摘要都会拒绝。别名只保留技术身份，结果和错误归原调用所有。批次恢复、结果 checkpoint 和收尾都要求技术调用与原调用已终结。无别名的明确失败按自身结果处理。

在 `b0f9cbc` 上，旧 Run 失败且原调用仍为 `response_lost`。新 Run 的首个工具完成输入后，第二个工具的 `failed` 别名导致重开后误写 `tool_result`。有新输入时提前纳入 1 条，无新输入时误收尾。另一个用例验证已有 checkpoint 也不能掩盖未决原调用。

在 `24e7f04` 上，9 项回归独立运行五轮，45 项全过。每轮含建库和重开的测试耗时中位数为 2166.52 毫秒，范围为 2159.35 至 2179.46 毫秒。原调用未决时，新增结果 checkpoint 和提前纳入的输入均为 0。两者都终结后，checkpoint 保留别名的 ToolCallRef，按原调用的成功或失败推进。

### 04 本地实测

基线 `feb2fdd` 缺少 Run 接口，两种顺序用例均返回 `Unknown database operation`。在 `24e7f04` 上独立重放 [run-process.test.ts](run-process.test.ts)，环境为 macOS arm64、Node 24.13.1、SQLite 3.51.2、WAL 和 FULL。每轮使用新库和 100 个独立 Session。子进程逆序并发写入第二条输入，父进程正序并发收尾。固定顺序时等待先行批次提交，自由竞争时同时发起两批。相邻轮次反转三组的执行顺序。

清空计时从两批都收到回执开始，含两次完整扫描、领取、离线步进、工具结果落库、收尾及积压复查。整轮计时从首批发起开始，终点相同。初始化与重开核验均在计时外。表中耗时单位为毫秒，只作本地新路径基线。

| 提交顺序 | 原 Run 承接 | 新 Run 承接 | 五轮清空耗时 | 清空中位数与范围 | 整轮中位数与范围 |
| --- | ---: | ---: | --- | --- | --- |
| 输入先 | 500 | 0 | 224.80、230.07、214.90、211.20、225.02 | 224.80，211.20 至 230.07 | 258.94，245.41 至 268.71 |
| 收尾先 | 0 | 500 | 223.21、224.89、244.29、252.93、223.47 | 224.89，223.21 至 252.93 | 274.64，274.50 至 302.44 |
| 自由竞争 | 189 | 311 | 224.70、214.96、233.19、224.83、243.30 | 224.83，214.96 至 243.30 | 292.82，250.09 至 312.17 |

15 批均从 100 条 pending 降到 0。两次扫描后无待办输入为 0，同一 scope 多个非终态 Run 为 0。重开后逐条比对第二条输入的 Run 归属，3,000 条输入均有关联的成功工具结果。无遗留活跃 Job，完整性和外键检查全部通过。

另做 5 次 `SIGKILL`。第一个工具已提交且 pending 为 0，第二个工具尚未登记。每次进程重启后均从过期 Run 领取同一 `run_ref`，代次从 1 升到 2。旧领取和只篡改代次的领取均无法纳入、保存回复、提交结果、续期或收尾。前两条 checkpoint 保持原样，只追加一条结果 checkpoint，每次共一个模型请求和两个工具结果。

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
