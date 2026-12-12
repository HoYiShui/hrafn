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

普通消息会留在 Inbox。当前 agent 只处理 General 对话。Session 的前序文本会阻止确认，重启或换一份展示也不会跳过。以下演练可选，接在展示解绑之后运行。

```sh
mistake07=$(post07 stray "messages?scope=session:$sid" '{"text":"我选 demo-open"}')
printf '%s\n' "$mistake07" | jq '{event_ref,notice}'
choice07=$(printf '%s' "$clear07" | jq -ec .approve)
blocked07=$(post07 blocked "$path07" "$choice07")
printf '%s\n' "$blocked07" | jq '{state,reason,pending_input_ref,text}'
```

确认 `reason` 为 `pending_text`。把 `pending_input_ref` 与误发消息回执的 `event_ref` 对照。找不到原收件回执时，用 `mise exec -- pnpm --silent hrafn receipt --scope "session:$sid" --request-id stray` 查回 `event_ref`。只有当前最早的待处理文本可由本人放弃时，拒绝回执才包含 `pending_input_ref`。

仅在核实该条确属误发时，向 `POST /v1/sessions/<session_ref>` 提交 `{"kind":"withdraw_text","input_ref":"<event_ref>"}`。用新的 `Idempotency-Key`。HTTP 身份沿用鉴权后的单一 `api-operator`，不能区分共用同一令牌的个人。HTTP 无权代替 Topic 发送者放弃文本。

```sh
input07=$(printf '%s' "$mistake07" | jq -er .event_ref)
withdraw07=$(jq -nc --arg ref "$input07" '{kind:"withdraw_text",input_ref:$ref}')
post07 withdraw-one "$path07" "$withdraw07" | jq -e 'select(.state == "withdrawn")'
post07 blocked "$path07" "$choice07" | jq -e 'select(.reason == "pending_text")'
mise exec -- pnpm --silent hrafn inspect --db "$stage/demo.sqlite" --scope "$(printf '%s' "$mistake07" | jq -er .scope_ref)" | jq .jobs.counts
```

`withdrawn` 只放弃指定的文本。Inbox 保留原文和放弃记录。重投 `blocked` 返回原拒绝。没有其他待处理输入时，core 会完成空闲的 `session_driver`，示例中的 `queued` 为 0。已认领的任务由原 Run 收尾。其他待处理文本仍会阻止确认。尝试放弃已纳入 Run 或关联澄清的输入会返回 `not_withdrawable`。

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

误发普通文本后，原发送者可在原 Topic 发送收件提示里的 `/withdraw <input_ref>`。旧消息没有提示时，发起展示并点击确认。如果最早的待处理文本可由本人放弃，拒绝消息会给出该条命令。核实输入后再发送。收到 `已放弃` 后，核对展示，再次点击确认。另一名白名单用户不能代为放弃。`/withdraw all` 无效。重投旧点击保留原拒绝。

## 运行边界和复测

- [core 入口](../src/bootstrap/core.ts) 持有独占实例锁。[Session 运行时](../src/bootstrap/session-runtime.ts) 在准入前登记本地执行和重试，关闭时取消并等待全部退出。没有在途工作时，持锁的 core 用空登记集和原绑定身份记录停止证据。强杀后由重新取得锁的 core 恢复。取消不证明外部操作已撤销。
- [Session 命令](../src/tool_runtime/session.ts) 只注册在 core 专用 Worker。认证身份和目标由入口提供。[确认事务](../src/trading/session-proposals.ts) 保存 Inbox、密封展示或决定、完整选择、业务结果和 Outbox。绑定在同一事务内完成，不存在批准后的异步抢占窗口。解绑在批准时关闭入场并排队，退出核验与释放另行提交。
- [绑定检查](../src/trading/bindings.ts) 在意图中冻结账户代次、Session 绑定历史计数和两端占用。审批时重读，旧展示即使等到两端都空闲也不能跨代生效。[会话历史](../src/context/session.ts) 查询版本、原绑定与回执。空仓不会自动解绑，解除绑定不清仓、不撤单、不转移批准。
- 当前 agent 只处理 General 模型对话。Session 自然语言解析、真实 Telegram 投递、公网运行和用户体验仍待验收。08 接入真实账户观察，10 和 11 验证具体交易确认、发送资格、在途交易、重试和未决回执归并。强杀实验覆盖进程退出后的恢复，断电恢复未测试。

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
| [输入保护](../src/runtime/session-text.ts) | 放弃一条后，剩余待处理文本继续阻止确认。跨人、跨来源、跨会话、General、已纳入 Run 或关联澄清的放弃请求均被拒绝。 |
| 唤醒清理 | 仍有待处理输入时 `queued=1`。最后一条放弃后 `scan_ready_scopes` 不再返回该 scope，CLI `inspect` 显示 `queued=0`。已认领时保留 `running=1`，由原 Run 收尾。 |

新增的重复创建回归在 `8d220cc` 上先失败。轮询进入 `offset=3` 时，原 Session 缺少第二条 `/session` 的 Inbox 记录。修复后同一用例连续通过五轮。每轮验证第二条命令和原 Topic 的回复均已落库，原 Session 的名称和路由保留，绑定与确认决定均为 0。重启重投不增加收件或回复，另一 Topic 可创建独立 Session。[重复创建回归](../tests/scenarios/session-telegram.test.ts)

本页独立 HTTP 演练用新库重复五轮。每轮解绑先返回 `refused` 和 `pending_text`，放弃返回 `withdrawn`，重投查回原拒绝，新确认返回 `closing`。最终每轮均查到一个系统版本、一条 `closed` 绑定和九条命令回执。Inbox 保留普通消息原文，处理记录指向对应的放弃命令。
