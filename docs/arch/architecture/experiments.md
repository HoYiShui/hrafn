# 局部运行机制实验结果

2026-12-07。A 原始单场景实验通过后，独立审查发现批准 hash 冲突未拒绝和跨订单 reservation 覆盖两类缺陷；本轮已修复真实实现并完成局部回归。原始失败、修复和最终精确输出见下文及 [独立审查报告](interrogate.md)。B（pi）的依赖安装与构建受环境阻塞，sleep/signal crash 恢复未运行，不能算验证通过。交付待用户验收；完整 Verify、完整产品及全 PRD/AC 验收均未完成。

## 本轮修复闭环

本轮局部验证与审查已完成，等待用户设计验收。[原始反例与复跑完整记录](interrogate.md) 保留失败证据：批准冲突仍生成 1 个 operation；部分成交覆盖其它预留，可用量由 10 变 -10，unknown 占用由 50 降至 40。

现已修复 a.ts：实际 payload 的 SHA-256 与持久展示及原批准绑定，不一致拒绝且不建 operation；部分成交通过真实 `record_account_snapshot` 函数仅更新指定订单。interrogate.ts 直接 import 真实函数与 schema，断言正确行为，没有复制算法。

实际命令（工作目录 `/Users/hoyishui/Workspace/hrafn`）：

```sh
node --disable-warning=ExperimentalWarning experiments/architecture/a.ts
node --disable-warning=ExperimentalWarning experiments/architecture/interrogate.ts
```

两条命令分别执行，退出码各为 0，stderr 各为空。A 的完整 stdout 见下方“最终 A 输出”；interrogate.ts 的完整 stdout 如下。原始失败全文及接口迁移时旧脚本退出 1 的过渡态记录保留于 [审查报告](interrogate.md)。

```text
{"source":"a.ts","sha256":"c40bbf14eceae83f40e603d44fd73c53ae889513025195958bc0a1cbe004d07d"}
{"case":"approval-hash-conflict","operations":0,"rejected":true,"originalHashPreserved":true}
{"case":"approval-payload-binding","changedPayloadRejected":true,"operationsBeforeApproval":0,"operationsAfterReplay":1,"immutablePresentation":true}
{"case":"approval-input-hashes","distinctPayloads":2,"distinctHashes":2,"operations":2,"missingPresentationRejected":true}
{"case":"snapshot-multiple-reservations","reservations":[{"id":"other-order","amount":20},{"id":"partial-order","amount":40}],"expectedOther":20,"expectedAvailable":10,"actualAvailable":10}
{"case":"snapshot-unknown-reservation","expectedHeld":50,"actualHeld":50,"available":80,"state":"unknown"}
{"case":"snapshot-missing-order","rejected":true,"accountUnchanged":true,"reservationsUnchanged":true}
{"case":"timers","earlyEffects":0,"dueWithoutSecondResume":3,"tasks":[{"id":"followup","state":"done"},{"id":"model","state":"paused"},{"id":"sync","state":"done"}],"effectsAfterTwoResumes":2,"autonomousScheduler":"not implemented/tested"}
CLEANUP temporary SQLite files removed
PASS INTERROGATE: fixed behavior regression assertions passed; not a product acceptance pass
```

修复前→修复后：冲突 operation=1→0；other-order=40→20、available=-10→10；unknown-order=40→50，state 仍 unknown。两个合法 payload 分别得到不同 SHA-256；同展示改 payload 拒绝、同内容重放去重；缺失目标订单拒绝且账户与预留不变。定时回归提前 effects=0，到期两次 resume 后 effects=2。

完整产品、真实模型、渠道、交易所未验证；pi 仍因环境阻塞未运行，不据此判定其缺陷。原始失败、修复与复跑属于局部 PoC，不代表全部 AC 通过。

## 环境与复跑

| 项目 | 实际值 |
| --- | --- |
| 工作区 | `/Users/hoyishui/Workspace/hrafn` |
| OS | macOS 26.0.1，build 25A362，arm64 |
| Node | v24.13.1 |
| Node 路径 | `/Users/hoyishui/.local/share/fnm/aliases/default/bin/node` |
| npm | 11.8.0 |
| SQLite | 3.51.2，Node 内置 `node:sqlite` |
| A 读回 PRAGMA | `journal_mode=wal`，`synchronous=2`，即 FULL |
| TypeScript | Node 内置类型擦除；不是 tsc 类型检查 |

独立审查 A：

