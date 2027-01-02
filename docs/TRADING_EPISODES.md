# 交易轮次与回顾

在原 Session 查看本轮采用的系统版本、已核实的成交和结束依据。三币演练使用[本机模拟交易所](SIMULATED_EXECUTION.md)。[历史对话](UsageScenario.md)的 U9 和 U12 均止于模拟批准，下面的成交和全平步骤来自另外构造的模拟数据。

## 查本轮和回顾

从仓库根目录运行。客户端和 core 使用相同的本机端口和 API 授权。`SESSION_REF` 来自[创建 Session 的回执](SESSION_BINDINGS.md)。以下示例使用 `jq`。

```sh
hrafn_episode() { mise exec -- pnpm --silent hrafn "$@"; }
hrafn_episode session "$SESSION_REF" | jq '{episodes, orders, fills}'
```

`episodes` 给出 `episode_ref`、`status` 和当时固定的 `pinned_version_ref`。用 `episode_ref` 关联 `orders` 和 `fills`，用 `attribution_record_ref`、`closure_record_ref` 查参与和结束依据。`episode_ref` 为空时，先核对当前归属。长会话依照[分页说明](SESSION_WATCH.md#分页读取长会话)继续读取。新一轮查询从第一页开始，旧游标只接续当时包含的集合。

在原 Telegram Topic 问“最近结束的一轮交易表现如何？”或说明想看哪一轮。用 CLI 时，命令 JSON 从标准输入传入。每次新查询使用独立请求号。

```sh
request_id=$(mise exec -- node -p 'crypto.randomUUID()')
printf '%s\n' '{"kind":"read_recap"}' |
  hrafn_episode session "$SESSION_REF" --request-id "$request_id"

request_id=$(mise exec -- node -p 'crypto.randomUUID()')
jq -cn --arg ref "$EPISODE_REF" '{kind:"read_recap",episode_ref:$ref}' |
  hrafn_episode session "$SESSION_REF" --request-id "$request_id"
```

| 返回状态 | 下一步 |
| --- | --- |
| `recap_available` | `record_ref` 指向已有回顾。按 `context.records` 中相同的 `record_ref` 查正文和来源修订。 |
| `recap_pending` | `queued` 表示排队，`running` 表示处理中。可继续发新输入。稍后换新请求号查询。 |
| `recap_unavailable` | 按 `reason` 区分尚无结束轮次、指定轮次进行中、未找到、尚未生成和资料无法核实。核对 Session、轮次及来源。 |

Telegram 可以问“对比最近结束的两轮交易”。通过 CLI 一次可指定 2 到 10 个不同轮次，用 `episode_refs`，与单轮的 `episode_ref` 互斥。

```sh
request_id=$(mise exec -- node -p 'crypto.randomUUID()')
jq -cn --arg one "$FIRST_EPISODE_REF" --arg two "$SECOND_EPISODE_REF" \
  '{kind:"read_recap",episode_refs:[$one,$two]}' |
  hrafn_episode session "$SESSION_REF" --request-id "$request_id" | jq '.recaps[]'
```

合并结果 `recap_combined` 按输入顺序在 `recaps` 内逐轮返回上述状态。其他会话的轮次与未知轮次均返回 `episode_not_found`。

断连后用原请求号和相同正文重试。回执仍指向原来的请求。返回正文前，系统会重新核实读取授权和每一份来源。若成交已经移出本轮、来源已被取代或读取授权已撤销，旧回执不能再用于取回受限正文。确认仍属于原轮次的成交可以继续作为依据。用新请求号查当前进度，不会重新生成回顾。HTTP 投递结果表示内容已可查询。Telegram 送达另看原话题的实际回执。

## 人工界定已有事实

模拟账户由 core 定期采样。首次观测只展示敞口。两次可比观测之间的变化无法由已知成交解释时，core 在原会话提示核对。只读账户在获取新观测时检查。提示正文不含仓位详情，原话题投递前复核来源、路由、用户和账户授权。撤权后，轮次摘要仍可读取，受限的依据引用、订单和成交不再展示。

遇到未解释的仓位变化，先用 `hrafn_episode facts "$SESSION_REF" --refresh` 核实绑定、账户状态、仓位和挂单，再读会话历史。只有仓位快照、尚无可引用订单或成交时，可[记录或更正仓位说明](POSITION_EXPLANATION.md)。说明会关联原输入和核对记录，仓位变化仍待核实，不会产生订单、成交或批准。

人工界定走[原会话的用户消息](SESSION_CONVERSATION.md)，需要 core 和 agent。在 Telegram 原 Topic 直接说“今天上午那笔 BTC 买单先不归入本轮，归属待核对”。如有多笔，补充时间、数量和依据。核对卡片上的订单或成交及目标归属，再点「确认」。有误时点「拒绝」或说明要改的内容，核对新版后再决定。

下面的 CLI 示例通过 HTTP 把一张订单的归属暂留待定。命令和 JSON 仅用于该接口。先从同一会话的 `orders` 找到 `order_ref` 和当前 `revision`，核实后设置 `ORDER_REF` 和 `REVISION`。不要把订单编号或交易所原始标识当成 `order_ref`。

```sh
request_id=$(mise exec -- node -p 'crypto.randomUUID()')
args=$(jq -cn --arg ref "$ORDER_REF" --argjson revision "$REVISION" \
  '{fact:{kind:"order",order_ref:$ref},expected_revision:$revision,target:{kind:"unresolved"},basis:"这张订单与本轮的关系待核对，保留成交事实。"}')
printf '/attribute %s' "$args" |
  hrafn_episode send --scope "session:$SESSION_REF" --request-id "$request_id"
hrafn_episode result --scope "session:$SESSION_REF" --request-id "$request_id"
```

`send` 成功只表示输入已保存。检查回复和事实的新修订号。更正一笔成交时，`fact` 用 `kind=fill` 和 `fill_ref`，修订号取自该笔成交。归入已有轮次时，`target` 用 `kind=episode` 和 `episode_ref`。目标轮次须属于当前 Session 且覆盖事实的发生时间。

新建轮次的 `target.kind` 为 `new_episode`，需指定适用的 `system_version_ref`、`start.fact`、`start.started_at_ms` 和 `previous`。起点须能从成交或参与观测核实。首轮的 `previous.kind` 为 `first_episode`，后续用 `ended_episode`、上一轮 `episode_ref` 和 `closure` 的原记录引用、修订号。字段以[命令定义](../src/contracts/conversation.ts)为准。

core 核对当前用户输入、账户读权、事实来源和预期修订。请求内容有变、依据已过期、存在更晚的待处理消息或归属已被更正时，先刷新并重新核实。界定只修改被选中的归属，保留原始订单、成交、发送尝试和批准。此消息不批准其他提案。

## 结束与换版

第一笔可核实的参与成交固定本轮版本。同一 Session 最多一轮进行中。分批退出、单币全平和一次空快照都不足以证明整轮结束。core 核实同一绑定代次的成交和仓位变动，全部组成持仓平仓后，一次提交结束依据、`ended` 状态和唯一的回顾任务。余单、未决请求与 Watch 继续独立跟进。

解绑后可以在原 Topic 问“上一轮还在等待核对吗？”解绑前实际发生、稍后才查到的成交保留原账户、绑定代次和会话。只有在原绑定有效期内取得的观测才能证明这一轮的仓位变化。缺少全平依据时，轮次保持 `ongoing`。新绑定的成交和快照不能替旧轮作证。

回顾记录原版本、参与与结束的时间和依据、交易动作。核对时可按各轮的来源修订回查事前依据。不从盈亏自动推导系统好坏。系统改进另提 `system_version`，用 `completed_episode_refs` 引用同一会话已结束的轮次。暂缓、拒绝或重用旧决定都不会升级。独立确认后的版本用于后续轮次，进行中和已结束轮次仍用原版。

[专项验证](../.cursor/skills/verify-hrafn/features/episodes.md)包含三币分批退出、版本变更和挂起回顾后的恢复步骤。普通专项使用两轮，二十轮负载另跑。只在隔离库上运行。
