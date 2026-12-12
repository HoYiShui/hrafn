# Inbox 与 Run 恢复验收

## 04 接续同一会话

从仓库根目录运行本地重放。`pnpm test:recovery` 已通过通配符注册这两个测试文件。

```sh
mise exec -- node --import tsx --test tests/recovery/run-lifecycle.test.ts
mise exec -- node --import tsx --test tests/recovery/run-process.test.ts
mise exec -- pnpm check
```

[领取与收尾](../../src/runtime/run_lifecycle.ts)和[模型步骤](../../src/agent/loop.ts)通过[数据库 Worker](../../src/store/db-operations.ts)执行。下面的操作都接受 `open_database` 返回的 `db`。每次写操作占用一笔 `BEGIN IMMEDIATE`，模型和工具调用在事务外执行。

1. 在启动、周期扫描和收到唤醒时调用 `db.execute("scan_ready_scopes", undefined)`。扫描覆盖未分配的 pending 输入、到期 Job、queued 或过期 Run，以及仍指向终态 Run 的活跃 Job。扫描只返回候选，领取时重新检查并清理失效的 Job。
2. 对每个候选调用 `db.execute("claim_scope_work", { scope_ref, lease_owner, lease_ms })`。返回 `null` 时跳过。`RunClaim` 包含 `run_ref`、`scope`、`lease_owner`、`claim_generation`、`lease_expires_at_ms`。过期接管保留原 Run，代次加一。`session_driver` 合并唤醒，代次始终为零。需续期时在步骤之间调用 `db.execute("renew_run_claim", { claim, lease_ms })`，用返回值替换原 claim。迟到写入失败后停止使用旧身份。
3. 调用 `advance_run(db, claim, stepper)`。`continue` 表示同一领取者继续原 Run，`unfinished` 表示需恢复原调用或处理错误，`succeeded` 表示 Run 和 Job 已一起结束。`finalize_run_if_idle` 在持锁后检查整批工具、结果 checkpoint 和 Inbox。先提交的输入留给本 Run，后提交的输入由新 Job 唤醒。已失败或取消 Run 的旧输入保留原归属，需要显式处理。

### 06 接入 RunStepper

- 实现 `request_model`、`resume_model` 和 `resume_tools`。`prepare_run_step` 在同一事务中先写 `input_boundary` 和 `run_input`，再关联 Inbox，最后写 model step 与 `model_calls.input_checkpoint_id`。批次默认 32 条，上限 128 条。缩小批次时保留全部已纳入的 pending 输入。按 `ModelStep.input` 的顺序组装上下文，展示只读 active 标记。保存请求依据到 `model.request_json`，恢复使用原模型调用和原输入绑定。
- `request_model` 返回 `ModelReply`。供应商适配器要解析完整回复，给出原始 `response_json` 和整批 `tools`，每项含唯一的 `tool_use_id`、`tool_name` 和 `args_json`。`record_model_reply` 在同一事务保存回复、宿主分配的 ToolCallRef、映射及 `model_result`。`resume_model` 只核对尚未保存回复的原请求，结果未知时返回 `null`。
- `resume_tools` 使用 `ToolBatch` 的原始身份和参数访问 core。只有 `unregistered` 可以登记，`running` 与 `response_lost` 先查证，已成功或明确失败的调用复用原结果。`record_step_completion` 重读整批记录，追加 `tool_result` 并结束步骤。回包丢失时可沿同一引用接续。未知 checkpoint 版本停止推进。
- core 在业务提交事务中调用 `verify_run_claim`，反验工具身份、权限和业务依据，原子保存处理事实、必要的 Outbox 和工具结果。批准前调用 `has_approval_barrier` 核对当前 Session、前序未完成文本、未关闭的阻塞澄清和未读文本。可见批内的撤回仍需语义复验。屏障解除本身不授予批准。

[离线步进器](run-fixtures.ts)只在测试中模拟 core 保存合成工具结果和处理依据。04 未接入真实模型、ToolRuntime、渠道、批准或交易。进程测试不证明断电耐久性。

### 04 本地实测

基线 `feb2fdd` 缺少 Run 接口，两种顺序用例均返回 `Unknown database operation`。在 `49d3d99` 上独立重放 [run-process.test.ts](run-process.test.ts)，环境为 macOS arm64、Node 24.13.1、SQLite 3.51.2、WAL 和 FULL。每轮使用新库和 100 个独立 Session。子进程逆序并发写入第二条输入，父进程正序并发收尾。固定顺序时等待先行批次提交，自由竞争时同时发起两批。相邻轮次反转三组的执行顺序。

清空计时从两批都收到回执开始，含两次完整扫描、领取、离线步进、工具结果落库、收尾及积压复查。整轮计时从首批发起开始，终点相同。初始化与重开核验均在计时外。表中耗时单位为毫秒，只作本地新路径基线。

| 提交顺序 | 原 Run 承接 | 新 Run 承接 | 五轮清空耗时 | 清空中位数与范围 | 整轮中位数与范围 |
| --- | ---: | ---: | --- | --- | --- |
| 输入先 | 500 | 0 | 234.71、238.40、224.05、232.08、226.13 | 232.08，224.05 至 238.40 | 267.15，258.13 至 272.06 |
| 收尾先 | 0 | 500 | 250.78、243.38、261.18、229.77、299.39 | 250.78，229.77 至 299.39 | 300.03，279.13 至 350.20 |
| 自由竞争 | 94 | 406 | 212.23、220.32、244.20、246.84、223.85 | 223.85，212.23 至 246.84 | 292.67，244.91 至 314.79 |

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
