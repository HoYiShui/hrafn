# 主线程最终复验

2026-12-07。本记录补充执行者与独立审查者的报告，固定最终实际复跑版本；不替代原始失败证据。

命令：

```sh
node --disable-warning=ExperimentalWarning experiments/architecture/a.ts
node --disable-warning=ExperimentalWarning experiments/architecture/interrogate.ts
shasum -a 256 experiments/architecture/a.ts
git diff --check
```

全部退出 0，stderr 为空。a.ts 最终 SHA-256 为 `c40bbf14eceae83f40e603d44fd73c53ae889513025195958bc0a1cbe004d07d`，与回归脚本运行时记录一致。此前执行者报告的 c6ae3b… 属较早运行版本；本次复跑覆盖磁盘最终版本，不将早前结果直接归于新版本。

实际观察：

- 12 个并发批准：operations=1，approvals=1，未提交事务效果=0。
- 工具写入后、checkpoint 前崩溃：effectCount=1，resultCount=1，checkpoint 从 0 恢复为 1。
- 100 额度下两个 70 请求：winners=1；成交 30、剩余保留 40 时可用量仍为 30，额外 31 未获准。
- 独立假交易所：两笔不同请求共 sends=2、remoteOrders=2，恢复两轮 duplicateSends=0；不可查与尚未发出但存在提交意图的订单保持 unknown。
- 批准 hash 冲突：operations=0，rejected=true，原 hash 未改。
- payload 改变被拒绝，同 payload 重放仅一个 operation；两个不同 payload 产生两个不同 hash；无展示记录被拒绝。
- 多订单 reservation：无关订单保留 20，目标订单变 40，可用量=10；无关 unknown 保留 50。
- 不存在的目标订单更新被拒绝，账户与所有 reservations 不变。
- timer 到期前 effects=0；到期后两次显式恢复 effects=2。常驻自动唤醒调度器未实现/未验证。
- 临时 SQLite 清理由脚本完成；git diff --check 无错误。

本轮交付为设计、局部机制 PoC 和独立反例整改。真实模型语义、GPUI、Telegram、两家交易所接入、掉电耐久性、完整资源结清和长期调度未获本次验证。pi-durable 构建受环境阻塞，其真实运行恢复尚未验证。
