# 启动 core

用 `pnpm start:core` 启动 core。为 `HRAFN_DB_PATH` 指定隔离 SQLite 文件的绝对路径。父目录须已存在。core 缺少该变量时在创建角色进程前退出。

| 配置 | 默认与用途 |
| --- | --- |
| `HRAFN_DB_PATH` | 必填。core 打开这一个 SQLite 文件，首次启动创建空库和 General scope。 |
| `API_AUTH_TOKEN` | 只从环境读取。缺失时禁用 API。 |
| `API_HOST`, `API_PORT` | 调试 API 限定 `127.0.0.1`，端口默认 `8000`。 |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_IDS`, `TELEGRAM_ALLOWED_USER_IDS` | 同时配置才启用 Telegram。两份名单用逗号分隔。 |
| `TELEGRAM_API_BASE_URL` | 留空使用 Bot API。合成回放可显式设置 `http://127.0.0.1:<port>`。 |
| `TELEGRAM_HEALTH_CHAT_ID`, `TELEGRAM_HEALTH_TOPIC_ID` | 首次健康设置的可选目标。chat 必须在白名单内。省略 Topic 时使用 General。 |
| `TELEGRAM_PINNED_STATUS` | 健康目标明确时的首次启用默认值，默认为 `true`。重启使用 SQLite 中的持久选择。 |

本机命令见 [CLI](../cli/README.md)。服务接入限制见 [HTTP](../adapters/http/README.md) 和 [Telegram](../adapters/telegram/README.md)。

## 进程边界

`pnpm dev` 和 `pnpm start:*` 通过 `main.ts` 进入配置分发者。分发者校验所有选定角色后才启动任何进程。当前装配 core。包含 agent 或 reconciler 的选择整体退出，错误仅包含字段路径或角色名。

`build_role_env` 只给每个子进程传递该角色所需的环境变量。当前只有 core 接收 `HRAFN_DB_PATH`。凭据不进入角色命令行。`NODE_OPTIONS`、`NODE_V8_COVERAGE` 和其他角色的配置留在父进程。

同一个数据库文件只允许一个 core。core 持有独立的 `.core-lock` 文件锁，直到 HTTP、轮询、Outbox 和数据库线程全部退出。`SIGINT`、`SIGTERM` 或分发者的 IPC 断开都会取消新工作并等待在途调用结束。请保留运行中的数据文件和锁文件。
