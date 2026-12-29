# 入场计划与成交复盘

在 Personal 问「最近成交与事前计划有什么偏差？」可以跨会话读取 `entry_review.comparisons`。同一个本地接口也返回这些记录。每个已核对起始成交的轮次对应一条记录，即使原计划未要求等收盘。收盘承诺的 `cases` 和分母单独统计。

- `timeline` 按可知时间排列。按轮次固定的 `pinned_version_ref` 核对确认版，按批准的提案视图、条目和决定定位入场订单。只有批准时已知的直接来源输入、订单或版本关联证据进入事前截面。`original` 保留可读原话，`relation` 和 `verification` 保留支持、反证与核实状态。提案文字本身不能当作用户原话。通过 `review_url` 和 `refs` 可回查原会话中截至查询时可见的记录，包括事后补录。
- `decision_at_ms` 是批准订单的时刻。`decision_minus_close_ms`、`fill_minus_close_ms` 分别用批准和首笔成交时刻减去可核对的收盘时刻，负值表示提前。`decision_to_fill_ms` 是两者间隔。手工指定起点只能回看当时已确认的系统版本及其确认时已知的依据，无法推断下单决定时刻。缺证项见 `unknown`。
- `executions` 按可知顺序列出同一入场订单在本轮的可见成交。绝对基础数量的 `quantity_delta` 是可见累计减计划量，部分成交的负差额不证明最终少成交。限价买入的 `adverse_limit_delta` 为成交价减限价，卖出反向，正值表示不利。市价单无此基准。缺少独立的同期执行报价时，滑点未知。时间差和限价差都不能证明用户动机或滑点。

## 从一笔成交回看批准决定

从 `GET /v1/personal/entry-review` 的 `comparisons` 打开原会话的 `review_url`。在 `timeline` 中找到要回看的 `fill`，复制 `refs.fill_ref`。选择 Core 记录的成交引用，交易所成交号和批准号不能代替它。

在原私有交易会话中，通过 `POST /v1/messages?scope=session:<session_ref>` 分两次发送纯文本。把下列占位符换成同一个成交引用，每次使用新的请求 ID，按原有消息流程读取答复。

1. `回放成交 <fill_ref>` 按这笔成交对应的批准时刻，重看原话、系统版本、封存展示和当时可见的证据。若提案原话引用了原图，回放按引用查找当时的读图结果、标注及修订。先核对支持判断的理由和反证。
2. `揭晓成交 <fill_ref>` 对照原判断，查看轮次固定版本、之后确认的版本、已记录的后续行情和该主订单的可见逐笔成交。累计差额按可见成交量减批准目标计算。成交价格与公开图表行情分开，模拟成交不用于推算市场滑点。

两步都只读，模型不调用工具。原会话缺少匹配的读图回执时，不能据此推断后续走势。没有单独关联的反证记录时，原话里仍可能包含反证。引用不存在、会话不匹配或成交读取授权已撤回时，回放提示无可核对的成交与批准。

## 减仓与解除套保

`GET /v1/personal/entry-review` 和 `GET /v1/sessions/<session_ref>/review` 的 `order_reviews` 按批准展示、决定和提案项逐腿对比。按标的核对 `target_base_quantity`、逐笔 `executions`、`visible_base_quantity` 和 `quantity_delta`。逐笔差额使用本提案项截至该笔的可见累计减批准目标。同一标的的另一提案项另算。`position_basis` 记录批准时使用的持仓观测。`known_at_approval` 保留当时已知的用户原话、系统版本及支持或反证。解除套保的含义从原计划读取，各币的基础数量分别核对。

模拟器的撤单观测可在 `cancellation` 查到。`observed_at_ms` 是读到撤单状态的时间，`known_at_ms` 是复盘可使用该证据的时间。撤销量按实际提交量减撤单回报的累计成交量计算。计划偏差仍按可见逐笔成交减批准目标计算，二者可能因执行取整不同。`fills_match_report` 表示该订单、提交记录的可见成交量与撤单回报累计量一致。回报累计与可见成交分开保留。最终持仓、实际保护、滑点和跨腿盈亏仍需各自的证据。

