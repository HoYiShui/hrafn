# 从图表发起历史研究

在已连接的 Desktop 交易会话中选择 BTC、ETH 或 SOL 永续图表。切到 4h，在已经收盘的 K 线上拖出矩形。在输入框确认附带的区间和行情截止时间，发送下面这条消息。

> 请在后台研究这个矩形。对 BTC 和 ETH 分别回看 365 天，把成交量也算上。比较相似走势后 24 小时和 7 天的收益分布。

会话中的受理回复记录当时的请求。以原问题下方的研究卡为准，进度包括每个品种的历史分页和最后一步计算。研究完成后可展开报告。选择「回到原问题」，再点原消息的区间即可打开历史图表。可以在同一个会话继续问「24 小时和 7 天都为负，能说期间一直下跌吗」，Agent 会读已保存的研究。两个端点不能还原中间走势。

## 查找研究方法

不确定能研究什么时，在交易会话里问「先查有哪些方法能读取研究进度，再帮我看这个会话最近的研究」。`tool_search` 在本轮允许的研究工具中按名称、关键词或参数名查找。它能返回使用条件和输入格式。后续的读取或启动有单独的工具回执。搜索命中本身不能证明实际执行，也不会授予权限。没有合格矩形时，查不到启动选区研究的工具。

工具可直接调用。搜索和恢复时保留原来命中的名称，下一轮只展示仍可用的方法。General 使用独立的研究摘要。研究中如需自定义计算，可通过[隔离 Python 研究](../ops/STUDY_EVIDENCE.md#自定义-python-研究)在原交易会话请求脚本。

## 保存并复用复盘方法

在 Desktop 自己的交易会话里说「以后每次复盘都按这个方法来」。Agent 会在回复中整理出一份 Skill 草稿。点回复下方的「预览研究 Skill 草稿」，检查来源会话、名称、预期版本、摘要和完整方法正文，尤其是市场、周期、形态定义、观察窗口和来源要求。点「确认保存 Skill」提交，也可以点「取消」回到原会话。收到保存回执后，连接同一 Core 的新交易会话就可以加载这份方法。

Desktop 用已连接 Core 的授权调用 `POST /v1/research-skills`。Core 把请求编号与 Skill 版本一起保存，Desktop 的请求编号包含来源会话和消息引用。澄清和聊天本身只产生草稿。预览和取消都无需写入 Skill。结果待确认时，点「重试同一次保存」会沿用草稿和请求编号。即使重开 Desktop，同一回复里的同一份草稿也保有原请求编号。发生版本冲突时，Desktop 读取当前正文供核对。确认需要更新后，在会话里按当前版本拟一份新草稿，再预览并确认。

CLI 也可提交经过审核的 `skill.json`。它使用已连接 Core 的 `API_AUTH_TOKEN` 和 `API_PORT`。

```sh
mise exec -- pnpm --silent hrafn research-skill list
mise exec -- pnpm --silent hrafn research-skill apply --confirm --request-id review-method-1 < skill.json
mise exec -- pnpm --silent hrafn research-skill get three_bearish_pullback
```

`get` 的参数是草稿中的 `skill`。创建时用 `expected_version: 0`。编辑时读取当前版本，改用新的请求 ID。同一次提交结果未知时，用相同 ID 和 JSON 重试。Skill 可以在同一个 Core 的多个交易会话使用。涉及 TradingSystem 的变更仍需独立确认。

在新交易会话框选已收盘的区间，问「过去一年出现类似回踩，后面通常怎么走？按我保存的三阴回踩方法研究这个选区」。Agent 可以先用 `tool_search` 找方法摘要，再用 `load_skill` 读取指定版本的正文，最后调用 `start_market_study`。三个工具回执分别记录发现、加载和研究受理。

在 `desktop` 目录可用[原生回放](../desktop/scripts/replay-research-skills.mjs)复验已保存的 Astra 草稿日志。它在回环模型端重放原问题对应的完整回复，用真实的隔离 Core 保存和加载 Skill，并用 GPUI 窗口、Metal 客户区帧和 SQLite 核对结果。

```sh
cargo build --locked --offline --features progress-replay,replay-gpu --example window
mise exec -- node --import tsx scripts/replay-research-skills.mjs \
  ../../Hrafn-Day/research22-independent.jsonl target/research-skill-evidence
```

## 按问题找回分析和来源

在发起 Python 分析的交易会话中，可以问「三阴回踩上次的统计是多少？样本和数据来源是什么？」无需复制任务或运行引用。`read_study_analysis` 的 `query` 从该会话可读的分析原题里找关键词。空格分隔的词需全部命中，最多返回最近三个匹配。`more` 表示还有可读匹配，可以用更具体的词缩小结果。省略查询会浏览最近三次运行。选择匹配项后，按 `task_ref`、`revision` 和 `run_ref` 读取统计结果和来源；有下一页时沿用同一运行引用。

回复可以核对分析报告的样本数、研究版本、运行回执、行情场所、价格口径、UTC K 线覆盖和抓取时间。来源里的 K 线根数是输入量，样本数以统计脚本的实际输出为准。

## 计算口径

- 品种分别在**同一 UTC 时间段**提取各自的参考走势，再与各自的历史比较。在 BTC 图上追加 ETH 时，ETH 的参考是同一时段的 ETH 走势。矩形的两个价格用于回到图上，不构成筛选条件。
- 参考范围取矩形内首尾 K 线的开盘时间，两端包含。使用 Hyperliquid 主网永续公开 K 线。按选区末根收盘回看，比较时逐根计算相邻收盘的简单收益率，首根也需要前一根的收盘价。选区中的未收盘 K 线不会被偷换成前一根。
- 支持 15m、1h、4h、1d。可请求 7 至 365 天，实际需要足够容纳参考走势、候选走势、首个前收和 7 天观察期。数据源只保留近期约 5,000 根。以刚结束的区间为例，全年 4h 需要 2,190 根，全年 15m 需要 35,040 根，后者无法由此数据源提供。历史太早、缺页、异常价格和不可用的时间范围都会报告原因。可以缩短回看或在更长周期重新框选。
- 价格距离是逐根收益率差（百分点）的均方根。启用成交量后，每根额外加入量变之差的平方，量变为相邻两根成交量之差除以两者之和，双零记零。价格和量变的单位不同，排序可能随这一选择显著变化。
- 候选的 7 天观察期最迟在参考走势开始时结束。按距离从小到大选择至多 20 个样本，各自的形态与后续观察区间互不重叠。分位数在有序样本上按 `(n−1)×p` 线性插值。基准包含全部合格窗口，允许重叠，也包含选中样本。
- 24 小时和 7 天收益都以形态末根收盘为起点。样本有限，可能相关，未扣手续费、滑点和资金费，不能将上涨比例视为未来概率。

## 运行与恢复

启用 `HRAFN_MARKET=hyperliquid`，同时运行 Core 和 Agent。研究依赖已鉴权的 HTTP 会话及原问题的矩形。`start_market_study` 只接收标注索引、品种列表、回看天数与成交量开关。工具日志和第一版排队记录在同一事务提交。用户可继续对话，也可关闭 Desktop。Core 负责取样和计算，重启时沿用原版本与截面从头取样。研究不会授予交易权限，也不发送 Telegram 消息。

追加品种或成交量会合并要求并生成新版本。运行中的旧版本标记为已取消，已完成的旧版本保留。失败或取消后可重试。读写均按任务和版本复核原会话权限。已撤销访问的任务不返回结果，旧进度和晚到的完成事件不能改写终态。

## HTTP 与证据

`GET /v1/sessions?navigation=1` 的 `market_studies` 表明后端支持研究。旧版未声明该能力时，Desktop 不请求研究列表。

| 操作 | 路径与内容 |
| --- | --- |
| 读列表 | `GET /v1/sessions/{session_ref}/studies`，每项只列最新版本。按返回的 `next_before` 继续用 `?before=…` 读取。 |
| 读原始证据 | `GET /v1/sessions/{session_ref}/studies/{task_ref}?revision=2`。省略版本返回最新版。完成后包含原始分页、逐个候选中选的依据和统计结果。 |
| 取消 | `POST /v1/sessions/{session_ref}/studies/{task_ref}`，请求体 `{"action":"cancel","expected_revision":1}`。 |
| 追加 | 同一路径，`{"action":"extend","expected_revision":1,"instruments":["SOL"],"include_volume":true}`。 |
| 重试 | 同一路径，`{"action":"retry","expected_revision":1}`。 |

`task_ref` 等于发起问题的 `event_ref`。写入遇到版本冲突返回 409，重新读取后按实际状态操作。`read_market_studies` 可以读当前会话最近三项，也可用 `task_ref` 读取指定任务。完整行情只在显式请求详情时返回。

[导出与独立复算](../ops/STUDY_EVIDENCE.md)说明怎样保存 JSON、CSV 和中文报告，以及用 Python Decimal 对照原始行情逐窗计算。请单独保留导出摘要。离线复算验证数据内部一致性，不能单独证明交易所来源。

## 真实模型复验

[复验脚本](../ops/verify-research-runtime.py)使用 Omarchy 上已有的 Node、隔离依赖和经授权的 Magpie Astra。它保留自然语言输入、工具回执、模型回复和独立统计结果。模型通过 Hrafn 的 Messages 接口执行。Core 通过 Hyperliquid `/info` `candleSnapshot` 只读查询获得样本，生成的 Python 在 Bubblewrap 与 seccomp 隔离中运行。脚本只读已有模型选择，凭据临时副本只存在于 `/dev/shm`，退出后随临时运行目录移除。

2026-12-27 UTC 实测保存了 `btc_three_bearish_pullback` v1。新交易会话先通过 `tool_search` 发现摘要，再通过 `load_skill` 取得正文，随后调用 `start_market_study`。BTC 4h 相似形态研究产生 20 个近邻，24 小时和 7 天收益中位数分别为 −0.280600% 和 −1.355972%。

同一研究的自定义三阴统计用 22 页、2,190 根已收盘 K 线，覆盖 `2025-12-27 16:00` 至 `2026-12-27 16:00` UTC。模型生成的脚本与独立复算均得到 24 小时 220 个样本、94 次上涨，7 天 220 个样本、83 次上涨。Astra 在回查中先用原问题关键词搜到运行，再按精确引用读取结果页和行情来源。研究 `164b5a4c-d305-4d01-b578-3f3f8a607fd0` v1 的运行回执为 `0d2c1315-4d4a-40b3-89df-805de74c381b`。另一交易会话使用相同关键词返回空结果。运行期间交易、外部 Outbox 和 TradingSystem 版本新增均为零。

在包含待测提交的工作树执行下面的命令。输出是独立的本地复验日志。

```sh
set -o pipefail
umask 077
git archive HEAD | ssh -o BatchMode=yes omarchy '
  set -eu
  umask 077
  cd ~/.local/share/hrafn
  test "$(findmnt -n -o FSTYPE -T /dev/shm)" = tmpfs
  dir=$(mktemp -d "$PWD/lab-night22-research-XXXXXXXX")
  tar -xf - -C "$dir"
  cd "$dir"
  ln -s ../lab-recall20/node_modules node_modules
  python3 -B ops/verify-research-runtime.py
' | tee research-runtime.jsonl
```
