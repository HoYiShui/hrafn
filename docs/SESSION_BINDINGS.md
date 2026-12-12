# 07 在本机确认系统和独占账户

单独启动 core 即可使用结构化入口。`demo-empty` 和 `demo-open` 是隔离的合成账户，后者有一项持仓和一项挂单。两者都没有凭据或交易能力。这里的确认只作用于系统、本次安排或账户绑定。

## 启动独立服务

在仓库根目录用同一个 shell 执行以下片段。需要 `mise`、锁定版本的 Node 和 pnpm，以及 `curl`、`jq` 和 `uuidgen`。离线安装使用本机 pnpm 缓存。core 只监听回环地址，使用新建的演示库和一次性鉴权值。启动时只传入片段中列出的环境变量。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
mkdir -p .local
stage=$(mktemp -d "$PWD/.local/session-07.XXXXXX")
API_PORT=18707
API_AUTH_TOKEN=$(uuidgen)
export API_PORT API_AUTH_TOKEN
base="http://127.0.0.1:$API_PORT/v1"
node07=$(mise which node)
env -i PATH="$PATH" HOME="$stage" TMPDIR="$stage" HRAFN_DB_PATH="$stage/demo.sqlite" \
  API_PORT="$API_PORT" API_AUTH_TOKEN="$API_AUTH_TOKEN" \
  "$node07" --import tsx src/bootstrap/role-process.ts --roles=core &
