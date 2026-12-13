# 记录仓位变化的用户说明

两次可靠观测显示同一绑定的持仓发生变化时，会话可能收到一条 `position_review`。如果还没有可核对的订单或成交，可以先记录你知道的原因。系统把说明作为待核实的用户陈述保存。它可以与仓位核对记录一起查询。 [人工核对用例](UseCaseAnalysis.md#w06-b-发现外部操作或异常新仓主动请用户界定)

## 找到要说明的记录

从仓库根目录运行命令。使用会话创建回执中的 `session_ref` 设置 `SESSION_REF`。CLI 与 core 使用同一本机 API 端口和授权。示例需要 `jq`。

```sh
hrafn() { mise exec -- pnpm --silent hrafn "$@"; }
hrafn facts "$SESSION_REF" --refresh
hrafn session "$SESSION_REF" | jq '.context.records[] | select(.source == "position_review")'
```

先核对持仓和绑定，再用记录的 `created_at_ms` 对照本次变化。将选中记录的 `record_ref` 和 `revision` 分别设为 `REVIEW_REF` 和 `REVIEW_REVISION`。如果有多条候选且无法确认对应哪次变化，等核实后再引用。长会话可分页读取。 [分页命令](SESSION_WATCH.md#分页读取长会话)

## 保存并查回说明

把 `claim` 换成你的原话。用 `current_input` 保存来源，再用 `record` 引用选定的核对记录。示例保留未知时间，原因仍待核实。新说明使用独立请求号。

```sh
request_id=$(mise exec -- node -p 'crypto.randomUUID()')
command=$(jq -cn --arg ref "$REVIEW_REF" --argjson rev "$REVIEW_REVISION" \
  --arg claim '我看到 BTC 空仓减少，可能与手动调整有关，具体来源待核对。' '
  {kind:"unknown", reason:"我没有准确时点"} as $unknown |
  {kind:"record_evidence", args:{kind:"evidence", content:{
    claim:$claim, sources:[{kind:"current_input"}, {kind:"record", source:{record_ref:$ref, revision:$rev}}],
    event_time:$unknown, published_time:$unknown, acquired_time:$unknown,
    market:{kind:"not_applicable", reason:"账户仓位核对"},
    verification:{kind:"unverified", limitations:"原因由用户提供，仍待核对"},
    assessments:[], dependents:[]}}}')
printf '%s\n' "$command" | hrafn session "$SESSION_REF" --request-id "$request_id"
```

回执的 `state` 为 `recorded` 时，记下 `record_ref` 和 `revision`。用同一会话查询关联到该核对记录的说明。

```sh
hrafn session "$SESSION_REF" | jq --arg ref "$REVIEW_REF" '
  .context as $context |
  $context.links[] | select(.relation == "derived_from" and .target_record_id == $ref) |
  .source_record_id as $id |
  $context.records[] | select(.record_ref == $id and .source == "user") |
  {record_ref, revision, supersedes_id, successor_ref, input_ref:.content.input_ref,
   original:.content.original, verification:.content.content.verification}'
```

`original` 保存原话，`input_ref` 指向收到该陈述的会话输入。`successor_ref` 有值时，沿它查修订后的说明。仓位变化仍待核对。订单、成交、批准和轮次状态继续由各自的事实与流程决定。 [交易轮次与回顾](TRADING_EPISODES.md#人工界定已有事实)

## 重投与更正

- 断连时，用原 `request_id` 和同一份 `command` 重投。core 返回原回执。用同一请求号发送不同内容会得到 `IDEMPOTENCY_CONFLICT`。
- 收到 `state: refused`、`reason: invalid_evidence` 时，核对 Session、核对记录的修订号、当前账户读权和绑定代次。撤销再授予读权或重新绑定后，旧核对记录仍可用来查历史说明，新说明须引用当前授权和绑定下的核对记录。
- 更正时，保留同一核对记录及 `current_input`，用新的请求号提交 `correction`。将 `STATEMENT_REF` 和 `STATEMENT_REVISION` 设为当前说明的引用和修订号。`revision_conflict` 表示需重新查找当前说明。

```sh
correction_id=$(mise exec -- node -p 'crypto.randomUUID()')
printf '%s\n' "$command" | jq --arg ref "$STATEMENT_REF" --argjson rev "$STATEMENT_REVISION" \
  --arg claim '更正：我只看到 BTC 空仓减少，无法确认是否手动调整。' '
  .args |= (.kind = "correction" | .content.claim = $claim | .reason = "更正原因的确定程度" |
    .correction = {kind:"replace", record_ref:$ref, expected_revision:$rev})' |
  hrafn session "$SESSION_REF" --request-id "$correction_id"
```

本机专项使用独立 SQLite 库、回环事实回复、真实 core 和 CLI。仓位变化由合成快照触发。

```sh
mise exec -- node --import tsx --test tests/scenarios/position-review-explanation.test.ts
```
