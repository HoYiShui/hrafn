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

## 其他 Watch

处理观察与复议提醒的适用范围、注册、取消和触发判断。在 Telegram 原 Topic 用自然语言提出安排或修改，核对后点卡片按钮。提交观察注册申请后还需查询注册结果。固定提醒由 core 投递，回复提醒进行对话需要 agent。详见[Topic 操作和 HTTP、CLI 接口](../../docs/SESSION_WATCH.md#在-topic-操作)。
