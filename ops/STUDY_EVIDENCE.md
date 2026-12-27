# 从图表选区导出研究证据

在该工作树根目录使用 Python 3.9+ 标准库。准备好原会话的 `SESSION_REF`、原输入消息的 `TASK_REF` 和正整数 `REVISION`。`task_ref` 对应触发研究的输入事件，追加研究沿用该引用并产生新版本。用会话和输入事件回查原消息，再用矩形的 `annotation_index`（从 0 起）、时间及价格定位选区。导出不读取消息正文。

## 桌面导出

使用已有桌面环境注入的 `API_PORT`、`API_AUTH_TOKEN`。不要在命令行、脚本或日志里填写令牌。选一个受信任、已存在的私有父目录，下面的目标目录必须尚不存在。示例在用户主目录创建新目录。

```sh
OUT="$HOME/study-${TASK_REF}-r${REVISION}"
python3 -B ops/study_evidence.py export \
  --session "$SESSION_REF" --task "$TASK_REF" --revision "$REVISION" --out "$OUT"
```

仅向 `127.0.0.1` 的指定端口发出一次带 Bearer 认证的 `GET /v1/sessions/{session_ref}/studies/{task_ref}?revision=N`。不使用环境代理，不跟随重定向。只接受已完成的 v1 研究。全部品种通过复算后创建目录（0700）和三个独占新文件（0600）。已有目录、文件或符号链接均不会被覆盖。写盘中断可能留下不完整目录，请以退出码 0 为准，重试时换新目录。

| 文件 | 用途 |
|---|---|
| `evidence.json` | 保留响应中的研究、选区、全部品种的原始分页 OHLCV、报告及摘要，另附请求的 `session_ref` 和 `sha256`。可单独离线使用。 |
| `summary.md` | 中文摘要、原消息定位信息、最近邻、方法、局限、近邻与基准的分布及方向联合表。 |
| `matches.csv` | 按品种和距离排名列出每个入选样本的 UTC 起止时间、距离、末收、24 小时及 7 天终点价和百分比收益。 |

响应使用字段白名单，拒绝额外账号字段和未经核实的摘要。会话及任务引用仍可关联个人研究，文件请私下保管，勿提交到仓库。导出时将终端打印的 SHA-256 另存到独立可信处。

## 离线复算

无需桌面、网络、凭据、TypeScript 或行情服务。传入整个导出目录可核实三份文件。传入单个 JSON 时只复算该文件，旁边的 Markdown 和 CSV 不影响结果。

```sh
python3 -B ops/study_evidence.py verify "$OUT"
python3 -B ops/study_evidence.py verify "$OUT/evidence.json"
# 如已单独保留导出时的摘要，将其传给 EXPECTED_SHA256 后选择对应命令
python3 -B ops/study_evidence.py verify "$OUT" --sha256 "$EXPECTED_SHA256"
python3 -B ops/study_evidence.py verify "$OUT/evidence.json" --sha256 "$EXPECTED_SHA256"
```

目录模式先独立复算 `evidence.json`，核对内嵌摘要和可选的 `--sha256`。两种模式使用相同的 JSON 摘要。通过后，工具在内存中按导出逻辑重新生成 `summary.md` 和 `matches.csv`，依次逐字节比对 UTF-8 内容，包括换行和行序。三个文件应为普通文件，缺失、符号链接或衍生内容不一致时会指出文件名。校验不会改写或补齐文件。

成功返回 0 并打印摘要。失败返回非零，停止在首个错误，未通过的版本不能视为已核实。字段差异会尽可能给出品种和字段路径。HTTP 失败只报告状态码。请检查本机 UTC 时钟、版本、访问权限与输出路径。