core07=$!
```

等终端输出 `core_ready`。如果端口已占用，换一个空闲端口重新启动。创建会话后，读取选账户的提示。`session_ref` 是交易会话身份，区别于 Inbox 的 scope 和 Telegram 的 Topic。

```sh
post07() {
  curl --noproxy '*' -fsS -H "Authorization: Bearer $API_AUTH_TOKEN" \
    -H "Idempotency-Key: $1" -H 'Content-Type: application/json' --data "$3" "$base/$2"
}
created=$(post07 create sessions '{"name":"回撤观察"}')
printf '%s\n' "$created" | jq .text
sid=$(printf '%s' "$created" | jq -er .session_ref)
path07="sessions/$sid"
view07=$(post07 system "$path07" '{"kind":"system_version","content":{"trading_logic":"趋势回撤","entry_exit_conditions":"收回前低后观察，跌破退出","position_management":"分批"}}')
printf '%s\n' "$view07" | jq .
```

## 分别确认系统和绑定

阅读上一步的展示。确定后提交其中的完整 `approve` 对象。把 `args.decision` 改成 `reject` 或 `defer` 可拒绝或暂缓。新决定用新请求 ID。系统确认可同时包含本次 `arrangement` 的 `judgment`、`capital` 和 `risk`。升级须在草案里列出本会话已完结的 `completed_episode_refs`，适用后续轮次。07 不创建交易轮次。

```sh
post07 confirm-system "$path07" "$(printf '%s' "$view07" | jq -ec .approve)" | jq .
bind07=$(post07 bind "$path07" '{"kind":"account_bind","account_ref":"demo-open"}')
printf '%s\n' "$bind07" | jq .
```

检查账户、代次、已有持仓和挂单的影响。确定后单独确认绑定。CLI 的 `result` 通过 core 读取显示文本和投递状态。`send` 只提交普通文本，不能执行确认。

```sh
active07=$(post07 confirm-bind "$path07" "$(printf '%s' "$bind07" | jq -ec .approve)")
printf '%s\n' "$active07" | jq .
mise exec -- pnpm --silent hrafn result --scope "session:$sid" --request-id confirm-bind
ref07=$(printf '%s' "$active07" | jq -er .binding_ref)
clear07=$(post07 unbind "$path07" "$(jq -nc --arg ref "$ref07" '{kind:"account_unbind",binding_ref:$ref}')")
printf '%s\n' "$clear07" | jq .
```

## 放弃一条误发文本

本例只运行 core，让误发文本留在 Inbox，演示它如何阻止确认。展示解绑后可接着运行。若已启动 agent，先查[对话结果与恢复方式](SESSION_CONVERSATION.md#看结果决定下一步)。

```sh
mistake07=$(post07 stray "messages?scope=session:$sid" '{"text":"我选 demo-open"}')
printf '%s\n' "$mistake07" | jq '{event_ref,notice}'
choice07=$(printf '%s' "$clear07" | jq -ec .approve)
blocked07=$(post07 blocked "$path07" "$choice07")
printf '%s\n' "$blocked07" | jq '{state,reason,pending_input_ref,text}'
```

确认 `reason` 为 `pending_text`。把 `pending_input_ref` 与误发消息回执的 `event_ref` 对照。找不到原收件回执时，用 `mise exec -- pnpm --silent hrafn receipt --scope "session:$sid" --request-id stray` 查回 `event_ref`。仅当本人能放弃或结束最早的待处理文本时，拒绝回执才提供 `pending_input_ref`。

仅在核实该条确属误发时，向 `POST /v1/sessions/<session_ref>` 提交 `{"kind":"withdraw_text","input_ref":"<event_ref>"}`。用新的 `Idempotency-Key`。HTTP 身份沿用鉴权后的单一 `api-operator`，不能区分共用同一令牌的个人。HTTP 无权代替 Topic 发送者放弃文本。

```sh
input07=$(printf '%s' "$mistake07" | jq -er .event_ref)
withdraw07=$(jq -nc --arg ref "$input07" '{kind:"withdraw_text",input_ref:$ref}')
post07 withdraw-one "$path07" "$withdraw07" | jq -e 'select(.state == "withdrawn")'
post07 blocked "$path07" "$choice07" | jq -e 'select(.reason == "pending_text")'
mise exec -- pnpm --silent hrafn inspect --db "$stage/demo.sqlite" --scope "$(printf '%s' "$mistake07" | jq -er .scope_ref)" | jq .jobs.counts
```

`withdrawn` 只放弃指定的文本。Inbox 保留原文和放弃记录。重投 `blocked` 返回原拒绝。没有其他待处理输入时，core 会完成空闲的 `session_driver`，示例中的 `queued` 为 0。已认领的任务由原 Run 收尾。其他待处理文本仍会阻止确认。正在处理或关联澄清的文本不能放弃。失败后按原请求的 `notice` 操作。

## 显式解绑与查询历史

用新请求 ID 确认解绑，回执先显示 `closing`。此时账户和 Session 仍被占用。重复执行 GET，等 `bindings` 中对应记录变为 `closed` 后再发起新的绑定展示。中断后可用原 ID、原路径和原内容重投 POST，查回原结果，包括当时的 `closing` 或拒绝。改变展示、选择、动作、作用域或参数并复用 ID 会返回 HTTP 409。业务拒绝返回 HTTP 200 和 `state=refused`。

```sh
post07 confirm-unbind "$path07" "$(printf '%s' "$clear07" | jq -ec .approve)" | jq .
curl --noproxy '*' -fsS -H "Authorization: Bearer $API_AUTH_TOKEN" "$base/$path07" | jq .
```

结束时运行 `kill -TERM "$core07"` 和 `wait "$core07"`，再执行 `unset API_AUTH_TOKEN`。用同一个演示库重启可继续查询历史。

## Telegram 本地回放

`mise exec -- node --import tsx --test tests/scenarios/session-telegram.test.ts` 启动独立 core 和回环 Bot API。测试使用合成用户、聊天白名单和一次性鉴权值，捕获 core 发给回环服务的 `sendMessage`，再用消息 ID 和按钮数据回放点击。

回放从已授权 Topic 发 `/session 回撤观察` 开始。core 保存聊天及 Topic 到持久 Session 的路由，并回复账户选择提示。在同一 Topic 再发一条 `/session`，core 在原 Session 保存第二条命令并回复该 Session 已存在。原名称和路由保留，同一更新重投只返回原回执。

`/system {"trading_logic":"趋势回撤","entry_exit_conditions":"观察回撤","position_management":"分批"}` 展示系统，`/bind demo-open` 展示绑定，`/unbind <binding_ref>` 展示解绑。分别点击确认、拒绝或暂缓。仅接受本 Topic 中原展示的按钮。General 没有确认权。

误发普通文本后，若提示给出 `/withdraw <input_ref>`，原发送者核实后可在原 Topic 发送该命令。另一名白名单用户不能代为放弃。`/withdraw all` 无效。若提示已有记录，先[核对结果再结束讨论](SESSION_CONVERSATION.md#处理被拒绝的确认)。处理完毕后，核对展示，再次点击确认。重投旧点击保留原拒绝。

### 找回绑定并解绑

绑定后没有收到成功通知时，在创建 Session 的原 Topic 发送 `/binding`。创建会话、重复创建和再次点击已处理的绑定展示都会提示这个入口。已有 Session 的 Topic 也可发送不带参数的 `/unbind` 或 `/session`。这三条命令只查询当前状态，均不会产生待处理文本或批准操作。

| 查询结果 | 下一步 |
| --- | --- |
| `active` | 核对合成账户和代次。复制回复中的整行 `/unbind <binding_ref>` 发回原 Topic。在新的解绑展示上核对账户、代次、绑定编号和影响，再点击「确认」。 |
| `closing` | 原绑定仍占用。等待释放通知，或稍后重新发送 `/binding`。 |
| 未绑定 | 本会话当前没有占用账户。如需绑定，发送 `/bind demo-open` 或 `/bind demo-empty` 并单独确认。 |

以下是回环中的恢复对话节选。`<ref>` 代表同一个合成绑定编号。

```text
用户    再次点击已批准的绑定展示
core    本展示已处理。发送 /binding 查看本话题当前绑定和解绑方式。
用户    /binding
core    本话题当前绑定 demo-open 第 1 代（active）。发送下行命令查看解绑展示，单独确认后才会解绑。
        /unbind <ref>
