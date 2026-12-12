# src/agent

[advance_run](loop.ts) 通过调用方提供的 `RunStepper` 推进一次模型步骤或接续原 Run。模型请求固定当前输入，回复与工具映射一同保存。整批工具和原调用都终结后才写结果 checkpoint，随后检查能否切换输入或收尾。

[General 步进器](../bootstrap/agent.ts) 每次选择一条输入。[请求](general.ts) 包含当前输入和同一来源、用户与目标最近六次有回复的对话。查询后，下一请求按原 `tool_use_id` 回填工具结果。纯文本回复也通过 core 的 [ToolRuntime](../tool_runtime/README.md) 提交。agent 不持有交易所凭据，不直接写核心业务表。

同一输入最多请求 12 个模型步骤。单个步骤累计三次已记录的模型失败或丢回包后，Run 失败，原输入保留为 `pending`。后续输入可以启动新 Run。详见[恢复测试](../../tests/recovery/README.md)。