`through_ms` 和会话复盘的 `as_of_ms` 都按可知时间截断证据。之后收到的成交、轮次归属及撤单回报在旧截面中不可见。查询始终沿用当前读取授权。

会话复盘另返回 `order_item_reviews`，按 `proposal_ref`、`view_ref`、`item_ref` 核对多项展示中的每个下单项、单独减仓项和带决策计划的下单项。`decisions` 保存截至查询时已受理的逐项选择。批准后再拒绝或暂缓，记为 `withdrawn`，原批准和撤回动作均可回查。`submission` 分开记录未发送、已停止发送、已开始发送及有凭据的模拟受理或拒单。`sent_at_ms` 记录本地开始发送的时间，模拟请求数量取自该次提交记录。按轮次查询时，同一展示中有明确归属的项可以带出尚无成交的同组项。同组项的 `episode_ref` 仍为空，提交和成交证据各自归到原提案项。

`target_base_quantity` 来自原计划。`visible_base_quantity` 和 `quantity_delta` 只使用已核对的逐笔成交。已发送而无可核对成交时，数量和差额均为空。模拟终态回报或 Hyperliquid 主单全成交观测的累计量，与同一订单和提交记录的逐笔成交完全一致时，`actual_base_quantity` 和 `actual_quantity_delta` 才确认最终结果。每笔保留 `source`、`record_ref` 和 `revision`。账户、绑定、原生订单、标的、方向或主单身份未对齐的可见成交不会计入该提案项。轮次筛选只计算属于该轮次的逐笔成交。`account_access` 区分 `authorized`、`not_authorized` 与 `revoked`。已批准但当前无读取权限时，提交和执行状态为 `unavailable`。获准读取但缺执行证据时，已发送项的执行状态为 `unknown`。零成交的撤单也须有终态回报。若逐笔成交迟到，先显示回报及可见累计，补齐后才确认最终差额。旧有 `order_reviews` 仍提供批准后的对照。

Desktop 从交易会话的「决策复盘」打开「订单对照」。同标的不同批准提案项可分别选择。批准、逐笔成交和撤单回报各有「遮住此后」，按该条证据的可知时间重新读取。订单对照打开期间会重查同一截面的读取授权，撤回的证据随响应移除。旧 Core 未提供订单对照时，仍可使用决策时间线。

## 收盘承诺

本人在 Desktop Personal 可以直接问「最近三个月说等收盘确认的交易有多少实际提前进场」。在已认证的本地 HTTP 客户端中，`GET /v1/personal/entry-review` 返回全部可见样本。`from_ms` 和 `through_ms` 是包含两端的 Unix 毫秒时间。默认截止当前，向前推三个 UTC 自然月，月末按目标月最后一天截断。例如 `GET /v1/personal/entry-review?from_ms=1704067200000&through_ms=1711929599999` 查询 2024 年第一季度当时已知的证据，读取权限仍按当前状态检查。

统计限于本人当前可读的活跃交易会话和未归档系统。每个交易轮次按开始时的归属成交计一次，拆单和后续加减仓不重复计算。`counts.early / evaluated` 表示能核对时点的样本中提前的比例。`evaluated` 为零时无法估算比例。`counts.fulfilled` 是反例，恰好在收盘时成交也归入这一类。它只表示满足等待时间，不证明价格信号成立。

- 读取轮次固定的系统版本、批准的增仓订单及其直接来源输入。手工归属须有用户明确选定为新轮次起点的同一笔成交，并核对观察记录、版本和时间。`reason` 区分用户指定的轮次开始与批准增仓。前者无法独立证明交易所此前空仓。
- 可核对的写法包括「等 2026-02-06T12:00:00Z 收盘确认再进场」。单次计划或输入写「等 15m 收盘确认再入场」时使用该记录之后的下一个 UTC 周期边界。持续适用的系统版本单写周期没有本次等待的起点。只说「等收盘确认」也没有可比较的时间。自然语言识别有覆盖限制，未识别的表述不代表从未说过。
- `insufficient` 包含缺成交、缺可核对时刻及无法唯一关联的承诺。后者是待核对的原话或安排，`episode_ref` 为空，不能按交易笔数相加。`simulated` 和 `conflict` 分列，均不进入分母。
- 每行 `review_url` 可在同一认证客户端读取。按 `commitments[].refs`、`fill.refs` 对照时间线上的输入、版本、批准提案和成交。`at_ms` 表示发生时间，`known_at_ms` 表示可知时间。Personal 每类最多取两例，`more` 标记省略，计数覆盖全部结果。普通话题与论坛不注入这份统计。

