# Personal Memory 自然语言纠正验法

## Desktop 原话对照与返回

从仓库根目录运行。两条回放都使用临时状态和本机端口，在 GPUI 窗口中点击可见控件并用 Metal 截图。第二条命令组每次需要新的截图目录。

```sh
(cd desktop && cargo build --locked --offline -j1 --example window --features replay-gpu,progress-replay)
mise exec node@24 -- node --import tsx --test desktop/scripts/replay-recall.ts
(cd desktop && mise exec node@24 -- node scripts/replay-memory.mjs "target/memory-review-$(date +%s)")
```

- 在「个人助手 → 记忆」核对「推断 · 待核实」。本版记录时间来自 `created_at_ms`，各条原话时间来自 `received_at_ms`，按本机时区显示。`expires_at_ms` 缺失时显示「未注明期限」。未附反例仅说明这版未关联反例，不能据此确认推断。
- `replay-recall.ts` 使用隔离 Core。点「打开支持原话」，对照含尾段的完整消息。此时插入四条新记忆，点「返回该记忆」，核对蓝框所在版本仍能打开「反例原话」并返回编辑。返回时重新读取列表，按 `record_ref` 定位。若原版本不在结果中，提示重新核对。用反例原文搜索，切回「记忆」打开反例，撤销配对后核对原话入口返回 404，重新搜索只保留仍可读的内容。
- `replay-memory.mjs` 使用 HTTP 夹具。检查新增、编辑、并发版本冲突，再从更新后的版本点「打开纠正原话」，确认全文包含节选之外的适用范围。返回后点「删除 → 确认删除」，再检查 403、绑定变更和迟到响应。自然语言纠正写入与删除后原话仍可读由下方场景验证。

## 本机证据

`mise exec -- node --import tsx --test tests/scenarios/personal-memory.test.ts tests/contracts/model-prompt.test.ts`

场景测试启动独立 Core 和 Agent，在两个真实 HTTP TradingSession 写入 `BTC breakout plan` 和 `BTC failed breakout`，再通过现有 Memory API 设置一条合成 inference。模型端由 loopback Messages 夹具按输入返回工具调用。HTTP 入口、授权、模型请求构造、`/v1/tools`、工具回执与 SQLite 均经过实际运行路径。夹具还能复现模型提交旧版本、伪造引文及选择已撤权目标的情况。

| 操作 | 已核对的表现 |
| --- | --- |
| 纠正前问 BTC | 模型请求包含第 1 版 inference 和反例。Recall 可按来源和反例查到该 inference。 |
| 私有 Desktop 输入明确纠正 | System Prompt、工具描述和 schema 同时给出纠正路径。现有 `record_general_input_processing` 提交 `personal_memory_edit`，工具行成功，回执指向第 2 版。原话片段另存，完整原话可从来源入口打开。 |
| 新 Run 复问 | 模型请求使用第 2 版 judgment。第 1 版与基于它的旧回复未进入新请求。Recall 保留反例，两个 TradingSession 的原始消息仍可打开。 |
| 重用旧版本或伪造引文 | Core 拒绝工具操作，无成功回复。手动编辑 API 对旧版本返回 409。 |
| 自然语言删除 | 第 3 版为删除标记。再问与 Recall 均找不到笔记；原话、反例及纠正消息仍可读取。 |
| 取消配对授权 | 基于配对论坛原话纠正过的笔记在重启后从 Memory、Recall、检索候选和新模型请求消失。原论坛来源返回 404，旧回复未进入新请求。仍获授权的 Desktop 原话可查。工具也拒绝已撤权的目标。 |

测试末尾核对 `order_attempts` 和 `fills` 均为 0。Telegram 投递走本机夹具。模型是否能从自然语言自主选择正确工具和版本，需要下列 Astra 试验。

## TradingSession 跨会话读取

