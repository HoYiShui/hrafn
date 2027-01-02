# D07 Watch 回放

用隔离 Core 的 HTTP Session 做验证。Core 只需运行自身角色，真实到期的 `review` Watch 会生成固定提醒。用一份新的 SQLite 库、一套独立配置和本机回环端口。命令中的 `API_AUTH_TOKEN`、`API_PORT` 沿用该 Core 的开发配置。启动命令见 [Core 说明](../src/bootstrap/README.md)。

## 关窗、到期、重开

从运行本次构建的桌面目录开始。Core 保持运行。下面的 `post` 用于创建验证数据，桌面的「跟进」只读。需要 `jq` 和 `uuidgen`。

```sh
base="http://127.0.0.1:${API_PORT:-8000}/v1/sessions"
post() {
  curl -fsS -H "Authorization: Bearer $API_AUTH_TOKEN" \
    -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $(uuidgen | tr '[:upper:]' '[:lower:]')" \
    --data "$2" "$base$1"
}
read_page() {
  curl -fsS -H "Authorization: Bearer $API_AUTH_TOKEN" "$base/$1?limit=100${2:+&cursor=$2}"
}
export D07_A=$(post '' '{"name":"D07 计划复查"}' | jq -er .session_ref)
export D07_B=$(post '' '{"name":"D07 空会话"}' | jq -er .session_ref)
proposal=$(post "/$D07_A" '{"kind":"system_version","content":{"trading_logic":"验证复查","entry_exit_conditions":"只核对公开行情","position_management":"无"}}')
D07_VERSION=$(post "/$D07_A" "$(jq -ec .approve <<<"$proposal")" | jq -er .version_ref)
export HRAFN_DESKTOP_SESSIONS="$D07_A,$D07_B" HRAFN_DESKTOP_BACKGROUND=1
./target/debug/hrafn-desktop &
```

在 A 打开「跟进」，确认目前为空。然后注册一次真实 Watch。

```sh
D07_DUE=$(($(date +%s) * 1000 + 30000))
D07_DRAFT=$(jq -nc --arg version "$D07_VERSION" --arg session "$D07_A" --argjson due "$D07_DUE" '
  {kind:"register_watch",args:{kind:"create",draft:{kind:"observation",system_version_ref:$version,
  scope:{kind:"session",session_ref:$session},purpose:"D07 关闭期间到期",condition:"补看公开 BTC 行情",
  trigger:{kind:"review",due_at_ms:$due}}}}')
post "/$D07_A" "$D07_DRAFT" | jq -e '{watch_ref, state}'
```

1. 在到期前关闭本次窗口并等到进程退出。保留 Core。用 `read_page "$D07_A" | jq '.follow_up[] | {input_ref, message_ref, received_at_ms, queued_at_ms, delivery, text, event}'` 等到记录出现。标题、时间、正文均可与该回执核对。
2. 重开同一构建。在 A 打开「跟进」，连续刷新两次并确认同一 `message_ref` 只显示一次。滚动到 Watch 行核对状态。切到 B 再打开「跟进」，然后切回 A。中栏聊天和图表可沿用原路径操作。
3. 保持窗口打开，停止这次隔离 Core，再点刷新。确认 A 保留同一次运行中的末次同步时间和正文。启动同一个库后重新刷新，确认提醒数量不变。全新进程在首次同步前没有本地快照。
4. 已有记录可用原生窗口回放复查。截图目录须是新目录。`wait` 的单位是毫秒。

```sh
cargo run --locked -j 2 --example window -- --watch target/d07-shots \
  shot,chat click,1134,32 wait,1000 shot,reminder \
  scroll,960,360,-260 shot,scroll resize,912,624 shot,narrow
```

同页的 `watches` 与 `follow_up` 分页共享 API 的 `next_cursor`。有后续页时继续用 `read_page "$D07_A" "$cursor"`，直到游标为空。观察没有可查正文时，面板只显示 API 中的 Watch 状态。固定复查正文由 Core 提供，正文可用与外部渠道投递状态各自核对。

## 首屏性能核对

集成后保存两份同模式的原生构建。一份是合入 D07 前已接通会话恢复的版本，另一份是同一基线加 D07。给同一个隔离 Session 准备可识别的最近聊天记录和 100 条 `follow_up`。可以用 100 个不同请求 ID 注册 `review`，分批等到期后沿游标核对 100 个不同 `message_ref`。先预热 Core，使用相同尺寸窗口和同一回放，交替对每份构建采 30 次。采样过程中保持「跟进」关闭。

从回放选择该 Session 的输入事件，到第一帧正确绘制最近聊天。记录开始、聊天 HTTP 响应和呈现帧的时间戳，校验该帧确实含已知正文及顺序。帧时间可用 GPUI 帧日志或逐帧窗口录制核对。保存每次原始值与 p95，候选增加超过 100 ms 时核对请求日志是否在首屏发生 `watches`/`follow_up` 分页。打开面板后的分页、正文绘制与聊天首屏分开计时。D02 只具备会话名称首屏，D03 合入后才能核对真实聊天恢复预算。
