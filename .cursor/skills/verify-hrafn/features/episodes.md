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

## 核对更正和异常恢复

`mise exec -- pnpm test:episodes` 运行轮次、回顾、仓位和人工界定专项。

- 在[人工界定](../../../../tests/scenarios/episode-manual-tools.test.ts)中比较修改前后的订单、成交修订和每条批准。只有观测时，用[仓位说明](../../../../docs/POSITION_EXPLANATION.md)核对原输入和修订链。
- 在[换绑](../../../../tests/scenarios/episode-former-binding.test.ts)中区分成交时间和查回时间。新代订单不能让旧代过期快照重新生效。
- 在[更正](../../../../tests/scenarios/episode-recap-correction.test.ts)和[来源测试](../../../../tests/scenarios/episode-bounds.test.ts)中核对历史分页、主动查询、模型上下文与重投。比较完整的来源集合，再核对模型展示的截断结果。
- 在[回顾恢复](../../../../tests/recovery/recap-boundaries.test.ts)中检查三次失租、事务末尾回滚和无效投递目标。故障会话不得阻塞其他会话。

## 让回顾暂停并恢复

[暂停夹具](../../../../tests/scenarios/paused-recap.ts)在第一件回顾任务已经领取后挂起生成。每次平仓后发送新输入，核对接收顺序、回执和独立只读连接看到的记录。随后由原发送方撤回测试输入，以便继续下一轮。此处测量输入从发出到可读的时间，不计模型答复。

强制结束挂起的 core，重启正常入口。每个已结束轮次应有一个成功任务、一份回顾、一份工具回执和一条 HTTP 投递记录。再次重启，逐条读取原输入回执并比较投递标识。HTTP 的 `sent` 表示结果已可查询，Telegram 的实际送达另验。

默认入口和专项各回放三条场景。第三项检查前一轮回顾挂起时下一条输入能否落库，运行两轮。第二项在 Telegram 限流后撤回账户读取权，确认原请求只返回不可读提示、历史隐藏旧正文、重投取消。二十轮负载单独运行。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 pnpm test:episodes-load
```

查看每个 `round` 的 `sent_at_ms`、`received_at_ms`、`acknowledged_at_ms` 和 `readable_at_ms`。独立读取在收到回执之后执行。`readable_at_ms` 是首次观察到提交的时间上界。`elapsed_ms` 使用同一进程的单调时钟。若新输入须等回顾恢复才能提交，本次不通过。只保留脱敏计时、退出码和计数。详见[轮次手册](../../../../docs/TRADING_EPISODES.md)。