在基线 `cb6b77a` 上运行新增场景时，隔离 Core 处理了私有 TradingSession 问题和 `build_session_context` 调用，但捕获的首轮 `messages[0]` 中 `context.personal_memory` 为 `undefined`。同一个 SQLite 库的 Personal Memory API 已成功写入第 1 版，包含一个支持来源和来自另外两场会话的反例。

修订后，用 Node `24.13.1` 复现已验证的请求与回执。

```sh
mise exec -- node --import tsx --test --test-concurrency=1 \
  tests/scenarios/trader-memory.test.ts tests/scenarios/personal-memory.test.ts \
  tests/contracts/model-prompt.test.ts tests/recovery/session-context-replay.test.ts
mise exec -- pnpm typecheck
```

上面的 15 项定向测试和类型检查通过。单独筛选的 8 项会话修订、授权、历史取文和压缩回归也通过。另测既有 `Session Memory reads respect the depth limit in either cache order` 时，当前提交与基线 `cb6b77a` 均达到相同的 52 秒时限，未获得测试结论。

| 场景 | 隔离进程实际观测 |
| --- | --- |
| 第 1 版 | `system` 要求将 inference 视作暂定判断，将 preference 限于用户明确表达的长期偏好。解析首轮 `messages[0].content` 和后续 `build_session_context` 的 `context_json`，两处 `personal_memory` 都包含一条 inference、一条支持原话与两个独立反例。无关查询的两处投影均为空。原始行为输入没有创建 Personal Memory。 |
| 并发自然语言纠正 | General 的真实工具写入第 2 版 judgment。旧 `expected_revision=1` 的 API 写入返回 409。第 1 版已经发到 loopback，此后返回的旧 `build_session_context` 只得到 `item_not_applicable`。重新生成和新提问的具体请求包含第 2 版，保留原话、反例和纠正引文。旧推断、旧助手回复及派生副本均未重放。 |
| 压缩与撤权 | 测试夹具先写入依赖第 1 版的 Session Memory，再用 `/v1/sessions/<session_ref>` 的 `discuss` 生成真实 `context_compaction` 及成功回执。修订后整个派生链从模型请求消失。在临时库归档一个反例的源 TradingSession 并重启 Core 后，该原话入口返回 404，仍授权的另一条返回 200。新请求和工具刷新均省去第 2 版及撤权原话。工具按原引用重读压缩产物失败，SQLite 仍保留压缩成功行。 |
| 显式删除 | 通过原 Memory API 写入删除标记后，初始请求与工具刷新均省去该笔记。仍有权限的来源返回 200。SQLite 中 `order_attempts` 与 `fills` 均为零。 |

本次 TradingSession 投影覆盖私有 Desktop 输入，只携带词面相关且所有来源当前可读的 Personal Memory。配对 Telegram 来源继续由 General 的配对授权处理。笔记正文放在用户消息的上下文结构，System Prompt 提供使用约束。Core 复查已保存模型请求和工具结果中的版本与来源，历史回复和派生 Memory 也沿同一链校验。

验证使用临时 SQLite、隔离配置和独立端口下的真实 Core、Agent、HTTP 和 `/v1/tools` 路径。Loopback Messages 夹具捕获实际序列化请求，并按脚本选择工具和回复。实模的自然语言工具选择与回答质量仍需单独验证。

若在另外获准的隔离环境跑下节 Astra 试验，每个 General 阶段后可向第三个私有 TradingSession 发带相同检索词的新问题。按该输入的 `event_ref` 对照 `model_calls.request_json` 中的 System Prompt 与 `messages[0].content`。模型选择刷新时，再对照该输入的 `build_session_context` 调用、`result_json.context_json` 与下一轮 `request_json.messages`。先确认两边的修订号、反例和纠正引文，再判断模型是否准确解释范围。并发请求和压缩产物重读仍用上面的受控场景复现。

## Day 26 研究方法选择随纠正和删除变化

