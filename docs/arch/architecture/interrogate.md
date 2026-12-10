# A 独立运行审查与整改

## 本轮修复与复验（当前状态）

2026-12-07。本轮局部验证和独立反例整改已完成，交付待用户验收；完整 Sketch / Verify 仍未完成。原独立审查已完成，本轮在真实 PoC 上修复并亲自复跑，不声称新增独立审查或多模型共识。下方“原始审查记录”保留修复前失败输出、源码 hash 和证据限制；其中行号与“未修改”描述只适用于历史版本。

F1 已修复：`record_presentation` 保存不可变展示 payload 与 SHA-256；`apply_approval(db,id,payload)` 在每次调用入口对输入 UTF-8 字节计算并固定 hash，在同一事务内比较展示内容/hash 和已有批准 hash。不一致抛出 `approval payload conflict`，不创建 operation、不改写旧批准；同内容重复批准保持一个 operation。回归还让两个不同 payload 各自成功批准并核对各自 SHA-256，防止以固定 hash 通过单一夹具。PoC 接受已编码字符串，不声称实现通用 JSON canonicalization、身份授权或真实渠道展示。

F2 已修复：`record_account_snapshot` 在事务内更新账户和 `WHERE id=?` 指定订单的 reservation；缺少目标 reservation 则拒绝且不修改账户或预留。其他订单和 unrelated unknown 占用不变；相同匹配快照重复应用不改变结果。这仍是单账户匹配快照 fixture，不验证陈旧/乱序 cursor、成交归属或真实交易所水位。

[interrogate.ts](../../experiments/architecture/interrogate.ts) 直接 import [a.ts](../../experiments/architecture/a.ts) 导出的真实业务函数及 `create_schema_for_tests`，不复制批准、预留或快照逻辑，不生成临时模块、不提取 SQL。a.ts 有 CLI 入口保护，导入不会启动 suite。timer 仍执行真实 `a.ts resume`。期望值、数据预置和只读 SQL 断言在测试内；临时 SQLite 目录在 finally 删除。

## 最终可复跑命令与精确 stdout

工作目录 `/Users/hoyishui/Workspace/hrafn`。以下两条命令本轮分别实际执行，退出码各为 **0**，stderr 各为空；stdout 全文如下，没有省略行。Node v24.13.1，darwin arm64，SQLite 3.51.2，WAL/FULL。关闭的只有 ExperimentalWarning，没有隐藏其他异常。

```sh
node --disable-warning=ExperimentalWarning experiments/architecture/a.ts
```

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

```sh
node --disable-warning=ExperimentalWarning experiments/architecture/interrogate.ts
```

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

与原始失败的对照：hash 冲突 operation **1→0**；多订单快照的 other-order **40→20**，available **-10→10**；unrelated unknown 占用 **40→50**，状态仍 unknown。当前 `PASS INTERROGATE` 表示正确行为断言通过；下方历史 `PASS INTERROGATE` 只表示当时成功复现缺陷，含义不能混用。

本轮曾在工作区接口修改的过渡态执行旧 interrogate.ts，退出 1：旧 `apply_approval(db)` 没有传新接口所需的 payload，stderr 为 `TypeError [ERR_INVALID_ARG_TYPE]`（`Hash.update` 收到 undefined）。该次 stdout 是以下两行，不能计为修复通过；最终改为直接导入并传入真实输入后得到上面的结果。

```text
{"source":"a.ts","sha256":"6b07ded67b66d30a8ac251f248704f9340647812622e6526b0d87f3e2f5e19ce"}
CLEANUP temporary module and SQLite files removed
```

完整产品、真实模型、渠道与交易所仍未验证。常驻调度、陈旧/乱序快照、复杂资源结清、批准来源及撤回竞争等仍见 [设计 AC 矩阵与后续验证](design.md)。pi 依赖/构建环境阻塞，真实 sleep/signal 恢复未运行，不能算验证通过，也不能判定 runtime 存在缺陷。本轮未重试 pi、未修改 PRD、未进行真实交易。

## 原始审查记录（修复前，保留证据）

### 意图、方法与结论边界

验证 `experiments/architecture/a.ts` 的局部机制是否足以支持同一批准 ID 的内容绑定、部分成交后的账户与预留一致性、unknown 占用保留及定时恢复。先读项目 AGENTS.md、AGENTS_DEV.md 与 `/Users/hoyishui/.claude/skills/interrogate/SKILL.md`。按用户要求由当前代理亲自执行，未创建聊天线程、未转交、未启动审查代理；不是多模型共识。使用 interrogate 的运行取证标准，用户的禁止转交要求覆盖技能中的 fan-out。

