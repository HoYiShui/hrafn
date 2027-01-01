# Inbox 与 Run 恢复验收

## 交易研究后台执行

在工作树根目录运行。测试使用临时 SQLite、独立 Core 和 Agent 端口，不连接正式 Core。默认使用受控行情与模型回复。在没有 Linux 沙箱的机器上，默认用例检查执行失败时没有报告。

```sh
mise exec -- node --import tsx --test --test-name-pattern='Study analysis binds|Study runner|market study' tests/recovery/session-{access,stream}.test.ts
STUDY_MARKET_LIVE=1 mise exec -- node --import tsx --test --test-name-pattern='Study runner reopens' tests/recovery/session-access.test.ts
STUDY_MODEL_LIVE=1 STUDY_PYTHON_LIVE=1 mise exec -- node --import tsx --test --test-name-pattern='Study analysis binds' tests/recovery/session-stream.test.ts
```

第二条命令只读 Hyperliquid BTC 小时线。测试在第一、三页之后分别停止 Worker 和取消研究，重开数据库并重试，检查 504 根行情的六个请求截止点及最终证据。中断发生在下一页发出前。尚未提交的页遇到网络或进程故障仍可能重取。

第三条命令使用环境中的 `ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL` 和 `LLM_MODEL`，产生真实模型用量。`STUDY_PYTHON_LIVE` 使用已有的 omarchy SSH 配置执行 Bubblewrap 和 seccomp 隔离脚本。测试用本地 HTTP 中转控制返回顺序，真实模型处理前台提问和样本计数脚本，研究请求保持打开直到同会话插话完成。研究附件、Personal 来源回复、错误格式、慢脚本、分组修改及撤权竞态使用固定样本或受控回复。检查来源、环境、脚本和报告摘要，Core 在回复持久化后被杀死并重启，已提交回复只消费一次。此用例不验证供应商已收到请求但本地尚未收到回复时的计费次数。

在 Omarchy 本机用已授权的 Astra 与 Linux Python 沙箱复跑原会话追问。环境变量沿用上文。固定样本来自 [study_evidence](../../ops/test_study_evidence.py) 的 `fixture()`，包含 21 根 BTC 日线。分段对照基于同一批输入，每三根一组，得出 7 个完整样本。

```sh
sample_dir=$(mktemp -d)
STUDY_MODEL_LIVE=1 STUDY_PYTHON_LOCAL=1 HRAFN_STUDY_RECALL_EVIDENCE="$sample_dir/recall.json" \
  mise exec -- node --import tsx --test --test-name-pattern='Study analysis binds' tests/recovery/session-stream.test.ts
```

JSON 样本包含原研究、Desktop 保存的结果、原会话新输入及读取收据。测试启动独立 Core 和 Agent，重启后提交「刚才的统计跑完了吗，样本数与结果是什么？依据呢？」并查验实际工具回执。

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
3. 调用 [`advance_run(db, claim, stepper)`](../../src/agent/loop.ts)。`continue` 表示同一领取者继续原 Run，`unfinished` 表示需恢复原调用或处理错误，`succeeded` 表示 Run 和 Job 已一起结束。`finalize_run_if_idle` 在持锁后检查整批工具、结果 checkpoint 和 Inbox。正式模型路径继续处理已绑定的输入。当只剩尚未绑定的独立消息时，结束旧 Run，由新 Run 处理后续消息。已失败或取消 Run 的旧输入保留原归属，需要显式处理。

### 06 General 回放

从仓库根目录运行 `mise exec -- pnpm test:general`。重复验收用 `for i in 1 2 3 4 5; do mise exec -- pnpm test:general || break; done`。[测试](general.test.ts) 启动独立 core 和 agent 子进程，使用临时 SQLite 文件、本机 Messages 和 Telegram 替身。无需真实凭据。

- [General 步进器](../../src/bootstrap/agent.ts) 每次处理一条输入。[模型步骤](../../src/agent/loop.ts) 先保存 `run_input` 和请求，再发起网络调用。回复、整批 ToolCallRef 映射和 `model_result` 在同一事务保存。`tool_result` 只在整批完成后追加。上游超时、断连和重定向结束本次调用，等待用户决定。进程或内部回包中断时按原绑定恢复。
- 合成 Telegram 输入 `connected?` 触发一次模型请求。替身收到一条“账户和行情尚未接入。”。`result` 按原聊天、更新与用户查回同一 `event_ref` 和 `sent`。`/health` 和 `/hrafn_receipt` 各产生一条确定性回复，未授权输入没有回复。另一个用例检查后续请求只带同一用户、同一聊天的历史。
- 代理丢弃 [core](../../src/tool_runtime/general.ts) 首次提交后的工具回包。分别重启 core、agent，后者在停止后将租约设为过期。恢复沿用原 ToolCallRef，查回相同结果，拒绝伪造绑定和旧代次。第二个工具仍绑定原输入，追加整批结果后才接续新输入。两条输入共两条 Outbox 消息。
- 向结果写入注入失败，原调用意图保留，输入仍为 `pending`，Outbox 为空。解除故障后，两个完成调用只产生一条回复。静默完成保存理由，不发消息。

