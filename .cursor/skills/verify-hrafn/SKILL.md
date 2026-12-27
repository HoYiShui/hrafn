---
name: verify-hrafn
description: 在隔离工作树验证 Hrafn 调试 CLI，包括 inspect、send、receipt、health、health-pin、result、facts、account-read、mark-at、session 分页、Session 自由对话、订单展示与选择、模拟执行与独立核对。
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

[功能地图](features/README.md)列出默认入口覆盖的路径。默认运行驱动隔离 core 和真实 CLI，回放清单有 231 项，其中 `verify inspect` 核对 19 条 CLI 回放和 12 条行情 Watch 回放。`session`、`session-conversation` 和 `order-proposals` 各用独立 core 和空库。模型、Telegram 及交易所使用本机替身。使用合成账户和临时库。`mark-at` 的直接检查无需 core 或 API 配置。回放按场景名称和通过数核对结果。任一场景缺失、失败、跳过或取消时，入口退出 1。

### Session 自由对话自测

通过 doctor 后，可以单独运行默认入口包含的 09b 检查。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify session-conversation
```

入口用空库启动 core，通过 `health` 后用真实 CLI `session`、`send`、`receipt` 和 `result` 核对收件和未认领时的退出码 9。随后启动共享该库和工具通道的 agent，由回环合成模型驱动 `pending`、`reply`、`failed` 和原发送者执行 `finish_text` 后的 `no_reply`。

两个 Session 分别用原 ID 和原文重投。回执及结果保持一致，同 ID 改正文退出 10。`finish_text` 用原 ID 重投时返回原结果，并保留原证据。专项和默认入口都核对实际状态、3 次模型调用和 1 条普通文本回复。输出来自本次运行的观察值。旧 `result-session` 回放仍查结构化回复。

在授权的新普通 Topic 独立发第一条文本即可创建 Session 并开始对话。General 用于全局对话。回复本机器人在原 Topic 已送达的固定提醒或订单展示可关联原记录。修改用自然语言，确认、拒绝或暂缓用卡片按钮。失败时由原发送者核对原 Topic 的提示，按实际情况点「保留记录并结束本次处理」或「确认放弃这条消息」。前序未处理文本和 `needs_clarification` 阻止确认，关闭澄清后要重新核对展示并发起新确认。真实对话需要 core、agent、同库工具通道和可用模型。上述 CLI 自测使用 HTTP 和合成模型。实际 Topic 对话、澄清和确认流程见[Session 自由对话地图](features/session-conversation.md)。

### 订单展示与选择自测

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify order-proposals
```

通过 CLI 绑定合成账户、发布并读取两版订单展示、处理拒绝并批准指定子集。重启 core 后用原请求 ID 重投，核对批准和拒绝结果及 `submit_order` 待办 ID。验证范围和退出码见[订单展示与选择](features/order-proposals.md)。

### 模拟执行与独立核对自测

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify simulated-execution
```

通过 `health` 检查真实 core 后，用 `inspect --execution` 校验空库执行计数。专项随后检查 WAL 计数、`facts --refresh` 的比例依据、挂单余量、会话通知分页与模拟执行。子进程使用隔离环境与本机回环，代理和私有配置不传入。默认入口和专项都给模拟执行回放 60 秒。五轮负载独立运行。见[模拟执行与独立核对地图](features/simulated-execution.md)。

### 交易轮次和回顾自测

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify episodes
```

使用独立 core、核对进程和模拟器，验证三币持仓分批退出、系统改进提案的生效范围以及回顾中断后的恢复。专项和默认入口各跑三条场景，包括成交读取权撤回后的回复与重投。二十轮负载单独运行，见[交易轮次和回顾地图](features/episodes.md)。

### Hyperliquid 离线执行自测

14 个场景覆盖丢回执、早到成交、撤单新增成交、提交回执冲突和跨账户隔离。用 `inspect --execution` 核对两种回执时序的成交、任务和人工复核计数。完整专项运行 `mise exec -- pnpm test:hyperliquid`。全部使用合成输运。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify hyperliquid
```

### Backpack 离线执行自测

以下入口用合成账户核对 Backpack。149 项检查覆盖独立批准、先到的保护与成交、父子单三种到达顺序、保护条件冲突、止盈止损分别核对、撤余、进程中止和账户隔离。回放还会检查超量、迟到与重复回执，分别核对父子单终态累计量、逐笔成交、手续费和重启后的保护待办。完整专项运行 `mise exec -- pnpm test:backpack`。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify backpack
```

下列命令检查备份恢复与接管。它从客户端保存的回执生成确认清单，验证缺项时不发布恢复库、正确清单能查回原回执。第三次模型请求失联后，回放检查 HTTP 暂停提示，以及 Telegram General 消息和回调各自的暂停通知、发送前撤权取消和重连去重。完整专项运行 `mise exec -- pnpm test:ops`。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify recovery
```

## Evidence

保留入口的标准输出及退出码。证据只包含断言通过后的命令、状态和计数。不要收集原始 CLI 回包、进程日志、数据库、令牌或身份字段。每次运行的脱敏输出可以重定向到工作树内自行指定的证据文件，证据文件不放进提交。

## Cleanup

入口为每次运行创建单独的临时目录，并为每组回放复制所需夹具。每组回放结束后，入口比较其复制目录的递归条目清单，并核对是否仍与启动前一致。检查不跟随指向源码和依赖的符号链接。入口停止进程后、删除本次临时目录前，报告子进程共用的 `TMPDIR` 中的条目数。正常运行要求 `tmpdir entries=0`。

正常退出、收到 SIGTERM 或收到 SIGINT 时，入口关闭自己启动的进程组并删除本次临时目录。SIGTERM 和 SIGINT 分别退出 143 和 130。`scratch cleanup=ok` 表示本次临时目录已移除。

## Helpers

`verify` 默认跑全部路径。`verify doctor` 只跑启动诊断。`verify inspect` 复跑仓库的只读检查。`verify health-pin` 检查未启用 Telegram 时的错误回包，并运行两条置顶回放。`verify session` 用真实 CLI 驱动 09 的观察、复议、证据、结构化讨论和 Memory，并验证 [Session 分页](features/session.md#driving-it-with-verify)。`verify session-conversation` 单独检查 [09b 的普通文本与恢复](features/session-conversation.md#driving-it-with-verify)。`verify simulated-execution` 单独检查[模拟执行与核对](features/simulated-execution.md#运行专项)。