**保留两类已复现问题：批准 hash 冲突未拒绝；快照语句无差别覆盖 reservation（包括 unknown）。** 两者均是 PoC 原实现对扩展输入的实际行为，不是已存在产品后端漏洞的证明。原始单场景实验仍通过。未修改 a.ts 或其他实验实现。

脚本 [interrogate.ts](../../experiments/architecture/interrogate.ts) 从 a.ts 读取真实 schema 和快照 SQL，移除末尾 CLI dispatch、导出原函数形成临时模块；把 import.meta.url 指回原文件，使原函数的 worker 仍运行 a.ts。没有重写批准、预留或事务算法。timer 直接 spawn 原始 `a.ts resume`。SQL 预置的是反例输入，期望值独立计算。临时模块与文件 SQLite 在 finally 中删除，并断言目录不存在。源码提取标记不匹配会失败，不静默换用自造实现。

运行环境：Node v24.13.1，darwin arm64，SQLite 3.51.2，WAL，synchronous=2。a.ts SHA-256：`9e2e9cf1ff788c6ea949727e1af9fc380145f447b4b592f6e39b6db4b12a20e5`。

## 实际命令与输出

工作目录 `/Users/hoyishui/Workspace/hrafn`。

```sh
node --disable-warning=ExperimentalWarning experiments/architecture/a.ts
```

实际退出码 0。以下为原始输出中的机制结果（省略环境与三个 decimal 明细行）：

```text
{"case":"approval/rollback","parallelApprovals":12,"operations":1,"approvals":1,"uncommittedEffects":0}
{"case":"tool-crash","effectCount":1,"resultCount":1,"checkpointBefore":0,"checkpointAfter":1}
{"case":"reservation","winners":1,"initial":70,"fill":30,"remaining":40,"availableBeforeSnapshot":30,"availableAfterSnapshot":30,"extra31Admitted":false}
{"case":"lost-response","sends":2,"remoteOrders":2,"recoveryPasses":2,"duplicateSends":0,"unknownHeld":10,"orders":[{"id":"hidden","state":"unknown"},{"id":"never-sent","state":"unknown"},{"id":"visible","state":"accepted"}]}
{"case":"timer/model-isolation","tasks":[{"id":"followup","state":"done"},{"id":"model","state":"paused"},{"id":"sync","state":"done"}],"effects":2}
PASS A
```

```sh
node --disable-warning=ExperimentalWarning experiments/architecture/interrogate.ts
```

实际运行两次，均退出 0；最后版本把未来 timer 余量从 300ms 扩至 1000ms。最终完整输出：

```text
{"source":"a.ts","sha256":"9e2e9cf1ff788c6ea949727e1af9fc380145f447b4b592f6e39b6db4b12a20e5"}
{"case":"approval-hash-conflict","existingHash":"different-payload-hash","attemptedHash":"hash-v1","operations":1,"rejected":false}
{"case":"snapshot-multiple-reservations","reservations":[{"id":"other-order","amount":40},{"id":"partial-order","amount":40}],"expectedOther":20,"expectedAvailable":10,"actualAvailable":-10}
{"case":"snapshot-unknown-reservation","expectedHeld":50,"actualHeld":40,"state":"unknown"}
{"case":"timers","earlyEffects":0,"dueWithoutSecondResume":3,"tasks":[{"id":"followup","state":"done"},{"id":"model","state":"paused"},{"id":"sync","state":"done"}],"effectsAfterTwoResumes":2,"autonomousScheduler":"not implemented/tested"}
CLEANUP temporary module and SQLite files removed
PASS INTERROGATE: observed counterexamples reproduced; not a product acceptance pass
```

这里退出 0 表示**成功复现反例且观测断言成立**，不表示实现满足安全性质。源码以后修复时，对应反例断言应失败，届时需要重新审查。

## F1：相同批准 ID 的 hash 冲突被忽略，仍创建 operation

位置：a.ts:55 的 `apply_approval`，尤其两条 `INSERT OR IGNORE`。复跑命令为上面的 interrogate.ts，输出 case 为 `approval-hash-conflict`。

输入：数据库已有 `display-v1 / different-payload-hash`，尚无 operation。调用原始 `apply_approval(db)`，它试图插入固定的 `display-v1 / hash-v1`。实际：冲突插入被忽略，旧 hash 保留，但 `operation-v1` 仍生成，未抛错或拒绝。若此函数承担候选 A T4 的 hash 绑定职责，期望应拒绝不匹配内容且不生成 operation。

