# src/runtime

归属持久输入、任务认领、Session/Run 编排、Sweeper 和到期扫描。未来依赖 contracts/store 及明确业务接口；交易规则归 trading，消息交付归 delivery，不把领域逻辑收进 runtime，也不新增微服务。当前未实现。