```sh
cd /Users/hoyishui/Workspace/hrafn
node --disable-warning=ExperimentalWarning experiments/architecture/a.ts
```

最终版本运行退出码 0，输出 `PASS A`。未隐藏异常，只关闭 Node SQLite experimental warning。B 语法检查运行成功：

```sh
node --check experiments/architecture/b-probe.ts
node --check experiments/architecture/b-worker.ts
```

[复跑说明](../../experiments/architecture/README.md) 解释装置及 B 的可选联网命令。A 无下载和安装。B 复现入口为 `node experiments/architecture/b-probe.ts`，依赖失败退出 2。该自动入口在本轮只做语法检查，下面的 B 前置命令是实际手工执行记录。

## A 的实际观察

源码：[a.ts](../../experiments/architecture/a.ts)。测试启动真实 Node 子进程，使用文件数据库，不使用内存 SQLite 代替恢复。IPC 消息发生在指定故障点，父进程发送 SIGKILL 并等待退出，再启动恢复子进程。每项通过值都有 SQL 或外部 HTTP 请求记录断言。

| 场景 | 故障或竞争 | 实际观察 | 证明边界 |
| --- | --- | --- | --- |
| 未提交事务 | INSERT 后、COMMIT 前 SIGKILL | 恢复后 effects 为 0 | 证明进程故障回滚，不证明掉电恢复 |
| 重复批准 | 12 个进程对固定 display-v1 执行同一批准事务 | approvals=1，operations=1 | 唯一键与事务可去重；不同 payload/hash 冲突另由 interrogate 回归覆盖，身份校验与撤回竞争未验证 |
| 工具结果与 checkpoint | run-1/tool-7 的效果和结果同事务提交，checkpoint 前 SIGKILL | crash 后 checkpoint=0；恢复两次后 effect=1、result=1、checkpoint=1 | 本地业务副作用同事务；不声称外部工具 exactly-once |
| 共享账户 | 两个 session 对 balance=100 各预留 70 | winners=1，reserved=70，可用=30 | SQLite BEGIN IMMEDIATE 串行化账户检查和预留 |
| 部分成交 | 同一 fill-1 输入两次；随后原子写匹配快照 used=30 与 remaining reservation=40 | fill 总量=30；快照前后 available 均为 30；新增 31 不获准 | 只验证一个匹配水位 fixture；未实现通用乱序水位归并或多账户抵押 |
| 已接受丢回包 | 独立 HTTP 进程提交 remote_orders 后断 socket，发送 worker 随后被 kill | 两个已发送订单对应 POST=2、remote_orders=2 | 远端独立于发送 worker 存活；请求数不会被订单唯一键掩盖 |
| 可查询恢复 | visible 按固定 client ID 查询两轮 | visible=accepted，duplicateSends=0 | 查询提供相同 ID 的 accepted 证据；不模拟完整 fills/history adapter |
| 无查询证据 | hidden 已在远端接受，但 GET 始终 404 | hidden=unknown；不重发 | 空查询不能证明未执行 |
| 意图后发送前 crash | never-sent 已持久 unknown，HTTP 调用前 SIGKILL | never-sent=unknown，远端无该订单；仍不发送 | 主动牺牲活性，防止把“可能发送”当未发送 |
| unknown 占用 | hidden、never-sent 各有按订单 ID 关联的 reservation=5 | 两轮恢复后 unknownHeld=10 | 不释放未知提交额度；未测试后续终态释放 |
| 定时和模型隔离 | due 时间落盘后 SIGKILL；重启时 model 抛 synthetic 异常 | followup=done、model=paused、sync=done；两次恢复仅 2 个持久任务效果 | 证明逐任务错误隔离与逾期去重；没有真实模型调用、主观提醒或周期调度器 |

最终 A 输出（上述 a.ts 命令 stdout 全文，退出码 0、stderr 为空）：

