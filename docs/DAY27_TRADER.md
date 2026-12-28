# 私有交易会话中的「我常提前入场吗？」

基线 `e83786a` 已有 General 的 `entry_review`、逐笔复盘、私有会话笔记纠正和撤权。原 TradingSession 只投影词面相关笔记，没有入场分母。本次沿用同一回顾计算，单独投影 `context.personal_memory.entry_timing`，不带订单列表和执行偏差明细。时间窗截止于 HTTP 输入接收时刻，默认向前推三个 UTC 日历月。历史读取按原窗口和当前授权复算。统计读取只使用用户发言，避免校验助手历史时再次递归读取这些回答。

## 复现

在独立工作树根目录运行，使用 Node 24.13.1 和已有依赖。第三条需要本机 `127.0.0.1:11434` 已有 `qwen3:0.6b`。无需项目 `.env` 或交易凭据。

```sh
node --import tsx --test --test-concurrency=1 tests/scenarios/entry-review.test.ts tests/scenarios/trader-memory.test.ts tests/scenarios/personal-memory.test.ts tests/contracts/model-prompt.test.ts tests/recovery/session-context-replay.test.ts
../../node_modules/.bin/tsc --project tsconfig.json
HRAFN_ENTRY_OLLAMA=1 node --import tsx --test --test-name-pattern='private session entry timing' tests/scenarios/entry-review.test.ts
```

原有场景及新增场景合计 19 项通过。默认新增场景检查隔离 Core、HTTP 和库中投影，不启动模型。旧 `trader-memory` 通过 loopback 脚本驱动 Agent 的自然语言更正和工具刷新，另核对无可判定样本时最终结果为频率未知，含第 3 版判断、反例和更正链接。原有验证记录见 `PERSONAL_MEMORY_VERIFICATION.md`。

第三条启动真实 Core 和 Agent，临时 HOME、配置、端口和 SQLite 随测试清理。`/v1/sessions` 创建会话，系统版本和账户绑定走 HTTP 审批。沿用既有建样方法，在隔离库直接放入虚构账户、观察、用户归因、起始成交和已处理的复盘原话。三笔都用 MAINNET 标签覆盖可统计路径，均为合成记录。订单尝试为零。没有交易所访问或外部投递。笔记用 `/v1/personal/memory` 创建、替换、删除。模型只接收追问，没有让模型选择写入工具。

## 实测回执

`day27-trader-final.json` 的每一项保存提问事件、会话、与 SQLite 首轮模型请求逐字段比对过的 memory、模型调用状态及原始 response_json、从 `/v1/results` 读取的 answer。重跑时每轮输出一行 JSON，ID 和时间随运行变化。临时库清理后链接不能在其他实例打开。测试在清理前逐轮读取同窗口完整回顾及三个 `review_url`，检查每个页面包含对应 `version_ref` 和 `fill_ref`。删除后再打开两条原话均返回 200。

| 同一句提问的事件 | 返回的笔记和证据 |
| --- | --- |
| `5bef9071-e3d9-4a4d-93f2-72d155f12c12` | 会话 A 显示待核实推断「推测提前入场源于追涨」v1，附复盘甲和反例乙。 |
| `51eec732-c4b4-49d8-b63f-5804ff099640` | 更正后会话 B 显示「提前入场仅是这一次试仓，动机未确认」v2，保留原话 `a4dcd126-74db-4223-ae15-5856283cb92e` 和反例 `938961fc-bbb0-4453-af97-cd77f2dec8a4`。 |
| `be0f93b7-18e2-4e4c-b773-b2601d446e2a` | 删除该判断后重问会话 B，原始请求中没有旧推断或更正正文。答复只保留独立 UTC 显示偏好及交易证据。 |

三轮 HTTP 最终答复均报告提前 1/2、未提前 1 笔、证据不足 1 项。`767120c3-d434-495f-8090-e38efc3366f4` 比约定收盘早 1 ms，`e9687f8c-8555-43a4-ae7f-02290a49e233` 恰好在收盘时，`b26e9c8e-caf2-45b6-8891-0f08c4eeafe3` 的承诺缺明确时间。单位为可归属的起始成交对应的交易回合。笔记、偏好和反例原话都不另外计数。不能推断所有交易的提前频率、决策时点或原因。撤销第一笔的账户读取授权后旧快照失效，同一输入复算只余一笔可判定。

## 推理边界

项目默认模型在外网，本次未使用。直连本机 Ollama 的首次尝试未完成，重试得到 `model_calls.status=failed`，没有足够信息定位具体协议错误。实测采用项目 Messages 通道，测试中的本机转发器只设置 `stream=false` 和 `thinking.type=disabled`，不改问题、工具、上下文和回答。Ollama 0.40.25 的模型上下文为 4096，最终三轮报告输入含缓存各约 2050 token，可能发生截断。请求入库不保证模型读完全文。

`day27-trader-receipts.json` 保留较早的独立试验，当时笔记没有附原话，尚未加最终答复格式化。模型遗漏分母并把追涨说成主要原因。最终试验也不能证明模型能独立算准比例。对于匹配的独立中文频率问题，Core 在正常回复完成时从已校验的快照生成 HTTP 最终文本，保留原始模型回执。复合问题、澄清和记忆写入失败沿用原处理。仍需模型完成正常回复。未覆盖实时流式预览、真实市场、生产模型、实模自动纠正、所有问法或大规模历史的时延。
