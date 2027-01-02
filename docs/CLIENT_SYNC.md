# 本机图表工作区同步

Core 在已有的本机 HTTP 端口提供这些接口。沿用[本机 HTTP API](../src/adapters/http/README.md) 的单人操作员身份和 Session 访问检查。两个客户端连接同一个 Core，使用同一个 `session_ref`。仅监听 `127.0.0.1`。模拟器可用本机回环。真机需要另行授权的连接方案。

## 读写路径

下表的 `B` 表示 `/v1/sessions/<session_ref>/workspace`。请求和响应使用 JSON。请求 DTO 见 [client-sync.ts](../src/contracts/client-sync.ts)。

| 请求 | 用途 | 成功响应的业务字段 |
| --- | --- | --- |
| `GET B` | 在同一数据库截面读取有权查看的最新对象和删除记录 | `{cursor, items}` |
| `GET B/changes?after=<cursor>` | 按工作区位置升序取下一页 | `{cursor, changes, has_more}` |
| `POST B/operations` | 提交一次编辑，业务幂等键为请求体中的 `op_id` | `{item}` |
| `GET B/operations/<op_id>` | 重连后查回该次编辑的结果 | `{item}` |
| `GET B/watches?event_ref=<uuid>&annotation_index=0` | 读取明确引用已提交附件的观察 | `{watches}` |

`cursor` 从 0 开始，按操作员和 Session 划分，与单个对象的 `revision`、消息的 `seq` 及流式预览的 `revision` 分开保存。完整快照替换上一次获准的远端视图，本地待同步项另行核对。按 `has_more` 连续取页，应用页面和持久化位置放在同一笔本地事务里。遇到未知缺口时重读快照。相同或更旧的对象版本不重复应用。读取某次操作的回执不能直接推进整页的同步位置。

### 提交与查回

一次有效编辑结束后，先在本机同一事务中保存标注与待同步操作，再发送一个请求。手势预览、设备视口和本地布局不发送。下例的 UUID 是合成值。首次创建的 `expected_revision` 为 0，修改时使用本机读取的实际版本。

```json
{
  "op_id": "68016456-35c3-49a2-8f46-8335607114cb",
  "annotation_ref": "04d2cc72-89c4-4337-99ef-ca0a3364f3f7",
  "expected_revision": 0,
  "kind": "put",
  "value": {
    "instrument": "ETH",
    "interval": "1h",
    "as_of_ms": 1798192800000,
    "annotation": {"kind": "horizontal_line", "start_ms": 1798185600000, "price": "3470.5"}
  }
}
```

每个 `item` 含 `op_id`、`annotation_ref`、`cursor`、`revision`、`deleted`。`deleted=false` 时还有完整的 `value`。`kind=delete` 省略 `value`，成功后得到带新版本的删除记录。撤销已提交编辑时用新 `op_id`，按当前版本提交补偿编辑。旧回执不会使已删除的对象重新出现。

同一操作超时或丢失回执后，先查原 `op_id`。若未找到且当前仍有权限，可以重放原请求。相同操作只产生一次变更。`409 OP_ID_CONFLICT` 表示同一 ID 对应另一份内容。`409 REVISION_CONFLICT` 时保留本地内容和远端 `current`，用户决定采用哪份。保留本地时以核对后的版本另建操作。另一个客户端同样产生了版本 8，不能由此推定本机操作成功。

### 标注与来源

市场沿用 Hyperliquid MAINNET 永续合约的成交价口径。`instrument` 为 `BTC`、`ETH` 或 `SOL`，`interval` 为 `15m`、`1h`、`4h` 或 `1d`。绝对时间用 Unix 毫秒，价格用十进制字符串，精度与[讨论附件](../src/contracts/session-dialogue.ts) 一致。

| 标注 | 字段 |
| --- | --- |
| `horizontal_line` | `kind`、`start_ms`、`price` |
| `trend_line`、`rectangle`、`fibonacci_retracement` | `kind`、`start_ms`、`end_ms`、`start_price`、`end_price` |
| `parallel_channel` | `kind`、`start_ms`、`end_ms`、`lower_start_price`、`lower_end_price`、`upper_start_price`、`upper_end_price` |
| 多空仓位框 | `direction` 为 `long` 或 `short`，另有 `start_ms`、`end_ms`、`entry`、`take_profit`、`stop_loss`，无 `kind` |

`value.source` 可记录 Agent 原稿的 `{drawing_ref, revision}`。`value.submitted` 可关联原讨论的 `{event_ref, annotation_index}`，序号从 0 开始。初次关联时提交与原附件一致的版本。以后移动标注时保留关联字段，观察仍以原附件为准。`put` 发送完整对象。工作区编辑不发聊天消息，不改 Watch，不创建交易提案或下单。

