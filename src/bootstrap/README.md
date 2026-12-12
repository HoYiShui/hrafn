# 角色启动配置

`parse_bootstrap_options` 解析 `--help` 或有序、无重复的 `--roles` 列表。`parse_role_config` 返回以 `kind` 区分的角色配置。两者均返回 `Result`，错误仅包含字段路径和固定原因。空环境变量按未设置处理。

| 角色 | 环境变量与配置 |
| --- | --- |
| `core` | 使用 `.env.example` 的 API、Telegram、显示时区和交易所变量。`api.kind` 仅在提供 `API_AUTH_TOKEN` 时为 `enabled`。否则保持 `disabled`，后续装配时不启动 API 服务。配置 Telegram 时提供 bot token 与两份逗号分隔的用户和聊天 ID 白名单。Hyperliquid 私钥需要账户地址。Backpack key 与 secret 成对配置。 |
| `agent` | 需要 `ANTHROPIC_API_KEY` 和 `LLM_MODEL`。可选 `ANTHROPIC_BASE_URL` 接受 HTTP 或 HTTPS。 |
| `reconciler` | 可共享 `HYPERLIQUID_NETWORK` 和公开的 `HYPERLIQUID_ACCOUNT_ADDRESS`。若需查询 Backpack，成对设置 `RECONCILER_BACKPACK_API_KEY` 和 `RECONCILER_BACKPACK_API_SECRET`，使用单独授权的只读凭据。核对角色只能装配交易所查询能力。 |

## 进程边界

`pnpm dev` 和 `pnpm start:*` 通过 `main.ts` 进入可信配置分发者。分发者可以读取包含各角色凭据的宿主环境，只负责校验和启动。角色模块的加载和业务执行都在子进程内。

分发者先校验所选角色的配置，再检查 `assembled.ts` 中的装配状态。任一项失败时，整个选择以退出码 1 拒绝，且不创建角色进程。当前三个角色都未装配。`--help` 可独立运行。

所选角色全部就绪后，分发者通过 `spawn` 直接运行 Node，每个角色一个进程。`build_role_env(role, source)` 提供每个子进程完整的 `env`，只传递角色白名单内的环境变量。其他角色的凭据、`NODE_OPTIONS` 和任意宿主变量都不转发。命令行只包含启动所需的路径和角色名。

`role-process.ts` 是内部子进程入口。它重新解析单个角色的配置，再加载所选角色模块并调用 `start_*`。05 装配 `core`、06 装配 `agent` 时，在相应的 `start_*` 中接入服务及其依赖，并在 `assembled.ts` 中登记已装配角色。通过 `pnpm` 入口启动角色，以经过分发者的校验和环境白名单。