用户    /unbind <ref>
core    解除 demo-open 第 1 代绑定 <ref>。
用户    在解绑展示上点击「确认」
core    已释放 demo-open 第 1 代绑定 <ref>。持仓和挂单保留，重新绑定需要另行确认。
```

旧版本已将裸 `/unbind` 记为普通文本时，升级保留该输入。如果它阻止确认，原发送者按提示处理，再核对展示并确认。查询不会替用户放弃历史输入。

## 运行边界和复测

- [core 入口](../src/bootstrap/core.ts) 持有独占实例锁。[Session 运行时](../src/bootstrap/session-runtime.ts) 在准入前登记本地执行和重试，关闭时取消并等待全部退出。没有在途工作时，持锁的 core 用空登记集和原绑定身份记录停止证据。强杀后由重新取得锁的 core 恢复。取消不证明外部操作已撤销。
- [Session 命令](../src/tool_runtime/session.ts) 只注册在 core 专用 Worker。认证身份和目标由入口提供。[确认事务](../src/trading/session-proposals.ts) 保存 Inbox、密封展示或决定、完整选择、业务结果和 Outbox。绑定在同一事务内完成，不存在批准后的异步抢占窗口。解绑在批准时关闭入场并排队，退出核验与释放另行提交。
- [绑定检查](../src/trading/bindings.ts) 在意图中冻结账户代次、Session 绑定历史计数和两端占用。审批时重读，旧展示即使等到两端都空闲也不能跨代生效。[会话历史](../src/context/session.ts) 查询版本、原绑定与回执。空仓不会自动解绑，解除绑定不清仓、不撤单、不转移批准。
- [Topic 命令](../src/adapters/telegram/session.ts) 只使用入口已授权的聊天、用户和本话题路由。`get_topic_binding_status` 只读本 Session 尚未释放的记录。每次新查询都保存独立回执。重投同一更新保留原结果。General 和其他话题不能借此指定目标 Session。
- core 首发和重试 Session 用户回执前，按原 Inbox 核对当前机器人、用户白名单、聊天白名单、Session 和 Topic 路由。检查覆盖创建、重复创建、提案展示、拒绝、待处理文本提示和绑定状态。修改白名单后，重启 core 加载新配置。撤权、换机器人或迁移路由后，尚未发送的旧回执会停止投递。身份或路由检查失败时，core 将投递标为 `cancelled`，保留原输入、决定、正文和目标。已授权的查询仍可查回原命令回执。[Outbox 发送前检查](../src/delivery/outbox-store.ts)
- `active` 和 `closing` 回执要求当前绑定的编号、代次及状态与原回执一致。未绑定回执要求 Session 仍无账户占用。解绑完成通知记录已经发生的释放，允许在重新绑定后继续投递，并按目标聊天白名单检查。[绑定状态及释放回执](../src/trading/bindings.ts)
- [投递循环](../src/delivery/outbox-worker.ts) 不跨网络持有事务。最后一次检查后，已经发出的请求无法撤回。`sendMessage` 结果为 `response_lost` 时保留未知状态，不自动重发。新查询不会改写原送达结果。
- 07 的本机实测未覆盖 Session 模型对话、真实 Telegram 投递、公网运行或用户体验。[09b 对话手册](SESSION_CONVERSATION.md)说明普通文本的处理方式。08 接入真实账户观察，10 和 11 验证具体交易确认、发送资格、在途交易、重试和未决回执归并。强杀实验覆盖进程退出后的恢复，断电恢复未测试。

```sh
mise exec -- pnpm test:bindings
mise exec -- pnpm test:binding-race
mise exec -- pnpm test:binding-race --http
mise exec -- pnpm check
```

`test:bindings` 跑 Session 场景，含一轮 50 对抢绑。这些文件也由 `test:scenarios` 纳入 `check`。两个 `test:binding-race` 命令分别使用两个 SQLite 写进程和两个经鉴权的 HTTP 客户端进程。每组五轮，每轮 50 对，每对争用同一合成账户。测试通过鉴权结果接口查回每次确认的原文，对照决定、原输入、唯一未释放绑定和代次，再显式解绑。末尾检查数据库完整性和外键。[抢绑测试](../tests/scenarios/session-race.test.ts)

## 本机实测

`a9f1ed1` 尚无 `POST /v1/sessions` 路由。以下是在代码提交 `8d220cc`、Node 24.13.1 和本地 SQLite WAL 库上测得的首次交付记录。每种模式完成 250 对，共 500 次确认写入。每组均为 250 个绑定成功、250 个 `account_occupied` 拒绝、0 个重复占用、0 个回执差异。两组各有 250 对计时区间重叠，完整性与外键检查均通过。

事务计时从调用写事务到返回，包含锁等待和提交。回环 HTTP 计时从客户端发请求到解析响应。两个计时区间覆盖的工作不同。表内数据仅记录本机完成时长。

| 计时口径 | 五轮各 100 次的中位数，毫秒 | 全部 500 次中位数，毫秒 | 最小至最大，毫秒 |
| --- | --- | --- | --- |
| 本地事务 | 3.568、5.066、5.729、5.692、5.772 | 5.406 | 1.414 至 14.744 |
| 回环 HTTP | 4.432、4.104、3.742、4.305、5.828 | 4.404 | 2.206 至 24.886 |

在 `8d220cc` 上将以下命令重复五轮，每轮 10 个用例全部通过。每轮总耗时中位数 5.854 秒，范围 5.513 至 6.032 秒。故障测试用 `SIGSTOP` 暂停旧 core，验证第二个实例无法接管。另一个本地写连接提交解绑，`SIGKILL` 结束旧 core 后，新 core 恢复同一任务并查回原 `closing` 回执。五轮均通过。[进程恢复测试](../tests/scenarios/session-lifecycle.test.ts)

```sh
mise exec -- node --import tsx --test --test-reporter=tap \
  tests/scenarios/session-bindings.test.ts tests/scenarios/session-lifecycle.test.ts \
  tests/scenarios/session-telegram.test.ts