通过 `POST /v1/messages?scope=session:<session_ref>` 独立发送讨论。按 [HTTP 图表讨论附件](../src/adapters/http/README.md#图表讨论附件) 提交 `discussion` 和可选的 `chart_context`。同时附带视口时，从同一份草稿取标的、周期及截止点。历史从 `GET /v1/sessions/<session_ref>/messages?limit=50` 按 `event_ref` 定位，读取当时的 `discussion`、来源和区间。切换周期或新增行情不改变原来的 `start_ms`、`end_ms`。复盘可用 `GET /v1/market/candles?instrument=ETH&interval=15m&limit=10&as_of_ms=<截止毫秒>`，只显示截止点前已收盘的 K 线，标明缺口，不随讨论归档整段行情。

### Watch 与授权

按原消息及附件序号查 `watches`，每项含 `watch_ref`、`revision`、`status`、`name`、`price`、`direction`。只关联显式引用该附件的条件。同价的另一条线不能继承关联。查看已发布提醒使用 `GET /v1/sessions/<session_ref>?limit=100` 的 `follow_up`，按 `next_cursor` 翻页；要查看原讨论仍按消息身份读取。条件改变需要另外确认，工作区没有改变观察或交易权限的命令。

断网时保留本地可读内容和待核对操作。明确失权或切换身份时中止旧请求和提交，隔离旧身份缓存，隐藏依赖受限来源的内容并保留仍有权读取的用户输入。旧授权代次的响应一律不能恢复显示。`401` 要重新授权，`404 NOT_FOUND` 表示会话不可见或操作未找到，不能推定标注已删除。`404 WORKSPACE_SOURCE_UNAVAILABLE` 表示无法核验来源，停止有关操作并隐藏受限内容。增量在该处不推进位置。重新授权、恢复受限来源或遇到 `409 CURSOR_GAP` 时获取新快照。即使增量为空也不能据此证明来源仍可读。响应沿用顶层 `schema_version: 1` 和 `error.code`，版本冲突时顶层 `current` 在对象尚不存在时为 `null`。

## 隔离联调

在仓库根目录启动。每次启动创建独立的合成身份、端口和 SQLite 库。两端做同一轮联调只启动一次，保持标准输入打开。

```sh
mkdir -p -m 700 .local/client-sync
export TMPDIR="$PWD/.local/client-sync" TSX_DISABLE_CACHE=1 MISE_OFFLINE=1 NODE_DISABLE_COMPILE_CACHE=1
mise exec -- node ops/client-sync-link.mjs
```

第一条 `ready` 的 `config` 是两端共用的 `joint.json` 路径。文件权限为 `0600`。只在本机内存中读取 `port`、`token`、`session_ref`、`event_ref`、`annotation_index`、`annotation_ref`、`watch_ref` 和 `as_of_ms`，不要转发文件或记录凭据。Desktop 与 iOS 分别使用 `X-Client-Id: desktop-16` 和 `X-Client-Id: ios-17`。这个请求头只为联调区分来源，不能授予权限。

真实 Core 和 Agent 使用脚本模型与合成行情。启动器先发含两条同价线的讨论，再经 Session 命令确认附件 0 的 ETH 下穿 `3470.5`，最后通过工作区接口写至版本 7。附件 1 无关联。受控行情仅提供 ETH 的 `15m` 和 `1h` 已收盘 K 线，最多 100 根，历史查询可指定原 `as_of_ms`。

在启动终端逐行输入以下命令，控制指令不经过 HTTP。

| 命令 | 作用 |
| --- | --- |
| `facts` | 从只读连接记录当前标注、Watch 和业务计数 |
| `offline` | 仅中断带 `ios-17` 标识的请求。桌面仍可核对远端版本 7 |
| `drop <op_id>` | 在目标 iOS 操作把原线改为 `3450.5` 且 Core 返回成功的版本 8 后，截断这一次回执 |
| `online` | 恢复 iOS 网络。客户端先核远端版本，再按已保存的操作提交。Desktop 收到增量后，iOS 以原 ID 查回 |
| `restart` | 在同一端口、同一库重启运行时 |
| `cross` | 受控买一从 `3480` 到 `3460`。核对原条件触发一次和 `follow_up[].event.checks` |
| `revoke` | 轮换隔离实例的 API 凭据，核对旧连接返回 `401`。客户端明确重新授权后才重新读取配置 |
| `quit` | 两端核完后退出，删除连接配置，保留隔离库供复核 |

可单独运行 `mise exec -- node --import tsx ops/client-sync.ts serve` 直连 Core，使用 `ready.config` 指向的 `config.json`。该模式只支持 `restart`、`cross`、`revoke` 和 `quit`。`mise exec -- node ops/verify-client-sync.mjs` 会在另一份隔离库中用脚本客户端验证冷启动、丢回执、冲突、删除、补偿及触发。原生画面和设备交互另行核验。
