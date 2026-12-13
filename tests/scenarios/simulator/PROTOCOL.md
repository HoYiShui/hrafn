# 阶段 11 模拟交易所夹具协议

`create_simulator_for_tests()` 分配本次测试专用的临时目录和 SQLite。`fixture.start()` 启动独立 Node 进程，在 `127.0.0.1` 上分配临时端口，返回 `send_access` 和 `read_access`。`fixture.stop()` 等待进程退出，`fixture.stop("SIGKILL")` 模拟强杀。再次 `start()` 打开同一账本并签发新的能力。`fixture.dispose()` 停止进程并删除该夹具创建的目录。

## 发送和查询

每笔请求以 `{ account_id, client_order_id }` 标识。账户使用 `sim-` 前缀，客户端订单标识使用 `synthetic-` 前缀。前缀后接受 1 至 64 个小写字母、数字或连字符。同一客户端标识可用于不同模拟账户。数量为正十进制字符串，整数及小数各最多 80 位，原始字符串保留。

| 客户端 | HTTP | 结果 |
| --- | --- | --- |
| `create_sender_for_tests(send_access).submit_order(submission, signal?)` | `POST /submit` | `{ kind: "accepted", order_id, duplicate }`、`{ kind: "pending" }` 或传输错误 |
| `create_reader_for_tests(read_access).get_history(ref)` | `GET /history` | `unknown` 或带订单、逐笔成交、可见和观察时间的 `found` |
| `create_reader_for_tests(read_access).get_open_order(ref)` | `GET /open` | 当前订单或 `null` |
| `create_reader_for_tests(read_access).list_events(ref)` | `GET /events` | 可按返回顺序投递的观察事件，含稳定事件标识 |

订单查询使用 `account_id`、`client_order_id` 两个参数。能力通过 `Authorization: Bearer …` 发送。错误能力返回 HTTP 403，非法输入返回 400。同一账户和客户端标识的有效提交每次都写入接收记录。相同参数复用原结果，不同参数返回 409。发送客户端可通过传输错误和 HTTP 状态区分结果。

## 账户快照

生产发送端 `create_simulator_sender(send_access).get_account(account_id, signal?)` 使用 `GET /account`。该入口使用发送能力，仅接受一个 `account_id`，值为 `sim-demo-empty` 或 `sim-demo-open`。两个账户初始可用保证金均为 50000 USDC。`sim-demo-open` 初始持有 1 BTC 多仓，`sim-demo-empty` 初始为空仓。

提交可带 `trade`，其中 `market` 为 `BTC`、`ETH` 或 `SOL`，`side` 为 `buy` 或 `sell`，`position_effect` 为 `increase` 或 `reduce`。缺少 `trade` 的提交沿用原订单行为。账户快照根据带 `trade` 的已受理订单计算持仓、可用保证金和可减数量。BTC、ETH、SOL 的每单位保证金分别为 50000、2500、100 USDC。

账户快照的顶层 `open_orders` 列出带 `trade` 的订单中仍有余量的订单，包含 `exchange_order_id`、`market`、`side` 和 `remaining_quantity`。空数组表示没有这类挂单。旧版模拟器可以省略该字段。

增仓的成交和余单占用保证金。撤销增仓余单释放对应保证金。减仓余单冻结同方向的可减数量，成交释放持仓占用的保证金。`accounted_attempt_refs` 包含当前仍有成交或余单计入快照的客户端标识，去掉 `synthetic-` 之后只保留有效 UUID。隐藏成交在受理时计入快照，延迟提交在受理前没有账户影响。

`execution.order_impacts` 对每个带 `trade` 的已受理订单列出 `client_order_id`、`accepted_at_ms`、`trade`、`cumulative_filled`、`remaining_quantity` 和 `collateral`。增仓的 `collateral` 是成交和余量占用的保证金，减仓时是已成交部分释放的金额。零成交撤余保留一项零影响记录，`accounted_attempt_refs` 中不再计入这一项。core 按账户、原绑定代次、市场、方向和金额核实变化。

