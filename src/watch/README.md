# src/watch

## 水平线触碰、收盘和回踩

HTTP 会话中的 Agent 可以调用 `register_watch`，参数示例如下。Core 从会话补齐范围和已确认的系统版本。用户直接 `POST /v1/sessions/<session_ref>` 时，把同一参数放入 `{"kind":"register_watch","args":…}`，并在 `draft` 补上 `system_version_ref` 和 `scope: {kind: "session", session_ref}`。

```json
{
  "kind": "create",
  "draft": {
    "kind": "observation",
    "purpose": "观察 BTC 向上突破后是否回踩",
    "trigger": {
      "kind": "chart_retest", "instrument": "BTC", "direction": "up",
      "price": "100", "interval": "15m", "invalidation_price": "98", "min_close_volume": "1"
    }
  }
}
```

从用户图上登记时，在 `trigger` 加 `line: {event_ref, annotation_index}`。引用本会话 HTTP 原消息和从零起算的水平线序号，标的与价格须一致。直接给定价位时可省略 `line`。改线用 `replace_watch`，传 `args: {kind: "observation", watch_ref, expected_revision, reason, draft}`，引用新消息并提交完整新草稿。旧线保留历史，新线从头采样。`pause_watch`、`resume_watch`、`cancel_watch` 使用同样的定位和原因字段，省去 `draft`。用 `list_watches` 核对注册结果、阶段与最新修订号。暂停期间停止采样，恢复后重新等待触碰。可选 `expires_at_ms` 是 UTC 毫秒截止时间，达到时不再接收样本。

- 每分钟观察 Hyperliquid 主网永续买一价。等于水平线或连续两次采样沿指定方向跨线算触碰。采样之间的路径未知。
- 触碰后的下一个指定周期 UTC 边界使用已收盘成交 K 线。`up` 要求严格收在线上，`down` 要求严格收在线下。可选 `min_close_volume` 要求同根成交量至少达到指定值。条件未满足则失效。自由文本 `condition` 保留给 Agent 解读。
- 确认后的后续分钟买一价回到线或越过线算回踩。触碰后的买一价若达到可选的逆向 `invalidation_price`，失效优先。失效、回踩均结束该观察，只有回踩增加触发序号。通知与分析均不授权交易。
- 漏分钟或取不到有效样本时记录未知，未完成的阶段清零。同一段中断共用 `interruption_ref`，仅首次唤起 Agent。恢复后旧中断不再适合投递。同会话同分钟合并事件，各 Watch 独立保存回执。

在工作树根目录运行 `mise exec -- node --import tsx --test tests/scenarios/watch-chart-retest.test.ts`。测试使用临时 SQLite 和合成行情，输出原线、替换线和中断回执 ID。可从末次回执的 `prior.touch.record_ref`、`prior.close.record_ref` 追到触碰和收盘样本。场景覆盖原线零命中、改线一次命中、关闭重开数据库、重复写回、收盘前后缺口、撤权、暂停恢复、到期和同分钟多条件。

## 趋势线触碰、收盘和回踩

在原 HTTP 会话附上含 `trend_line` 的图表，说明突破方向、确认周期及回踩后要复评的问题。沿用 `chart_retest`，填 `line: {event_ref, annotation_index}` 并省略 `price`。`event_ref` 指向用户原始图表消息，`annotation_index` 从零起算。图表周期用于回看原图，`trigger.interval` 用于确认收盘。替换趋势线时引用新消息，旧 Watch 结束，新 Watch 从头采样。

Core 以原图两端点向后一致延长。每分钟按 Hyperliquid 主网 BTC 永续买一的交易所源时间比较线价，确认时按指定周期已收盘成交 K 线的 UTC 收盘时间比较线价。两次报价各用自己的线价。压线可算触碰或回踩，确认必须严格位于指定方向一侧。缺样或跳过分钟会中断，恢复后重新等待触碰。条件持续判断到回踩、失效、取消或过期。每个完成的 Watch 最多产生一次回踩事件。

原会话回执的 `trend_line` 保存原消息引用、标注序号及两个原始端点。`projected_price` 是该次采样线价，循环小数以精确分数表示。回踩回执的 `prior.touch.record_ref` 和 `prior.close.record_ref` 分别指回触碰及确认，附各自成交或报价时间、价格和线价。跟进可以绘制原始趋势线副本，Core 校验两端点必须和原图一致。绘图或监测本身不增加交易权限。

## BTC 和 ETH 同周期收盘观察

在已确认系统版本的会话里说「请观察 BTC 和 ETH，只有同一个已收盘的 15 分钟周期里，BTC 收盘高于 70000，且 ETH 收盘不低于 3500 时才叫我」。Agent 通过 `register_watch` 登记一条观察，在 Telegram 由原 Topic 的确认卡授权。HTTP 可直接使用下列 `trigger`，范围、用途和版本沿用上面的登记示例。

```json
{
  "kind": "candle_close_all",
  "interval": "15m",
  "conditions": {
    "BTC": { "operator": "gt", "price": "70000" },
    "ETH": { "operator": "gte", "price": "3500" }
  }
}
```

Core 用 Hyperliquid 主网永续成交 K 线，在同一个 UTC 收盘边界用十进制比较两项条件。支持 `gt`（大于）、`gte`（不低于）、`lt`（小于）、`lte`（不高于）和 `eq`（等于）。每个合格收盘最多触发一次。该边界任一标的的有效 K 线缺失时，回执记为未知。两边均有效但有条件未满足时，回执记为未同时满足。两种情况均不产生该观察的提醒。通过会话历史的 `record_ref` 可定位回执，其中保存两边查询、收盘价、行情来源和原观察身份。

定向验证在临时数据库和本地模型替身中执行。默认只跑模拟行情。加下述环境变量也跑真实公共行情场景。后者独立请求原始 K 线取得真值，再将该边界交给实际 Core 取样路径，核对两根收盘和本地 HTTP 提醒。运行输出记录截止时间、两币价格和回执 ID。

```sh
HRAFN_VERIFY_PUBLIC_WATCH=1 mise exec -- node --import tsx --test \
  --test-name-pattern='BTC/ETH same-close Watch' tests/scenarios/watch-market.test.ts
```

## BTC 或 ETH 同根收盘扫回

`candle_reclaim` 在一个已收盘 UTC 周期内独立核对开盘、极值与收盘。用精确十进制价位登记、通过 `list_watches` 查看条件和最新回执、用 Watch 当前修订号暂停或恢复。方向、等号、冷却和复验命令见[收盘扫回复验](../../docs/WATCH_CANDLE_RECLAIM_VERIFICATION.md)。

## 其他 Watch

处理观察与复议提醒的适用范围、注册、取消和触发判断。在 Telegram 原 Topic 用自然语言提出安排或修改，核对后点卡片按钮。提交观察注册申请后还需查询注册结果。固定提醒由 core 投递，回复提醒进行对话需要 agent。详见[Topic 操作和 HTTP、CLI 接口](../../docs/SESSION_WATCH.md#在-topic-操作)。
