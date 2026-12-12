# 07 在本机确认系统和独占账户

单独启动 core 即可使用结构化入口。`demo-empty` 和 `demo-open` 是隔离的合成账户，后者有一项持仓和一项挂单。两者都没有凭据或交易能力。这里的确认只作用于系统、本次安排或账户绑定。

## 启动独立服务

在仓库根目录用同一个 shell 执行以下片段。需要锁定版本的 Node 和 pnpm、curl、jq 和 uuidgen。终端会保留一个新建的本地演示库。服务通过回环端口接收请求，使用本次生成的鉴权值，环境中不传入模型或 Telegram 配置。

```sh
mise exec -- pnpm install --offline --frozen-lockfile
mkdir -p .local
stage=$(mktemp -d "$PWD/.local/session-07.XXXXXX")
export API_PORT=18707 API_AUTH_TOKEN=$(uuidgen)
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

## 显式解绑与查询历史

确认解除上述绑定后，回执先显示 `closing`。此时两端仍被占用。用 GET 查看 `bindings` 变为 `closed` 后再发起新的绑定展示。每次 POST 都可以在中断后用原 ID、原路径和原内容重投。重投得到原结果，包括当时的 `closing` 或拒绝。改变展示、选择、动作、作用域或参数并复用 ID 会返回 HTTP 409。业务拒绝返回 HTTP 200 和 `state=refused`，需要用户重新判断。

```sh
post07 confirm-unbind "$path07" "$(printf '%s' "$clear07" | jq -ec .approve)" | jq .
curl --noproxy '*' -fsS -H "Authorization: Bearer $API_AUTH_TOKEN" "$base/$path07" | jq .
```

结束时运行 `kill -TERM "$core07"` 和 `wait "$core07"`，再执行 `unset API_AUTH_TOKEN`。用同一个演示库重启可继续查询历史。

## Telegram 本地回放

`mise exec -- node --import tsx --test tests/scenarios/session-telegram.test.ts` 启动独立 core 和回环 Bot API，使用临时的聊天及用户白名单和随机凭据。测试捕获真正发出的 `sendMessage`，按返回的消息 ID 和按钮数据回放点击。无需登录。

在已授权的独立 Topic 发 `/session 回撤观察`。core 保存聊天和 Topic 到真实 Session 的路由，回复账户选择提示。`/system {"trading_logic":"趋势回撤","entry_exit_conditions":"观察回撤","position_management":"分批"}` 展示系统，`/bind demo-open` 展示绑定，`/unbind <binding_ref>` 展示解绑。分别点击确认、拒绝或暂缓。仅接受本 Topic 中原展示的按钮。General 没有确认权。

这条路径支持明确的结构化输入。普通 Session 文本沿用 Inbox，存在尚未处理的前序文本时确认被拒绝。06 只处理 General 模型对话，07 未实现 Session 自然语言语义处理。请在新会话用上述结构化命令复跑，不要用 CLI 文本模拟审批。

## 运行边界和复测

- [core 入口](../src/bootstrap/core.ts) 持有独占实例锁。[Session 运行时](../src/bootstrap/session-runtime.ts) 在准入前登记本地执行和重试，关闭时取消并等待全部退出。没有在途工作时，持锁的 core 用空登记集和原绑定身份记录停止证据。强杀后由重新取得锁的 core 恢复。取消不证明外部操作已撤销。
- [Session 命令](../src/tool_runtime/session.ts) 只注册在 core 专用 Worker。认证身份和目标由入口提供。[确认事务](../src/trading/session-proposals.ts) 保存 Inbox、密封展示或决定、完整选择、业务结果和 Outbox。绑定在同一事务内完成，不存在批准后的异步抢占窗口。解绑在批准时关闭入场并排队，退出核验与释放另行提交。
- [绑定检查](../src/trading/bindings.ts) 在意图中冻结账户代次、Session 绑定历史计数和两端占用。审批时重读，旧展示即使等到两端都空闲也不能跨代生效。[会话历史](../src/context/session.ts) 查询版本、原绑定与回执。空仓不会自动解绑，解除绑定不清仓、不撤单、不转移批准。
- 08 再接真实账户观察。10、11 负责具体交易确认、发送资格、在途交易、重试和未决回执归并。当前没有下单、自动重发、撤单或真实账户入口。强杀实验不证明断电耐久性，回放不证明真实渠道鉴权、投递或用户体验已验收。

```sh
mise exec -- pnpm test:bindings
mise exec -- pnpm test:binding-race
mise exec -- pnpm test:binding-race --http
mise exec -- pnpm check
```

`test:bindings` 由场景测试通配规则纳入 `check`，默认含一轮 50 对抢绑。后两种压力测试分别使用两个 SQLite 写进程、两个经鉴权的 HTTP 客户端进程。每组五轮，每轮 50 对，每对共用同一合成账户。每次确认后用授权结果接口查回原文，对照决定、原输入、唯一未释放绑定和代次，再显式解绑。末尾检查数据库完整性和外键。

## 本机实测

基线 `a9f1ed1` 的建会话请求返回 404。新路径按每对仅一条有效绑定、回执与持久记录一致验收。Node 24.13.1 本地 WAL 库，两种模式分别完成 250 对，均为 250 个成功、250 个明确占用拒绝、0 个重复占用、0 个回执差异。两组各有 250 对计时区间重叠。事务耗时含获取写锁到 COMMIT 返回，HTTP 耗时含客户端发起请求到解析响应。两种模式的写入排队位置不同，不能据此比较快慢。

| 计时口径 | 五轮各 100 次的中位数，毫秒 | 全部 500 次中位数，毫秒 | 最小至最大，毫秒 |
| --- | --- | --- | --- |
| 本地事务 | 3.865、4.854、4.959、5.054、5.279 | 4.857 | 1.275 至 26.196 |
| 回环 HTTP | 3.407、3.433、3.442、3.855、4.200 | 3.672 | 1.895 至 27.774 |

另用 `mise exec -- node --import tsx --test tests/scenarios/session-{bindings,lifecycle,telegram}.test.ts` 重复五轮，35 项全部通过。每轮总耗时中位数 3.457 秒，范围 3.422 至 3.520 秒。覆盖原展示与原决定重投、幂等冲突、拒绝、版本依据、非空快照、前序文本、旧快照误准入、等待最后一次重试退出、SIGSTOP 阻止接管、SIGKILL 后恢复与原按钮投递。故障测试在旧 core 暂停时用第二个本地写连接提交解绑，接管后复验释放和原 `closing` 回执。