```

| 恢复场景 | 实测结果 |
| --- | --- |
| HTTP 和 Topic | HTTP 提示给出输入编号，Topic 提示包含 `/withdraw <input_ref>`。重启后可查回原拒绝，新确认可完成绑定或解绑。 |
| [输入保护](../src/runtime/session-text.ts) | 放弃一条后，剩余待处理文本继续阻止确认。07 回放中的跨人、跨来源、跨会话、General、已纳入 Run 或关联澄清的放弃请求均被拒绝。 |
| 唤醒清理 | 仍有待处理输入时 `queued=1`。最后一条放弃后 `scan_ready_scopes` 不再返回该 scope，CLI `inspect` 显示 `queued=0`。已认领时保留 `running=1`，由原 Run 收尾。 |

新增的重复创建回归在 `8d220cc` 上先失败。轮询进入 `offset=3` 时，原 Session 缺少第二条 `/session` 的 Inbox 记录。修复后同一用例连续通过五轮。每轮验证第二条命令和原 Topic 的回复均已落库，原 Session 的名称和路由保留，绑定与确认决定均为 0。重启重投不增加收件或回复，另一 Topic 可创建独立 Session。[重复创建回归](../tests/scenarios/session-telegram.test.ts)

本页独立 HTTP 演练用新库重复五轮。每轮解绑先返回 `refused` 和 `pending_text`，放弃返回 `withdrawn`，重投查回原拒绝，新确认返回 `closing`。最终每轮均查到一个系统版本、一条 `closed` 绑定和九条命令回执。Inbox 保留普通消息原文，处理记录指向对应的放弃命令。

### 断连与限流回放

`2631bf1` 上，回环服务读完绑定通知后断连。强杀重启后，裸 `/unbind` 和 `/binding` 各留下 1 条待处理文本。另两次回放分别对第一代 `closing`、`active` 首发返回 HTTP 429 和 `retry_after=2`。第二代成功后，两次各收到 1 条迟到的第一代提示。

`1518156` 的[四条回归](../tests/scenarios/session-telegram.test.ts)使用新库和回环 Bot API。以下命令连续跑五轮。每轮 4 项全部通过，合计 20 项，0 失败、0 跳过。每轮总耗时中位数 12.172 秒，范围 12.121 至 12.304 秒，包含进程启动、轮询和重试等待。

```sh
for round in 1 2 3 4 5; do
  mise exec -- node --import tsx --test --test-reporter=tap \
    --test-name-pattern='Topic (recovers|drops|suppresses)' tests/scenarios/session-telegram.test.ts || exit 1
