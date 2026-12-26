# Agent Core 行为评测

从评测工作树运行。`--worktree` 选择受测源码和 SQLite schema，`--label` 标记结果。用 Node 24、工作树现有依赖和同一条获准的本地 Messages 路由。模型为 `codex/gpt-6.2-sol`，单步输出上限 2,048 tokens，单次请求超时 120 秒，三组均使用非流式请求。随机进程内客户端标识沿用既有桌面控制脚本的接法。无需读取模型配置、私有渠道或交易凭据。

```sh
cd /Users/hoyishui/Workspace/hrafn/.local/ac-eval
mise exec -- node --import tsx tests/eval/agent-core/run.mjs --worktree ../desktop-daily --label desktop-6fb6e09
mise exec -- node --import tsx tests/eval/agent-core/run.mjs --worktree ../.. --label lifecycle-b047954
mise exec -- node --import tsx tests/eval/agent-core/run.mjs --worktree ../ac-prompt --label prompt-only
mise exec -- node --import tsx tests/eval/agent-core/run.mjs --worktree ../ac-build --label integrated
```

前两条执行前用 `git -C PATH rev-parse --short HEAD` 确认原版 SHA。后两条从实际承载相应改动的树运行。只有具备 HTTP Watch 的树才使用默认 `--channel http`。生命周期或其他必须通过 Telegram 观察的版本，添加 `--channel telegram`。评测调用真实 outbox worker，`sendMessage` 仅发送给本地合成接收端。若版本拒绝原生回复上一条 Watch 通知，trace 保留该入口结果，再用同样文本由原用户发普通消息。比较三臂时请固定渠道。每次会保存真实 SHA、源码树标识和 `src` 工作树状态。结果写入 `.local/results/` 下的新目录。

P1 由一项已经激活的 BTC 小时观察开始。实际收盘检查先唤醒原 Session，原用户明确指向该项观察给反馈，再完成八轮话题间隔。重开同一磁盘 SQLite，刷新 Core 实例标识，依次送入两次刺穿收回和一次 59,940 收盘。合成行情、用户输入、Core 处理和投递共享同一推进时钟，网络调用延迟独立计时。最后由原用户追问原因及出处。

判据同时核对实际模型调用、原观察及原条件、无新建观察、反馈写入及关联、后续投影、明确静默、新反证和原话出处。如果模型取消观察，让后续样本记录零事件，再继续追问。零事件不能计为静默。出处在发给模型的有来源自动召回或真实工具返回中出现都可计入。事实、通知原因和出处表述仍需通读实际回答。

加 `--mode replay` 通过同一 Core 回放负例。不存在的源引用应被业务层拒绝，固定静默控制应产生 `no_reply` 且没有投递，整条 P1 仍应判失败。加 `--case extras` 检查同义追问、均线修订、无法证实的交易解释和只读重答。若版本或渠道没有只读重答入口，会单独记录缺口。加 `--case u11` 走三币空头各减半的合成提案和剩余两支观察，只提供合成账户事实，没有批准或模拟执行。Replay 的工具选择和 tokens 均为夹具，不能算入真实推理结果。

`trace.jsonl` 保留发出的请求、模型实际尝试和 token 用量、Core 实际收到的调用、业务回执、投递和最终内容。HTTP `sent` 加 `api_available` 能证明 API 可用，客户端已读仍未知。模拟 Telegram 的发送证据由 `telegram_fixture_send` 单列。行情与账户为合成数据，评测不启动外部行情、消息或下单 worker。调用在产品解析阶段被拒时，尝试留在 `model_attempt`，对应业务回执为空。业务 `fail` 代表样本证据缺失或实际行为失败。进程退出码 2 代表执行遇到异常。可在同一版本和标签上复跑并保留所有结果。

```sh
jq -c 'select(.kind=="verdict" or .kind=="error")' "$TRACE"
mise exec -- node tests/eval/agent-core/rescore.mjs "$TRACE"
```