#### 06 故障复现

在 `mise exec -- node --import tsx --test --test-name-pattern='revocation at' tests/recovery/general.test.ts` 中替换匹配表达式可单独重放各场景。

| 匹配表达式 | 触发条件与可观察结果 |
| --- | --- |
| `revocation at` | 合成用户 42 已有历史，core 重启后只允许 43。分别在排队、模型重试、工具待恢复时撤权。结果查询返回 404，后续模型请求不含 42 的原文或历史，合法 HTTP 输入处理完成。 |
| `permanent tool denial` | 工具被拒时重读原调用。未提交的输入仍为 `pending`。丢失成功回包时查回持久结果，原回复只出现一次。两种情况下后继输入均完成。 |
| `two 3450ms receipts` | 模型超时设为 500 毫秒，两个工具回包各延迟 3450 毫秒。两个原调用均在第 1 代完成，只追加一条整批结果 checkpoint，后继输入也完成。 |
| `3450ms delayed General access` | 代理保留旧 core 的放行回包 3450 毫秒。重启后向新 core 提交同一工作身份，核实决定和输入，再原样释放旧回包。首发、内部回包丢失后恢复和双工具后续轮分别验证撤权。保留授权的对照组只回复一次。 |
| `General dispatch waits` | 正常退出后释放旧回包。另一组先返回放行，使用 SQLite 写锁暂停续租，再强杀 core 子进程。两组都等到 agent 再次申请授权才恢复 core。离线期间模型端请求为零，恢复后各一条回复。 |
| `General dispatch rejects` | 通过同库符号链接启动第二个 core 会失败。将实例文件换成指向另一把独占锁的符号链接，agent 停发。退出和重启都保留替换后的链接。 |
| `restart after the second tool` | 分别在第二次登记后提交失败、整批成功但最后回包未到时停止 agent。提前令租约过期，重启只补前一种情况下的第二个调用。 |
| `lost third` | 丢弃前两次 Core 到 Worker 的模型回包，第三次派发后强杀 Worker。恢复后原输入总计三次请求，后继输入完成。 |
| `signed\|metadata-only\|max_tokens` | 签名块和删节块只按原顺序回填同一输入的 assistant 消息。验证 `caller.type=direct`，拒绝未知能力。截断时不执行任何工具，不重发相同请求。 |

[04 离线步进器](run-fixtures.ts) 模拟 core 保存合成工具结果。06 的进程回放不验证真实模型时延、真实 Telegram 投递、交易所或断电耐久性。

#### 06 core 实例换代

在 `4a48b58` 加入 `643023e` 的回归后，首发、429 后重试和同输入续轮均复现。新 core 对同一请求返回 `allowed=false` 后，代理释放旧回包，Messages 在三组中各收到一次历史和一次当前输入。保留权限重启时，agent 也未重新申请授权。正常退出和强杀后，离线期间各收到一次请求。

[core](../../src/bootstrap/core-lock.ts) 为每次工具服务启动独占一个新的空文件。[agent](../../src/bootstrap/agent.ts) 收到决定时检查实例，[Model Invoker](../../src/bootstrap/model-invoker.ts) 在原生 `fetch` 前再次同步检查。强杀组在第一次检查后用写锁阻塞续租，验证第二次检查能拦截已准备的请求。已进入网络层的请求无法撤回。

从仓库根目录执行以下命令。模型端按实际收到的正文计数，另查原输入、模型调用、checkpoint、Run 终态和 Outbox。

```sh
for round in 1 2 3 4 5; do
  mise exec -- node --import tsx --test --test-reporter=spec \
    --test-name-pattern='3450ms delayed General access|General dispatch|lost committed response, restart core|20 fixed two-tool' \
    tests/recovery/general.test.ts || break
done
```

`32f2ce8` 修复派发。初次重复回放的第二轮，正常重启组读到输入已完成、Run 尚在收尾。`c04b578` 改为等待后继输入所属的 Run 成功后再核对终态。该版本完整运行 `mise exec -- pnpm check`，250 项全部通过。上面的定向回放连续五轮各 10 项通过，均无跳过或取消。

