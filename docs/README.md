# 文档索引

当前已有产品与系统设计、SQLite DDL、声明协议、定向验证与 init 目录骨架。启动参数 parser 使用 Zod，角色入口明确未实现，尚无正式业务 handler 或 runtime。文档中的代表路径、类型声明和测试通过均不等于产品验收，真实模型、渠道、交易所接入与故障恢复仍须验证。

## 现行文档分工

| 入口 | 权威范围 | 当前阶段 |
| --- | --- | --- |
| [后端实施计划](BACKEND_PLAN.md) | 合入依赖、调试 CLI 和分项验收 | 分开记录代码交付与真实环境验证 |
| [09 持续跟进操作手册](SESSION_WATCH.md) | Watch、固定提醒、复议和结构化讨论 | 已有本机回放与 Telegram 客户端退出联调，待用户评阅 |
| [PRD](PRD.md) | 产品目标、范围、行为与验收要求 | 产品定义，不代表实现完成 |
| [DomainModel](DomainModel.md) | 对象身份、生命周期、职责与跨对象约束 | 领域设计草稿 |
| [UsageScenario](UsageScenario.md) | 参考场景、作者证据与模拟交互边界 | 阅读版，不是历史成交或接入验收 |
| [UseCaseAnalysis](UseCaseAnalysis.md) | 代表交互路径、PRD 对应关系与验证缺口 | 行为推演，不穷尽验收分支 |
| [Architecture](Architecture.md) | 模块职责、运行协议、并发、事务与恢复 | 系统设计，运行实现待验证 |
| [TechStack](TechStack.md) | 已定技术选择、候选依赖与接入限制 | TypeScript + Node.js 基线，候选依赖不等于已采纳 |
| [术语表](glossary.md) | 现行 canonical vocabulary 与代码定位 | 词汇映射，不新增行为 |
| [持久化设计](PERSISTENCE.md) | 物理存储取舍、读写责任和事务核对 | DDL 与协议设计说明 |
| [schema.sql](../src/store/schema.sql)、[protocols.ts](../src/contracts/protocols.ts) | 可检查的表约束和声明协议 | 设计产物，无正式 handler 或 runtime |
| [ROADMAP](ROADMAP.md) | 后续演进方向 | 不自动扩大首版范围或承诺交付时间 |

产品决策以 PRD 为依据，领域语义看 DomainModel，运行协议看 Architecture，物理设计看持久化文档与 SQL、协议文件。若存在矛盾，定位具体条款和受影响行为后确认，不按文件日期覆盖产品决策。

开发命令见根目录 [README](../README.md#开发验证)，协作规则以 [AGENTS.md](../AGENTS.md) 为准，函数命名与提交规范见 [AGENTS_DEV.md](../AGENTS_DEV.md)。文档内的建议代码目录以仓库根目录为起点，不因本文档迁入 `docs/` 而改变代码位置。

init 的现行目录与命令见 [README 入口骨架](../README.md#入口骨架)。DDL 与纯协议只保存在 src；[PERSISTENCE](PERSISTENCE.md) 保存持久化说明。`tests/db/` 保存原 37 个 SQL 测试，`tests/contracts/` 保留类型正负例并独立验证启动参数。恢复与场景目录目前仅有边界说明。

## 本地参考与证据边界

旧版交互式架构总览仅在保留该文件的本机可查看，已被 Git 忽略，不随 clone 提供，不作为版本化权威。运行设计以 Architecture 文字稿为准。本地 `experiments/` 也不构成当前实现基线。

UsageScenario 保留既有历史记录、用户陈述、推演和模拟设定的区别。原始附件不随当前版本提供，正文不是完整原始证据；无法从当前仓库复核的细节不是本次独立验证的事实。
