# 角色启动配置

`parse_bootstrap_options` 解析 `--help` 或有序、无重复的 `--roles` 列表。`parse_role_config` 返回以 `kind` 区分的角色配置。两者均返回 `Result`，错误仅包含字段路径和固定原因。空环境变量按未设置处理。

| 角色 | 环境变量与配置 |
| --- | --- |
| `core` | 使用 `.env.example` 的 API、Telegram、显示时区和交易所变量。`api.kind` 仅在提供 `API_AUTH_TOKEN` 时为 `enabled`。否则保持 `disabled`，后续装配时不启动 API 服务。配置 Telegram 时提供 bot token 与两份逗号分隔的用户和聊天 ID 白名单。Hyperliquid 私钥需要账户地址。Backpack key 与 secret 成对配置。 |
| `agent` | 需要 `ANTHROPIC_API_KEY` 和 `LLM_MODEL`。可选 `ANTHROPIC_BASE_URL` 接受 HTTP 或 HTTPS。 |
| `reconciler` | 可共享 `HYPERLIQUID_NETWORK` 和公开的 `HYPERLIQUID_ACCOUNT_ADDRESS`。若需查询 Backpack，成对设置 `RECONCILER_BACKPACK_API_KEY` 和 `RECONCILER_BACKPACK_API_SECRET`，使用单独授权的只读凭据。核对角色只能装配交易所查询能力。 |

启动独立角色进程时，将 `build_role_env(role, source)` 的结果直接用作子进程的完整 `env`。角色白名单也用于解析配置。独立进程的环境中不会转发其他角色的应用变量、`NODE_OPTIONS` 或任意宿主变量。

`main.ts` 当前只校验配置。`--help` 可独立运行。含未装配角色的选择整体以退出码 1 拒绝。三个入口目前均处于未装配状态。