done
```

| 回环故障 | 每轮观测 |
| --- | --- |
| 绑定通知断连后 `SIGKILL` | 原通知仅发起 1 次，重启后仍为 `response_lost`。重按原按钮可发现 `/binding`。两条查询产生 0 条待处理文本。从新回复复制解绑命令后仍为 `active`，单独确认后查到 `closed`。 |
| 首发前状态已变化 | 暂缓另一条回复，先完成解绑。过期的查询回复和解绑进度发出 0 次。重复创建的回复、释放通知和新的未绑定查询均送达。 |
| 查询限流后撤权重启 | 仅仍获授权用户的新查询送达。未授权聊天和用户无查询输入记录。其他 Topic 只能查自己的状态。 |
| 第一代 `closing` 或 `active` 首发限流 | 两种情况各验证一次。先让回环服务拒绝首发，再运行释放循环。第二代成功后等到重试到期。被限流的正文各只请求 1 次，释放后迟到提示合计 0 条。原回执仍为 `active` 和 `closing`，绑定历史为第一代 `closed`、第二代 `active`。 |

另用独立 core 进程按默认周期运行解绑循环，重复五轮。回环服务在重复创建的回复返回前安排解绑点击，使 `closing` 首发遇到同样的 429。五轮均先收到释放和第二代绑定，第二代送达距重试到期还有 1.358 至 1.376 秒。观察至到期后至少 250 毫秒，旧进度实际请求均为 1 次，迟到消息共 0 条。单轮总耗时中位数 3.881 秒，范围 3.852 至 3.890 秒。这组独立进程观测与上面的可控时序回归分开统计。

同一代码版本运行 `mise exec -- pnpm check`，类型检查通过，五组共 266 项测试通过，0 跳过。按上面的两条 `test:binding-race` 命令各跑五轮，每组 250 对、500 条确认回执。每对恰好一个归属，回执差异为 0，完整性和外键检查通过。沿用首次交付的计时口径，本地事务中位数 5.621 毫秒，范围 1.253 至 15.670 毫秒。回环 HTTP 中位数 5.655 毫秒，范围 2.122 至 31.222 毫秒。

### 撤权后重启

回环先用 HTTP 429 拒绝五条 Session 回执的首发。回执包括两个 Topic 中的创建、重复创建、绑定展示、格式拒绝及待处理文本提示。core 保存重试时间后，测试用 `SIGKILL` 结束进程，清空 Bot API 的旧更新，再按新白名单启动 core。`699a789` 撤权后实际收到五条旧回执。修复后撤权组实际收到零条，五条均为 `cancelled`。保留授权组收到五条，正文和 Topic 均与原回执一致。

两组都收到仍获授权用户的新 `/binding` 回执和限流后重试的解绑完成通知。原 Inbox、处理结果和 Outbox 正文及目标保持原值。再次重启并重投旧更新后，旧回执都没有补发，另一名授权用户仍能发新请求。换机器人和修改 Session 路由也各验证一次。原目标收到零条旧回执，新 Topic 可查询当前状态。

用以下命令跑五轮，每轮 3 项全部通过。撤权组共收到 0 条旧回执，保留授权组共收到 25 条。每轮总耗时中位数 16.598 秒，范围 16.147 至 17.361 秒，包含进程启动、轮询和限流等待。[回环场景](../tests/scenarios/session-telegram.test.ts)

```sh
for round in 1 2 3 4 5; do
  mise exec -- node --import tsx --test --test-reporter=tap \
    --test-name-pattern='Topic (rechecks|cancels queued)' tests/scenarios/session-telegram.test.ts || exit 1
done
```

`mise exec -- pnpm check` 通过类型检查和 269 项测试，0 失败、0 跳过。同一版本分别复跑 `test:binding-race` 和 `test:binding-race --http`。两种模式各运行五轮 50 对争用，均完成 250 对、500 次确认。每对恰好一个归属，回执差异为 0，完整性和外键检查通过。单次本地事务中位数 5.444 毫秒，范围 1.304 至 26.408 毫秒。单次回环 HTTP 确认中位数 4.592 毫秒，范围 2.177 至 40.440 毫秒。两组与其他本地检查同时运行。