- 从会话请求绑定任务和版本，核对研究选项、矩形、各品种顺序及完整分页。逐根验证价格与量的十进制格式、正价、非负量、高低价覆盖、UTC 周期、连续性、页来源、观测时间和末根已收盘。图表截面不能在未来。末收后读取到的页面不能带入末收后的行情。
- 使用 40 位有效数字的 `Decimal`。对选区的每根 K 线计算相对前收的百分比收益。量价模式加上 `(本量−前量)/(本量+前量)`，双零记 0。两个分量各自作差、平方并累加，除以选区根数后开方。按未舍入平方和及时间升序取样，每个形态连同后 7 天互不重叠，至多 20 个。最后一个样本的第 7 天终点可以恰好等于选区首根开盘。
- 从每个候选的形态末收计算 24 小时和 7 天终点收益。全体候选构成可重叠基准，含入选近邻。分别按未舍入值统计正、平、均值、极值、按 `(n−1)q` 线性插值的分位数和跌平涨 3×3 联合计数。逐项核对整个报告、每个近邻、单段或多行摘要，以及存在时的 `study.highlights`。收益保留 6 位小数，距离和参考特征保留 8 位。
- 证据摘要取去掉顶层 `sha256` 的 JSON，按键排序、无额外空格、中文不转义，以 UTF-8 计算 SHA-256。内嵌摘要可以发现未同步改写的字段，包括不影响收益的有效高低价。若证据和摘要一起被替换，需要独立保存的摘要才能识别自洽替换。复算验证证据内部一致性，无法证明原始行情来自交易所，无法独立确认服务端会话归属。基准只存统计量，逐窗收益在复算时生成，原报告没有逐窗基准明细可供逐行比对。

## 导出指定版本的原始行情与分析代码

对连接到本机 Core 的终端设置 `API_PORT` 和 `API_AUTH_TOKEN`。研究详情的 URL 提供 `SESSION_REF` 和 `TASK_REF`。从研究卡读出版本号。从该版本的分析记录读出要导出的 `run_ref`，用 `GET /v1/sessions/{session}/studies/{task}/analysis?revision=N` 查看运行和 `previous_run_ref`，再用 `run_ref` 查询历史运行。

```sh
python3 -B ops/study_files.py export --session "$SESSION_REF" --task "$TASK_REF" \
  --revision "$REVISION" --run "$RUN_REF" --out "$OUT"
python3 -B ops/study_files.py verify "$OUT" --sha256 "$SOURCE_SHA256"
```

省略 `--run` 时只导出原始行情和研究证据。通过 Personal 引用访问时可传 `--personal-ref` 和 `--source-ref`，后者接受引用 UUID 或 `today`。导出使用一次带原会话权限的 `GET /v1/sessions/{session}/studies/{task}/export?revision=N&run_ref=UUID`。版本必填，运行必须属于该版本。如果会话、引用或代码回复已失去访问权限，或运行不属于该版本，接口返回 404。能读到但尚无完整证据的版本或运行返回 409。

- `candles.csv` 按品种和开盘时间排序，保存该版本所有已收盘 K 线的 Unix 毫秒时间和原始 OHLCV 十进制字符串。`evidence.json` 保留分页、每页观察时间、选区及原报告。
- 指定运行后，`analysis.py` 保留实际执行的 UTF-8 代码，`analysis-input.json` 保留实际输入字节，`analysis-result.json` 保留 Core 记录的运行报告。导出和复验均核对输入与脚本摘要，并复算原研究报告。
- `source.json` 记录会话、任务、版本、行情来源、行数、区间、所选运行及各文件摘要。`SOURCE_SHA256` 是导出命令打印的清单摘要，可独立保存。清单记录的 `execution_report_sha256` 来自 Linux 执行收据，Core 已对原始封包核验；本地报告文件另有自己的字节摘要。

导出命令只读回已保存的资料，输出目录必须是新路径。`verify` 可离线执行，无需 API 凭据。已经保存的本地文件仍由本机文件权限控制。

## 自定义 Python 研究

以下两个命令都会运行提供的 Python。默认通过 SSH 调用 `omarchy` 上的 Bubblewrap、seccomp 和系统 Python 3。脚本只收到各品种完整历史窗口的已收盘 OHLCV，按时间从早到晚排列。输入不含会话标识、聊天、令牌或账户。运行环境禁用网络、创建子进程和宿主资料目录访问，限制输出为 1 MiB、地址空间为 512 MiB、执行时间默认为 10 秒。没有隔离工具时停止，不回退到宿主执行。

**从已导出的证据运行指定脚本**。示例计算整个历史窗口按收盘价的最大回撤和恢复时间。历史最高点尚未收复时，恢复时间为 `null`。

