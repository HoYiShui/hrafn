# src/agent

[advance_run](loop.ts) 通过调用方提供的 `RunStepper` 推进一次模型步骤或接续原 Run。模型请求固定当前输入，回复与工具映射一同保存。整批工具和原调用都终结后才写结果 checkpoint，随后检查能否切换输入或收尾。

[Session 对话](../../docs/SESSION_CONVERSATION.md)在模型请求前按 `seq` 纳入一批可读输入。每次请求只有一个 Active Input。整批工具沿用原绑定，迟到的文字留到后续请求。当前输入失败时，同批后续输入可保持 `pending`，待原发送者显式处理失败项后接续。

## General 对话

[General 步进器](../bootstrap/agent.ts) 每次选择一条输入。[请求](general.ts) 包含当前输入和同一来源、用户与目标最近六次有回复的对话。查询后，下一请求按原 `tool_use_id` 回填工具结果。纯文本回复也通过 core 的 [ToolRuntime](../tool_runtime/README.md) 提交。agent 不持有交易所凭据，不直接写核心业务表。

首发、重试和同一输入续轮前，agent 通过[内部通道](../adapters/http/README.md)向 core 核对权限。agent 检查返回的 scope、Run、领取代次和 Active Input。收到回包时和模型派发前都核对[实例锁](../bootstrap/README.md#进程边界)。实例失效时丢弃旧决定，等待当前 core 授权。新 core 明确拒绝时，未处理输入保留在原 Run，后续请求不再发送其正文和历史。未完成的步骤和 Run 失败，Job 进入 `dead_letter`。后续输入可以启动新 Run。

如果请求已保存，最后一次检查拦截了派发，`model_calls` 将状态设为 `failed`，`error_json.kind` 记为 `not_dispatched`。该次不追加失败 checkpoint，不占用模型尝试次数。重新获准后沿用原请求。已交给 `fetch` 的在途请求无法撤回。

同一输入默认最多执行 12 个模型步骤。FRASER 长正文在同一 Run、同一输入内每成功续读一个不同的起始位置增加一步，最多增加 24 步。失败和重复位置不增加预算。下游返回错误、超时或断连后，用户可修正配置、重试或换模型。只有进程中断等未记录最终结果的情况沿用原步至多三次的恢复预算。重启发现仍为 `running` 的模型请求时，agent 先记录 `response_lost`，用同一步骤的持久 checkpoint 核对剩余次数。次数用尽或回复截断时，Run 失败，原输入保留为 `pending`。详见[恢复测试](../../tests/recovery/README.md#06-general-回放)。
