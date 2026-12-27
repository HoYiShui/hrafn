# Personal 主动简报验证

目标是让用户打开「今日」就能核对晨报、晚报、周复盘和新增进展，知道哪些来源仍有权限、哪些数据不足，并能反馈、回查和管理提醒。

## 已观察到的行为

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