模拟器在受理事务内检查带 `trade` 的演练账户订单。可用保证金或可减数量不足时，即时提交返回 422。延迟提交的 `fixture.release(ref)` 抛出含 `insufficient_account_capacity` 的错误，该请求保留待受理状态。

## 故障与测试控制

提交包含 `quantity` 和 `fault`。部分成交故障另带 `fill_quantities`，包含两个正数量并且合计小于父单数量。

| `fault` | 可观察行为 |
| --- | --- |
| `normal` | 受理并返回挂单 |
| `drop_reply` | 提交受理事实后关闭连接 |
| `defer_acceptance` | 持久记录请求，等待 `fixture.release(ref)`。即使客户端取消或模拟器重启，也可用原请求受理 |
| `hide_filled_history` | 持久记录整笔成交后关闭连接，历史和事件保持隐藏，直到 `fixture.release(ref)`。当前挂单始终为空 |
| `partial_fill` | 两笔逐笔成交，保留余单。事件包含重复和乱序的累计快照及逐笔成交 |
| `fail_protection` | 同样保留两笔成交和余单，订单的保护状态为 `failed` |

`fixture.inspect()` 返回去重前接收记录、首次提交、订单、历史可见时间和逐笔成交。接收记录包含丢回复标记和延迟提交的客户端断连时间。以下控制只经父子进程 IPC 提供。

- `fixture.release(ref)` 受理延迟提交或公开隐藏历史。重复调用保留已有事实和可见时间。
- `fixture.fill_next(ref, { sequence, quantity })` 为已受理且可见的挂单写入下一笔成交并返回 `Fill`。`sequence` 从 1 起算，包含受理时的成交。`quantity` 为正十进制字符串且不得超过剩余挂单量。同一受控序号和原始数量字符串重试返回原成交，数量不同则拒绝。成交用控制执行时的 Unix 毫秒时间，时钟回拨时沿用上一笔成交时间或受理时间。
- `fixture.cancel_remaining(ref)` 撤销剩余挂单并返回状态为 `cancelled` 的 `Order`。`remaining_quantity` 置为 `"0"`，已成交量及保护状态保留。重复调用返回原撤单快照。已完全成交的订单拒绝撤单。`/open` 对已撤单订单返回 `null`，`/history` 仍返回订单和逐笔成交。

`Order` 分开报告 `quantity`、`cumulative_filled`、`remaining_quantity` 和 `protection`。历史、事件和 `inspect` 中的每笔 `Fill` 都包含 `fill_id`、`quantity`、`price` 和 `executed_at_ms`。模拟交易所按同一订单的成交顺序生成合成价格，首笔为 `100.00`，此后每笔加 `1.00`，以正十进制字符串保存。受理时发生的成交使用订单受理的 Unix 毫秒时间，保存为非负整数。价格和执行时间随逐笔成交写入 SQLite，查询和重放直接读取已保存的值。

受理时部分成交的事件序列先给最新累计快照，再交错给出逆序和重复的逐笔成交、重复的最新快照，以及更旧的累计快照。每次受控成交在已有序列后附加逐笔成交事件和一条新修订的快照。撤单仅附加一条新修订的快照。跨重启查询同一序列会得到相同的事件标识、修订和内容。

模拟器进程在新建临时目录内启动，环境变量不由父进程继承。发送和查询客户端使用固定地址 `127.0.0.1`，请求各发一次。传输错误由调用者判断后续动作。

## 阶段 11 接入点

场景从 `fixture.ts` 导入夹具及客户端。把 `send_access` 交给 core 执行角色，把 `read_access` 单独交给 reconciler，测试持有故障控制。阶段 11 负责批准、绑定、发送资格、事实归并和恢复。夹具验收命令为 `mise exec -- node --import tsx --test tests/scenarios/simulator.test.ts`。
