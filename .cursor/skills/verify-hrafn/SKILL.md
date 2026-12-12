---
name: verify-hrafn
description: 验证 Hrafn 05 的调试 CLI。本地检查 inspect、send、receipt、health 和 health-pin 的鉴权、持久化、故障恢复及脱敏输出时使用。
---

# 验证 Hrafn 调试 CLI

## Launch

在自己的 Hrafn 工作树根目录执行。使用已缓存的 mise 工具链和 pnpm 依赖。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- pnpm install --offline --frozen-lockfile
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify doctor
```

入口用 Node.js 和 tsx 从空库启动 `src/bootstrap/main.ts --roles=core`，再运行 `src/cli/main.ts`。每次启动独立 core，使用系统分配的回环端口和临时令牌。应用子进程只接收脚本列出的环境变量，无需 `.env`。收到 `core_ready` 并通过鉴权 `health` 后才开始验证。

## Doctor

先执行 `verify doctor`，再排查其他故障。它用当前工作树的入口验证 `health` 退出 0、`core=ready`、Telegram 关闭且 Outbox 为空。错误令牌须退出 8，返回 `UNAUTHORIZED`。诊断仅查询新实例。

## Drive

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify
```

[功能地图](features/README.md)列出五条用户路径。HTTP 场景通过真实 CLI 驱动自己的 core，并用隔离库中已提交的 General Inbox 事件核对完整回执，包括重放和重启后的回执。`inspect` 回放要求指定的 14 项场景全部通过，`health-pin` 精确运行指定的一项本机 Telegram 场景。回放中出现跳过、取消或待办即失败。使用合成输入和临时库。

## Evidence

保留入口的标准输出及退出码。证据只包含断言通过后的命令、状态和计数。不要收集原始 CLI 回包、进程日志、数据库、令牌或身份字段。每次运行的脱敏输出可以重定向到工作树内自行指定的证据文件，证据文件不放进提交。

## Cleanup

入口为每次运行创建单独的临时目录，回放夹具也在该目录内生成文件。正常退出、收到 SIGTERM 或收到 SIGINT 时，入口关闭自己启动的进程组并删除本次临时目录。SIGTERM 和 SIGINT 分别退出 143 和 130。`scratch cleanup=ok` 表示本次临时目录已移除。

## Helpers

`verify` 默认跑全部路径。`verify doctor` 只跑启动诊断。`verify inspect` 和 `verify health-pin` 分别复跑仓库已有的只读检查和置顶回放。
