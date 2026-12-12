---
name: verify-hrafn
description: 在隔离工作树验证已合入的 Hrafn 调试 CLI，包括 inspect、send、receipt、health、health-pin、result、facts、account-read、mark-at 和 session。
---

# 验证 Hrafn 调试 CLI

## Launch

在自己的 Hrafn 工作树根目录执行。使用已缓存的 mise 工具链和 pnpm 依赖。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- pnpm install --offline --frozen-lockfile
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify doctor
```

入口用 Node.js 和 tsx 从空库启动 `src/bootstrap/main.ts --roles=core`，再运行 `src/cli/main.ts`。诊断使用独立 core、临时令牌和系统分配的回环端口。收到 `core_ready` 并通过 `health` 诊断后才驱动场景。子进程只接收验证脚本和回放夹具明确设置的环境变量。创建 Session 的请求直连 `127.0.0.1`，绕过父进程的环境代理。保留 `.env` 原样，所有服务地址使用回环。

## Doctor

先执行 `verify doctor`，再排查其他故障。`health` 应退出 0、`core=ready`、Telegram 关闭且 Outbox 为空。缺少令牌退出 7，返回 `API_CONFIG`。错误令牌退出 8，返回 `UNAUTHORIZED`。诊断仅查询新实例。若完整验证失败，先确认末行的临时资源清理结果，再复跑诊断。

## Drive

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify
```

[功能地图](features/README.md)列出十条用户路径。默认运行驱动隔离 core 和真实 CLI，并运行 27 条回放，包含仓库原有的 26 条和本技能的 Topic 置顶回放。`session` 使用单独的 core 和空库，通过 CLI 写入并核对分页重组、全量历史和跨 Session 游标拒绝。模型、Telegram 及交易所使用本机替身。使用合成账户和临时库。`mark-at` 的直接检查无需 core 或 API 配置。回放按场景名称和通过数核对结果。任一场景缺失、失败、跳过或取消时，入口退出 1。

## Evidence

保留入口的标准输出及退出码。证据只包含断言通过后的命令、状态和计数。不要收集原始 CLI 回包、进程日志、数据库、令牌或身份字段。每次运行的脱敏输出可以重定向到工作树内自行指定的证据文件，证据文件不放进提交。

## Cleanup

入口为每次运行创建单独的临时目录，并为每组回放复制所需夹具。每组回放结束后，入口比较其复制目录的递归条目清单，并核对是否仍与启动前一致。检查不跟随指向源码和依赖的符号链接。入口停止进程后、删除本次临时目录前，报告子进程共用的 `TMPDIR` 中的条目数。正常运行要求 `tmpdir entries=0`。

正常退出、收到 SIGTERM 或收到 SIGINT 时，入口关闭自己启动的进程组并删除本次临时目录。SIGTERM 和 SIGINT 分别退出 143 和 130。`scratch cleanup=ok` 表示本次临时目录已移除。

## Helpers

`verify` 默认跑全部路径。`verify doctor` 只跑启动诊断。`verify inspect` 复跑仓库的只读检查。`verify health-pin` 检查未启用 Telegram 时的错误回包，并运行两条置顶回放。`verify session` 用真实 CLI 驱动 09 的观察、复议、证据、结构化讨论和 Memory，并验证 [Session 分页](features/session.md#driving-it-with-verify)。