## 实际入场时段

在 Personal 或私有交易会话问「过去 48 小时按北京时间，我的实际入场集中在哪些时段？哪个时段更容易提前入场？」两处都读取本人当前可读的活跃交易会话。截止时间取提问接收时刻，默认往前推三个 UTC 自然月。时段默认按 UTC，也可明确给出北京时间、IANA 时区如 `America/New_York`，或 UTC 偏移如 `UTC+05:30`。时段按当地钟表分为 `[00:00, 08:00)`、`[08:00, 16:00)`、`[16:00, 24:00)`。IANA 时区换算使用成交当时的偏移。仓库未约定亚盘、欧盘和美盘边界，该分组按钟表时间读。

- 实际入场分布的分子是该时段内当前可见、可核对的主网首笔归属成交轮次数，分母是整个查询窗口内同口径的轮次数。按首笔成交发生时间归组，每轮只计一次。用户手工选定的起点沿用其归属证据。
- 提前比例用该时段 `early / evaluated`，即收盘前成交的轮次数除以有可核对收盘承诺的实际入场轮次数。恰在收盘成交与之后成交均计入 `fulfilled`。无承诺、证据不足和冲突按时段列出。模拟、来源不明、缺少或无法验证的首笔归属，以及未关联的单次承诺列在 `unbucketed`。`evaluated` 为零时提前频率未知。样本只描述当前可见记录，无法据此推断原因、长期偏好或交易限制。
- 回答所附 `review_url` 可在同一认证客户端回查。例如 `GET /v1/personal/entry-review?from_ms=1704067200000&through_ms=1711929599999&time_zone=Asia%2FShanghai`。`entry_periods` 带完整计数和逐项证据，模型快照每时段每类取一例。再用样本的 `review_url`、`fill.refs`、`commitments[].refs` 核对原会话。发生与可知时间分别保存。撤权后重新查询同一历史窗口也会移除已撤权的样本。

回放使用临时 SQLite、环回 Core HTTP 和合成成交。时区边界、缺证排除及撤权使用以下回归。带 `HRAFN_ENTRY_ASTRA=1` 的场景通过现有 Magpie Messages 网关调用真实模型，另核对 Personal 与原私有会话的新请求及实际回复。

```sh
mise exec -- node --import tsx --test tests/scenarios/entry-review.test.ts
HRAFN_ENTRY_ASTRA=1 mise exec -- node --import tsx --test \
  --test-name-pattern='Personal and private session answer compound entry periods' tests/scenarios/entry-review.test.ts
```

一次 Magpie 回放中，两处都由 `codex/gpt-6.3-astra` 作答。北京时间 `[00:00, 08:00)` 的实际入场为 `4/4`，提前为 `1/2`。撤销提前样本读取权限后，两处复问均变为实际 `3/3`、提前 `0/1`。无收盘承诺和证据不足各一笔，模拟一笔。另两个时段没有可判定样本。未提前反例的成交 `b0fc7b82-fe3a-4883-a2ee-4de05ab027c7` 恰在承诺的收盘时刻，版本为 `28c033b1-8f40-447f-ab1a-b8edb85ce1ab`。回放结束时提交尝试与非 HTTP 出站均为零。引用在每次重跑时重新生成。

## 隔离回放

```sh
mise exec -- pnpm typecheck
mise exec -- node --import tsx --test \
  --test-name-pattern='Personal entry review|decision review|private entry|adverse limit|calendar months|Private trader memory' \
  tests/scenarios/{episodes,entry-review,personal-memory}.test.ts
```

定向回放共 6 项通过。Core、reconciler 与本地模拟器走完批准、拆单成交和归属，模拟数量 0.2 拆成两笔 0.1，可见差额依次为 -0.1 和 0。另一起模拟入场在批准前记录反证，批准后、成交前补录同一事件时间的解释。Personal 的本地模型替身收到原反证和成交引用，补录只出现在回查页。模拟器执行市价单，限价差的方向和精度用独立十进制样例验证。

