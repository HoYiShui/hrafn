# Agent Core 行为评测

从评测工作树运行。`--worktree` 选择受测源码和 SQLite schema，`--label` 只标记结果。用 Node 24、工作树现有依赖和同一条获准的本地 Messages 路由。模型为 `codex/gpt-6.2-sol`，单步输出上限 2,048 tokens，单次请求超时 120 秒，三组均使用非流式请求。随机进程内客户端标识按既有桌面控制脚本的接法生成。无需读取模型配置、私有渠道或交易凭据。

```sh
cd /Users/hoyishui/Workspace/hrafn/.local/ac-eval
mise exec -- node --import tsx experiments/agent-core/run.mjs --worktree . --label desktop-6fb6e09
mise exec -- node --import tsx experiments/agent-core/run.mjs --worktree ../.. --label lifecycle-b047954
mise exec -- node --import tsx experiments/agent-core/run.mjs --worktree ../ac-prompt --label prompt-only
mise exec -- node --import tsx experiments/agent-core/run.mjs --worktree ../ac-build --label integrated
```

前两条执行前用 `git -C PATH rev-parse --short HEAD` 确认原版 SHA。后两条从实际承载相应改动的树运行。每个 trace 记真实 SHA 和 `src` 工作树状态。可对同一组版本交错复跑，结果会分别保存至 `.local/results/` 下的新目录。

P1 使用一项已激活的 BTC 小时观察。实际收盘检查先唤醒原 Session，HTTP 原用户明确指向该项观察给反馈，再完成八轮话题间隔。重开同一磁盘 SQLite，使用新的 Core 实例标识，依次送入两次刺穿收回和一次 59,940 收盘。最后让原用户追问原因及原话出处。判据同时核对实际模型调用、反馈写入及 Watch 关联、后续投影、完成状态与明确静默、HTTP 可用投递与出处。事实和归因仍需通读实际回答。模型自由选择工具，资料不足也照实留底。

加 `--mode replay` 用独立负例响应通过同一 Core。不存在的源引用应被业务层拒绝，固定静默控制必须产生 `no_reply` 且没有投递；整条 P1 仍应判失败。加 `--case extras` 分别检查同义追问、均线修订、无法证实的交易解释、只读重答。若版本没有只读重答入口，会单独记录 capability 缺口。Replay 的工具选择和 tokens 均为夹具，不能算入真实推理结果。

`trace.jsonl` 分别提供 `request`、`model_attempt`、`core_tool_attempt`、`business_receipt`、`turn_result` 和 `verdict`。只看 HTTP outbox `sent` 加 `api_available` 能证明 API 可用，客户端已读仍未知。行情是合成数据，没有启动外部行情、Telegram 或下单 worker。用 `jq -c 'select(.kind=="verdict" or .kind=="error")' 路径/trace.jsonl` 看门槛与基础设施错误。`fail` 代表样本证据缺失或实际行为失败。退出码 2 代表执行没走完。可在同一版本和标签上复跑，保留两次结果供对照。工具调用在产品解析前被拒绝时，原始模型尝试仍在 `model_attempt`，对应业务回执为空。
