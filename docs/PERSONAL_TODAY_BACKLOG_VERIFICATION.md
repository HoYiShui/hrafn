# Personal Today 离线积压复验

基线 `73abade`。按[既有 Today 验收](PERSONAL_TODAY_VERIFICATION.md)、[W02-e](UseCaseAnalysis.md#path-w02) 及 [W11-c](UseCaseAnalysis.md#path-w11) 复验。恢复时合并多个错过的时段，重新核对来源时效和权限，保留独立重要变化、反馈和已读位置。

## 发现与修改

周日 08:00 至周一 00:10 的一次停机共 16 小时 10 分钟，跨过不同时间的晨报和晚报，并碰上同晚的周复盘。基线经 00:20 再启动，在 07:00 静默结束时生成 3 张定时卡，事件列表为 `5 weekly / 4 evening / 3 morning / 2 update / 1 update`。三张定时卡都取自同一份恢复快照。

一次检查新跨过不同时间的晨报和晚报时，Core 现在将这些时段按各类型计入一条合并补报，静默时持久保存待释放状态。同一时刻的多种简报仍可分别显示，持续运行期间各次检查分别积下的同一静默窗口时段也保留原有释放规则。原有整天间隔、同类型累计多次和旧状态恢复条件继续有效。补报匹配恢复时可核对的来源，离线期间已被覆盖或短暂出现的来源仍可能遗漏。

## 进程与持久化观测

新回归启停真实 Core 角色进程共 7 次，复用同一临时 SQLite 和 `.briefings.json`。通过鉴权回环 HTTP 提交设置、审批与反馈，直接读取持久状态确认计数。停机使用 `SIGTERM` 并等待正常退出，启动后等待生产心跳写入游标，再读 Today。

| 回放 UTC | HTTP 和持久状态 |
| --- | --- |
| 5 月 3 日 08:00 | 创建原会话的复议审批，截止 08:20。当前审批 `due`，重要通知 ID 1。将已读游标设为 1 后停机。 |
| 5 月 4 日 00:10、00:20 | 待释放计数为晨报 1、晚报 1、周复盘 1。当前审批 `expired`，新增重要通知 ID 2，旧 ID 1 的来源入口和反馈能力消失。原确认命令被拒绝，旧反馈 HTTP 409。对 ID 2 的「不相关」跨重启保留，降频状态为空。 |
| 5 月 4 日 07:00 | 仅新增 ID 3 合并补报，三类时段各 1 次。已读游标仍为 1，待释放计数清空。对 ID 3 提交「有用」后停机。 |
| 5 月 12 日 00:10、07:00 | 静默时保留已有 3 条通知，待释放计数为晨报 8、晚报 8、周复盘 1，当前审批来源为 0，ID 2 的旧反馈返回 409。静默结束仅新增 ID 4 合并补报，ID 3 的「有用」仍可读。 |
| 5 月 12 日 07:01 | 再次启动后仍是 ID 1 至 4，已读游标为 4。SQLite 中 Watch、订单尝试、非 HTTP Outbox 各 0 条。 |

关联的 Watch 回归保留 24 小时、48 小时、七天的降频判据。在第 6 天后停 Core，第 9 天恢复，释放一张 `3 / 3 / 1` 合并补报，普通进展累计仍为 3 条。第 10 天到期恢复至 4 条，提交「有用」后到第 11 天为 5 条。定时简报仍统计观察，静默中的重要变化仍独立显示，原 Watch 意图和固定系统版本一致，订单尝试和非 HTTP Outbox 均为 0。

进程回归只在隔离 Core 和 SQLite 工作线程预加载固定 `Date`，每次重启更换回放时点。HTTP、进程退出和等待使用自然计时。Watch 回归沿用原夹具，在 `start_core` 所在进程推进 `Date`，SQLite 工作线程继续使用自然时间，行情是合成数据。原有自然时钟用例另外验证了真实秒级审批截止，以及通过回拨临时状态游标构造的离线恢复。这些用例提供可重放的时段证据。自然连续多日、设备休眠、原生窗口、系统通知权限和送达仍需各自的验收。此次只改 Core 调度，复跑没有启动桌面或外部投递通道，未改系统时钟。

## 定向复跑

从本工作树根目录运行。使用 mise 的 Node `24.13.1` 和 pnpm `10.29.2`。18 项定向测试全部通过，严格 TypeScript 检查通过。全仓检查由主会话执行。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
NODE_NO_WARNINGS=1 mise exec -- node --import tsx --test --test-concurrency=1 --test-reporter=spec --test-name-pattern='Core Today|private briefing|matching authorized|frequency feedback|quiet hours|revoked deferred|HTTP and the CLI process can read|timer needs its own' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/scenarios/execution-notifications.test.ts
mise exec -- pnpm exec tsc --noEmit --pretty false --target ES2024 --lib ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess src/runtime/briefings.ts tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts
git diff --check 73abade HEAD
```