手工归属场景使用临时库，通过 HTTP 建立会话、确认计划和绑定，离线插入合成观察与归属事实。跨会话样本中可判定 2 轮，提前 1 轮，收盘时履行 1 轮。另有模拟 1、冲突 1、证据不足 4，分别缺成交、错归属、缺时刻和未关联原话。升级后直接进场的下一轮没有借用上一轮承诺。查询前后输入、上下文记录和成交行数相同，订单尝试数为零。撤销读取授权后旧快照失效。Personal 场景用本地模型替身核实已确认安排进入请求，未关联的安排在可判定数中贡献零笔。以上均为合成样本。

### 多币减仓、分笔成交与撤单实证

Node 24.13.1 经 mise 运行类型检查与 14 项定向回归，全部通过。执行样本由临时 SQLite 库、环回 Core HTTP API、独立 reconciler 和本地模拟器产生。自然语言场景使用环回模型替身生成提案，沿真实 Core 入口确认指令并读取 Personal 与单轮次复盘。

```sh
mise exec -- pnpm typecheck
mise exec -- node --import tsx --test \
  --test-name-pattern='Personal entry review|decision-aware review links|decision review isolates|adverse limit|calendar months|private entry review|Private trader memory|standalone reconciler|merge a fill|complete feedback|history settles|restricted Worker|wrong event identities' \
  tests/scenarios/{episodes,entry-review,personal-memory,execution-events}.test.ts
```

| `demo-empty` 市价单 | 批准目标 | 可见成交 | 计划差额 |
| --- | ---: | ---: | ---: |
| BTC 减半 | 0.01 | 0.01 | 0 |
| ETH 减半 | 0.1 | 0.1 | 0 |
| SOL 撤一半套保·首笔 | 1 | 0.4 | -0.6 |
| SOL 撤一半套保·第二笔后 | 1 | 0.7 | -0.3 |
| 后续另单 SOL 减仓 | 0.2 | 0.2 | 0 |

- 同批三腿沿用展示第 1 版 `9cdf8116-289b-4150-9b3e-95f86c94cd5c`、批准决定 `6281b4e1-b12a-4d28-896c-78357d8b481e`、系统版本 `0699eae2-01c8-456a-948e-186605e3e11b` 和交易轮次 `0ea29810-c116-4321-8592-7acadc3d193d`。批准时间为 `1798369536453`。逐笔回报的发生／可知时间分别为 `1798369537634 / 1798369538638` 和 `1798369538699 / 1798369539661`。首次成交和第二笔成交截面分别用 `1798369538644`、`1798369539665` 查询，后续成交与撤单入库后复查结果相同。
- 撤单观测 `74dbcc5d-718e-4f5c-b504-c983c5d87555` 在 `1798369540640` 读到，`1798369540642` 可知。实际提交 `1`，回报累计 `0.7`，撤销 `0.3`，可见成交与回报一致。重复成交、撤单仍各使用原标识，SOL 原单仅有两个成交记录。批准前记录的「反证原话：小时线已接近收回，但仍不明确」保留原文和未核实状态，仅关联 BTC 计划。后补解释可在最新会话时间线回查，批准证据与早期截面中没有这条记录。
- 独立 reconciler 重启场景重复投递逐笔成交、旧订单快照和撤单快照。Core 读取 `1798369534596` 截面时，撤单已报告成交 `0.005`，仅有一笔 `0.003` 可见，`fills_match_report=false`。迟到的 `0.002` 入库后可见累计为 `0.005`，两笔各计一次，`fills_match_report=true`。提交任务只执行一次。

新增撤单证据实测覆盖 `demo-empty` 的模拟市价单。`demo-open`、真实交易所的主网与测试网、只读账户的外部订单、保护组撤单和实际保护均未用于本次新增路径验收。该复盘不能用来确认实盘鉴权、最终持仓或套保盈亏。

### 三币逐项决策与重启

