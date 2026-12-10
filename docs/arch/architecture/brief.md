# 架构设计实验

状态：综合设计已形成、待最终验收，2026-12-07。见 [导航](README.md) 与 [综合设计](design.md)。本轮局部验证与审查已完成，等待用户设计验收。完整 Sketch / Verify 仍未完成。原始两类失败证据保留于 [审查报告](interrogate.md)；a.ts 已绑定实际 payload hash 与展示/原批准，快照仅更新目标订单 reservation，直接调用真实函数的回归与 A 均退出 0。完整产品、真实模型、渠道及交易所未验证；pi 环境阻塞未运行，不能判其缺陷。交付设计与局部实验依据，停在完整产品实现之前；不表示任何 AC 全系统通过。

## 目标与依据

PRD.md 与 docs/golden-traces/first-trade.md（基线 13476f0b00af30b33e3dc5656caa1cf40198b068）是冻结的业务 ground truth。用户负责提供 context 与验收，设计者负责细节与验证，不要求用户逐表确认。默认 TypeScript；Python 仅在具体 tradeoff 有利时使用。Rust Ely/GPUI 主入口、Telegram 远程入口、独立常驻后端已定。旧文档 Python 默认被本次用户明确决定取代，其余业务不得自行收缩。

架构设计应确定组件职责、数据所有权、数据与控制流、正常和失败后的行为，并通过关键场景与针对性实验为实现留下明确接口和约束。此前聊天中的表设计全部是候选，不是已采纳架构。

## 参考

- https://claude.com/resources/articles/building-always-on-agents
- https://www.anthropic.com/research/components-of-agent-memory
- LofiSu/LofiBot，已研究提交 a4e94e97c9ed3d48d03457334cf69cec35789bbc；尤其 docs/ANTHROPIC_AGENT_MEMORY.md、inbox/timer/outbox/memory 实现。
- pi 官方规范仓库 earendil-works/pi，前次研究提交 00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88。前次研究报告称包含 pi-ai、agent-core、coding-agent 与独立 pi-durable；依赖选择必须重新核实实际可获取内容，不把报告当实验。
- /Users/hoyishui/Workspace/agent-harness-backend，本地 HEAD 2a16fdb9ac25da3753c088290b3ea3e85502ac73。只读，不动其分支和用户改动。参考 checkpoint、tool execution、未知结果核对；不搬入客服/Evolve 或 PostgreSQL 假设。

## 阶段

- [x] Ground：既有 PRD、first trade 与参考项目研究，设计候选仍须自行读原文。
- [x] Sketch / Frame：固定范围与可检查交付，见本 brief 与 design.md。
- [x] Sketch / Fan out：A 应用单库、B 外部 durable runtime 两套候选已形成；本次综合复用既有候选，不重启生成。
- [x] Sketch / Cross-judge：独立静态评分与红旗审查已记录于 review-comparison.md，不等于独立运行验收。
- [x] Sketch / Pick：完整读两份候选后选择 A 的单库和所有权；不采纳固定九表目标。
- [x] Sketch / Graft：适配 B 逐腿执行、提交 attempt、任务版本与恢复契约；补工具输入和批准来源，拒绝双权威调度。
- [x] 本轮局部验证：A 与直接调用真实实现的正确行为回归已实际通过，精确命令、stdout 与退出码见 [实验报告](experiments.md)。
- [ ] Sketch / Verify（全量）：综合契约仍有未验证项；pi 依赖前置受环境阻塞、恢复未运行，不能算通过。见 [AC 覆盖与关键验证](design.md)。
- [x] Interrogate：两类反例已保留原始证据、修复并复验；当前线程直接完成局部审查闭环，不声称多模型共识或完整产品通过。
- [ ] Agree：design.md 与 README.md 已形成验收包，待最终用户验收，不要求逐表裁决。
- Implement：本轮跳过完整产品实现，只允许有明确假设的 PoC。
- Scrap：若实验否定核心假设，回到候选设计，不用补丁掩盖。

throughput checkpoint: 两个隔离的候选文档并行；随后按选定风险运行小型 PoC，生成者与审查者分离。候选目录为 docs/architecture/candidates；可复跑 PoC 位于 experiments/architecture。不得运行真实交易、发送外部消息、读取密钥或修改参考仓库。临时数据库与安装产物须清理；实验源代码和说明是交付物。

## 验收范围

需有模块图、调用方接口与类型草图、持久化所有权/关键表字段/事务、first trade 两段逐步映射、AC-01 至 AC-29 覆盖矩阵、复用决策及来源、可运行实验和局限、设计决策记录。

重点：持续假设与多 run，General/Topic/GPUI 同一身份，系统确认不同于订单批准，多币约半仓与基准忠实换算，未知提交先核对，重复批准去重，跨 session 账户并发与抵押范围，外部交易只同步事实，部分成交/保护状态，后台跟进和静默结束，主观语义由模型理解且不引入 gate，memory 不修改安排与授权，来源和可知时间边界。

不要求本轮证明全部产品已实现。每条结论标为文档/源码观察、已运行实验、未验证或不适用；没有发现不等于验证成功。无真实模型测试则不得声称意图理解和提醒质量通过；无真实渠道/交易所验收则不得声称对应接入通过。
