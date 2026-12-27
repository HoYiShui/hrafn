# Personal 主动简报验证

目标是让用户打开「今日」就能核对晨报、晚报、周复盘和新增进展，知道哪些来源仍有权限、哪些数据不足，并能反馈、回查和管理提醒。

## 持仓风险、研究待办与分级静默

- `facts-process` 通过本地回放行情和独立 Core 子进程核对交易所来源时间、Core 观察时间、SOL 空头方向及 12.5% 强平距离。过期行保留时间，移除持仓和强平距离。撤回账户读授权后移除来源，读取 Today 未触发账户刷新。
- `watch` 在相同的独立 SQLite 文件上重启 Core。依据复议原始 `due_at_ms`，同一提案展示从即将到期转为已到期，各出现一条重要变化。旧摘要失效、到期确认被拒绝，创建的 Watch 和订单尝试均为 0。
- `watch-market` 用同一生产 Core 和本地市场夹具核对两条触发的 Watch。普通变化延迟到跨夜静默结束再合并，待办和采样时间可按 Watch ID 对照原会话历史。账户撤权测试同时核对重新授权不会恢复旧摘要或旧反馈。
- `tests/recovery/today.test.ts` 验证开启进展提醒并显式允许时，重要变化可在静默期出现在应用内。重启后普通变化只释放一次，恢复补报和当批独立的重要变化具有不同来源。系统通知依旧受桌面静默约束。
- 定向 Node 测试通过 15 项，包括 Chart Retest、复议来源退役和授权变化。定向 TypeScript 严格检查、3 项 Today Rust 单测及 Rust 格式检查通过。按集成要求停止本工作树的 `pnpm check`，全检由集成分支负责。
- Computer Use 对照 Alma 和 Hrafn 时，`CGSSessionScreenIsLocked=Yes`，两者的窗口截图均不可用。GPUI Metal 的 740 × 635 回放验证了静默开关、保存请求、简报反馈和原会话返回，回环服务记录 20 次读取、4 次配置、1 次已读、1 次反馈、0 次桌面聊天提交。设置帧 `today-quiet-importance.png` 为 1480 × 1270，SHA-256 `2d5e43abd3773b0f5f08f74b46f5363f508dbd129ac8c1d572febd3502bb3e73`。
- 回放使用合成来源，真实 Core 使用隔离 SQLite 单独验证。未验证解锁桌面、签名应用、系统通知权限或送达、Testnet 签名授权到期、正式群和实盘。

```sh
mise exec -- node --import tsx --test --test-reporter=tap --test-name-pattern='briefing|matching authorized|frequency feedback|quiet hours|revoked deferred|Core Today|core isolates accounts|running core retires|timer needs|HTTP chart retest with simulated market data' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/contracts/facts-process.test.ts
cd desktop
cargo build --locked --offline --features replay-gpu,progress-replay --example window
HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs target/today-frames
```

## feat/day-briefing 从 90a8986 起的 Core 验证

本次改动在 TypeScript 和 Node.js 后端。沿用现有 Rust GPUI/Ely 的「今日」「当前来源」「不相关」「有用」和原会话入口。系统通知开关、系统设置、正式实例和原会话投递配置均未改动。以下证据来自隔离 SQLite、回环 HTTP 和生产 Core。行情由测试拦截并返回合成数据，账户为临时别名。没有真实外发或交易。

### 真实 Core 与隔离时间

`tests/scenarios/watch-market.test.ts` 中两个 `Core Today` 用例调用 `start_core`。测试只在用例进程内推进 `Date`，数据库工作线程仍使用自己的时钟。测试用配置 POST 触发指定时点的检查，重启后先通过 GET 等待生产心跳推进 `checked_at_ms`，不改状态文件。时间为 UTC。

| 路径 | 可复查的结果 |
| --- | --- |
| 23 时至次日 00 时 01 分勿扰 | 新建一份待确认的系统版本，两条独立 BTC 15 分钟 Watch 在零点触发。勿扰期 0 条，重启到结束边界得到 1 条待确认和 1 条普通进展。后者含两个 `source_indices`，逐一对照 Desktop 历史的会话和 Watch ID。 |
| 降频与定时 | 对普通进展选「不相关」后重启，00 时 15 分再次触发 2 条，新增普通通知 0 条。00 时 16 分晨报统计 2 条观察，00 时 31 分晚报和指定星期的周复盘各 1 条。 |
| 恢复 | 次日 00 时 15 分恢复 1 条合并进展。再选「不相关」和「有用」，下一轮收盘再次产生 1 条合并进展。比对全部 Watch 的 `intent_json` 和 `pinned_version_id` 不变。撤回两条 Watch 后旧反馈为 409。跨两日重启只增加 1 条补报，再查无新增，订单尝试数为 0。 |
| 撤权 | 通过账户读取授权和原会话绑定确认产生一条缺少有效持仓观察的独立提醒。撤权后来源数由 1 变 0，再授权后为 1。两次旧摘要均无法复核、无来源索引，提交旧反馈均返回 409。 |

