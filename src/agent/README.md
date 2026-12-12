# src/agent

[advance_run](loop.ts) 通过调用方提供的 `RunStepper` 推进一次模型步骤或接续原 Run。模型请求固定当前输入，回复与工具映射一同保存。整批工具和原调用都终结后才写结果 checkpoint，随后检查能否切换输入或收尾。

[恢复测试](../../tests/recovery/README.md) 使用离线步进器。真实模型、上下文组装和 core 的 ToolRuntime 尚未接入。agent 不持有交易所凭据，不直接写核心业务表。
