# 本机 HTTP API

服务限定 `127.0.0.1`。`API_AUTH_TOKEN` 启用 API，并授权本实例的单人操作员。每个请求使用 `Authorization: Bearer <token>`。鉴权先于读体、查询 SQLite 和执行命令。服务拒绝重复的鉴权头。HTTP 收到的凭据不会写入 SQLite。

| 请求 | 数据与结果 |
| --- | --- |
| `POST /v1/messages?scope=general` | `Idempotency-Key` 请求头和 JSON `{"text":"…"}`。持久接收后返回 `201` 和 `event_ref`、`scope_ref`、`seq`。 |
| `GET /v1/receipts/<id>?scope=general` | 返回同一请求身份的接收回执。Telegram 回执使用 `<chat_id>:<update_id>` 和 `telegram_user_id` 查询参数。发送确定性回复的回执也返回最新 `delivery` 状态。 |
| `GET /v1/health` | 返回 Telegram 轮询状态、Outbox 计数，以及健康置顶的选择、实际回执与未决操作。 |
| `POST /v1/health/pin` | `Idempotency-Key` 和 JSON `{"expected_revision":1,"enabled":false}`。可附 `target` 指定允许的 Telegram 目标。尚无设置时使用 revision `0` 并提供目标。输入、选择 CAS、Outbox 和命令回执同事务提交。 |

`scope` 缺省为 `general`。使用 `session:<session_id>` 指定已有 TradingSession。用 UTF-8 URL 编码传入完整 ID，包括中文和其他 Unicode 字符。服务按原值精确匹配。请求 ID 必须由客户端生成。断开或超时后使用原 ID 和 scope 查回。重投需要保持原参数，异参返回 `409`。健康设置版本不符返回 `409 REVISION_CONFLICT`。`404` 同时用于找不到记录和 Telegram chat、user 或 scope 与记录不符。

## 本机研究方法

`GET /v1/research-skills` 列出可用的 `skill`、`version` 和 `summary`。`GET /v1/research-skills?skill=fomc_breakout` 读取当前正文。内置 `event_analysis` 和 `price_volume` 只读，可用新名称保存自己的版本。

向 `POST /v1/research-skills` 发送 JSON，每次编辑使用新的 `Idempotency-Key`。例如创建一个结合事件研究和技术分析的方法：

```json
{"action":"save","skill":"fomc_breakout","expected_version":0,"summary":"议息公告后的放量突破验证","instructions":"核实 Fed 公告原文与发布时间。按用户指定交易所，对比公告前后的已收盘 K 线与成交量，标出失效条件和可能的其他原因。"}
```

修订时用上次回执的 `version` 作为 `expected_version`，提交完整摘要和正文。版本冲突返回 `409`。例如停用第二版可发送 `{"action":"disable","skill":"fomc_breakout","expected_version":2}`。停用也递增版本，之后可按该版本再次保存。

方法在本实例具备 `load_skill` 的交易会话中共享，内容会发给模型，请勿填写凭据。`tool_search` 按名称和摘要发现方法，`load_skill` 携带 `skill` 和可选的 `version` 加载当前正文。版本过期或已停用时拒绝加载。原工具回执保留当时的版本和正文。方法只提供研究步骤，不能授予工具或交易权限。

## 行情跟进与图表

`GET /v1/sessions/<session_ref>?limit=100` 的 `follow_up` 数组包含已发布且仍可读的行情回复。若 `event.kind` 为 `market_observation`，可选的 `chart_drawings` 与对话结果的标注结构相同。用 `message_ref` 识别来源，用 `drawing_ref` 和 `revision` 识别标注。历史按 `next_cursor` 翻页。同一工具调用在同一输入下重复执行，沿用首次成功的绘图回执。

`candle_close` 标注沿用该次收盘样本的周期，`as_of_ms` 是收盘边界，`annotation.start_ms` 是所选蜡烛的开盘时刻。`price_cross` 标注使用买一价来源时间作为截止，显示在对应的 15 分钟蜡烛上。未生成图形时省略 `chart_drawings`。无回复、静音或已失效的行情跟进不向桌面发布图形。固定提醒沿用原协议。[观察来源与跟进](../../../docs/SESSION_WATCH.md)

## 个人助手与 General

`GET /v1/personal/today` 返回简报收件箱和当前授权来源。`source_indices` 是同一响应中 `items` 的下标。普通进展的反馈绑定原通知首条来源，来源不可复核时 `feedback_available` 为 `false`，提交新反馈返回 `409 BRIEFING_CHANGED`。

轮次结束后，Core 核实成交和结束依据并自动整理复盘。原 HTTP 会话用 `GET /v1/sessions/<session_ref>?limit=100&desktop=1` 按 `next_cursor` 翻页，在 `episodes[].recap` 读全文。Today 的 `review` 来源给出节选、结束时间、轮次编号和 `record_ref`，请用会话和记录编号核对同一份复盘。依据更正或读取权限变化时，原轮次显示待核实，Today 撤下旧正文和记录引用。打开主动提醒后，重要事项单列，仍遵守重要提醒静默设置。

普通通知合并后，按本次响应的 `source_indices` 逐条回查，界面来源编号从 1 开始。新采样后，仍可核验的原始触发标为「历史观察」，`watch_sample` 对应该次采样时间和价格，`record_ref` 对应触发回执。请勿将历史项计作当前进展。取消或失去权限后不再提供该来源。旧文件缺少原始采样引用时无法补推。含新采样引用的状态文件不能由 `3f0b32a8` 直接读取，降级前保留匹配版本的状态备份。