[三币隔离回放](../tests/scenarios/episodes.test.ts)通过本地模拟器建立 UsageScenario 同量的三笔空仓，再通过 Core 原展示逐项操作。BTC 提交后模拟器暂缓受理，此时批准 SOL、暂缓 ETH。重启后读取原截面，再撤回 SOL、拒绝 ETH，最后由模拟器释放 BTC、成交一笔并撤销余量。Core 共重启三次。回放核对待发送、撤回和部分成交三个历史截面，以及同展示的项引用和模拟器账本。三币减仓组只有一次提交和一笔成交，非 HTTP 出站消息为零。

| 提案项 | 计划数量 | 逐项决定及提交 | 已核对最终成交 | 最终差额 |
| --- | ---: | --- | ---: | ---: |
| BTC | 0.00723 | 批准，开始提交后结果一度未知，实际提交 0.007 | 0.003，撤余 0.004 | -0.00423 |
| ETH | 0.46895 | 暂缓后拒绝 | 空 | 空 |
| SOL | 21.51 | 批准、待发送，重启后撤回 | 空 | 空 |

```sh
mise exec -- node --import tsx --test \
  --test-name-pattern='three-market decision review|late fill after cancellation|reconciled zero-fill' \
  tests/scenarios/{episodes,execution-events}.test.ts
```

本次回放的提案 `a5fdfb3c-e11c-4537-8659-372271fa7383` 使用展示 `ac6e10ad-e7ca-4eec-88f9-5e1ee01afd7d`。待发送、撤回和部分成交截面为 `1798389593107`、`1798389595164` 和 `1798389598063`。BTC 提交 `2bf3db26-598c-4afa-8779-87276eae7113` 对应成交 `cc5b8da4-0bf5-41c6-8595-f01ab7f9f75b` 和撤单观测 `16a1f73a-bf11-49b7-beba-ab01ec6ba253`。重跑会生成新的引用，逐项决定引用可从测试输出核对。[独立回报测试](../tests/scenarios/execution-events.test.ts)另查迟到成交入库前后的最终数量，以及只有可信零成交撤单回报才确认零。

### Desktop 三币逐项复盘

在原交易会话进入「决策复盘 → 订单对照」。按提案及展示归组，每项同时列出决定、提交状态、计划量、实际提交量、可见成交与差额、最终成交与差额。数量以标的为单位，差额为相应成交量减计划量。— 表示缺少可核对的值，`0` 表示 Core 已核对的零。轮次内带出的同组项在详情里仍保留各自的轮次归属。

「查看详情」可看逐项选择及可知时间、计划与持仓依据、提交回执、逐笔成交和终态观测。「返回订单对照」回到该组。带来源消息引用的计划可从详情回查原消息。批准记录按展示、提案项和批准决定精确补充旧有价格比较与批准依据。旧 Core 缺少 `order_item_reviews` 时沿用原订单对照。

从工作树根目录运行以下命令。每次使用新的帧目录，Rust 依赖已在本机缓存时可离线构建。

```sh
(cd desktop && cargo build --locked --offline --features replay-gpu,progress-replay --example window)
HRAFN_ITEM_REVIEW_FRAMES="$PWD/../night19-item-view-evidence/replay-$(date +%s)" \
  mise exec -- node --import tsx --test \
  --test-name-pattern='three-market decision review' tests/scenarios/episodes.test.ts
```

回放只转发测试会话的读取。它使用临时 Core、独立 reconciler 和本地模拟器。`01-original/04-narrow-three-markets.png` 对应 650 × 690 点的三币同屏，`01-original/06-btc-evidence.png` 保留逐笔与终态，`02-restarted/02-before-terminal.png` 显示同一笔可见成交在终态回报前的截面，`02-restarted/04-legacy-core.png` 保存旧端对照。`review-evidence.json` 记录每个请求的范围、截面、逐项证据和桌面写入计数。本次三币组仅产生一笔模拟提交和一笔模拟成交，桌面写入请求与非 HTTP 出站消息均为零。

回放还从 ETH 的来源页返回同一项详情。该合成命令有来源引用，Core 没有返回可读的讨论原文。`08a-source.png` 保存不可读取提示，`08b-eth-decisions.png` 和 `09a-sol-decisions.png` 保存两个不同的决定序列。

锁屏时回放以原生控件坐标投递 GPUI 事件，用 Metal 保存客户区画面。系统窗口截图和 Computer Use 点击未验，Alma 长消息的详情展开与返回也未验。