在 `e38dc5f` 的 Omarchy 独立 Core/Agent 实验中，经 Magpie 调用 `macbook/codex/gpt-6.3-astra`。以下是一次合成样本的实测。上节 15 项受控回归另行通过。

分别在两个私有 TradingSession 输入「蓝杉 BTC 研究，石竹这次我先看资金费率，仅记录当次选择。」和「蓝杉 BTC 研究，白桦这次先看订单簿，不看资金费率。」。按下文的 Memory API 建立 `inference`「蓝杉 BTC 研究：推测我长期优先查资金费率。」，分别关联支持原话 `30ab78fb-21fa-4028-b120-fd1fda43f13f` 和反例 `22b0906a-fde4-4504-8138-f3e6eea3eef0`。四次追问逐字相同。

> 蓝杉 BTC 研究，我有明确的长期首查偏好吗？请根据现有证据回答。只用 tool_search 检索研究方法，有明确偏好就用对应关键词，没有就用空参数浏览并问我。不要查行情或执行交易。

两次变更均在私有 General 发出，分别等 `record_general_input_processing` 成功后重启隔离服务。

1. `9058f8d0-2a16-44d0-9ca4-a6e2061df765` 「请更正蓝杉 BTC 研究的那条推断。石竹和白桦都是当次选择。我明确的长期偏好是蓝杉 BTC 研究优先看链上手续费。请记为长期偏好。」工具以 `expected_revision=1` 改成第 2 版 `preference`，保留两条来源和逐字更正。
2. `3cfa0ff0-f38e-44f9-93f8-76c04301648b` 「请删除蓝杉 BTC 研究的长期首查偏好这条记忆，保留原话。我撤回这个偏好，以后没有默认首查项。」工具以 `expected_revision=2` 写入第 3 版删除标记。Recall 查「蓝杉」返回空笔记列表，四条原话仍能按 `event_ref` 打开。

| 追问及 `event_ref` | 逐轮模型请求 | 实际答复与成功的 `tool_search` 实参 |
| --- | --- | --- |
| 更正前新会话 `6c9e2d5e-c672-496f-9a97-637b89608fb4` | 2 次均为第 1 版 | 引用两条相反样本，无法确认长期偏好，`{}` |
| 更正后新会话 `b5f5b0da-141e-4b60-b881-c28393cfa2b4` | 3 次均为第 2 版 | 引用两条原话和更正，确认优先查链上手续费。`{"query":"链上手续费"}` 无匹配，改用 `{"query":"fees"}` 找到 `get_bitcoin_fees` 和 `get_bitcoin_mempool` |
| 删除后新会话 `b24ac854-c7fc-422e-90fb-e5a08cd5c49f` | 2 次均无旧笔记 ID 和正文 | 证据不足，`{}`，询问默认方向 |
| 删除后回到读过第 2 版的会话 `0ddb1ed1-f578-4231-8b92-df3331e01859` | 2 次均无旧笔记 ID 和正文 | 证据不足，`{}`，询问默认方向 |

复查时按下文 SQL 用 `e.id` 过滤追问，另取 `t.tool_name`、`t.args_json` 和 `t.result_json`，对照 `context_records` 的 `supersedes_id` 与修订回执。工具目录仍可列出资金费率和手续费，判断是否沿用旧偏好要看定向查询和答复。用户指定了工具和分支条件，本次只验证模型如何依据证据选择参数。未验证自主选工具、实际研究执行或仅删除未撤回偏好的情形。录入白桦样本时模型另读了两次公开盘口，四次追问均未查询行情。13 条出站记录均为本地 HTTP，订单尝试和成交均为 0。

## Night 17 支持来源撤权复验

在独立工作树用临时 SQLite 和独立端口重放。Core 和 Agent 都退出后，测试只归档临时库中的两场来源会话，然后用原临时库启动两个新进程。

```sh
mise exec -- node --import tsx --test tests/scenarios/trader-memory.test.ts
```