要调整时刻，先读 Today，再提交 `action=configure`、当前 `revision` 和修改后的完整 `settings`。只想减少同类普通提醒时，对当前首来源选择「不相关」，首次降频 24 小时，近期反复选择最长七天。选择「有用」恢复。两种设置均保留 Watch 原条件和触发规则。

`POST /v1/personal/today` 接受 `{"action":"feedback","id":12,"feedback":"irrelevant"}` 或 `"useful"`。新选择以 `feedback_revision` 标识，重试同一选择沿用原版本。已保存反馈同时带有 `feedback` 和 `feedback_revision` 时，可提交以下请求撤销，即使当时的来源已不可复核。

```json
{"action":"undo_feedback","id":12,"feedback_revision":1}
```

撤销清除该通知的选择，也解除它仍生效的降频。同一会话和主题由更新通知设定的降频继续有效。撤销「有用」只清除选择。旧反馈若缺少 `feedback_revision`，可在来源可复核时用原反馈入口修改。通知已滚出收件箱、反馈已撤销或反馈版本已变化时，撤销返回 `409 BRIEFING_CHANGED`，桌面会重新读取收件箱。

新版 Core 可读取旧简报状态文件。写入反馈版本后，`8dba8ae` 的严格状态解析会使 Today 返回 `503 BRIEFING_UNAVAILABLE`。恢复步骤及隔离实测见 [旧 Core 降级后的恢复](../../../docs/PERSONAL_TODAY_VERIFICATION.md#旧-core-降级后的恢复)。

`GET /v1/personal/overview` 使用本机 API 令牌。Core 只读已有交易所观察，按原 HTTP 会话权限、活跃绑定和当前账户读授权筛选。仅有 Topic 对话权限、撤权、解绑或归档的来源不列出。结果只返回请求方，不写入 General、群聊或模型上下文。

```json
{"schema_version":1,"account_risk":[{"session_ref":"11111111-1111-4111-8111-111111111111","status":"current","exchange":"hyperliquid","network":"replay","observed_at_ms":1800000000100,"source_time_us":"1800000000000000","positions":{"kind":"known","value":[{"market":"SOL","side":"short"}]}}]}
```

新 Core 还会返回 `portfolio`。旧响应缺少该字段时，桌面仍按上例展示来源。空账户时 `accounts` 为 0，`groups` 为空。授权来源按交易所、网络及账户身份去重，保留最新有效来源时间的观察，原会话链接保留。`current`、`stale`、`unknown` 按户统计，`duplicates` 统计合并的重复来源数。

`groups` 按交易所、网络和币种分列，只计当前可见值。`net` 为同一市场多头数量减空头数量。`margin_used` 取已知 `margin.used` 或 Hyperliquid 默认永续账户的 `totalMarginUsed`，后者按 USDC 计，排除可提取额及维持保证金。`unrealized_pnl` 只累计已知未实现盈亏。无贡献值时金额为 `null`。`distances` 逐仓位给出距强平百分比，用同次观察的仓位价值除以绝对数量得到标记价，多头取标记价减强平价，空头反向，再除以标记价乘 100，保留至多八位小数。`gaps` 中 `positions`、`margin` 按当前缺失或不完整的账户数计，`pnl`、`liquidation` 按当前可见仓位中的缺失笔数计。金额、数量和百分比使用十进制字符串。任一计入汇总的观察过期时，桌面隐藏旧汇总，等待重新读取。

`account_risk: []` 表示没有符合条件的来源。只有 `current` 且 `positions.kind` 为 `known` 时，空的 `value` 才表示观察到空仓。`partial` 仅列出可解析的行。沿用账户事实的 30 秒来源时效，`stale` 只保留会话、交易所、网络和时间。未观察、时间异常或数据冲突时仅返回 `session_ref` 和 `status: "unknown"`。可凭 `session_ref` 回到 `GET /v1/sessions/<session_ref>/facts`，概况本身不会请求刷新。桌面账户面板使用 `?account_details=1`，读取符合相同授权条件且仍在时效内的 `account_details`。明细包含原会话、观察时间、余额、持仓、保证金以及观察中存在的 Hyperliquid 合约可提取额。默认响应保留原有字段。

`GET /v1/personal/position-risk` 沿用概况权限和查询限制，在同一响应中增加 `legs`。每条明细对应实际计入净数量的一腿，按 `session_ref` 回查会话事实，并核对 `source.record_ref`、`source.revision`、`source_time_us` 和 `observed_at_ms`。同一账户的多个会话只贡献一次。`unavailable_accounts` 为有绑定但无法读取的会话列出 `not_authorized` 或 `revoked`，这些会话的仓位不计入汇总。仍可读取但没有可用观测的账户进入 `portfolio.unknown`。`quantity` 是绝对量，`side` 给出方向。`entry_price` 与 `unrealized_pnl` 各自缺失时返回 `null`。当前存储仅在仓位价值与强平价成对可用时保留这组数据。此时 `implied_mark_price` 由 `position_value / quantity` 推算，`liquidation_distance_percent` 直接使用原始价值和 `liquidation_price` 计算。缺少配对数据时这四项均为 `null`，不借用另一账户或当前盘口。先核对 `account_risk`、`portfolio.gaps` 和时间，再解释可见净额。解绑后可见范围变化不能证明平仓。

在仓库根目录运行 `mise exec -- node --import tsx --test --test-name-pattern='core isolates' tests/contracts/facts-process.test.ts` 可复验。隔离 Core 回放中 A 空 11 SOL，B 多 12 SOL 减至 6，同时空 0.5 ETH。可见 SOL 从净多 1 变为净空 5，B 解绑后仅剩 A 空 11。公开标记价样本仅用于构造回放价值。账户、仓位和强平价为合成输入，未验证实账户、实际成交或现货覆盖。

`GET /v1/sessions?navigation=1` 的可选 `personal` 字段使用已有 General 的 scope UUID、显示名和活动状态。它独立于 `sessions`。桌面用这个 UUID 关联本地状态。Core 若公布 `personal_archives`，该数组列出可以重新打开的归档 Personal 对话。旧版 Core 没有 `personal` 时隐藏入口。

在桌面个人助手会话点击「归档并新建主会话」，或在已归档列表打开旧会话后点击「恢复为主会话」。配对的 Telegram General 用户可发送 `/new` 或 `/switch <UUID>`，切换回执包含原主会话的 UUID。明确回复旧 Telegram 消息时，回复仍归入原对话。桌面草稿和已读位置按对话保存在本机。

支持归档的桌面使用 `POST /v1/personal/main`，提交 `{"archive":"<当前 UUID>"}`，恢复时另传 `"restore":"<归档 UUID>"`。若当前主会话已变化，返回 `409`。读取确定的对话时给消息页追加 `conversation=<UUID>`，提交和查询回执或结果时用 `scope=personal:<UUID>`。旧回执可用原 `scope=general` 请求键查询。对归档对话的新发送返回 `409`，先前已接收的同请求键仍按原会话复查。

`GET /v1/personal/messages?limit=50` 使用相同的 `before`、`next_before` 和 `binding_epoch` 分页规则。未绑定时只返回本地 General 文字。绑定后可返回该用户在指定论坛 General 的输入和匹配投递回执的回复。普通 Topic 留在对应交易会话。提交使用 `POST /v1/messages?scope=general` 和纯文字字段 `text`。收据、结果查询沿用 `scope=general`。丢失发送回包时，先按原请求键读取收据。

发给桌面个人助手的请求可携带最近六轮已完成的本机和已绑定论坛 General 对话。普通 Session 的桌面请求可在 `context.paired_history` 中接续本人在当前 Topic 的已投递问答。跨端历史只提供对话背景，不授予账户、检索或交易权限。

桌面输入默认私有。要允许绑定用户在原论坛接着讨论某条文字，可向上述 General 或对应 Session 的消息入口提交 `{"text":"沿用这个条件","audience":"telegram"}`。Core 固定当时的机器人、论坛、发言人和话题。未绑定或无对应 Topic 时返回 403。两种提交都只在桌面返回回答，不主动向 TG 发送消息。只有指定受众的用户文字可在该发言人下次发言时供模型引用，最多六条。桌面回复、附件和个人摘要保持私有。历史页用 `audience: "forum"` 标记这些文字，用 `reply_to.event_ref` 和 `reply_to.part` 定位已核验的原问题或回答。

派发前、工具执行和排队重试时复核跨端授权。撤权后，消息历史和结果接口会隐藏依赖 Telegram 原话的桌面回答，后续对话也会跳过这些旧回答。桌面用户自己提交的文字仍可读取。更换绑定时重启 Core，无需复制、修改或删除旧库记录。

## Session 列表与对话

`GET /v1/sessions` 返回本机 API 操作员可恢复的 Session。默认包含 HTTP 路由的 Session，以及其他路由中已有本操作员 HTTP 文字输入的 Session。`name` 是所属 TradingSystem 的当前名称。

单人部署可在 Core 设置 `HRAFN_PERSONAL_TELEGRAM=<bot_id>:<chat_id>:<user_id>`。机器人、论坛群和用户必须匹配当前授权。API 访问者共享同一操作员身份，启用前应确认凭据只由该用户持有。绑定后，列表、导航和消息页也可见本人发送文字的活跃 Topic。TG 消息带 `origin: "telegram"`，`request_id` 为 `tg-<event_ref>`，仅供定位，不能用作 HTTP 结果轮询或停止凭据。只有投递完成、当前仍可读的回复会显示正文。绑定可用时消息页附带 `binding_epoch`，同一批读取遇到不同版本或字段消失应丢弃整批并重读。它不会改变模型检索权限。客户端可明确引用原话后发起新的桌面消息。

`desktop=1` 的业务历史保留原 HTTP 可读条件。Topic 创建者的有效绑定允许核对原话题已投递的画线提醒。只返回本操作员提交、能唯一匹配触发价的水平线对应的买一价样本和消息定位，不返回 TG 通知正文、其他观察样本或图形。

```json
{
  "schema_version": 1,
  "sessions": [
    { "session_ref": "3d14532f-e6ae-4ae6-9840-5f5fe2064202", "name": "BTC 回撤观察" }
  ]
}
```

`GET /v1/sessions/3d14532f-e6ae-4ae6-9840-5f5fe2064202/messages?limit=50` 返回该 Session 最近的可读输入，页内按 `seq` 正序排列。`limit` 必填，取值 1 至 100。上一页用 `&before=<next_before>`，只读取小于该序号的输入。`next_before` 为 `null` 时已到最早一页。响应最多 1 MiB，达到上限时返回较短的最近一页，仍可沿 `next_before` 读取余下输入。没有可读输入的 Session 返回空数组。客户端用 `event_ref` 合并刷新，用同一 `seq` 定位迟到结果。`seq` 是原始收件序号，可以有间隔。下面是 `limit=2` 时的示例。

```json
{
  "schema_version": 1,
  "session_ref": "3d14532f-e6ae-4ae6-9840-5f5fe2064202",
  "name": "BTC 回撤观察",
  "messages": [
    {
      "session_ref": "3d14532f-e6ae-4ae6-9840-5f5fe2064202",
      "event_ref": "812b36fa-e01f-4139-89d8-fb444d5581da",
      "seq": 42,
      "request_id": "demo-discussion-a",
      "received_at_ms": 1798192801000,
      "text": "如果回踩入场价，这个标注的风险是什么？",
      "discussion": {
        "venue": "hyperliquid",
        "network": "MAINNET",
        "instrument": "BTC",
        "instrument_type": "perpetual",
        "interval": "1h",
        "as_of_ms": 1798192800000,
        "annotations": [
          {
            "direction": "long",
            "start_ms": 1798185600000,
            "end_ms": 1798189200000,
            "entry": "90000",
            "take_profit": "93000",
            "stop_loss": "89000"
          }
        ]
      },
      "result": {
        "state": "reply",
        "text": "先核对回踩时的成交量与止损距离。",
        "delivery": { "status": "available", "attempts": 0, "finished_at": 1798192804000 }
      }
    },
    {
      "session_ref": "3d14532f-e6ae-4ae6-9840-5f5fe2064202",
      "event_ref": "68016456-35c3-49a2-8f46-8335607114cb",
      "seq": 43,
      "request_id": "demo-discussion-b",
      "received_at_ms": 1798192805000,
      "text": "下次复查时记录什么？",
      "discussion": null,
      "result": { "state": "received" }
    }
  ],
  "next_before": 42
}
```

`result.state` 为 `received` 时，Core 已持久收件，输入还未纳入 Run。`pending`、`failed`、`no_reply` 和 `reply` 沿用 `/v1/results` 的语义及字段。Core 会在每次读取时核对回复当前是否可读，并按结果接口的规则返回替代正文。旧记录没有可读结果且已离开收件状态时，`result.state` 为 `unavailable`。对话页只读取本操作员的 HTTP 文字输入，包括已归档 Session 中仍可读的原问题。其他 HTTP 主体和 Telegram 输入均不进入对话页。缺少完整标注字段的旧输入返回 `discussion: null`。只有原问题也无法恢复时，`text` 才为 `null`。

缺少或错误的 API 令牌返回 `401`。未知或不可读的 Session 返回 `404`。无效或重复的分页参数返回 `400`。单条旧记录无法装入空页时返回 `413 SESSION_MESSAGE_TOO_LARGE`。原业务历史仍通过 `GET /v1/sessions/<session_ref>` 及其 `limit`、`cursor` 参数读取。

桌面端在交易会话消息请求中附带 `Hrafn-Order-Cards: 1` 时，列表还包含当前操作员通过 HTTP 直接创建且已经送达的订单展示。此类行的 `text` 和 `discussion` 均为 `null`。原回复的 `result.order_view_ref` 用于打开同一会话的原始展示。它不代表批准。未带此请求头的接口沿用文字历史。

### 私有交易会话的研究附件

通过 `POST /v1/messages?scope=session:<session_ref>` 显式提交一份文本。请求使用现有的认证和请求 ID，整份 JSON 限 32 KiB。`name` 是文件名，`body` 是用户同意保存的全文。Core 不打开本地路径或下载链接。每行最多 2048 个 UTF-16 单元，超限拒收。Desktop 的旧摘录仍只发送确认过的文字，无法从旧摘录恢复未发送的部分。

```json
{"text":"最后两天十年美债收益率怎么变？请引用原行。","attachment":{"name":"rates.csv","body":"observation_date,DGS10\n2024-12-30,4.55\n2024-12-31,4.58\n"}}
```

该条输入只用于讨论，不能指定论坛受众。正文随原消息保存在本地。首轮和会话消息列表包含 `attachment.name` 与 `attachment.line_count`。Agent 可用 `tool_search` 查「附件」，用 `search_context` 按旧文件名找原问题的 `input_ref`，再调用 `read_attachment`。以原问题的 `event_ref` 作为工具参数 `input_ref`，从 `start_line: 1` 开始，`limit` 默认 32，最大 64。单次最多返回 4096 个 UTF-16 单元的完整行。CRLF、LF、CR 均算换行，空行占行号，末尾换行不增加空行。按 `next_line` 续读，到 `null` 为止。引用时保留文件名、行号和原文，接收时间不能证明数据当时已发布。

#### 隔离复现

[样本](../../../tests/scenarios/dgs10.csv)来自 [FRED DGS10](https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10&cosd=2023-01-01&coed=2024-12-31)，含表头 522 行。以下两项测试使用临时数据库、本机回环端口和脚本化 Messages 模型，无需外部模型、交易所或投递渠道。

```sh
mise exec -- node --import tsx --test --test-concurrency=1 --test-name-pattern='FRED attachment|Session attachment history' tests/scenarios/session-discussion-answer.test.ts tests/recovery/session-access.test.ts
```

独立 Core 与 Agent 进程先读 L1，追问时按 L521 的 `next_line` 取 L522。结果与历史均回查到 `DGS10.csv L521–L522「2024-12-30,4.55」「2024-12-31,4.58」，上升 3 bp。` 另一会话用相同引用读取失败。轮换隔离 Core 令牌后，旧令牌查历史、查结果、发追问均返回 401。恢复测试另验证已读回执在关闭 HTTP 访问后不能重用。令牌轮换不会删除本地历史。

### 图表工作区同步

[工作区协议与隔离联调](../../../docs/CLIENT_SYNC.md)列出 `/v1/sessions/<session_ref>/workspace` 的快照、增量、按 `op_id` 提交与查回、版本冲突和关联观察。工作区只同步已经完成的标注编辑。发送讨论、确认 Watch 和交易审批各自沿用原入口。

### 图表讨论附件

`POST /v1/messages?scope=session:<session_ref>` 的 `discussion` 与消息历史返回相同结构。Hyperliquid MAINNET 的 BTC、ETH 和 SOL 永续都支持 `15m`、`1h`、`4h`、`1d`。`annotations` 按附加顺序保存 1 至 8 个图形，共用同一标的、周期和 `as_of_ms`。时间用 UTC 正整数毫秒。价格用正十进制字符串，保留整数兼容性。不能使用科学计数法或多余的前导零。去掉末尾的小数零后，非整数价格最多 5 位有效数字，BTC、ETH、SOL 分别最多 1、2、4 位小数。比如 SOL 允许 `"9.1234"` 和 `"61.354"`，不允许 `"61.3542"`。

| 图形 | JSON 字段与约束 |
| --- | --- |
| 多空仓位 | 保留原有 `direction`、`start_ms`、`end_ms`、`entry`、`take_profit`、`stop_loss`。多头止损低于入场，止盈高于入场。空头相反 |
| 水平线 | `kind` 为 `horizontal_line`，`start_ms` 为锚点时间，`price` 为线价 |
| 趋势线、矩形 | `kind` 为 `trend_line` 或 `rectangle`，两个端点分别为 `start_ms`、`start_price` 和 `end_ms`、`end_price`。矩形两价须不同 |

双端点图形的开始时间早于结束时间。发送附件只供讨论。后续无附件的消息仍按普通 Session 规则处理。最近可读上下文包含原始标注，后续回复不需要从先前自然语言回复猜测价格。详见[图表与行情计划](../../../docs/CHART_MARKET_PLAN.md)。

`discussion.adjustments` 可指明从哪笔已发布的 Agent 水平线开始修改。每项包括从 0 起算的 `annotation_index`、`drawing_ref` 和 `revision`。一个下标至多一个来源，最多 8 项。只提交修改后的图形和来源引用，由 Core 核对同一会话、可读状态、市场、周期和版本。无法核实时不把原价或归属作为事实提供给模型。讨论本身不改写已登记观察。

#### 引用 Topic 原话并附图讨论

对私有交易会话使用 `POST /v1/messages?scope=session:<uuid>` 和一个 `Idempotency-Key`。下面的示例引用已送达的原答，同时提交一条由用户改到 3450.5 的线。联调时把示例 ID 换成当前会话可读的值。`reply_to.event_ref` 取自已配对 Topic 的历史行，`part` 可取 `question` 或 `reply`。`drawing_ref` 和 `revision` 独立取自原图的 `result.chart_drawings[]`，原图可以来自另一轮。

```json
{
  "text": "复核本次改线对原判断的影响",
  "reply_to": { "event_ref": "a634b99b-51d8-4a37-b0c0-920346369980", "part": "reply" },
  "chart_context": {
    "instrument": "ETH", "interval": "1h", "as_of_ms": 1770003600000,
    "visible_from_ms": 1770000000000, "visible_to_ms": 1770003600000
  },
  "discussion": {
    "venue": "hyperliquid", "network": "MAINNET", "instrument_type": "perpetual",
    "instrument": "ETH", "interval": "1h", "as_of_ms": 1770003600000,
    "annotations": [{ "kind": "horizontal_line", "start_ms": 1770001800000, "price": "3450.5" }],
    "adjustments": [{ "annotation_index": 0, "drawing_ref": "04d2cc72-89c4-4337-99ef-ca0a3364f3f7", "revision": 1 }]
  }
}
```

`chart_context` 可省略。附 `watch_layer` 时需同时附视口。组合只供本机讨论，不允许带 `audience`、`attachment` 或 `discussion_only`。General 不支持该组合。私有父消息、未送达的原轮次、其他 Topic 或当前无权引用的对象返回 `404 NOT_FOUND`。验证失败时保留整份草稿。

成功时 `201` 只返回一个新事件的回执。用原请求 ID 和原 scope 读 `/v1/results/<id>?scope=session:<uuid>&progress=1`，按回执的 `event_ref` 在 `/v1/sessions/<uuid>/messages?limit=50` 定位同一行的 `reply_to`、`discussion`、视口和结果。引用的父事件与新事件分开定位。重连先查询已有结果。相同请求重放沿用原事件，同键改动引用或标注返回 `409 IDEMPOTENCY_CONFLICT`。撤销配对授权后历史保留本机提交内容，隐藏受限引用和依赖它的回复正文。

如果在收件后、处理前失去原话的读取权限，结果和进度均为 `failed`，原回执仍可查。恢复权限后重放同键仍指向该失败事件。用户可以核对完整草稿后重新提交。该私有组合可读 Watch、查看和修订图形，不能操作共享 Watch 或通过证据评估触发关联提醒。

沿用 `schema_version: 1`，旧版 Core（含 `7092dab3`）会拒绝该组合并返回 `400 INVALID_MESSAGE`。客户端不能仅凭版本号推断支持，也不能自动删字段、改投论坛或拆分发送。

#### 观察与图层

登记 `price_cross` 的原始桌面消息有唯一同标的、同价格水平线时，`desktop=1` 的观察记录附 `chart_line`。客户端按 `origin` 找到原始消息，复核 `instrument`、`interval`、`as_of_ms`、`annotation_index`、`start_ms` 和 `price` 后再打开快照。

当导航响应声明 `watch_layer: true` 时，桌面可以在含 `chart_context` 的 Session 消息中附带 `watch_layer`。字段为同一条已发布提醒的 `message_ref` 与一至八个互不重复的 `drawing_refs`。客户端只报告提交时启用的图层，隐藏时省略。Core 在原会话核实投递、来源是否仍可读、市场与周期、图形编号以及截止时间，只将核验后的原图数据放进 `context.reported_watch_layer`。不能通过此字段修改图形或授予交易权限。它反映客户端发出消息时报告的图层，不能证明此刻窗口仍在显示该线。没有该字段也不能推断用户已经隐藏图层。

### Agent 绘图

客户端可在 Session 的消息正文中加入 `chart_context`。它描述发送时的可见范围。同一条消息同时传入 `chart_context` 和 `discussion` 时，两者的 `instrument` 与 `interval` 必须一致，否则返回 `400 INVALID_MESSAGE`。时间使用 UTC 毫秒，`as_of_ms` 给出行情截止时间。`visible_to_ms` 可以落在图表右侧留白处。Core 按可见区间与截止时间读取已收盘行情。客户端提供的视口不构成行情事实，也不改变输入的交易权限。

```json
{
  "text": "在图上标出最近几根已收盘 K 线的最低价。",
  "chart_context": {
    "instrument": "BTC", "interval": "15m",
    "as_of_ms": 1798209900000,
    "visible_from_ms": 1798188300000, "visible_to_ms": 1798212600000
  }
}
```

`get_chart_context` 优先使用明确指定的标的和周期，缺省项从当前视口或附件补齐，无提示时沿用 BTC 1h。返回内容包括本次输入的上下文引用、行情和这个 Agent 在同一标的与周期内可修改的标注。`draw_chart` 每次可新增 1 至 8 项。`update_drawing`、`remove_drawing` 使用 `drawing_ref` 和 `expected_revision` 指定目标。工具参数与校验见[绘图协议](../../contracts/chart.ts)。这些操作只改变图表。

`GET /v1/results/<id>?scope=session:<session_ref>` 的可读回复及会话消息的 `result` 可带 `chart_drawings`。每项包含 `drawing_ref`、`revision`、`instrument`、`interval`、`as_of_ms`、`annotation`、`label` 和 `removed`。`annotation` 与用户讨论附件共用单个图形的格式。当前图层按标注身份取最新版本，`removed` 为真时隐藏该项。历史回复保留当时的版本。加载旧消息时不要把旧版本覆盖到当前图层。收到 Agent 标注不会自动附加到下一条消息。

## 只读账户与行情

| 请求 | 数据与结果 |
| --- | --- |
| `GET /v1/market/candles?instrument=BTC&interval=1h&limit=100` | 已收盘的 K 线，`as_of_ms` 可指定历史截止时间。显式对齐周期、已过至少一个完整周期的无缺口历史页可复用一分钟。 |
| `GET /v1/market/live?instrument=BTC&interval=1h` | Core 从公开 WebSocket 取得的最近一根蜡烛。BTC、ETH、SOL 的四个周期分别订阅。`status` 取 `connecting`、`live`、`stale`、`unavailable`、`disabled`。只把 `live` 用作实时报价。`candle` 可为空，非空时 `observed_at_ms` 为接收时刻，`close_time_ms` 是排他的结束边界，价格与量为十进制字符串。 |
| `GET /v1/accounts/<account_ref>/read-authorization` | 返回只读授权状态、`revision` 和 `can_grant`。尚未登记的已配置 UUID 返回版本 `0`。 |
| `POST /v1/accounts/<account_ref>/read-authorization` | JSON `{"action":"grant","expected_revision":0,"confirmed":true}` 确认授权。使用 `revoke` 撤销。返回生效状态和版本。版本不符返回 `409 REVISION_CONFLICT`，账户身份冲突返回 `409 ACCOUNT_IDENTITY_CONFLICT`。超时后通过 GET 查回实际状态。 |
| `GET /v1/sessions/<session_ref>/facts` | 返回 Session 的行情和账户事实。`?refresh=1` 发起有权的只读查询。 |
| `POST /v1/sessions/<session_ref>/mark-replay?as_of_ms=<ms>` | 导入带截止时间的合成 Mark 样本，返回该 Session 的回放引用和事实。 |
| `GET /v1/sessions/<session_ref>/mark-replay/<record_ref>?as_of_ms=<ms>` | 在同一 Session 和截止时间范围内重放。 |

所有表中操作使用本机 API 令牌。账户凭据仍由 core 配置。[只读事实操作手册](../../../docs/READ_ONLY_FACTS.md)

`node:http` 将请求头限制为 8 KiB 并设置 2 秒头部期限。应用从解析完成的请求头起计 3 秒，JSON 请求体上限为 32 KiB。断开和截止会取消读体及尚未提交的数据库调用。提交后连接断开仍可查询回执。

[CLI](../../cli/README.md) 使用同一 API。`GET /v1/results/<id>` 按原回执身份查回 General 或 Session 输入的 `event_ref` 和 `state`。Session 普通文本已收件但尚未纳入 Run 时也返回 `404`。用 `?scope=session:<session_ref>` 先查收件，再查 `pending`、`failed`、`no_reply` 或 `reply`。Telegram 查询另带 `telegram_user_id`。见[结果与恢复](../../../docs/SESSION_CONVERSATION.md#看结果决定下一步)。

Telegram 提案按钮已记录决定时，结果可带 `reply_to`，其中 `event_ref` 指向原请求，`part: "reply"` 指向其确认卡。Core 仅在原请求和按钮属于同一 Session、Telegram 来源、目标和用户时返回这个引用。结果顶层的 `event_ref` 仍指向这次按钮操作。

### 桌面输入进度

桌面用原 `Idempotency-Key` 请求 `GET /v1/results/<id>?scope=session:<session_ref>&progress=1`。和普通结果查询使用同一个 Bearer 令牌、请求身份和 scope。`progress=1` 适用于明确指定 `scope` 的本地 HTTP Session 或 General 输入。个人助手使用 `GET /v1/results/<id>?scope=general&progress=1`，不接受 Telegram 身份查询。General 可以显示服务检查和公开行情工具的状态，不返回工具参数、结果或停止按钮。每次读取未完成的预览都会复查授权与个人上下文。旧客户端省略该参数，保留原响应，包括入 Run 前的 `404`。加参数后，已收件的普通文本在入 Run 前返回 `200`。

```json
{
  "schema_version": 1,
  "kind": "result",
  "event_ref": "a2f78183-c4d1-4c33-8be2-45f1de56a8f0",
  "state": "pending",
  "progress": {
    "stage": "processing",
    "tools": [
      {
        "tool_call_ref": "d2ce28fc-5b21-4a09-9858-21b5c7af513b",
        "tool_name": "get_candles",
        "label": "查询 K 线",
        "status": "succeeded",
        "started_at_ms": 1770000000000,
        "finished_at_ms": 1770000000110
      }
    ],
    "preview": {
      "attempt": "a69c00e4-e32d-4b1e-9467-f6fee503526d",
      "revision": 2,
      "text": "BTC 的近期走势"
    }
  }
}
```

- `progress.stage` 为 `received`、`processing`、`failed`、`completed`、`withdrawn` 或 `stopped`。`state` 为 `pending`、`failed`、`no_reply`、`reply` 或 `stopped`。最终回复使用 `text` 和 `delivery`，失败可带 `notice`。`stopped` 也会出现在普通结果和会话消息历史中。
- 归入 Run 后，`progress.turn_ref` 对应该 Run，`reply_ref` 对应本次输入的 `event_ref`。`events` 返回累计快照，按 `(reply_ref, seq)` 去重，按回复内的 `seq` 排序。`at_ms` 用于显示时间。快工具即使已完成，仍保留 `tool_started` 和 `tool_finished`。自动接续和重试沿用回复身份。
- 普通发送排队。显式插话在原 Session 的消息 POST 中加 `steer_event_ref`，指向当前 `can_stop: true` 的输入，另用新的幂等键。旧回复的 `steered` 事件带 `next_reply_ref`，新回复沿用 Turn。已启动工具保留结果，未启动的每项各有一条 `tool_skipped`。旧回复可先返回 `no_reply`，若 `events_pending: true`，继续读取旧回复直到收到不再带此标志的快照，合并最后一批事件。目标失效返回 `409 STEERING_INACTIVE`，回读原结果。
- `tools` 是完整快照，按开始时间和调用身份排序。同一次调用按 `tool_call_ref` 更新。列表来自 [Session 业务工具白名单](../../runtime/session-progress.ts)，包含行情、会话记录、提案、观察等工具。`label` 是可直接展示的固定名称，`status` 为 `running`、`succeeded`、`failed` 或 `response_lost`。运行中的 `finished_at_ms` 是 `null`。内部收尾 `record_input_processing` 不在列表中。
- `status` 表示工具执行状态。公开研究工具执行完成且回执明确报告数据源不可用时，授权范围内的 `tools` 条目和相应 `tool_finished` 事件保留 `status: "succeeded"`，同时给出 `result_code: "source_unavailable"`，界面显示「数据源不可用」。正常空结果不附此码。执行失败使用 `status: "failed"`。进度不返回原始回执或错误详情。
- Core 默认对有权预览的 HTTP General 和 Session 输入请求 Messages SSE。只接受非流式请求的供应方可显式设置 `HRAFN_SESSION_MESSAGES_STREAM=false`。Telegram、Watch、探测和成交复盘沿用原路径。普通 `POST /v1/messages?scope=session:<session_ref>` 文本即可触发，无需附件。Core 使用 Session 选定的供应方，并在同一次上游调用中接受完整 JSON 或 Messages SSE。只有上游 `text_delta` 产生增量预览。若模型用 `record_input_processing` 提交回复，该正文随正式结果返回。
- `preview` 是可选字段。`attempt` 是本次生成的不透明身份，`revision` 从 1 开始并随正文更新递增。`text` 是本次可展示正文的完整临时快照。新尝试替换旧尝试，字段缺失时清除旧预览。纯文本正常收尾时，Core 在最后增量和正式回复提交之间保留同一次尝试的快照。因 `max_tokens` 接续时，只有同一 Run 和同一输入、执行权和上下文仍有效，且新请求中的前缀与已认可的正文相同时，才在新尝试首个增量前展示该前缀。失败、撤回、授权变化、工具批次或 Core 重启均可能清除预览。只有结果 `state: "reply"` 的顶层 `text` 是权威正文。Core 中断后，已提交的结果仍可查询。若流式派发已登记但完整回复未提交，恢复时会报告失败并保留原输入和调用身份。
- 在途可每 80–100 毫秒查一次，同一输入保持至多一个待完成查询。取消跟随后忽略先前查询的回包；同一 `attempt` 忽略较小的 `revision`。重连只查询原 ID 和 scope，无需重新发送。到达终态后用同一授权结果核对最终正文。

### 停止生成

进度中的 `can_stop: true` 表示当前 HTTP 输入可停止。用原 Bearer 令牌发送 `POST /v1/sessions/<session_ref>/messages/stop`，正文为 `{"request_id":"<原 Idempotency-Key>","event_ref":"<原收件回执的 event_ref>"}`。回执 `kind` 为 `stop_generation`，包含这三个身份字段。`state: "stopped"` 表示停止已持久化，重复停止原输入返回同一状态。`state: "inactive"` 表示输入已完成或当前不可停止。身份不匹配或不可访问返回 `404`。

停止会中止 Core 当前的上游模型请求，并阻止旧 Run 租约写入迟到结果。下一条普通消息仍可处理。已提交的工具效果和回执保留。订单提交与对账按原交易记录继续。连接中断后通过原请求身份查询结果或重发停止命令。已持久化失败的输入收到迟到停止时返回 `inactive`，查询仍显示 `failed` 及原提示。

已停止的前序文本继续阻止新确认。普通结果、带进度结果和会话消息列表的 `result` 会为待处理的 `stopped` 返回 `notice`。原发送者可以用 `text_recovery` 对象作为 `POST /v1/sessions/<session_ref>` 的正文，请求头带新的 `Idempotency-Key`。无已保存效果时使用 `{"kind":"withdraw_text","input_ref":"<event_ref>"}`。需要保留已保存效果时使用 `finish_text`。若当前无法完整核对效果，提示会说明这一点，`finish_text` 会保留现有记录，回执不列出未核对的引用。处置成功后，原结果仍为 `stopped`，`notice` 和 `text_recovery` 不再返回。重新核对原展示后发起一次新确认。已被拒绝的同一确认请求重投时返回原拒绝。

## 订单展示与选择

`GET /v1/sessions/<session_ref>/views/<view_ref>` 读取封存展示，`current` 表示是否仍是该提案的最新版本。`POST /v1/sessions/<session_ref>` 支持 `order`、`replace_proposal_items` 和 `record_order_confirmation`，均带 `Idempotency-Key`。按当前展示明确填写选择，批准后只登记对应的待办。[请求示例与回放](../../../docs/ORDER_PROPOSALS.md)

## 内部工具通道

Session 用 `POST /v1/session/access` 核验当前工作，经 `POST /v1/tools` 提交 `kind: session_tool`。两个接口都使用独立的回环工具端口和工具令牌。通过身份验证且解析为有效 Session 请求后，Core 在原 3 秒基础上为本地来源复验另留 6 秒。Agent 对普通输入的基础等待时间为 4 秒。已有 `watch_request` 的 Run 接管时，首次授权租期包含这 6 秒，授权通过后才续租。Agent 按获准的输入和作用域查询类型，仅为 Watch 在模型派发、工具调用和续租时保留这 6 秒。公开数据源和账户读取仍沿用各自的外部读取时限。代次、授权和来源均须重新核验。

`POST /v1/general/access` 和 `POST /v1/tools` 仅在独立的回环端口上接受 `TOOL_RUNTIME_TOKEN`。外部 API 令牌不能调用[内部工具](../../tool_runtime/README.md)。前者只接受 `scope`、`run_ref` 和 `claim_generation`。core 查出当前输入，按实时渠道权限返回 `input_ref`、`allowed` 和本次启动的随机 `core_instance`。该 UUID 只标识授权来源。回包不含渠道白名单或凭据。缺失或无法核实实例时，agent 暂停派发并重新申请授权。授权后，`receipts` 包含尚未收尾批次中已成功的原工具回执。无权时该数组为空。后者按模型已保存的调用映射登记和提交工具。

`POST /v1/model/invoke` 共用内部端口，仅接受 `claim`、`model_call_ref`、`core_instance`。Core 重新核对当前租约、输入授权、未完成的步骤和 Run 绑定。地址、认证和请求内容都来自 Core 核准的记录。

[凭据管理](../../cli/README.md#manage-business-credentials)使用外部回环端口的 `POST /v1/config/credentials` 和独立 `CONFIG_AUTH_TOKEN`。CLI 与其他管理客户端共用同一个[命令与回执契约](../../contracts/credentials.ts)。普通 API 令牌和工具令牌均无管理权。
