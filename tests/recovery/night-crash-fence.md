# 独立 Core 崩溃恢复验证

基线 `b72e8b8ff33d42ca99bccf8a9f9d104f2a393deb`。运行环境为 macOS arm64、Node 24.13.1、SQLite 3.51.2。基线与补丁使用相同的测试脚本，各自创建临时 SQLite、配置目录与回环端口。测试启动独立 Core 和 Agent，模型由回环 HTTP 替身提供。模型超时为 180 秒。首个记忆工具提交后，替身挂起下一次模型请求。父进程直接向 Core 发送 `SIGKILL`，确认退出后用原 SQLite 重启 Core。原 Agent 一直存活。

| 观测（毫秒） | 基线 | 补丁 |
| --- | ---: | ---: |
| Core 就绪 | 2374 | 1696 |
| 首次读回原 HTTP 回执 | 2360 | 1697 |
| 原 Run 的 `claim_generation` 从 1 到 2 | 185955 | 1729 |
| 原 ModelCall 重新派发 | 186061 | 1834 |
| 恢复回复可读 | 187516 | 2889 |
| 同键 HTTP 重放耗时 | 10 | 7 |
| 同键记忆工具重放耗时 | 64 | 63 |

前五项从向原 Core 发出 `SIGKILL` 前计时。HTTP 重放从发送同键 POST 前计时。工具重放从替身返回同参数工具调用前计时，截止 SQLite 中别名调用提交成功。补丁换代时原租约仍有约 184 秒。两轮均拒绝旧实例的模型请求、替换为新实例但携带旧领取的模型和工具请求，以及旧领取的模型回写与续租。两轮均读回同一个 HTTP 回执，原请求键保留一条用户输入，原 Run 保留一个 Session driver，记忆只写入一次，第二个工具调用通过别名复用原结果，订单尝试为零。

```text
baseline core  {"baseline":true,"core_ready_ms":2374,"first_read_ms":2360,"old_lease_remaining_ms":183525}
baseline run   {"claim_takeover_ms":185955,"model_redispatch_ms":186061,"recovered_write_ms":187516,"same_key_ingress_replay_ms":10,"same_key_tool_replay_ms":64,"claim_generations":[1,2],"stale_model_tool_and_sql_denied":true,"user_inputs":1,"session_drivers":1,"canonical_memory_effects":1,"tool_aliases":1,"order_attempts":0,"provider_requests":4}
patch core     {"baseline":false,"core_ready_ms":1696,"first_read_ms":1697,"old_lease_remaining_ms":184228}
patch run      {"claim_takeover_ms":1729,"model_redispatch_ms":1834,"recovered_write_ms":2889,"same_key_ingress_replay_ms":7,"same_key_tool_replay_ms":63,"claim_generations":[1,2],"stale_model_tool_and_sql_denied":true,"user_inputs":1,"session_drivers":1,"canonical_memory_effects":1,"tool_aliases":1,"order_attempts":0,"provider_requests":4}
```

## 复跑

在补丁工作树根目录运行。基线测试要等待约三分钟。

```bash
TSX_DISABLE_CACHE=1 mise exec node@24 -- node --test --import tsx tests/recovery/night-crash-fence.test.ts

(
  set -euo pipefail
  mkdir -p .local
  baseline_dir=$(mktemp -d "$PWD/.local/crash-fence-base.XXXXXX")
  trap 'rm -rf -- "$baseline_dir"' EXIT
  git archive b72e8b8 | tar -x -C "$baseline_dir"
  ln -s "$PWD/node_modules" "$baseline_dir/node_modules"
  cp tests/recovery/night-crash-fence.test.ts "$baseline_dir/tests/recovery/night-crash-fence.test.ts"
  cd "$baseline_dir"
  HRAFN_CRASH_FENCE_BASELINE=1 TSX_DISABLE_CACHE=1 mise exec node@24 -- node --test --import tsx tests/recovery/night-crash-fence.test.ts
)

mise exec node@24 -- pnpm typecheck
TSX_DISABLE_CACHE=1 mise exec node@24 -- node --test --import tsx \
  --test-name-pattern='during streaming exposes|keeps the original model lease|paused core prevents takeover|Core SIGKILL separates|Restarted core rejects a saved disposition|Session commit resumes|aliases the first success|SIGKILL between two tools' \
  tests/recovery/night-crash-fence.test.ts tests/recovery/session-stream.test.ts \
  tests/scenarios/session-lifecycle.test.ts tests/recovery/session-access.test.ts \
  tests/recovery/session-effects.test.ts tests/recovery/run-process.test.ts
```

## 边界

提前回收仅适用于活跃 HTTP Session 的待处理文本。Core 启动时持有原数据库互斥锁，并在同一写事务中复核 Run 的所有者、代次、租约、最后一个模型派发 Checkpoint 和工具状态。实例文件必须与派发时的文件身份一致，SQLite 探测必须能取得读锁并读取该文件。Session 已有系统版本、账户绑定或提案时，继续使用原租约。旧记录缺少派发证据、无法确认实例文件、或数据库写锁繁忙时，也继续使用原租约。

Node 24 类型检查通过，定向测试 16 项通过。非流式模型调用走既有恢复路径，可能重新调用模型。流式调用沿用原有的结果丢失语义，复测只观察到一次模型派发。`SIGSTOP` 中仍持锁的 Core 拒绝接管。额外硬链接使实例文件变得不可核实，以及等待期间新增交易提案，两种情形都保留了原租约。真实模型服务、Linux 文件锁行为、机器掉电、Core 与 Agent 同时被强杀，以及外部交易、Telegram 和全仓测试均未验证。