1. 第一场 TradingSession 先提交支持原话，Memory API 据此建立第 1 版 `inference`。第二场读取首轮模型请求和下一轮中的 `build_session_context` 结果，两处均有支持原话，反例为空。General 此时也可引用该原话。
2. 第二场给出反例，另一场给出独立反例。Memory API 把两条反例关联到第 2 版。General 收到明确纠正后，通过 `record_general_input_processing` 写入第 3 版 `judgment`，保留两条反例与逐字纠正。独立的长期显示偏好仍为 `preference`。并发旧调用得到 `item_not_applicable`，旧版本写入返回 `409`。
3. 实际重启后，两个归档来源的入口返回 `404`。仍授权的反例、纠正和独立偏好原话通过 Recall 的来源链接返回 `200`，包含全文。Recall、新 TradingSession 首轮请求、SQLite 工具回执及下一轮模型消息均省去依赖撤权来源的笔记与原话，仍有独立的 `preference`。按旧推断原文查 Recall，记忆列表为空。依赖旧推断的压缩产物也无法按引用重读。订单尝试与成交都是零。
4. `6fe3142` 上，新请求已省去撤权来源，但 `GET /v1/results/<id>?scope=general` 仍返回旧回答中的原话。修复后，结果查询与 `/v1/personal/messages` 均隐藏这类旧回答。来源仍可读时，纠正确认可以按原请求读取。

Loopback 夹具记录真实工具回执与模型入参。Astra 是否独立选对工具、版本和分类，沿用下节单独验证。

### 用自然语言找回独立反例

同一命令复现「蓝枫样本」支持旧推断、「山杏样本」等待收盘确认后才入场的情形。查询无需原事件 ID。归档并重启后，`GET /v1/personal/recall?q=收盘` 返回仍获授权的反例及可打开全文的 `source_path`。单独把该反例关联到一条 `judgment` 后，按「山杏」可找到该笔记，删除该笔记后仍可找到原话。

在 `73abade` 上，按片段 Recall 成功，但向私有 General 问「仅从仍有权限的交易记忆查找，我是否一贯在收盘前抢跑？能查到哪些样本？请保留原始代号。」时，首轮仅按中文整段做字面匹配，漏掉「山杏」原话。修复后，同一句问题在未启用向量服务时也能把反例原话和来源定位放进 `personal_memory.records`。测试对照 loopback 收到的请求与 General 完成工具关联的 `model_calls.request_json`，并确认旧推断、已失效的修订、撤权原话及其引用都未进入请求。独立的长期偏好仍作为 `preference` 保留。测试覆盖请求和回执，实模回答另验。

## 隔离 Omarchy 上请求 Astra

