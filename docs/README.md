# 文档索引

当前可运行 core 与 agent，通过 HTTP、CLI 和 Telegram 使用已接入的功能。General 和 Session 都支持模型对话。授权用户在已授权的新普通 Topic 直接发第一条消息即可[创建 Session 并对话](SESSION_CONVERSATION.md#在-telegram-继续讨论)。General 用于全局对话。单独运行 core 仍能通过 HTTP 或 CLI 保存结构化讨论和发送固定提醒。各项本机回放、真实渠道联调和待验范围见[后端实施计划](BACKEND_PLAN.md)。

## 现行文档分工

| 入口 | 权威范围 | 当前阶段 |
| --- | --- | --- |
| [产品定位与下一阶段路线图](PRODUCT_DIRECTION.md) | 为什么优先做交易场景、四个产品方向和下一步试用场景 | 2026-12-27 更新选区研究、样本回放和自定义计算的可用范围 |
| [后端实施计划](BACKEND_PLAN.md) | 合入依赖、调试 CLI 和分项验收 | 分开记录代码交付与真实环境验证 |
| [09 持续跟进操作手册](SESSION_WATCH.md) | Watch、固定提醒、复议和结构化讨论 | 已有本机回放与 Telegram 客户端退出联调，待用户评阅 |
| [09b Session 对话与恢复](SESSION_CONVERSATION.md) | 原话题回复、CLI 收件与结果、失败恢复和澄清 | 验收进度见[实施计划](BACKEND_PLAN.md#09b-同一-session-自由对话) |
| [图表选区研究](MARKET_STUDIES.md) | 选区取样、后台任务、结果回读、追加与取消 | Desktop 交易会话、真实行情、远端恢复及离线复算已验 |
| [10 提案与独立批准](ORDER_PROPOSALS.md) | 封存展示、原 Topic 选择、API、CLI 与回放证据 | 本机合成回放通过，真实渠道与模型待验 |
| [PRD](PRD.md) | 产品目标、范围、行为与验收要求 | 产品定义，不代表实现完成 |
| [DomainModel](DomainModel.md) | 对象身份、生命周期、职责与跨对象约束 | 领域设计草稿 |
| [UsageScenario](UsageScenario.md) | 参考场景、作者证据与模拟交互边界 | 阅读版，不是历史成交或接入验收 |
| [UseCaseAnalysis](UseCaseAnalysis.md) | 代表交互路径、PRD 对应关系与验证缺口 | 行为推演，不穷尽验收分支 |
| [Architecture](Architecture.md) | 模块职责、运行协议、并发、事务与恢复 | 系统设计，运行实现待验证 |
| [TechStack](TechStack.md) | 已定技术选择、候选依赖与接入限制 | TypeScript + Node.js 基线，候选依赖不等于已采纳 |
| [术语表](glossary.md) | 现行 canonical vocabulary 与代码定位 | 词汇映射，不新增行为 |
| [持久化设计](PERSISTENCE.md) | 物理存储取舍、读写责任和事务核对 | DDL 与协议设计说明 |
| [schema.sql](../src/store/schema.sql)、[protocols.ts](../src/contracts/protocols.ts) | 可检查的表约束和声明协议 | 已接入的行为见对应测试和操作手册 |
| [ROADMAP](ROADMAP.md) | 后续演进方向 | 不自动扩大首版范围或承诺交付时间 |

产品决策以 PRD 为依据，领域语义看 DomainModel，运行协议看 Architecture，物理设计看持久化文档与 SQL、协议文件。若存在矛盾，定位具体条款和受影响行为后确认，不按文件日期覆盖产品决策。

开发命令见根目录 [README](../README.md#开发验证)，协作规则以 [AGENTS.md](../AGENTS.md) 为准，函数命名与提交规范见 [AGENTS_DEV.md](../AGENTS_DEV.md)。文档内的建议代码目录以仓库根目录为起点，不因本文档迁入 `docs/` 而改变代码位置。

代码布局见[当前目录](../README.md#当前目录)。`src/` 保存 DDL 和协议，[持久化设计](PERSISTENCE.md) 说明读写责任。`tests/db/` 和 `tests/contracts/` 验证数据库约束、类型及启动参数。复现命令见[恢复测试](../tests/recovery/README.md)和[场景测试](../tests/scenarios/README.md)。

## 本地参考与证据边界

旧版交互式架构总览仅在保留该文件的本机可查看，已被 Git 忽略，不随 clone 提供，不作为版本化权威。运行设计以 Architecture 文字稿为准。本地 `experiments/` 也不构成当前实现基线。

UsageScenario 保留既有历史记录、用户陈述、推演和模拟设定的区别。原始附件不随当前版本提供，正文不是完整原始证据；无法从当前仓库复核的细节不是本次独立验证的事实。
