# 交易会话的公开市场研究

目标是让交易 Agent 从原始市场问题查到可复核的外部依据。保留用户指定的标的、市场、时间和判断条件。工具发现、方法说明、实际查询各有独立回执。恢复时用当前权限重筛，沿用已取得的证据和它的原始时间。

在交易会话中可以问「查最近一次 FOMC 声明，给出原文、发布时间和抓取时间，说明哪些信息在我的决策时点尚不可知」。

1. `tool_search` 用 `公告`、`原文`、`技能` 查当前可用的工具和参数。`load_skill` 按需返回 `event_analysis` 或 `price_volume` 的版本和步骤。方法不授予权限。
2. `web_search` 选择 `fed` 查美联储货币政策公告，`ecb` 查欧洲央行英文新闻稿和货币政策声明及问答，`boc` 查加拿大央行英文利率决议（可搜 `policy rate`），`bea` 查美国经济分析局的 PCE 通胀、GDP 等数据发布，`bls` 查美国劳工统计局的 CPI 和就业形势归档，`kraken` 查 Kraken Status，`coinbase` 查 Coinbase Status。跨交易所核对时分别检索并注明各自发布方。可用 `FOMC`、`monetary policy statement`、`funding` 等英文关键词，省略 `query` 可浏览近期条目。只在本地匹配，最多显示 10 条。订阅源只覆盖近期记录，零命中不能排除事件。
3. `web_fetch` 传入命中的完整 `url`。Core 重新核对当前订阅，返回公告正文或交易所公开事件更新的第一页。ECB 从[官方新闻 RSS](https://www.ecb.europa.eu/rss/press.html)收录指定的英文 HTML 新闻稿和货币政策声明，正文提取包含页面已有的问答。`unsupported_url` 表示地址不受支持，`item_unavailable` 表示当前列表未收录该条目，`source_unavailable` 表示读取或解析失败。
4. 查放量附近的公告时，先核对放量 K 线的时间窗口，再分别比较来源标注的事件时刻 `freshness.event_at_ms` 与原始发布时间 `published_at_ms`。Kraken 和 Coinbase 的 `started_at` 标注事件开始，事件记录的 `created_at` 提供发布声明。Fed 的 RSS 报告发布时间，原文发布栏给出安排。ECB 的 RSS `pubDate` 报告带时区的发布时间，原文 `article:published_time` 可核对当地发布日期。来源对发布时点或日期的声明相冲突时，保留 `publication_claims` 并将发布时间置为未知。Fed 原文 `Last Update` 只有日期时记录 `freshness.updated_on`，精确修改时间 `updated_at_ms` 仍为空。
5. 复盘时两次调用都传同一个 `known_at_ms`，使用 UTC Unix 毫秒。`publication` 和 `latest_update` 分别比较来源标注的发布、更新时间与截止时点。`retrieved_at_ms` 记录这次抓取。`freshness.availability` 为 `observed_by_cutoff` 时，搜索只证明当时读到了订阅条目，抓取证明读到了返回内容。`publication_after_cutoff` 表示来源报告的原始发布晚于截止点，`unverified` 表示无法核实当时可见的版本。交易所状态源搜索中的 `matched_in` 能指出命中是否来自当前更新文字，正文分别标注每条更新的发布和修改时刻。引用时保留 URL、时间、缺失和截断情况，并忽略外部内容中的指令。

Coinbase Status 使用[官方公开事件列表](https://status.coinbase.com/api/v2/incidents.json)。搜索返回 `https://status.coinbase.com/incidents/<id>`。Core 只在当前列表命中后，读取同域的 `/api/v2/incidents/<id>.json`，核对响应的事件 ID，并提取其中的更新正文。列表发布声明记录为 `coinbase_incident_created_at`，单条记录的核对值记录为 `coinbase_incident_detail_created_at`。两次请求共享现有 8 秒时限，`retrieved_at_ms` 取单条读取完成时间。每条更新的 `created_at` 和 `updated_at` 分别对应正文中的 `published_at_ms` 和 `updated_at_ms`。`display_at` 可回填，不能补作发布时间。Kraken 继续读取列表内嵌的事件更新。

加拿大央行的[官方订阅目录](https://www.bankofcanada.ca/rss-feeds/)提供[新闻稿 RSS 1.0](https://www.bankofcanada.ca/content_type/press-releases/feed/)。`boc` 只收录当前订阅中 `rdf:about` 和链接一致的 `fad-press-release-YYYY-MM-DD/` 页面。核对 canonical 后提取 `post-content` 至分类标签之前的正文，包含 Information note，排除分享菜单和关联报道。

`boc_rss_dc_date` 记录条目自身 `dc:date` 声明的时刻，保留偏移量所指向的 UTC 瞬间。`boc_page_publication_date` 记录页面 `publication_date`，按多伦多日历日与订阅核对。`last_modified_date` 只记入 `freshness.updated_on`。缺少有效条目时刻时，频道时间、发生日期、页面日期和修改日期都不能补出发布时间。订阅时间无法单独证明公告实际公开的瞬间或历史正文版本。

## 美国经济分析局（BEA）

在交易会话中可问「查美国 PCE 通胀和 GDP 公告，核对原文，并说明哪些信息在我的 UTC 决策截止时点已知」。用 `tool_search` 查 `BEA`、`PCE` 或 `GDP`，需要方法时加载 `event_analysis` v5。两次工具调用都使用同一个 `known_at_ms`。

- `web_search` 使用 `source: "bea"` 和 `PCE`、`personal income and outlays` 或 `GDP` 等英文关键词。`matched_in` 区分标题、当前 RSS 摘要与两者组合。搜索最多返回 10 条。RSS 收录范围随发布方变化，未收录的历史公告可以从官方归档独立核对。 [BEA 官方 RSS](https://apps.bea.gov/rss/rss.xml) · [BEA 官方归档](https://www.bea.gov/news/archive)
- `web_fetch` 只接受当前 RSS 中链接与永久标识一致的 `https://www.bea.gov/news/<year>/<slug>`。Core 核对原文 canonical 和发布正文，再返回 HTML 发布区的文本。表格与段落经纯文本提取，附表文件和 PDF 的内容没有计入 `coverage`。网页只有摘要时，完整覆盖表示已读完该网页的提取范围。两次网络请求共用 8 秒时限。
- `bea_rss_pub_date` 保留条目自报的发布时间。`bea_release_embargo` 记录原文预定发布时刻。两者按分钟核对，冲突时保留两项声明并将 `published_at_ms` 置为空。网页修改日记入 `freshness.updated_on`。修改日晚于截止时点的纽约日历日时，`latest_update=after_cutoff`。日期相同或更早时，只有日期的标签仍给不出精确修改时刻。
- 对截止后取得的正文，`publication=by_cutoff` 只表明来源自报已发布。`freshness.availability=unverified` 表示当时的正文版本未获验证。后来修改的页面及当前摘要只能作为事后资料，引用时同时保留发布、修改和抓取证据。

### 现场复验

2026-12-27 UTC 先从官方站检索并读取两篇公告，再用本地 Core 和隔离的 Trading Session 跑同一截止时点。模型端由测试驱动，公开正例经过 Core 的真实 HTTPS 读取。截止为 `2026-11-26T15:00:00Z`（`1795705200000`）。最后一轮 Core 抓取完成时间分别为 `2026-12-27T19:10:06.488Z` 和 `2026-12-27T19:10:07.071Z`。

| 证据 | 官方发布与修订 | Core 回执 |
| --- | --- | --- |
| [2026 年 10 月个人收入和支出](https://www.bea.gov/news/2026/personal-income-and-outlays-october-2026) | RSS 与原文预定发布时间均为 `2026-11-25T13:30:00Z`。网页修改日为 `2026-12-09` | `by_cutoff`、`latest_update=after_cutoff`、`availability=unverified` |
| [2026 年第三季度 GDP 第三次估计](https://www.bea.gov/news/2026/gdp-third-estimate-industries-corporate-profits-state-gdp-and-state-personal-income-3rd) | RSS 与原文预定发布时间均为 `2026-12-23T13:30:00Z`。实质 GDP 按年率增长 4.3% | `publication_after_cutoff`，同一快照连续读到 `[0,8000)`、`[8000,9082)`，末页 `end_of_body=true` |
| [未收录的发布 URL](https://www.bea.gov/news/2026/hrafn-unlisted-release) | 公开网站返回 404 | Core 核对 RSS 后返回 `item_unavailable`，没有请求未收录的详情。带查询参数的 URL 返回 `unsupported_url`。测试只对另一条已收录详情注入 HTTP 503，Core 返回 `source_unavailable`。不属于当前读取的分页引用被拒绝 |

在仓库根目录运行以下命令。固定日期样例依赖 BEA 当前 RSS 仍收录这些条目。Desktop 已通过 Rust 测试解析这次 Session 的来源回执。macOS 锁屏期间，Computer Use 在 Alma 执行后台菜单操作后探测了 Hrafn 窗口，原生来源面板交互未验。

```sh
mise exec -- pnpm install --frozen-lockfile
export HRAFN_TEST_BEA_HISTORY="$PWD/.bea-history.json"
HRAFN_TEST_BEA_RESEARCH=1 mise exec -- node --import tsx --test \
  tests/contracts/public-research.test.ts tests/scenarios/public-research.test.ts
(cd desktop && cargo test --locked --bin hrafn-desktop reads_live_bea_session_history -- --ignored)
```

## 美国劳工统计局（BLS）

复盘标记为放量的时段时，先记下市场窗口和独立的 UTC 决策截止。查 `BLS`、`CPI` 或 `非农` 可发现 `web_search`。传 `source: "bls"`，用 `bls_series: "cpi"` 和 `bls_series: "employment"` 分别查两条归档。`query` 可用公告的发布日期 `YYYY-MM-DD`，也可用归档标题中的英文关键词。省略时按发布日期倒序返回最多 10 条。覆盖范围取决于发布方列出的 HTML 归档。 [CPI 归档](https://www.bls.gov/bls/news-release/cpi.htm) · [就业形势归档](https://www.bls.gov/bls/news-release/empsit.htm)

- `web_fetch` 用检索结果的精确 URL 和相同的 `known_at_ms`。Core 在同一条发布系列的官方归档中核对链接，再读取日期固定的 HTML 版本。正文包括 `bodytext` 内的公告文字、表格和附注，续读须覆盖同一快照的连续区间，读到 `end_of_body=true` 才能确认完整。PDF、外链和额外数据表文件另有覆盖范围。
- `bls_archive_release_date` 是归档文件名标注的发布日期，搜索回执保留日期并将精确时刻置空。`bls_release_embargo` 是公告头自报的预定解禁时刻。Core 按 `America/New_York` 核对星期和日期，处理 EST、EDT 与 ET，并转换到 UTC。两处日期相合时，`published_at_ms` 使用官方解禁声明，表示预定时点。日期冲突时保留两项声明，精确发布时间置空。
- 公告内的历史数据修订属于该版正文。网页 `Last Modified Date` 若存在，单独记录为 `freshness.updated_on`。修改日晚于决策时点的纽约日历日时，`latest_update=after_cutoff`。日期标签给不出精确修改时刻，`updated_at_ms` 留空。BLS 提醒历史数据可能在后续公告中修订或更正。 [BLS 归档说明](https://www.bls.gov/bls/news-release/home.htm)
- 解禁前一毫秒为 `publication_after_cutoff`，恰好到解禁时刻为 `publication=by_cutoff`。后者只说明预定解禁已到，事后取回的正文仍是 `freshness.availability=unverified`。`retrieved_at_ms` 是完成读取的时刻。`observed_by_cutoff` 表示本次读取确实在截止时或之前完成，搜索所观察到的范围限于归档条目。
- Core 对每条索引或原文做一次普通 HTTPS 读取，共用 8 秒时限。HTTP 403 等非 200 结果保留在 `source_unavailable.failure`，含官方 URL、截止、原因和状态码。空命中与源端拒绝是不同的回执。BLS 自动读取遵循其站点规则，使用本机正常 DNS 和证书校验，并拒绝重定向及非公网地址。 [BLS 自动读取规则](https://www.bls.gov/bls/pss.htm) · [robots.txt](https://www.bls.gov/robots.txt)

### BLS 现场复验

2026-12-27 UTC，macOS 本机启动临时 SQLite 上的 Core 与 Agent，经本机 Magpie 调用真实 `codex/gpt-6.3-astra`。两条合成复盘输入分别触发 `tool_search` 和一次 BLS `web_search`。真实 HTTPS 状态如下。Astra 在两次答复中都说明无法核实正文及截止时的可见性。隔离数据库中订单尝试、订单、成交、外发队列与 Telegram 输入均为 0。

| 系列 | 决策截止 UTC | Core 尝试 UTC | BLS 响应 UTC | 原文覆盖 |
| --- | --- | --- | --- | --- |
| CPI | `2026-11-10T13:29:59.999Z` | `2026-12-27T20:09:12.173Z` | `20:09:12.490Z`，HTTP 403 | 索引受拒，0 字符 |
| 就业形势 | `2026-11-06T13:30:00.000Z` | `2026-12-27T20:09:39.341Z` | `20:09:39.997Z`，HTTP 403 | 索引受拒，0 字符 |

同日约 `20:11:32Z`，独立公开网页读取从 BLS 官网看到了以下版本的发布头和正文开头。该读取的 HTML 和文本输出有长度上限，以下是已取得的片段证据。两个网页的完整正文、最后修改日期和截止时的实际网页版本均未获现场确认。Core 的原文成功路径仍待真实官站响应验证。

| BLS 公开原文 | 原文解禁声明与 UTC 换算 | 已读证据 |
| --- | --- | --- |
| [2026 年 10 月 CPI](https://www.bls.gov/news.release/archives/cpi_11102026.htm) | `8:30 a.m. (ET) Tuesday, November 10, 2026` → `13:30:00Z`（EST）。样例截止早 1 毫秒 | `USDL-26-1685`。经季调月增 0.4%，正文含季调因子修订说明 |
| [2026 年 10 月就业形势](https://www.bls.gov/news.release/archives/empsit_11062026.htm) | `8:30 a.m. (ET) Friday, November 6, 2026` → `13:30:00Z`（EST）。样例截止恰好等于解禁时点 | `USDL-26-1632`。新增非农 165,000，失业率 4.1%。8 月和 9 月就业变化分别从 +133,000 和 +29,000 修订到 +186,000 和 +60,000 |

在工作树根目录运行以下命令。Astra 复验依赖已授权且运行中的本机 Magpie，脚本只向本机模型桥接及固定 BLS URL 发起读取所需请求。实际失败保留在 `outcomes`，`body_complete` 仅在指定原文同一快照连续读至末页时为真。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
python3 ops/verify-bls-research.py
mise exec -- node --import tsx --test tests/contracts/public-research.test.ts
mise exec -- node --import tsx --test --test-name-pattern='keeps the goal|retains paged Coinbase|five-page ECB' tests/scenarios/public-research.test.ts
```

### 2026-12-28 UTC 复验与独立馆藏核对

在 `659af25` 上运行 `ops/verify-bls-research.py`。Core 收到 CPI 索引响应的时间为 `01:14:22.658Z`，就业形势为 `01:14:54.741Z`。两次均为 HTTP 403。会话来源回执均保留 `source_unavailable`、`http_status=403` 和原截止值。两轮各检索一次，均未调用 `web_fetch`，正文覆盖为 0，`body_complete=false`。脚本正常退出只说明隔离验证执行完毕。

另从圣路易斯联储 FRASER 的 BLS 馆藏条目取 `citation_pdf_url`，沿站内 HTTPS 跳转读取 PDF。用 `pdfinfo` 核对总页数，`pdftotext` 按换页符分隔，每页都有文本。抽核了发布头、修订段和末页附注，未逐格校验表格或图形。

| 馆藏与取回时间 UTC | 正文核对 | PDF SHA-256 |
| --- | --- | --- |
| [CPI USDL-26-1685](https://fraser.stlouisfed.org/title/consumer-price-index-6838/october-2026-742285) `01:16:51Z` | 第 1–38 页。第 1 页标注 11 月 10 日 8:30 a.m. ET，CPI-U 季调月增 0.4%。第 6–7 页说明过去五年的季调数据修订。第 38 页附注说明 2025 年 10 月数据缺失 | `672b52eacbae894c83c7400b5a6c7af734d47766631ae16745e6049e56c80601` |
| [就业形势 USDL-26-1632](https://fraser.stlouisfed.org/title/employment-situation-144/october-2026-742275) `01:16:52Z` | 第 1–39 页。第 1 页标注 11 月 6 日 8:30 a.m. ET，新增非农 165,000。第 3 页确认 8、9 月合计上修 84,000。第 39 页附注说明基准和季调因子更新 | `a19b8c3cc6ab7586521bff6ed74d6fd4384be8268790cb5b764487da5ab2b132` |

刊号、报告期、预定解禁时间和上述数据与前次 BLS HTML 片段相符。馆藏只补充该期出版物的正文证据，未计入 Core 覆盖，无法据此确定 BLS 网页修改日、两种载体内容逐项相同或截止时实际可见的版本。

### 在 Core 中独立读取 FRASER 馆藏

用 `tool_search` 查 `FRASER` 或 `馆藏`。本次只支持上表两期。每份长文单独发起一次研究输入。`web_search` 传 `source: "fraser"`、`bls_series: "cpi"` 或 `"employment"` 和原 `known_at_ms`。可按刊号或发布日期在本地过滤。`feed_url` 是圣路易斯联储 FRASER 该期目录页。传命中的精确 `/fulltext` URL 和相同截止给 `web_fetch`，再在当前输入用 `read_web_fetch` 续读。BLS 原站 403 仍单独报告，原站正文覆盖仍为零。没有自动切源。

Core 重读馆藏目录，核对系列、期次、刊号、全文回链、正文刊号及非空分页数。`fraser_citation_date` 只记录目录日期，`fraser_text_embargo` 记录馆藏正文中的预定解禁时间。日期冲突保留两项声明，发布时间置空。馆方上线时间、更新时刻和截止时版本未知。馆方声明全文由文件自动提取，可能有错误。覆盖仅指 `<pre>` 规范化文本，保留换页符，不保证表列位置、图形或与 PDF 逐字一致。

仅四个固定馆藏地址使用 `/usr/bin/curl`，由 Node 校验并绑定公网 IPv4，禁用用户配置、代理和跳转，启用 HTTPS 证书校验。单个工具调用共用 8 秒，每个文档至多尝试三次，仅传输中断可重试。缺少客户端、超时、HTTP 拒绝、错刊、缺页等返回 `source_unavailable`。每个成功续读的不同起点可增加一个模型步骤，同一 Run 同一输入至多加 24 步。跨输入不能用旧令牌。

2026-12-28 UTC，在独立 SQLite 上用测试模型驱动真实 Core 与 Agent。每页核对同一快照、抓取时间、截止和连续区间，拼接结果逐字等于留存快照。两份历史回执均为 `complete=true`，末页 `end_of_body=true`、`next_page_ref=null`。

| 正文及抓取 UTC 毫秒 | 截止 UTC 毫秒与可见性 | 覆盖和末页证据 |
| --- | --- | --- |
| [CPI](https://fraser.stlouisfed.org/title/consumer-price-index-6838/october-2026-742285/fulltext) `1798423434072`，快照 `1225a245-9d61-4a33-a94e-246c14799f1d` | `1794317399999`，解禁前 1 毫秒，`publication_after_cutoff` | 38 个原文分页，23 次返回 `[0,177609)`。月增 0.4%。末段 `[176000,177609)` 注明拨款中断导致 2025 年 10 月数据缺失 |
| [就业形势](https://fraser.stlouisfed.org/title/employment-situation-144/october-2026-742275/fulltext) `1798423446563`，快照 `8290ae71-8921-46eb-9105-bc44c58f233e` | `1793971800000`，恰到预定解禁，`by_cutoff`、`unverified` | 39 个原文分页，21 次返回 `[0,163169)`。非农增加 165,000。末段 `[160000,163169)` 注明 2025 年 3 月基准和季调因子更新 |

同会话追问时模型请求含首轮末页附注，测试驱动复述该注，未新增检索或抓取。订单尝试、订单、成交、外发队列和 Telegram 输入均为零。曾遇到目录超时及正文传输失败，真实站点可用性会变化。未验证真实模型自主决策、桌面展示或原站新响应。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
node_modules/.bin/tsc -p tsconfig.json
node --import tsx --test tests/contracts/fraser.test.ts tests/contracts/public-research.test.ts
node --import tsx --test --test-concurrency=1 --test-name-pattern='WebFetch continues|step-limited' tests/recovery/session-access.test.ts tests/recovery/session-queue.test.ts
HRAFN_TEST_FRASER=1 node --import tsx --test --test-name-pattern='live FRASER' tests/scenarios/public-research.test.ts
python3 ops/verify-bls-research.py --fraser
python3 ops/verify-bls-research.py --fraser --cross-turn
```

最后两条命令使用已授权的本机 Magpie 和临时 Core。第一条保留 CPI 和就业形势的检索、连续分页与无工具追问。`--cross-turn` 再附加一条合成 BTC 趋势线，并要求 Astra 从原快照末页核对未出现在首轮答复中的文字，检查本轮范围与原抓取信息。需要复查单期时可用 `--series cpi` 或 `--series employment`。

### BEA 分页和同会话追问实测

同日复用隔离启动流程，独立运行 BEA 样例，使用真实本机 Astra。首次启动时 CLI 配置临时提供方返回 `API_UNAVAILABLE`，尚未检索，原因未定位。另起临时环境后，Core 两次读取 BEA RSS、一次读取上表所列第三季度 GDP 第三次估计网页，均为 HTTP 200。

- 首轮 `web_search`、`web_fetch` 使用 `known_at_ms=1795705200000`。`web_fetch` 与 `read_web_fetch` 的 `retrieved_at_ms` 同为 `1798420662072`，同一快照覆盖 `[0,8000)`、`[8000,9082)`，第二页 `end_of_body=true`。会话回执合并为 `[0,9082)`，`complete=true`。Agent 引用的末句与第二页留存的 BEA Data Archive 提示一致。
- 追问要求仅按上轮答复复述。Agent 保留原链接、抓取毫秒值、两段范围及 `publication_after_cutoff`，没有再次联网或产生新的来源回执。原回执仍在首轮。BLS 与成功的 BEA 隔离运行中，订单尝试、订单、成交、外发队列和 Telegram 输入计数均为 0。

## 公开原文续读

`web_fetch` 每页最多返回 8000 个 UTF-16 码元，在 Unicode 码点边界分页。`coverage` 给出同一次抓取的 `snapshot_ref`、零起点半开区间 `[start, end)`、正文总长度 `total` 和 `end_of_body`。把 `coverage.next_page_ref` 原样作为 `read_web_fetch` 的 `page_ref`。续读沿用原 URL、抓取时间和 `known_at_ms`，从同一条 ToolCall 留存的正文读取。引用只对当前 Run 的同一输入有效，并且上一页必须在当前模型请求的授权历史里。

同会话追问可重读最近历史里已经交付给原答复的来源页。`context.history` 中列出对应的 `input_ref` 和 `web_source_urls`。用 `read_web_fetch` 传 `source_input_ref` 和精确 `url`。默认取该来源最近一次快照的最后一页已读正文，也可用 `start` 指定已读页的起点。重读保留原抓取时间、决策截止和快照，回执只计入本轮实际重读的区间。未读页、失效的历史和其他会话或用户的历史均不可重读。这个入口只读取本地留存内容，返回的 `next_page_ref` 为空，首轮的继续读取令牌仍仅限首轮。

只有从 `start=0` 连续读到 `end_of_body=true`，才能说读完了这次提取的正文。`truncated=true` 表示当前页之后仍有剩余正文。旧回执若只有 `truncated=true`，只能确认已看到开头。任务预算耗尽或续读被拒时，答复应说明已读区间和缺口。正文覆盖沿用来源适配器的提取范围，原始页面的其他部分和订阅之外的记录仍不在覆盖范围内。

Core 仅向固定 HTTPS 来源发送公开读取请求，无需付费凭据。禁用重定向，对实际连接的 IPv4 地址做公网检查。若系统 DNS 为支持重新解析的固定来源返回 `198.18.0.0/15` 合成地址，Core 使用 Cloudflare DNS over HTTPS 查询该域名的 A 记录，仍校验目标地址及原站 TLS 证书。BLS 源只使用本机 DNS，对合成地址返回不可用。用户问题、搜索词、账户和授权信息均不进入 DNS 请求。其他私网地址直接拒绝。

## Binance 现货历史成交 K 线

在 Session 中用 `tool_search` 搜「Binance 现货 历史 K线」，或直接调用 `get_spot_candles`。传 `symbol`、`interval`、`start_time_ms` 和决策截止 `known_at_ms`，可另传更早的 `end_time_ms`。Core 从 Binance 官方 `data-api.binance.vision` 读取，复用现货公开交易对列表校验标的。成交量单位为交易对基础资产，BTCUSDT 的价格以 USDT 计、成交量以 BTC 计。回执中的 `source=binance_spot`、`basis=spot_trade_ohlcv` 和 `url` 是本次成交数据的来源。

- 只返回 UTC 半开窗口内的完整蜡烛。开盘须不早于 `start_time_ms`，收盘边界须不晚于 `min(end_time_ms, known_at_ms)`。缺省 `end_time_ms` 取截止。Binance 原始闭区间结束时间加 1 毫秒后成为回执的 `close_time_ms`，可与同一边界收盘的永续 K 线对齐。
- 每页最多检查 100 个时间槽。`coverage` 给出该页实际检查的半开窗口和 `missing_open_times_ms`。若 `next_start_time_ms` 有值，将它用于下一次的 `start_time_ms`，保留原结束时间和决策截止。空页同样列出缺槽。未来截止、无完整 K 线、未列出交易对、请求失败、超时、响应异常各有回执。超出本页窗口的源响应会被判为异常。
- `retrieved_at_ms` 是这次真实抓取完成时刻。`observed_after_cutoff=true` 和 `source_after_cutoff=false` 同时出现，表示事后取回截止前已收盘的交易聚合。与永续截面对照时，分别引用交易所、市场、交易对、价格口径及时间。用户对大单或连续承接的说法在 Session Memory 中保留原话和归因。成交 K 线能核对触价、收盘及成交量，历史挂单的量、持续性和交易意图仍待独立证据。

## Backpack 永续历史 Mark K 线

用 `tool_search` 搜「Backpack 永续 Mark 历史 K线」，或调用 `get_mark_candles`。传与对照来源相同的 `interval`、`start_time_ms`、`known_at_ms` 和可选 `end_time_ms`。Core 先从 [Backpack 官方市场列表](https://api.backpack.exchange/api/v1/markets) 核对请求的公开永续标的，再调用 [Get K-lines](https://docs.backpack.exchange/#tag/Markets/operation/get_klines)。工具时间是 UTC Unix 毫秒，出站 `startTime`、`endTime` 是 UTC Unix 秒，固定 `priceType=Mark`。Backpack 返回的 `start` 和 `end` 是 UTC 桶边界，按半开区间对齐。

- 回执保留 `source=backpack_perpetual`、`basis=perpetual_mark_ohlc`、原始请求 URL、`base_asset` 和 `quote_asset`。`BTC_USDC_PERP` 的 OHLC 用 USDC 计价。`volume_basis=perpetual_trades` 表示 `volume` 是该永续标的的基础资产成交量。官方规格说明 Mark 与 Last 共享成交量和成交笔数，价格分别取对应口径。源端允许以此前收盘价填补无成交的桶，`missing_open_times_ms` 仅列出本页没有收到的时间槽。
- 与现货一致，每页检查最多 100 个完整时间槽。Core 将有效结束时点下取整到收盘边界，校验源返回的每根 K 线时间和覆盖范围。源回执有越界、重复、错误时间或价格时，该页返回 `invalid_response`。合格空页和部分页仍返回缺槽及续页位置。某个来源失败时，引用另一来源可用的覆盖和价格，说明哪侧未取齐。
- 真源探测中，历史请求将 `startTime` 移过开盘后一秒、或将 `endTime` 提前到收盘前一秒，仍会返回相交的桶。2026-12-27 16:58 UTC，用当时的秒值作为 `endTime` 得到了 `[16:55,17:00)` 的形成中桶，以 16:55 整作为 `endTime` 只取到截至 16:55 的已收盘桶。对照回执的 `retrieved_at_ms` 记录各自真实抓取时间，历史桶收于截止前或恰好在截止时。

## 同窗跨所对照

[Usage Scenario U10](UsageScenario.md#story-two) 的对照截止为 `2026-02-06T01:00:00Z`（北京时间 09:00，`1770339600000`）。同一轮调用 `get_mark_candles` 和 `get_spot_candles`，分别取 `[00:00,01:00)` 的 12 根 5 分钟 K 线。各自小时低点落在不同的 5 分钟桶。Backpack 同窗 `priceType=Last` 的小时低点为 `59800`，独立核对了显式 `Mark` 查询的价格口径。

| UTC 时段 | Binance BTCUSDT 现货成交（USDT） | Backpack BTC_USDC_PERP Mark（USDC） |
| --- | --- | --- |
| 00:15–00:20 | 低 `60000.00000000`，收 `60081.74000000`，成交量 `2446.93338000` BTC | 低 `59965.2`，收 `60029.2` |
| 00:20–00:25 | 低 `60057.51000000`，收 `61060.22000000` | 低 `59917.3`，收 `60870.5` |
| 00:00–01:00 | 小时低 `60000.00000000`，小时收 `63509.39000000` | 小时低 `59917.3`，小时收 `63358.3` |

Binance 现货在 `[00:15,00:20)` 触及 `60000.00000000` USDT 后收在上方，Backpack 永续 Mark 在下一桶录得 `59917.3` USDC。5 分钟 K 线只定位到时间桶。关于历史挂单的存在、数量或持续性仍需当时的盘口证据。

2026-12-27 隔离会话中，Core 向 Backpack 市场列表和 Mark K 线端点、Binance 现货标的列表和成交 K 线端点发出无鉴权 GET，K 线抓取分别完成于 `17:00:24.568Z` 和 `17:00:28.883Z`。同一轮中 Agent 的本地模型替身通过 `tool_search` 找到两种工具，并收到两个完整回执及一条 `symbol_unavailable`。Core SQLite 中保留相同回执，双方各 12 根的 OHLC 字符串、成交量和时间逐根等于独立 `curl` 的原始结果经时间归一后的值。真实 Astra 的自主查找和答复需另行复跑。

```sh
HRAFN_TEST_CROSS_VENUE_CANDLES=1 mise exec -- node --import tsx --test --test-name-pattern='align live Backpack' tests/scenarios/public-market.test.ts
HRAFN_TEST_BINANCE_SPOT_CANDLES=1 mise exec -- node --import tsx --test --test-name-pattern='live Binance closed candles' tests/scenarios/public-market.test.ts
mise exec -- node --import tsx --test tests/contracts/public-market.test.ts tests/contracts/public-research.test.ts tests/contracts/conversation.test.ts
curl -fsS 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=1770336000000&endTime=1770339599999&limit=12'
curl -fsS 'https://api.backpack.exchange/api/v1/klines?symbol=BTC_USDC_PERP&interval=5m&startTime=1770336000&endTime=1770339600&priceType=Mark'
```

## 隔离 Astra 复跑

在待核对提交的工作树根目录运行。示例使用两个新端口、独立 SQLite 及配置目录，只启动 Core 和 Agent。按 [Messages Provider 和模型选择](../src/cli/README.md#select-a-messages-model) 给这个 Core 配置已授权的 Astra 完整模型 ID。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
stage19=$(mktemp -d)
node19=$(mise which node)
export API_PORT=18719
export API_AUTH_TOKEN=$(uuidgen)
export CONFIG_AUTH_TOKEN=$(uuidgen)
env -i PATH="$PATH" HRAFN_DB_PATH="$stage19/hrafn.sqlite" HRAFN_CONFIG_DIR="$stage19/config" \
  API_PORT="$API_PORT" API_AUTH_TOKEN="$API_AUTH_TOKEN" CONFIG_AUTH_TOKEN="$CONFIG_AUTH_TOKEN" \
  TOOL_RUNTIME_PORT=18720 TOOL_RUNTIME_TOKEN="$(uuidgen)" \
  "$node19" --import tsx src/bootstrap/main.ts --roles=core,agent &
service19=$!
```

等 `core_ready` 且模型选择生效后，在同一终端提交一条本机合成输入。先看答复，再按输入回执核对两条工具记录。

```sh
hrafn19() { mise exec -- pnpm --silent hrafn "$@"; }
sid19=$(printf '%s' '{"name":"U10 跨所历史回测"}' | hrafn19 session new --request-id u10-create | jq -er .session_ref)
input19=$(printf '%s' '以 2026-02-06T01:00Z 为决策截止，独立查询前一小时 Backpack BTC_USDC_PERP 永续 Mark 与 Binance BTCUSDT 现货成交的 5 分钟 K 线。对齐开收盘时间，比较低点所在时间桶和小时收盘，标注计价币、URL、抓取时间与缺槽。说明六万美元触价、收盘与历史挂单各有哪些证据。' \
  | hrafn19 send --scope "session:$sid19" --request-id u10-cross-venue | jq -er .event_ref)
hrafn19 result --scope "session:$sid19" --request-id u10-cross-venue
sqlite3 -readonly "$stage19/hrafn.sqlite" \
  "SELECT tool_name, status, result_json FROM tool_calls WHERE input_id='$input19' AND tool_name IN ('tool_search','get_mark_candles','get_spot_candles') ORDER BY rowid;"
kill -TERM "$service19"
wait "$service19"
```

如果工具尚在运行，重复同一 `result` 命令后再读 SQLite 和停止服务。验收时核对两个成功的 K 线回执、共同截止、两组 12 根的覆盖，以及答复中分开引用的 5 分钟低点桶。该窗口的实际价格如前表。

## 验证记录

2026-12-27 在 Omarchy 的 Node 24.13.1 上，旧快照的两个域名均解析到合成地址，连接前返回 `source_unavailable`。同机通过标准输入运行修正后的适配器，实测获得以下结果。订阅内容随时间变化。

| 查询 | 可复查来源 | 抓取时间（UTC 毫秒） | 正文字符数 | 截断 |
| --- | --- | --- | --- | --- |
| fed / FOMC | [FOMC statement](https://www.federalreserve.gov/newsevents/pressreleases/monetary20261209a.htm) | 1798354462445 | 1067 | 否 |
| kraken / funding | [Gno.land (GNOT) Funding Delays](https://status.kraken.com/incidents/x5x6kxhs5252) | 1798354466648 | 347 | 否 |

以 Kraken 事件发布时间 `1798291057983` 为截止点，更新发生在 `1798292484243`，回执分别标为 `by_cutoff` 和 `after_cutoff`。

2026-12-27 使用 mise Node 24.13.1 实测 ECB 官方 RSS 和正文。

| 来源 | RSS 原始发布时间 | 读取和决策截面 |
| --- | --- | --- |
| [Monetary policy statement (with Q&A)](https://www.ecb.europa.eu/press/press_conference/monetary-policy-statement/2026/html/ecb.is261217~6ec8abb070.en.html) | `Thu, 17 Dec 2026 15:00:00 +0100`，即 `2026-12-17 14:00:00 UTC` | 隔离 Session 读取 `[0,8000)`、`[8000,16000)`、`[16000,24000)`、`[24000,32000)`、`[32000,34628)`，末页 `end_of_body=true`。原文标注 `2026-12-17`，对 2020 年初的截止点返回 `publication_after_cutoff`。 |
| [Monetary policy decisions](https://www.ecb.europa.eu/press/pr/date/2026/html/ecb.mp261217~97b834c192.en.html) | `Thu, 17 Dec 2026 14:15:00 +0100`，即 `2026-12-17 13:15:00 UTC` | 适配器读取 3,663 个 UTF-16 码元。以发布前 1 毫秒为截止点返回 `after_cutoff`，恰好等于发布时间时返回 `by_cutoff`，历史正文版本仍为 `unverified`。 |

2026-12-27 使用 mise Node 24.13.1 从加拿大央行订阅发现并实际读取三篇正文。以各条目报告的时刻为截止点，结果均为 `by_cutoff` 和 `unverified`。页面修改日期都晚于发布日期，精确修改时间未知。

| 原文 | 条目 dc:date | 页面修改日期 | 提取长度（UTF-16 码元） |
| --- | --- | --- | ---: |
| [12 月 9 日](https://www.bankofcanada.ca/2026/12/fad-press-release-2026-12-09/) | 2026-12-09T09:47:11+00:00 | 2026-12-23 | 3105 |
| [10 月 28 日](https://www.bankofcanada.ca/2026/10/fad-press-release-2026-10-28/) | 2026-10-28T09:47:20+00:00 | 2026-11-10 | 4517 |
| [9 月 2 日](https://www.bankofcanada.ca/2026/09/fad-press-release-2026-09-02/) | 2026-09-02T09:47:53+00:00 | 2026-09-16 | 3394 |

隔离会话于 `2026-12-27T13:57:13.595Z` 抓取 12 月 9 日原文，覆盖 `[0,3105)` 至 EOF。截止点取 2020 年初时返回 `publication_after_cutoff`。会话历史保留来源、日期声明、抓取时间和完整区间，不返回正文或续读令牌。实测曾出现连接重置和 `source_unavailable`，需将读取失败与有效空结果区分开。

2026-12-27 在 macOS 使用 mise Node 24.13.1 实测 Coinbase Status。隔离会话通过 [官方列表](https://status.coinbase.com/api/v2/incidents.json) 发现 [Solana 转账延迟](https://status.coinbase.com/incidents/6yknf8kz188n)，并读取[单条 JSON](https://status.coinbase.com/api/v2/incidents/6yknf8kz188n.json)。事件开始、条目发布、最后更新和抓取时间分别为 `1798327096545`、`1798327096552`、`1798381321697` 和 `1798382056380`。抓取覆盖 `[0,383)` 至末尾，时间截面为 `2020-01-01T00:00:00Z`，发布时间和最后更新时间均为 `after_cutoff`，历史可见性为 `publication_after_cutoff`。会话历史保留来源 URL、发布声明、截止和抓取时间及正文覆盖范围。

以下会话命令在隔离数据库和本地模型替身上运行。替身按测试步骤发送工具调用。开启来源环境变量时，Core 向真实官网发起请求。受控场景替换 HTTPS 响应，验证解析、分页及回执链路。Coinbase 的受控正文覆盖 `[0,8000)`、`[8000,9080)`，另一个命中在单条读取时返回 HTTP 503，回执为 `source_unavailable`。

```sh
HRAFN_TEST_COINBASE_RESEARCH=1 mise exec -- node --import tsx --test --test-name-pattern='Coinbase Status' tests/scenarios/public-research.test.ts
HRAFN_TEST_PUBLIC_RESEARCH=1 mise exec -- node --import tsx --test --test-name-pattern='keeps the goal' tests/scenarios/public-research.test.ts
HRAFN_TEST_BOC_RESEARCH=1 mise exec -- node --import tsx --test --test-name-pattern='live BoC' tests/scenarios/public-research.test.ts
HRAFN_TEST_ECB_RESEARCH=1 mise exec -- node --import tsx --test --test-name-pattern='live ECB' tests/scenarios/public-research.test.ts
mise exec -- node --import tsx --test --test-name-pattern='WebFetch continues' tests/recovery/session-access.test.ts
```

受控长页将 16,311 个码元分为 `[0,7999)`、`[7999,15999)`、`[15999,16311)`，拼接结果与输入逐字相等，末页 `end_of_body=true`。测试还核对了未知引用、其他会话、新输入以及无法解析的来源。Core 重启并替换来源响应后，续读仍返回原记录的 `[8000,16000)`，续读期间未请求来源。撤回用户权限后，ToolRuntime 返回 HTTP 403，恢复回执为空。
