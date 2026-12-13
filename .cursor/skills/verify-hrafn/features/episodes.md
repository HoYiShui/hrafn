# 交易轮次和回顾

从仓库根目录按[验证入口](../SKILL.md#launch)准备离线依赖。回放只在回环地址使用临时库和本机模拟器。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify episodes
```

## 核对三币同轮

[三币场景](../../../../tests/scenarios/episodes.test.ts)启动独立 core、核对进程和模拟器。合成账户从空仓开始，分别建立 BTC、ETH 和 SOL 空仓。每笔都比对原始接收、客户端订单标识和落库成交。

1. 用 `facts <session_ref> --refresh` 读一次仓位，让三项买入回补各引用同一份账户观测，比例均为 `0.5`。一起确认，重投原确认，核对每笔成交后的三个余量。
2. 依次退出剩余仓位。只平 BTC 或只剩 SOL 时仍为 `ongoing`。全部核实平仓后，`session <session_ref>` 的 `episodes` 中该轮为 `ended`，`context.records` 出现一条 `recap`。根据 `episode_ref` 关联参与和结束依据。
3. 开始第二轮。暂缓和拒绝升级均不改变默认版本，旧批准不能复用。独立确认新提案，第二轮继续使用原版本，第三轮使用新版本。

## 让回顾暂停并恢复

[暂停夹具](../../../../tests/scenarios/paused-recap.ts)在第一件回顾任务已经领取后挂起生成。每次平仓后发送新输入，核对接收顺序、回执和独立只读连接看到的记录。随后由原发送方撤回测试输入，以便继续下一轮。此处测量输入从发出到可读的时间，不计模型答复。

强制结束挂起的 core，重启正常入口。每个已结束轮次应有一个成功任务、一份回顾、一份工具回执和一条 HTTP 投递记录。再次重启，逐条读取原输入回执并比较投递标识。HTTP 的 `sent` 表示结果已可查询，Telegram 的实际送达另验。

默认入口和专项各回放两条场景，暂停测试运行两轮。二十轮负载单独运行。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 pnpm test:episodes-load
```

查看每个 `round` 的 `sent_at_ms`、`received_at_ms`、`acknowledged_at_ms` 和 `readable_at_ms`。独立读取在收到回执之后执行。`readable_at_ms` 是首次观察到提交的时间上界。`elapsed_ms` 使用同一进程的单调时钟。若新输入须等回顾恢复才能提交，本次不通过。只保留脱敏计时、退出码和计数。详见[轮次手册](../../../../docs/TRADING_EPISODES.md)。