| 五轮合成回放 | 实际结果 |
| --- | --- |
| 首发、重试、同输入续轮撤权，各 5 次 | 新 core 拒绝后，Messages 收到的历史和当前输入均为 0。15 条被拒输入仍为 `pending`，后继 HTTP 输入均处理完成。 |
| 保留权限重启 5 次 | agent 重新取得授权，5 条原输入各收到一次回复。 |
| 正常退出、强杀，各 5 次 | 离线期间 0 次派发。强杀组拦下的请求记录 `not_dispatched`。共 10 次恢复各只有 1 次模型请求和 1 条 Outbox，无虚假 `response_lost`。 |
| 两组固定双工具回放，各 100 条输入 | 300 次模型请求、500 个工具调用、200 条回复，重复业务效果为 0。 |

本机为 macOS arm64、Node.js 24.13.1、SQLite 3.51.2。单轮 10 项耗时中位数 37.59 秒，范围 35.00 至 47.38 秒，包含四次 3450 毫秒延迟和进程启停。按下节 A、B 两组分别汇总 100 条输入，接收到 Outbox 可见的中位数为 74 和 88 毫秒，范围分别为 16 至 155 和 28 至 178 毫秒。定向回放与全量检查使用独立测试库并行运行，耗时只记录本机观测值。

#### 06 本机测量

基线 `de31224` 没有 General 模型循环。修复版本 `0103ca9` 在 macOS arm64、Node.js 24.13.1 和 SQLite 3.51.2 上运行 `mise exec -- pnpm check`，243 项通过，无失败、跳过或取消。随后串行重放五轮 `mise exec -- pnpm test:general`，每轮 29 项通过。每轮都检查撤权、慢回包、两种角色重启、第三次请求中断和截断回复。

每轮两组各 20 条合成 HTTP 输入，逐条等待 Outbox 提交。A 组每条输入查询一次健康状态并调用一次完成工具。B 组先执行两次同名查询，再按原 ID 回填结果并根据文本回复调用完成工具。五轮共 300 次模型请求、500 个独立工具调用。两组各 100 条输入均有一条正文正确的回复，重复业务效果为 0。

下表单位为毫秒。计时从 Inbox 的 `received_at` 开始，到另一条 SQLite 连接首次读到对应的已提交 Outbox 行为止。结果包含 50 毫秒空闲扫描和 1 毫秒读轮询可能带来的等待。本机替身耗时不代表真实模型或渠道时延。

| 轮次 | A 中位数 | A 范围 | B 中位数 | B 范围 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 75.5 | 25 至 148 | 89.5 | 34 至 181 |
| 2 | 70.5 | 19 至 113 | 82 | 28 至 130 |
| 3 | 72 | 17 至 125 | 81 | 29 至 127 |
| 4 | 71.5 | 19 至 111 | 85 | 32 至 139 |
| 5 | 70.5 | 18 至 117 | 84.5 | 29 至 127 |
| 各 100 条 | 72 | 17 至 148 | 84 | 28 至 181 |

<details>
<summary>0103ca9 的逐条耗时，按接收顺序排列，单位为毫秒</summary>

```text
1A  148, 34, 84, 80, 83, 78, 79, 26, 76, 78, 68, 78, 25, 71, 74, 75, 74, 70, 73, 77
1B  181, 51, 100, 93, 119, 96, 97, 39, 83, 87, 88, 83, 34, 92, 84, 91, 38, 93, 88, 96
2A  113, 29, 72, 68, 76, 75, 73, 74, 71, 19, 73, 73, 20, 67, 67, 19, 72, 70, 67, 22
2B  130, 48, 89, 88, 86, 90, 91, 35, 88, 81, 80, 77, 82, 82, 28, 81, 33, 83, 84, 77
3A  125, 76, 72, 74, 75, 72, 73, 76, 22, 70, 70, 75, 72, 71, 71, 70, 17, 71, 72, 66
3B  127, 47, 84, 89, 33, 92, 86, 87, 87, 81, 29, 85, 79, 88, 81, 77, 30, 80, 78, 81
4A  111, 33, 78, 74, 76, 72, 74, 23, 71, 78, 72, 73, 19, 71, 70, 76, 67, 66, 67, 27
4B  139, 41, 87, 84, 87, 32, 86, 81, 87, 89, 84, 82, 85, 85, 89, 96, 78, 83, 77, 90
5A  117, 79, 74, 68, 74, 80, 71, 68, 23, 73, 67, 73, 18, 72, 68, 64, 65, 65, 70, 74
5B  127, 44, 87, 86, 98, 87, 86, 29, 87, 81, 84, 89, 81, 83, 29, 76, 30, 85, 85, 80
```

</details>

#### 06 历史测量 `da24de4`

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