```sh
python3 -B ops/study_python.py "$OUT" --sha256 "$EXPECTED_SHA256" \
  --script ops/study_python_drawdown.py --out "$OUT/analyses"
```

**让 Agent 根据问题编写并运行脚本**。这条命令会向对应 HTTP 交易会话发送一条 `discussion_only` 消息，消耗该会话的模型额度。使用与桌面导出相同的环境。只在隔离工具就绪的 Linux 本机使用 `--local-linux` 代替 SSH。

```sh
python3 -B ops/study_agent.py --session "$SESSION_REF" --task "$TASK_REF" \
  --revision "$REVISION" --out "$OUT/analyses" \
  --question '逐币统计连续三根收跌后第六根收盘相对第三根收盘的收益。允许重叠，只统计后续六根完整的样本，报告次数、上涨次数和平均百分比。'
```

命令先核验研究版本和证据，保存请求 ID，按原收据等候最终回复。只接受一个完整的 Python 代码块。执行前重新读取原版本，拒绝来源变化或撤权。代码出现在原会话中，脚本结果留在打印出的私有目录，不会自动发回对话。`run-*/analysis.py` 保存实际运行的脚本，`result.json` 保存来源、输入和代码摘要以及计算结果。请核对统计口径，执行成功不保证方法正确。等待超时或断线后先按 `request.json` 的原请求 ID 检查会话，重新运行命令会创建新请求。

在仓库根目录执行 `STUDY_PYTHON_LIVE=1 python3 -B -m unittest discover -s ops -p 'test_study*.py'` 可同时运行真实 SSH 隔离测试。省略该变量时跳过需要远端环境的测试。

## 桌面研究工作区

在已有的隔离开发实例中，让 Core 和 Agent 使用同一开发库，配置好 HTTP API、工具运行时和原交易会话的模型。只给 Core 设置 `HRAFN_STUDY_PYTHON=omarchy` 并重启。Core 使用 `/usr/bin/python3`，SSH 需要能在无交互、无转发、无 SSH agent 的环境连接 `omarchy`。Linux 本机具备相同的 Bubblewrap、prlimit、seccomp 和 Python 环境时可设为 `local-linux`。未设置时新分析返回 503。新建行情研究还需 Core 启用 `HRAFN_MARKET=hyperliquid`。

打开已完成的研究，输入问题。每次新提问或修改会在原会话追加一条 `discussion_only` 消息并消耗模型额度。Core 最多等待最终回复 300 秒，沙箱执行限时 10 秒。API 路径为 `/v1/sessions/{session}/studies/{task}/analysis`，使用现有 API 授权。

- `POST` 提交 `{"revision":2,"run_ref":"<新 UUID>","action":"start","question":"按品种统计样本数"}`。网络重试沿用原 UUID 和问题，修改或重新运行使用新 UUID。
- `GET` 带 `?revision=2` 读取该版本最近一次分析。`analysis.code` 为实际脚本，`analysis.result` 保留与 `result.json` 一致的执行报告，其中 `result` 为脚本打印的对象。原研究摘要和逐币报告仍由研究详情接口提供。
- `POST` 提交 `{"revision":2,"run_ref":"<原 UUID>","action":"cancel"}` 取消。重启后 Core 复用已有 Session 回执，必要时重新隔离执行中断的脚本。已取消或被替换的任务不能覆盖后续结果。

在仓库根目录执行下列定向测试。它使用临时库、合成行情和本地模型响应，在真实 `omarchy` 沙箱中计算并验证 21 根 K 线，同时检查中断、重新读取、取消和撤权。

```sh
STUDY_PYTHON_LIVE=1 mise exec -- node --import tsx --test --test-name-pattern='Study analysis binds' tests/recovery/session-stream.test.ts
```

## 仅运行本工具测试

```sh
(cd ops && python3 -B -m unittest -v test_study_evidence)
```

合成行情与模拟 HTTP 响应覆盖两版摘要、可选要点、量价重排、零量、并列、时间边界、分位数、联合方向、跨页多品种、文件保护和重算摘要后的证据篡改。测试不访问真实服务。