`tests/scenarios/watch.test.ts` 另用真实 Core 子进程验证证据更正和反证各产生一条重要变化，不复制原文，撤回依赖后均失效。两个复议和两种复查的 Today 消息 ID 与原会话已发布记录一致，系统版本失效后全部移除。此组使用本机自然计时和临时数据库。

`tests/recovery/today.test.ts` 的运行时用例另测同一批中的不同会话、不同标的、静音、失效、执行和复议分级，以及仅剩次要来源时拒绝将反馈转给它。该组的执行回执是合成条目。已有子进程恢复测试手动回拨临时状态文件的游标，和上述启动心跳测试分开计证。

### 规则与尚未覆盖的部分

- 「不相关」对普通进展的首条来源生效。同会话同类进展 24 小时内不再单独提醒，仍可在当前来源和定时简报查看。Watch 另按触发类型和标的区分。有效原通知选「有用」提前恢复。重要变化及定时简报的反馈只作记录。调频只影响 Today，未修改 Watch、原会话发信或交易确认。
- 合并摘要列出当前可核对的编号，现有快捷按钮仍指向一个来源，其他来源从编号对应的当前来源进入。内容更替、撤权或过期后重新匹配，无法复核的原文不保存。Today 仍是快照，检查之间消失的短暂触发、被后续采样覆盖的旧证据及超出页面上限的内容可能遗漏。补报不保证重建完整离线历史。
- 执行读取沿用 Desktop 历史的账户和路由校验，只纳入近七天本地 HTTP 已可用的回执。本次没有构造订单或检验真实成交、保护单、交易所、Telegram、签名应用、系统通知或原生窗口点击。没有修改桌面代码，下文 Metal 记录来自先前验证。
- 仅跑定向，合计 13 个测试通过，严格 TypeScript 检查覆盖改动的测试入口及依赖。未运行全仓 `pnpm check`。

```sh
mise exec -- node --import tsx --test --test-concurrency=1 --test-name-pattern='briefing|matching authorized|frequency feedback|revoked deferred|Core Today|HTTP chart retest with simulated market data|CAS appends corrections|Session dialogue pages|running core retires obsolete' tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts tests/scenarios/session-dialogue.test.ts
mise exec -- pnpm exec tsc --noEmit --pretty false --target ES2024 --lib ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess tests/recovery/today.test.ts tests/scenarios/watch-market.test.ts tests/scenarios/watch.test.ts
```

## 先前的原生回放与验证

- 锁屏下使用原生 GPUI 客户区事件与 Metal 帧，独立回环服务提供合成来源，摘要调用生产 `record_briefing_check` 和 `get_briefing_inbox` 生成。各类通知分别展示，回放没有模拟连续收件顺序。最终运行有 19 次今日读取、4 次设置、1 次已读、1 次有用反馈，无聊天提交。轮询次数会随运行时间变化。
- 740 × 635 窗口中，晨报显示盘中观察待确认、账户数据缺口和回查提案的询问。周复盘显示 1 轮、来源 2、结束时间、未统计盈亏和执行偏差问题。对应帧为 `today-brief`、`today-weekly`，另有 `today-evening`、`today-update`。
- `today-feedback` 保留未读并显示已选反馈。`today-denied` 对应 HTTP 403，回放断言核对和反馈按钮消失。重新读取成功后点击核对来源进入原会话。`today-revoked` 与延迟响应断言覆盖来源撤回和关闭面板后旧请求返回。
- 隔离 Core 测试独立验证了 401、配置冲突、离线补报、已读及反馈的重启持久性。运行时测试验证静默跨夜、过期和来源替换、旧通知无指纹、撤回及关闭进展提醒。模拟 Watch 场景验证从采样到撤回。Rust 测试覆盖未读、静默边界、显式开启系统通知及首次读取不补发。

## 定向复跑

在仓库根目录运行下列命令。最后一个命令的末参数为本地帧输出目录。

```sh
mise exec -- pnpm typecheck
mise exec -- node --import tsx --test tests/recovery/today.test.ts
mise exec -- node --import tsx --test --test-name-pattern='HTTP chart retest with simulated market data' tests/scenarios/watch-market.test.ts
cd desktop
mise exec -- cargo test --offline today
mise exec -- cargo build --offline --example window --features replay-gpu,progress-replay
HRAFN_REPLAY_TODAY=1 mise exec -- node scripts/replay-personal.mjs target/today-frames
```

## 尚未验证

系统持续锁屏，未在解锁桌面从 Alma 逐步操作到 Hrafn，未验证真实鼠标、签名应用和系统通知权限或送达。回放构建排除了真实通知调用。系统通知默认关闭，依赖桌面端 Personal 轮询，只提供通用提示。Core 重启测试与原生回放分开进行。未连接正式实例，未对外发送，未跑全检。