根因：唯一键只检查 ID，批准与操作虽在同一事务内，却没有比较已存 hash 与本次 hash。原实验的 12 次并发全部使用相同常量，不能触发这个反例。

**证据限制：** 这是已存冲突 hash 与实际固定批准函数的冲突测试。a.ts 没有接受两个任意 payload 的批准 API、canonical encoding 或完整展示对象，无法声称已测试“两个真实 payload 经公开入口提交”的端到端路径。预置的“已有批准、尚无 operation”状态也不是原 apply_approval 的原子事务自然生成的状态；反例证明的是冲突状态不被拒绝，不证明合法原入口能制造该状态，更不证明真实交易越权。

## F2：部分成交快照覆盖所有 reservation，并减少 unrelated unknown 占用

位置：a.ts:175，实际执行的语句为：

```sql
UPDATE account SET used=30,cursor=1;
UPDATE reservations SET amount=40
```

复跑命令同上，输出 cases 为 `snapshot-multiple-reservations` 与 `snapshot-unknown-reservation`；两个现象合并为同一根因。

第一组输入：余额 100，实际 `reserve_if_available` 先预留 partial-order=70，再预留 other-order=20；重复 fill ID 仅计一次 30。匹配 partial-order 的成交快照后应为 used=30、partial-order=40、other-order=20，可用量仍为 `100-30-40-20=10`。实际两个预留都变为 40，可用量变成 -10。

第二组输入：余额 200，partial-order=70、unknown-order=50，后者订单状态为 unknown。应用相同原始快照 SQL 后，unknown 状态仍在，其占用却由 50 降到 40。没有取得该 unknown 订单的释放证据便少保留 10，不满足候选 A T7 的未知占用保留要求。

根因：更新没有订单/预留标识条件，也没有 snapshot cursor 对齐判断。原实验应用快照时只有一个 reservation，之后才插入 unknown 订单，故不会暴露交互问题。

**证据限制：** a.ts:175 是 suite 内嵌的单场景 fixture SQL，不是通用 `record_account_snapshot` 实现。本次证明这条实际更新语句不能推广至多 reservation/unknown 共存；不把它报告成未实现的产品快照 API 已遭利用。没有运行乱序快照、多个账户或真实交易所成交。

## 通过的检查与未覆盖项

| 范围 | 实际观测 | 边界 |
| --- | --- | --- |
| unknown 单独恢复 | 原入口两轮 recover 后 hidden、never-sent 仍 unknown，总占用 10，发送仅 2 次、重复发送 0 | 只在后续无快照改写的夹具里成立；不能抵消 F2 |
| 部分成交单 reservation | 原入口重复 fill 只计 30；快照前后 available=30，额外 31 被拒绝 | 不证明一般 snapshot cursor 或订单匹配 |
| timer 提前恢复 | 对未来三个 task 执行真实 resume，effects=0 | 仅检查未来 deadline 的过滤 |
| timer 到期恢复与重复执行 | 等待到期后另启 resume 两次，followup/sync done，model paused，effects=2 | 实际原入口也完成 schedule 后 SIGKILL 与重启恢复 |
| 到期自动唤醒 | 第一次 resume 退出，等到到期后三个任务仍 due | PoC 是一次性扫描，未实现常驻调度器；列为覆盖缺口而非缺陷 |

单列的 PoC 未覆盖：两个任意 payload 经正式批准入口的 hash 绑定；身份与拒绝/修改竞争；快照 cursor 陈旧/乱序与成交归属；unknown 与多账户抵押资源；交易所查询错误、延迟请求与最终未执行证明；常驻 timer 调度、并发 claim、模型恢复后 paused 重启、周期任务、时钟跳变。未对这些项目制造运行证据，因此没有登记为已验证缺陷。

## 丢弃项、清理与交付

当前审查者保留 2 类运行发现，把“没有自动 timer 唤醒”这一项排除出缺陷清单：它超出该一次性 resume PoC 已实现的职责，属于覆盖缺口。没有任何子代理结果，不存在“代理未运行却算已审”的情况。F1 的任意 payload 端到端说法和 F2 的完整产品漏洞说法均未作出。

执行 `shasum -a 256 experiments/architecture/a.ts` 与脚本记录一致。执行 `find experiments/architecture -maxdepth 1 -name '.a-run-*'` 无输出。审查脚本 finally 删除其临时模块、SQLite、WAL/SHM 所在独立目录并断言不存在。未删除预存文件，未访问 `.local/` 内容或凭据，未真实交易；只有原实验的 loopback 假交易所。交付仅新增本报告及 `experiments/architecture/interrogate.ts`。
