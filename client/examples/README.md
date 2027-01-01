# Test Shell

从仓库根运行。复用外置缓存时先设 `export CARGO_HOME="$PWD/.local/cargo"`。编译需要 Rust 1.100.0 和系统 SQLite。

```sh
cargo +1.100.0 build -j1 --locked --manifest-path client/Cargo.toml --example test_shell
mkdir -p .local/evidence
out=$(mktemp -d .local/evidence/replay.XXXXXX)
client/target/debug/examples/test_shell client/examples/fixtures/revoke.json "$out"
```

复跑只需重复最后两行。用新目录逐字节比较 trace 和 PNG。

```sh
again=$(mktemp -d .local/evidence/replay.XXXXXX)
client/target/debug/examples/test_shell client/examples/fixtures/revoke.json "$again" && diff -qr "$out" "$again"
```

| 输入 | 观察点 |
| --- | --- |
| [revoke.json](fixtures/revoke.json) | v8 线价 3450.5、原 Watch 3470.5。刷新 401 后拒绝关联、提交和旧 Watch 重复回包。重新授权不自动恢复两附件和回复目标，草稿文字保留 |
| [revoke-inflight.json](fixtures/revoke-inflight.json) | 第 9 步发刷新，第 10 步独立撤权，第 13 步首次返回该请求的 200。核对 stale_response、空图层及后续未授权连接 |
| [revoke-late-change.json](fixtures/revoke-late-change.json) | 第 9 步刷新，第 10 步撤权，第 13 步首次回送含 v9 标注的 200。第 14 步重连仍无权读取。预期退出 0 |
| [drag.json](fixtures/drag.json) | v7 离线，iOS 记录的 BeginDrag、30 个 Drag、EndDrag。第 6–36 帧逐帧比价，松手生成一笔待同步编辑。查 `v7.png`、`frame-6.png` 至 `frame-36.png` 和 `released.png` |
| [duplicate.json](fixtures/duplicate.json) | 同一实例，第 14 步给 after=7 返回 E7，第 17 步对新请求 after=8 回放同一页。两次 cursor 8、undo_count 1、pending 空、POST 意图 1。第 20 步离线撤销后检查原价和基版 |
| [wrong-effect.json](fixtures/wrong-effect.json) | 预期失败。第 4 步将增量回包交给已完成的请求 0，此时请求 1 在途 |

## 撤权后首次收到非空增量（M02、M18、附录 C.2）

完成上面的构建后，从仓库根独立复跑。步号从 0 起。

```sh
pair=$(mktemp -d .local/evidence/late.XXXXXX)
fixture=client/examples/fixtures/revoke-late-change.json
client/target/debug/examples/test_shell "$fixture" "$pair/a" &&
client/target/debug/examples/test_shell "$fixture" "$pair/b" &&
diff -qr "$pair/a" "$pair/b" &&
cmp "$pair/a/revoked.png" "$pair/a/late.png" &&
cmp "$pair/a/late.png" "$pair/a/reconnect.png"
```

第 8 步选中 v8 线 3450.5。第 9 步的 `GET changes?after=8` 与第 3 步路径相同，须用 `reply_to: 3` 绑定刷新产生的 Effect（`sequence=4`，trace 别名 `request-3`）。第 10 步撤权，第 11、12 步关联读取和写入均被拒绝。第 13 步检查 `event.body` 全文，其中 `changes[0]` 是同一条 ETH 线的新操作，`revision` 和 `cursor` 均为 9，`deleted=false`，价格为 `3488.5`，带原 `submitted` 引用。

桥接层在解析正文前返回 `stale_response`，该步没有 `view`。当步检查空图层、无选中项、草稿文字保留且附件和回复目标已清除。第 14 步重连检查 `denied`、空的 `visible`、`remote` 和 `watches`、无可见游标，累计仍为 4 个 HTTP 意图、0 个 POST。此处只验证撤权后的可见性和停止同步，不推断本地存储已删除。

## 失败定位

```sh
bad=$(mktemp -d .local/evidence/replay.XXXXXX)
client/target/debug/examples/test_shell client/examples/fixtures/wrong-effect.json "$bad"
printf 'exit %s\n' "$?"
tail -n 2 "$bad/trace.jsonl"
```

应退出 1，指出 `step 4` 和 `stale_response`。步号和 Effect 下标从 0 起。先查 `trace.jsonl` 最后一行的 `event` 和 `result`，再向前找对应 `result.effect` 的 `path`、`sequence`、`request_id`。断言前写入本步记录及指定 PNG。找不到指定 Effect 时尚未分发事件，保留到上一步。已有 trace 的目录拒绝覆盖。

## 固定输入

- `steps` 按序执行。`scale` 为像素倍率，`background` 为 RGBA 大端整数。联合场景用 360×400 逻辑点、3 倍和 `#fafafa`。行情来自隔离服务的受控 ETH 页。
- `event` 沿用生产 `Client::event` 的 JSON。`page_file` 相对场景文件。`frame` 可写 `"current"`。省略 `layout.start_ms` 时沿用引擎自动计算的时间窗。工作区使用独立内存 SQLite。`draft` 在授权投影时载入共享 Draft，失权时清引用。每个场景使用一个会话。
- `reply_to` 选已产生的 HTTP Effect，`status` 和 `body` 作为回包。分发使用生产请求身份，输出把随机传输 UUID 映射为 `request-N`，保留业务 UUID、序号和绝对毫秒。`effects`、`posts` 统计 HTTP 意图。不会发送网络请求，不提供凭据。
- `png` 为输出文件主名。`commands` 是同一实例的分层指令。`expect` 用 JSON Pointer 比较 trace 字段，预期错误写在 `error`。只有 `/overlay/<序号>/x1`、`y1`、`x2`、`y2` 接受 0.0001 逻辑点内的浮点误差。价格始终使用十进制字符串精确比较。
- trace 含回放输入和草稿，只使用脱敏样本。离屏覆盖线段和矩形。系统文字、宿主 UI、真实请求、磁盘重启和触摸耗时需独立取证。