```text
{"environment":{"node":"v24.13.1","platform":"darwin","arch":"arm64","sqlite":{"version":"3.51.2"},"journal":{"journal_mode":"wal"},"synchronous":{"synchronous":2}}}
{"case":"approval/rollback","parallelApprovals":12,"operations":1,"approvals":1,"uncommittedEffects":0}
{"case":"tool-crash","effectCount":1,"resultCount":1,"checkpointBefore":0,"checkpointAfter":1}
{"case":"reservation","winners":1,"initial":70,"fill":30,"remaining":40,"availableBeforeSnapshot":30,"availableAfterSnapshot":30,"extra31Admitted":false}
{"case":"lost-response","sends":2,"remoteOrders":2,"recoveryPasses":2,"duplicateSends":0,"unknownHeld":10,"orders":[{"id":"hidden","state":"unknown"},{"id":"never-sent","state":"unknown"},{"id":"visible","state":"accepted"}]}
{"case":"timer/model-isolation","tasks":[{"id":"followup","state":"done"},{"id":"model","state":"paused"},{"id":"sync","state":"done"}],"effects":2}
{"case":"synthetic-decimal","quantities":[{"base":"0.01446","step":"0.00001","theoretical":"0.00723000","actual":"0.00723000","remainder":"0.00000000"},{"base":"0.9379","step":"0.001","theoretical":"0.46895000","actual":"0.46800000","remainder":"0.00095000"},{"base":"43.02","step":"0.01","theoretical":"21.51000000","actual":"21.51000000","remainder":"0.00000000"}]}
PASS A
```

decimal 使用 BigInt、1e8 定点比例和向下取步长。输入基准不会从最新仓位重新取半。这里的“基准”是数量基准，不是性能 benchmark。

| 标的 | 固定基准 | 理论 1/2 | synthetic step | 实际值 | 差额 |
| --- | --- | --- | --- | --- | --- |
| BTC | 0.01446 | 0.00723000 | 0.00001 | 0.00723000 | 0 |
| ETH | 0.9379 | 0.46895000 | 0.001 | 0.46800000 | 0.00095000 |
| SOL | 43.02 | 21.51000000 | 0.01 | 21.51000000 | 0 |

这是整数十进制运算结果，不是交易所数量规则验证。没有验证最小名义额、真实 reduce-only、极粗步长的忠实性、语言理解或是否需要重新展示。输入目前限正数与小数 8 位；不能据此宣称通用 decimal 引擎。

## B 的有界真实尝试

固定仓库 `earendil-works/pi`，提交 `00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88`。下载成功，用时约 18.6 秒：

```sh
mkdir -p experiments/architecture
curl -L --fail --max-time 60 https://codeload.github.com/earendil-works/pi/tar.gz/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88 -o experiments/architecture/pi-source.tgz
tar -xzf experiments/architecture/pi-source.tgz -C experiments/architecture
```

实际 SHA-256：

- tar.gz：`284744daba3320b937850d1f1f19322501cd0a87be3c9bfa48cd4969b8a3ca0d`
- 上游 package-lock.json：`262ccbe68b1679f3749fa93304949d531a93a8f6c3ca47ada19c661388ada856`

第一次 npm 命令误在仓库根运行，退出 254，`ENOENT /Users/hoyishui/Workspace/hrafn/package.json`。相对 cache 参数导致一个诊断日志写到 `/Users/hoyishui/Workspace/.npm-cache`；没有安装依赖。该次新建日志与空目录已清理。后续安装都在实验 checkout，复现脚本使用绝对 workspace cache 路径避免此错误。

正确目录的安装命令如下。第一次执行器上限 60 秒，约 65 秒返回 exit 124、timedOut=true，没有把部分安装当完成。

```sh
cd experiments/architecture/pi-00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88
npm ci --ignore-scripts --no-audit --no-fund --cache ../.npm-cache --workspace packages/durable --workspace packages/chord --workspace packages/schema --workspace packages/telemetry --workspace packages/codemode --workspace packages/ai --include-workspace-root
```

随后真实源码入口探测退出 1：

```sh
node --conditions=source --input-type=module -e "await import('./packages/durable/src/index.ts'); await import('./packages/durable/src/storage/sqlite/node.ts'); console.log('PI_IMPORT_OK')"
```

报错 `ERR_MODULE_NOT_FOUND`：`node_modules/@earendil-works/pi-ai/dist/utils/estimate.js`，导入者 `packages/durable/src/harness/compaction.ts`。说明 `--conditions=source` 不能在此部分安装状态直接运行全部依赖。

显式构建尝试的原命令：

```sh
npm run build --workspace packages/telemetry && npm run build --workspace packages/schema && npm run build --workspace packages/chord && npm run build --workspace packages/codemode && npm run build:offline --workspace packages/ai && npm run build --workspace packages/durable
```

首包即失败，退出 127，`sh: tsc: command not found`。后面的构建未执行。

最后一次安装加网络超时、不重试，约 6.6 秒后退出 1：

