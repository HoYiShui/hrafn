# 09 在同一 Session 跟进观察和复议

core 可以登记 Watch、发送固定提醒、保存证据修订，并把用户讨论整理到 Memory。关闭客户端后，core 仍会扫描到期安排。复议到期只重开讨论，原提案保持暂缓。Watch 和 Memory Job 都没有交易批准权。

## 在本机安排一次复查

按 [07 启动独立服务](SESSION_BINDINGS.md#启动独立服务) 创建合成 Session，完成[系统确认](SESSION_BINDINGS.md#分别确认系统和绑定)。保留同一个 shell 的 `sid`、`API_PORT` 和一次性鉴权值。观察无需绑定账户。下面的例子只用本机 HTTP，约 10 秒后提醒你复核一个问题。

```sh
session09() {
  mise exec -- pnpm --silent hrafn session "$sid" "$@"
}
version09=$(session09 | jq -er .version_ref)
due09=$(mise exec -- node -p 'Date.now() + 10000')
request09=$(jq -nc --arg sid "$sid" --arg version "$version09" --argjson due "$due09" '
  {kind:"register_watch",args:{kind:"create",draft:{
    kind:"observation",system_version_ref:$version,scope:{kind:"session",session_ref:$sid},
    purpose:"回顾收盘判断",condition:"是否已收回前低",trigger:{kind:"review",due_at_ms:$due}
  }}}')
printf '%s\n' "$request09" | session09 --request-id review-09 | jq .
```

`registration: pending` 表示已提交申请。用 `session09 | jq .watches` 核对 `status`、`revision`、`capability_status` 和 `detail`。`active` 表示已登记。时间早于创建时刻、来源缺失或配置不匹配会留下 `interrupted` 和原因。重试同一请求时复用原 JSON 和请求 ID。查询当前状态时读取 Session，原请求 ID 始终返回原回执。

到期后，按提醒编号回复，记录两条未来分支。

```sh
session09 | jq '.follow_up[] | select(.event.kind != "market_observation") | {input_ref,text,delivery,event}'
ref09=$(session09 | jq -er '[.follow_up[] | select(.event.kind != "market_observation")] | last | .input_ref')
jq -nc --arg ref "$ref09" '{kind:"discuss",follow_up_ref:$ref,text:"等下一次收盘再判断",
  branches:["走强后观察新区间","再破前低时复核原判断"]}' | session09 --request-id discuss-09 | jq .
session09 | jq '{watches,follow_up,records:.context.records,links:.context.links}'
```

`hrafn session <session_ref>` 读取全量历史。长会话请按下文分页读取。

`follow_up` 保留触发依据、原文和投递状态。HTTP 的 `sent` 表示可从 API 读取。Telegram 的 `sent` 表示已收到渠道成功回执。`discussed` 表示已保存本次观点。后台 Job 只读取授权的讨论记录和修订，另行保存 Memory 与来源边。未来分支不会自动增加观察。最后一次领取的租约过期后，耗尽次数的 Job 进入 `dead_letter`，后续讨论可继续整理。

## 读取 HTTP 行情提醒

在创建行情 Watch 的 HTTP Session 中，用同一个 API 令牌读取 `GET /v1/sessions/<session_ref>`，或运行以下命令。`sid` 使用会话编号。

```sh
mise exec -- pnpm --silent hrafn session "$sid" |
  jq '.follow_up[] | select(.event.kind == "market_observation") | {input_ref,message_ref,text,delivery,event}'
```

分页时用 `--limit 50` 并按[分页步骤](#分页读取长会话)接续，每页都可用同一个 `jq` 筛选。`delivery: sent` 表示提醒已发布到 API。`event.checks` 是这次模型评估的行情检查，同批检查对应一条回复。无回复或尚未发布时没有提醒条目。每次读取都会重新核对 Watch 是否仍适用，以及模型使用的账户事实和来源是否仍可读。取消同批 Watch 或撤销账户读取授权后，引用失效检查或事实的回复会从后续读取中消失。普通文本的回复继续按[原请求查询](SESSION_CONVERSATION.md#看结果决定下一步)，Telegram 行情提醒在原 Topic 查看。

## 在 Topic 操作

在原 Topic 问“现在有哪些观察？”或说“明天北京时间下午三点提醒我复查 BTC 回撤”。收到卡片后核对对象、时间和条件。想改就说“把刚才的复查改到下午四点”，等新卡再点「确认」。不接受就点「拒绝」，还没决定就点「暂缓」。确认创建观察只提交注册申请，可以继续问“这条观察注册成功了吗？”。取消已生效的观察也要核对并确认取消卡。

暂缓提案不会自动安排复议。请另说复议时间并单独确认。要改已安排的复议，先请求取消并确认，再安排新时间。收到本机器人送达的固定提醒，可点“回复”直接提问。[普通对话与恢复](SESSION_CONVERSATION.md)

### 通过 HTTP 或 CLI 操作

下表参数用于结构化接口。agent 离线时仍可通过 core 提交 `kind: discuss` 保存观点，可引用本 Session 的固定提醒，也可填写 `branches`。结构化讨论不调用模型，也不会解除已有普通文本对确认的限制。

| 操作 | 命令与条件 |
| --- | --- |
| 注册或重试 | `register_watch` 的 `args.kind` 为 `create` 时提供 `draft`，为 `existing` 时提供 `watch_ref`。已生效的安排保留原条件和时间。 |
| 取消或替换 | `cancel_watch` 的 `args` 含 `kind: observation`、`watch_ref`、`expected_revision` 和 `reason`。`replace_watch` 另带完整 `draft`，返回新编号。修订冲突时先重新查询。 |
| 复议暂缓的提案 | 提交 `discussion_timer`，带 `proposal_ref`、`purpose`、未来的 `due_at_ms` 和 `time_zone`。核对原展示的 UTC 与当地时刻后，单独确认。HTTP 用原展示的 `approve` 对象，Topic 用原消息按钮。 |
| 修改复议时间 | 先用 `cancel_discussion_timer` 取消，参数同取消观察，`args.kind` 为 `discussion_timer`。再提交新时刻并重新确认。 |

Telegram 遇到限流后，core 在再次发送前核对原 Topic、发送权限和安排。已失效的状态回复和已变化的列表不再发送。提交申请和取消的回执描述已发生的操作。无法确认是否送达的消息保留 `response_lost`，不会盲目重发。

## 选择观察来源

| `trigger.kind` | 实际能力和限制 |
| --- | --- |
| `review` | `condition` 写在 `draft` 上。到 `due_at_ms` 提醒人工复核，不取新行情。可用 `interval_ms` 指定周期，最短 60 秒。下一期到点时上一期提醒失效。停机错过多期时合并为一次检查，说明缺失时段，沿原节奏继续。 |
| `candle_close` | 观察 Hyperliquid 主网 BTC、ETH、SOL 永续的 UTC `15m`、`1h`、`4h`、`1d` 收盘。把要复核的问题写在 `condition`，例如 BTC 15m 收盘后 EMA 趋势判断是否仍成立。截止时间为收盘边界。停机错过的收盘记为未知，从下一次可取得的收盘继续。同一 Session 同刻收盘合并为一次评估，模型可静默。 |
| `candle_close_streak` | 观察同一标的连续 `count` 根已收盘成交 K 线，全部严格高于或严格低于给定价位时提醒并发起复评。见[连续收盘](#连续收盘)。 |
| `cross_interval_close` | 核验同一标的两个不同周期在共同 UTC 截止点的成交 K 线。两条价格条件同时成立才发起复评。见[同币跨周期收盘](#同币跨周期收盘)。 |
| `price_cross` | 订阅 Hyperliquid 主网永续的公开实时买一 `bbo`。同一次连续观察里，相邻有效买一由阈值下方到达或越过上方为 `up`，由上方到达或越过下方为 `down`。Core 在触线报价到达时生成事件。`once:true` 命中后结束，`cooldown_ms` 按交易所来源时间限制重复提醒。 |
| `btc_bid_below` | 指定 `exchange`、`network` 和十进制字符串 `price`。仅使用与登记来源一致的 [08 盘口](READ_ONLY_FACTS.md)。陈旧报价不触发。有效 BTC 买一价严格低于阈值时完成一次观察。采样间隔内的行情未知。 |
| `mark_replay` | `signal` 固定为 `btc_hour_reclaim_previous_utc_day_low`，省略 `condition`。仅对 `replay_mark` 提交的合成 Backpack BTC Mark 小时线核对下破并收回前一 UTC 日低点。没有实时订阅。 |
| `unsupported` | 在 `trigger.source` 写明缺少的来源。core 显示能力限制，不生成条件成立的提醒。 |

## 连续收盘

在已确认系统版本的会话里说「BTC 永续连续 3 根 15 分钟 K 线都严格收在 70000 上方才提醒我，并重新评估原来的突破判断」。缺少标的、周期、根数、水平价或方向时，先补足条件。根数和价格沿用用户明确给出的值。结构化接口沿用 `register_watch`，用以下对象作为 `draft.trigger`。

```json
{
  "kind": "candle_close_streak",
  "instrument": "BTC",
  "interval": "15m",
  "count": 3,
  "price": "70000",
  "direction": "up"
}
```

`up` 对应严格大于，`down` 对应严格小于。Core 只计入注册后逐次核验的 Hyperliquid 主网永续 UTC 收盘。压线、反向收盘或缺失样本会打断连续计数，错过的收盘无法用后来返回的历史蜡烛补成命中。暂停后恢复和替换条件都从零开始。重启后若下一次采样与上次有效收盘相邻，则接续计数。

每轮首次达到目标根数会唤起原会话复评。条件持续满足期间保持同一轮，打断后可以重新累计。原生 Watch 卡显示条件、进度和最后一次采样状态。原会话提醒带有首尾 UTC 收盘时间、末根收盘价、`record_ref` 和行情来源。检查凭证里的 `streak.first_record_ref` 和 `streak.previous_record_ref` 可追到同一轮每根合格收盘。图表标注可引用本次触发的末根。该观察仅用于提醒和分析。

从工作树根目录复跑生产 Core、Agent 工具执行和 HTTP 发布链路。默认用可控行情及本地模型替身。加 `HRAFN_VERIFY_PUBLIC_WATCH=1` 会额外从 Hyperliquid 只读接口取得实际已收盘数据，用测试时钟重放这些截止时间。

```sh
HRAFN_VERIFY_PUBLIC_WATCH=1 mise exec -- node --import tsx --test \
  --test-name-pattern='Consecutive close Watch' tests/scenarios/watch-market.test.ts
```

原生验收使用现有 GPUI/Metal 回放程序，运行前指定尚不存在的输出目录。

```sh
(cd desktop && cargo build --locked --features replay-gpu --example window)
HRAFN_NATIVE_STREAK_FRAMES="$PWD/.local/watch-streak-metal" mise exec -- node --import tsx --test \
  --test-name-pattern='Consecutive close Watch.*controlled closes' tests/scenarios/watch-market.test.ts
```

复测实际模型时，在[独立 HTTP 会话](SESSION_BINDINGS.md#启动独立服务)开启 `HRAFN_MARKET=hyperliquid`，接入已授权的 Astra，确认系统版本后发送上面的自然语言请求。复测用的价位和根数应由测试者明确指定。用原会话历史核对注册和 `follow_up`，并比对公开 K 线截止时间和价格。再用缺少价位或根数的表述确认模型会追问，检查没有新增 Watch。实际模型回答和实际跨边界等待须由该复测记录。

## 同币跨周期收盘

在已确认系统版本的会话里说「观察 BTC 永续，只有同一 UTC 时点的 1 小时和 15 分钟 K 线都已收盘，且小时线收盘严格高于 70000、15 分钟线收盘不低于 70100 时才提醒我，复评原来的突破判断。」这适用于 [UsageScenario 的小时反应与日线判断](UsageScenario.md#story-two) 中明确要求两个周期共同确认的分支。若要先提醒小时线早期迹象，再等日线独立确认，先问清楚两个时点分别该做什么。定性的交易判断可以留在 `condition`，价位、比较符和周期沿用用户给出的条件。

结构化接口沿用 `register_watch`，以下对象放入 `draft.trigger`。标的为 BTC、ETH 或 SOL。两条 `conditions` 使用不同周期，各自设十进制字符串价位及 `gt`、`gte`、`lt`、`lte` 或 `eq`。

```json
{
  "kind": "cross_interval_close",
  "instrument": "BTC",
  "conditions": [
    { "interval": "1h", "operator": "gt", "price": "70000" },
    { "interval": "15m", "operator": "gte", "price": "70100" }
  ]
}
```

Core 在注册后的共同 UTC 收盘点核验 Hyperliquid 主网永续成交 K 线。两种周期各取结束于该点的一根，同一笔末尾成交可以使两根收盘价相同。较早的短周期收盘和仍在形成的长周期都不能补上另一条条件。有效收盘有一条不满足时记 `not_matched`，任一条缺失时记 `unknown`。Core 沿用同一截止点的补读，错过的采样记为未知并记下跳过的共同收盘数。下次共同收盘独立核验，重启保留已处理的截止点。

命中后接续原会话。复盘时，`list_watches` 返回登记条件、原输入 `origin_ref`、绑定的 `version_ref`，以及截至提问时最近三条仍有权限读取的 `recent_checks`。每条给出 `record_ref`、共同截止点、各周期的收盘或缺失原因。用这些凭证区分行情确认、反例和未知，成交与用户决定仍需各自的证据。

桌面收到已发布的触发提醒后，点卡片上的「同刻双图」即可查看两个周期。两张只读历史图分别显示各自的 OHLC，并用同一个 UTC 收盘时点定位。「返回图表」恢复打开前的图表和布局，「返回原文」定位登记观察的输入。行情服务必须返回两根与凭证一致的收盘 K 线。任一根缺失或读取失败时保留原图，并在提醒卡上提供重试。切换会话会关闭临时双图。

以下测试运行生产 Core、Agent 工具执行、HTTP 跟进和原会话复盘。本地模型替身提供工具调用和回复。加上 `HRAFN_VERIFY_PUBLIC_WATCH=1` 会另外读取真实 Hyperliquid 主网历史收盘，在受控时钟下复放，并用独立的公开请求核对各周期的值。短周期先收、单腿缺数和 Core 重启由离线场景控制。原生点击、行情读取与画面见[桌面双图复验](evidence/watch-cross-interval/README.md)。

```sh
HRAFN_VERIFY_PUBLIC_WATCH=1 mise exec -- node --import tsx --test \
  --test-name-pattern='Cross-interval close Watch' tests/scenarios/watch-market.test.ts
```

## 实时买一触线

首次有效报价只建立基线。断流、无有效买一、行情超过 30 秒未刷新、重启或恢复暂停后重新建基线。重新订阅时丢弃订阅前的旧快照。Watch 显示缺数时，触线条件未知。若改线并替换 Watch，新 Watch 以自己的已提交线和新报价序列开始。Core 为同一标的共享订阅，逐条报价在内存比对。仅触发凭证、能力状态变化和已有的分钟诊断写入 SQLite。分钟诊断可随收盘讨论提供报价背景。

提醒引用交易所公布且 Core 收到的买一观测。两次推送之间的报价路径、断流期间的触线和交易所未公布的更新均未知。实际更新频率受交易所和网络影响。收盘行情与成交单独保留各自的事实来源。

## 穿越后核对收盘

在同一 Session、同一系统版本下分别登记同品种的 `price_cross` 和 `candle_close`。例如 BTC 买一从 99 上穿 100 到 101，随后 15m 永续成交 K 线收在 99.5，Agent 可以说明这是一次假突破候选。买一报价不能证明在该价成交。相邻有效报价可证明此次观察到的穿越。报价间的完整路径和持续守住的时间仍然未知。

收盘评估的 `context.watch_feedback[]` 以 `watch_ref`、`system_version_ref` 和 `check_ref` 对应本次收盘检查。`latest_crossings_per_watch[]` 对同批仍有授权的每条穿价观察，取本根 K 线内最近一次实际触发的检查凭证。按触发买一的来源时间归属，含开盘、不含收盘。15m 与 1h 各按自己的区间核对。冷却期间的穿越不替换已触发记录，先前静默也不影响凭证。撤销后重评会移除相应观察。缺少有效收盘或符合条件的触发时省略该字段。

- `watch_ref` 和 `record_ref` 指向穿价观察及触发凭证。`previous_best_bid`、`triggered_best_bid` 给出相邻报价的价格与来源时间。历史旧回执对应相邻分钟采样。`missing_bid_slots_after_trigger` 统计触发后到收盘前缺少有效报价凭证的分钟数，缺口内过程未知。
- `trade_close` 与 `threshold` 按十进制比较。`close_side` 为 `above`、`below` 或 `at`。`result` 为 `false_breakout_candidate`（收回原侧）、`crossed_side_at_close`（收盘落在穿越方向一侧）或 `at_threshold`（恰好压线）。仅用于讨论，不增加交易权限。

## 让 Watch 带图发起讨论

在一个已经确认系统版本、路由为 HTTP 的 Session 里发送「观察 SOL 永续 15 分钟收盘。每根收盘都告诉我相对上一根的涨跌，在图上标出这根收盘价，说明理由并问我下一步想看什么。仅讨论，不交易。」开启 `HRAFN_MARKET=hyperliquid`，保持 Core 与 Agent 运行。在跟进面板确认观察已经启用。收盘后 Core 会留出 10 秒等待行情发布，随后采样。若请求失败或没有新鲜收盘数据，且本分钟及同批买一报价仍有足够时间，Core 等 3 秒后按相同收盘截止时间补读一次。多个会话共享同一标的、周期和截止时间的查询。补读不会重采买一价，成功时只提交一次评估。仍缺数据时标记为未知，不能用后续蜡烛猜测本次收盘。Agent 处理和桌面同步还需要时间。

Agent 可用 `draw_chart` 为本次触发的有效样本新增水平线。一次调用的 `context_ref` 必须是同一输入的一条 `check.record_ref`。每条线锚定样本内对应蜡烛的开盘时间和开、高、低、收之一，穿价线锚定买一价和它所属的 15 分钟区间。同次触发包含多项观察时，可以分别标注，再合并成一条讨论。后台观察不能修改既有标注、追加行情查询或发起交易。Telegram 沿用文字提醒。

本机 HTTP 只发布当前仍可读的跟进。紧接行情图文的下一条用户消息可以直接问「刚才的水平线代表什么」。其他消息插入后，可以从历史跟进定位到标注，采纳副本后再附图提问。

## 核对证据和历史

`record_evidence` 保存来源、事件时间、发布时间、取得时间、市场口径和核实限制。未知时间要写原因。观察草案的 `basis` 引用本 Session 的 `record_ref` 和 `revision`。更正用 `correction.kind = replace` 和 `expected_revision` 追加后继记录。独立反证用 `counterevidence` 和 `against` 追加 `contradicts` 关联。两者都保留原文。core 根据已存依赖选择仍适用的观察，按 Session 汇总提醒。

### 分页读取长会话

```sh
mise exec -- pnpm --silent hrafn session "$session_ref" --limit 50 > page.json
if cursor=$(jq -er '.next_cursor // empty' page.json); then
  mise exec -- pnpm --silent hrafn session "$session_ref" --limit 50 --cursor "$cursor"
fi
```

先处理当前页。若 `next_cursor` 为 `null`，读取已结束。否则保存当前页与游标，继续用同一个 Session 引用请求下一页。请求失败时，可以用原游标重试同一页。`--limit` 接受 1 至 100，是一页所有集合的记录数上限。CLI 的 1 MiB 字节限制可能让页面提前结束。

分页响应保留 `versions`、`bindings`、`events`、`watches`、`context.records`、`context.links`、`follow_up`、`episodes`、`orders` 和 `fills`。有执行通知的页面还会返回 `execution_notifications`。轮次回顾和归属依据在 `context.records` 中。每个集合按原顺序追加到结果中。所有页面都包含 Session 和系统信息。首请求确定各集合的读取上界。每页独立读取当时已提交的内容，所以状态、系统信息及旧证据的 `successor_ref` 可能变化。游标绑定原 Session。core 使用原数据库和同一 API 凭据重启后，仍可接续。恢复备份、替换数据库或轮换 API 凭据后，请从第一页重新读取。

首请求也确定 `follow_up` 的发布上界，条目仍按输入顺序返回。即使行情输入已经在读取上界内，首请求之后才发布的回复也只在新一轮读取中出现。已发布的行情回复仍受每页的 Watch 和授权检查约束。旧游标可以继续使用，沿用原输入上界，同一轮内可能看到晚发布的行情回复。省略 `--cursor` 开始新一轮，获取新发布的回复及新追加的记录。

`GET /v1/sessions/<session_ref>` 和 `hrafn session <session_ref>` 在 `execution_notifications` 中返回 HTTP Session 的模拟执行通知。`message_ref` 标识原 Outbox 消息，`item_ref` 标识已批准的提案项，核对通知还带有 `attempt_ref`。`acceptance` 表示截至该条通知的受理状态。成交量、余量和保护字段为 `null` 时，该条通知没有对应事实。

交易所明确拒单时，通知的 `kind` 为 `rejected`，`acceptance` 为 `not_accepted`，并保留原 `attempt_ref`。`order_status`、`filled_quantity`、`remaining_quantity` 和 `protection` 都为 `null`。发送前拦截的通知仍用 `blocked` 和 `not_submitted`。

分页时，在 `follow_up` 之后追加 `execution_notifications`，并计入同一个 `limit`。当前页没有可读通知时省略该字段。每次读取都检查当前授权。缺少通知上界的旧游标仍可续读。要查看完整的执行通知，请从首页重新读取。

| CLI 错误 | 退出码 | 恢复方式 |
| --- | --- | --- |
| `RESPONSE_TOO_LARGE` | `12` | 用 `session <ref> --limit 50` 开始分页。 |
| `SESSION_HISTORY_ITEM_TOO_LARGE` | `12` | 当前限制下，首条记录无法作为可接续页或末页返回。保留原游标，尝试增大 `--limit` 至多 100。也可用已鉴权的 HTTP 全量 GET 将响应流式保存到文件。 |
| `INVALID_CURSOR` | `2` | 核对 Session 引用，或省略游标重新读取。 |
| `INVALID_ARGUMENTS` 或 `INVALID_QUERY` | `2` | 检查参数。游标必须与 `--limit` 一起提供。 |
| `NOT_FOUND` | `9` | 核对 Session 引用。 |

HTTP 分页使用 `GET /v1/sessions/<session_ref>?limit=50`，后续追加经 URL 编码的 `&cursor=<cursor>`。省略查询参数可继续使用原全量 HTTP 路径。

命令格式见 [Watch](../src/contracts/watch.ts)、[证据和讨论](../src/contracts/evidence.ts) 与 [Session](../src/contracts/session.ts)。[09 回放记录](../tests/scenarios/README.md#09-持续跟进) 给出本机重放命令、已完成的 Telegram 客户端退出联调，以及仍待用户评阅的事项。
