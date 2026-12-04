# hrafn

hrafn 是服务个人主观交易的持续协作 agent。它围绕一桩交易假设理解意图、整理并确认交易系统，获取可用行情与账户 context，主动提醒相关变化，记录讨论理由和未来分支。市场分歧与证据不足需要如实分析，由用户知情决定；具体账户操作仍须独立批准，并检查必要执行事实。

规划中的 Python agent 后端在另一台个人电脑或云端常驻，负责工具、监控、memory、执行状态与权威数据。Rust + Ely / GPUI 桌面端作为主交互前端，Telegram 保留远程交互与通知入口，两端共享同一假设 session 和批准对象。关闭桌面不停止后端已确定的跟进。

当前仓库仅有文档与样本，尚未实现原型。阅读入口为 [产品需求 PRD](PRD.md)、[技术选型 TechStack](TechStack.md) 和 [演进方向 ROADMAP](ROADMAP.md)。[第一桩交易参考 session](docs/golden-traces/first-trade.md) 区分真实历史证据、推导数据与模拟交互；其中 if 线是共同设计的假设分支，止于模拟批准，不能当作历史成交或真实接入验收。
