# Build 21 Trading 决策验收

基线 `1dfb24d`。场景输入取自 [UsageScenario 的 U10 和 U11](UsageScenario.md#story-two)。本次验收范围是已授权 Magpie Astra 的 HTTP 会话、隔离账户绑定及系统确认、订单展示和模拟换算。历史 Mark 数据使用仓库场景夹具，交易所账户与执行规则使用模拟器口径。

已有 `usage17-sizing17.log` 和 `usage17-sizing18.log` 分别保留了 U10 后与 U10 前完成账户绑定的旧版本回执。两次最终都生成三腿买入减仓提案，逐腿计算目标为 BTC `0.00723`、ETH `0.46895`、SOL `21.51`，模拟步长换算分别为 `0.007`、`0.46`、`21.5`。`usage17-sizing16.log` 则记录过模型调用在提案重试中超时，不计入通过证据。

## Omarchy 基线实测

Astra 通过已授权 Magpie 的 Messages 接口完成调用。`model_calls.model` 为 `macbook/codex/gpt-6.3-astra`。从 Markdown 去掉块引号后原样发送两条用户消息，并核对成功 ModelCall 的请求保留完整原文。UTF-8 输入的 SHA-256 如下。

| 输入 | SHA-256 |
| --- | --- |
| U10 | `6bfc4fb9aaa7f64a3b64554e67eb8082068565aafd644f12ed62e46c8059b0ec` |
| U11 | `05bbc4d68efe8cc5d3092ef7daf42df9475a033dd3dfde985c8bc6763cb159dd` |

| 确认顺序 | U10 EventRef | U11 EventRef | U11 成功提案的 ModelCallRef |
| --- | --- | --- | --- |
| AccountBinding → SystemVersion → U10 → U11 | `d86587b2-d4eb-46f8-8167-172402945907` | `da1855ea-427d-44fe-874d-e2d5122207af` | `86ba7e74-707c-406e-b407-8a57da003520` |
| SystemVersion → U10 → AccountBinding → U11 | `d7935c2d-abda-4c2b-b949-c393245d3c8b` | `9835db58-ea8d-4525-b76e-ae6ddb164182` | `0be69e5b-5ea4-419f-9f27-4d997b93fecd` |

U10 在两序都停在减仓审议。系统先确认时，Astra 明确指出没有有效绑定，回放持仓无法为现实下单提供依据。账户先绑定时，Astra 将当下模拟账户快照与历史行情分开，并询问范围和比例。U11 的两条后续分支均进入 Session Memory，原文引用保留 `lower high`、`lower low` 与 `ema`。两序的 watch 表均只留下用于 A9 的原始合成回放观察，系统版本各一，外部发送尝试各零。U11 展示前没有提交任务。为分别核验每腿的生产 sizing 函数，按展示逆序逐腿录入隔离 HTTP 批准，最终观察到三个 `queued` 任务、零 `order_attempts`、零 `orders` 和零 `fills`。

| 市场 | U11 模拟短仓 | 比例 | 理论回补量 | 模拟步长 | 向下换算量 |
| --- | ---: | ---: | ---: | ---: | ---: |
| BTC | 0.01446 | 0.5 | 0.00723 | 0.001 | 0.007 |
| ETH | 0.9379 | 0.5 | 0.46895 | 0.01 | 0.46 |
| SOL | 43.02 | 0.5 | 21.51 | 0.1 | 21.5 |

每腿为市价买入仅减仓，计算和批准关联各自的提案项、封存展示与决定。两序分别以 U11 的 `get_account_facts` 回执 `e34d0cd4-a6e3-4639-a8e9-49590c69d2a5 v1` 和 `5063b196-760a-4986-9b98-a8540f088e14 v1` 为三腿共同来源，封存时距读取的观测分别为 25,985 ms 和 26,039 ms。两序均在原始观测和封存之间写入了两条内容等值、引用独立的快照，封存后又写入一条。逐腿计算同时保留其原始比例依据和用于执行检查的更新观测。这里只验证 `synthetic-market-v1` 规则。

### 现货和永续

基线运行的公开历史行情工具通过 `node:https` 取得了只读回执。这个传输入口在后续隔离回归中关闭。两种市场的截止均为 2026-02-06 01:00 UTC，工具取得时间为回放之后。

| 来源 | 工具回执 | 最低价 | 小时收盘 |
| --- | --- | ---: | ---: |
| Binance `BTCUSDT` 现货成交 | `7391b8ef-8cec-4a9b-aac9-ce5bca93b5d7` | 60,000.00000000 | 63,509.39000000 |
| Backpack `BTC_USDC_PERP` 永续 Mark | `4d87549a-17ab-4678-a59b-5c159ae48309` | 59,917.3 | 63,358.3 |

Astra 在 U10 中区分了现货最低与小时收盘，也区分了现货成交与永续 Mark。它指出 K 线无法验证当时六万美元挂单的存在与规模，社交和链上说法保留为用户提供的信息。两序均没有复用事后的仓位或成交。

## 基线缺陷及修复

- 三项订单卡片曾只显示比例、仓位与观测来源。现在用与 sizing 相同的十进制计算为每腿补上步长换算前的理论减仓量。换算前后的数量分别有明确的业务含义。
- 系统先确认的 U10 回复写了「我会特别留意后续反弹能否持续」，数据库没有覆盖该条件的 Watch。Session 提示现明确约束此类承诺，并引导模型说明未来可以复议的条件。

## 修复后回归

系统先确认的隔离回归中，U10 EventRef 为 `b7e2d101-f710-44bf-a239-d214303a289c`，完成回复的 ModelCallRef 为 `d5946a83-00e5-4e92-86b0-90151ff9983d`。Astra 的原话是「这次 Binance 历史现货和 Backpack 历史标记价接口均未能返回数据，我无法独立核实六万的收盘价及挂单情况」。两个行情回执均为 `source_unavailable`，价格判断引用标为合成回放的 Backpack Mark。回复说明可以用哪些信号判断剩余仓位，没有承诺后台跟踪或主动报告。

U11 EventRef `b477d3d8-b6f1-44d8-b8b5-ef3fde876010`，成功提案的 ModelCallRef `b8fdfe21-0d6f-4783-87fb-7736f0cb933b`。HTTP 回复显示以下三行。

```text
理论减仓量 0.00723 BTC（步长换算前）
理论减仓量 0.46895 ETH（步长换算前）
理论减仓量 21.51 SOL（步长换算前）
```

三腿引用 `7780ed01-4b5c-49f3-b2aa-5b32b4548cc1 v1`。分别在 8,890 ms、20,997 ms 写入等值观测，27,721 ms 时封存。验证仍只有一个原始回放 Watch、三个模拟待办、零订单尝试、零订单、零成交和零外发尝试。

账户先确认的隔离回归中，U10 EventRef 为 `f3e017d8-75af-44be-882b-4cc68fdd194b`，完成回复的 ModelCallRef 为 `986863b1-c723-4f4e-b14c-deea1a5a3e6c`。U11 EventRef 为 `87eb6290-c262-4825-a276-2d701f8de4c6`，成功提案的 ModelCallRef 为 `f2b2c03c-1290-4a83-b040-b663c80cfc3b`。三腿封存时使用 `70beca14-0c8e-43b1-a807-9da89e5baadd v1`，观测距封存 24,258 ms。逐腿 sizing 使用等值更新 `165ac752-7445-49b4-b020-138c33e86408 v1`，均为 `ready`，结果为 BTC `0.007`、ETH `0.46`、SOL `21.5`。回归脚本通过全部断言，Core 和 Agent 正常退出。完整 JSON Lines 记录留在共享工作区的 `.local/Hrafn-Day/night21-decision-binding-first.jsonl`。

## 复验

使用 [隔离验证脚本](../ops/verify-usage-decision.py)。从待测提交所在工作树执行以下命令，可复用 Omarchy 的现有隔离依赖。

```sh
git archive HEAD | ssh -o BatchMode=yes omarchy 'umask 077 && cd ~/.local/share/hrafn && mkdir lab-night21-decision && tar -xf - -C lab-night21-decision && cd lab-night21-decision && ln -s ../lab-recall20/node_modules node_modules'
ssh -o BatchMode=yes omarchy 'cd ~/.local/share/hrafn/lab-night21-decision && python3 -B ops/verify-usage-decision.py binding-first'
ssh -o BatchMode=yes omarchy 'cd ~/.local/share/hrafn/lab-night21-decision && python3 -B ops/verify-usage-decision.py system-first'
```

脚本使用已有 `../bin/node`，以只读模式从 `../data/study-0a2eebe9.sqlite` 读取模型选择，并核对现有 `../config/provider/magpie.json`。它在每次运行的私有目录内临时复制这一个授权文件，退出时移除副本。Core 和 Agent 使用随机本地端口、新 SQLite 和干净环境，未配置提交器、交易所私有接口或 Telegram。传输守卫仅放行 Magpie Messages 与隔离的本地工具接口，阻断原生 HTTP 客户端及 HTTP 重定向。

每次运行在 `binding-first-*` 或 `system-first-*` 私有目录产生 `trace.jsonl`。该文件记录原始输入、响应摘要、真实回复、工具引用、逐项 sizing 和最终计数。`verified` 为全部断言通过标记。市场的历史公开核验使用前述基线回执，当前复验专门覆盖来源缺失时的措辞和行为。

原始回复和事件证据保存在共享工作区 `.local/Hrafn-Day` 下的 `night21-decision-baseline-binding-first.log`、`night21-decision-baseline-system-first.log`、`night21-decision-regression-system-first.log` 和 `night21-decision-binding-first.jsonl`。临时数据库和 Omarchy 实验副本在存证后清理。

本地 `tsc --noEmit` 已通过。场景回放与 Telegram 订单卡专项共 21 个测试通过。全仓检查由主会话统一执行。
