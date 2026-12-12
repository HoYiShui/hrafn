# src/bootstrap

进程角色装配入口，不是业务模块。`options.ts` 使用 Zod 解析角色参数；`main.ts` 的 `--help` 可用，任何合法角色组合均在启动前整体拒绝，非零退出并报 bootstrap not implemented。core/agent/reconciler 的入口函数均未实现，不建立连接或创建数据库。未来 core 组装交易发送能力；agent 可以使用 LLM 配置但不持交易所凭据；reconciler 只读交易所、通过 trading/store 写核对事实。