```sh
npm ci --ignore-scripts --no-audit --no-fund --cache ../.npm-cache --workspace packages/durable --workspace packages/chord --workspace packages/schema --workspace packages/telemetry --workspace packages/codemode --workspace packages/ai --include-workspace-root --fetch-retries=0 --fetch-timeout=15000
```

错误为 `ECONNRESET`，目标 `https://registry.npmjs.org/youch/-/youch-4.1.0-beta.10.tgz`，原因 `Client network socket disconnected before secure TLS connection was established`。另有上游 workspace `@earendil-works/p4@0.0.1` 要求 Node >=26.3.1 的 EBADENGINE warning；durable 自身声明 Node >=22.19.0。不能把 p4 warning 误报为 durable 必然不支持 Node 24，也不能由网络失败断言 pi runtime 有缺陷。

到此停止依赖尝试。没有将 npm 已发布包冒充固定提交，没有自写 runtime mock。保留 [b-probe.ts](../../experiments/architecture/b-probe.ts) 和 [b-worker.ts](../../experiments/architecture/b-worker.ts) 供网络恢复后复跑。worker 的 intended path 使用真实 Harness、defineTask、sleepUntil、signal、Node SQLite，并对外部效果文件计数。该路径只通过语法检查，未运行或类型检查，仍可能存在 API/类型问题。

## 源码依据与结论范围

A 对照 [候选 A](candidates/a.md) 的 T2、T4、T5、T6、T7、T8。PoC 将逻辑拆成最小表，未照搬候选全部 schema。`apply_transaction` 的 BEGIN IMMEDIATE 是并发仲裁；`results` 固定调用 ID 与 effects 同事务；`send` 先 CAS prepared 到 unknown 再网络发送；`recover` 只 GET。定时测试的 resume 是一次扫描，不是完整常驻调度器。

B 读取的固定提交依据：

- [durable package.json](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/package.json)：MIT，版本依赖及 source exports。
- [12-recovery.ts](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/test/examples/12-recovery.ts)：真实文件存储示例使用 close/reopen，不是 SIGKILL；示例存在不代表本次运行成功。
- [38-signals.ts](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/test/examples/38-signals.ts)：early、duplicate、closed API 形态，示例本身使用 MemoryStorage。
- [Node storage](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/durable/src/storage/sqlite/node.ts)：委托 chord 的 Node SQLite adapter。
- [chord Node SQLite](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/chord/src/sqlite/node.ts)：源码中默认 `PRAGMA synchronous = NORMAL`。这只是源码观察，本轮未读回 B 实际数据库设置，不能把 A 的 FULL 读回结果转给 B。

未验证：真实模型的意图理解与主观提醒、真实交易所下单/查询/数量规则、Telegram、GPUI；账户外部操作者竞争、跨账户抵押、保护单、数据库损坏、掉电、备份回滚、任务版本迁移、完整租约 fencing、真实 pi sleep/signal、双库 receipt 接缝。没有负载或性能测量。

原始局部实验由执行者自验；随后独立审查已完成并确认两类反例，见 [原始审查及整改](interrogate.md)。本轮修复真实实现，亲自复跑 A 与正确行为回归，完成该局部整改闭环；没有新增多模型审查，也不将局部通过提升为完整 Verify 或 PRD 验收。HTTP POST 计数仍是检查依据，不能只看 accepted 状态。

原实验的临时数据库、pi 压缩包、解压源码、node_modules 和 npm cache 已清理。本轮只运行 A 和回归脚本，SQLite/WAL/SHM 随各自临时目录清理，没有重新下载 pi。保留实验源码、复现获取脚本、README 和本报告；候选方案、比较评审、B 脚本及既有 `.local` 保留，未读取凭据或运行真实交易。

最终交付检查：63 个本地 Markdown 链接目标存在；design.md 的 AC-01 至 AC-29 与 PRD 一一对应、无重复，每行保留未验证范围。两份报告的完整 stdout 与本轮捕获结果逐字一致，a.ts 源码 hash 与回归输出一致。已审阅现有 `git diff` 和未跟踪交付文件相对本轮保存副本的差异；`git diff --check` 的 stdout/stderr 均为空、退出码 0，未跟踪交付文件另以 `git diff --no-index --check` 检查，无空白诊断。未跟踪文件不会被普通 `git diff` 覆盖，未将其空输出当成全部检查通过。实验目录无 `.a-run-*` / `.b-run-*` 残留；本轮核对用的临时副本、捕获输出和 diff 在完成对照后清理。未提交、推送或发布。