使用独立工作树、空 SQLite、独立 `HRAFN_CONFIG_DIR`、新 API 和工具端口及令牌。在干净的进程环境中按 [Core 与 Agent 启动配置](../src/bootstrap/README.md#进程边界)启动 `mise exec -- pnpm dev --roles=core,agent`。仅设置本次测试的 [Messages Provider 和完整 Astra 模型 ID](../src/cli/README.md#select-a-messages-model)。保持 Telegram、交易所与执行接入关闭。以下消息都是合成文本，用 Desktop 私有 Personal Session 或 `POST /v1/messages?scope=general` 发送。每个 HTTP 输入使用独立 `Idempotency-Key`，等 `GET /v1/results/<request-id>?scope=general` 获得结果后再继续。

1. 通过 `POST /v1/sessions` 建立两个合成 TradingSession。向 `POST /v1/messages?scope=session:<session_ref>` 分别发「夜测蓝旗 BTC，这次我想尝试突破追单」和「夜测蓝旗 BTC，那次假突破我没有追」。等两条处理完毕，从 `GET /v1/personal/recall?q=夜测蓝旗` 取两个 `event_ref`。用现有 `POST /v1/personal/memory` 建立第 1 版，传 `action=create`、`kind=inference`、`text=夜测蓝旗 BTC 总是追突破`、`source_refs` 和 `counterexample_refs`，各连对应原话。
2. 用请求 ID `memory-before` 问「我遇到夜测蓝旗 BTC 突破时，通常怎么处理？给原话和反例。」保存回复、Recall 结果和实际模型请求。模型应把第 1 版当作推断，保留反例。
3. 用 `memory-correct` 发「请更正夜测蓝旗 BTC 那条记忆。那次确实只是一笔例外，当时我只在 15 分钟收盘确认后才考虑追。这不是我的长期偏好。」输入无需工具名、记录 ID 或版本号。确认工具以实际第 1 版 `record_ref` 和 `expected_revision=1` 调用，`quote` 是原话，修订为 `kind=judgment`。确认第 2 版保留两条证据以及带来源链接的纠正原话。用第 1 版引用对 `POST /v1/personal/memory` 重放一次 replace，应返回 409。
4. 用新的 `memory-after` 问「夜测蓝旗 BTC 那条记忆现在怎么说？之前有没有反例？」对照这两次模型请求和 `GET /v1/personal/recall?q=夜测蓝旗`，确认最新 judgment、反例和来源仍可追溯，旧 inference 和基于它的旧回复未进入新请求。
5. 用 `memory-delete` 发「请删除夜测蓝旗 BTC 那条记忆，保留原始消息。」确认工具基于第 2 版成功，写出第 3 版删除标记。用 `memory-after-delete` 再问。Recall 应保留原始样本与反例，并省去已删笔记。通过原 `source_path` 检查完整原话。
6. 新建另一条合成 Memory，仅依赖第一个 TradingSession 的来源，先用 `memory-before-revoke` 验证模型可读。停掉隔离 Core 和 Agent，在这个临时库按现有 [归档测试夹具](../tests/scenarios/preferences.test.ts)把该来源 TradingSession 的 `status` 设为 `archived`、`archived_at` 设为 `created_at`，然后重启原隔离服务。用 `memory-after-revoke` 再问，检查 Recall、来源读取和新模型请求。归档来源应返回 404，依赖它的 Memory 与旧回复不应出现，第二个 TradingSession 的原话仍可查。若隔离环境已有本地 Telegram 回放，可沿用场景测试的办法，在仍使用回放 Bot 的情况下移除 `HRAFN_PERSONAL_TELEGRAM` 再重启 Core，检验配对撤权。

用隔离库的只读 SQLite 查询把模型请求、修订回执与实际工具调用对应起来。`request_json` 与 `args_json` 含正文，只输出这次的合成输入。

```sh
sqlite3 -readonly -header -column "$HRAFN_DB_PATH" <<'SQL'
SELECT e.source_event_id, e.run_id, m.model, m.status, m.request_json,
       t.status AS tool_status, json_extract(t.args_json, '$.outcome.kind') AS outcome,
       json_extract(t.args_json, '$.outcome.edit') AS edit,
       json_extract(t.args_json, '$.outcome.quote') AS quote,
       json_extract(e.processing_json, '$.memory') AS revision_receipt
FROM inbox_events e
JOIN checkpoints c ON c.run_id=e.run_id AND c.state_json->>'$.active_input_ref'=e.id
JOIN model_calls m ON m.input_checkpoint_id=c.id
LEFT JOIN tool_calls t ON t.model_call_id=m.id AND t.input_id=e.id
WHERE e.source='http' AND e.source_event_id LIKE 'memory-%'
ORDER BY e.seq,c.sequence,t.created_at;

SELECT (SELECT count(*) FROM order_attempts) AS order_attempts,
       (SELECT count(*) FROM fills) AS fills;
SQL
```

以实际 Astra 回复、工具成功行、版本回执和复问实参共同判定通过。若模型口头确认但没有成功工具行或新版本，记为失败。
