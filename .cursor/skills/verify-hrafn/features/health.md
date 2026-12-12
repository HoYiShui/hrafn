# health

查询 core 就绪状态和交付状态。

## Sub-features

- 确认 core 就绪和 Telegram 连接状态。
- 查看 Outbox 计数和健康置顶状态。

## How to get to it (user POV)

运行 `pnpm --silent hrafn health`。通过环境传入同一实例的 `API_PORT` 和 `API_AUTH_TOKEN`。

## Driving it with verify

前置条件为已按[验证入口](../SKILL.md)完成离线安装。

- **诊断。** 运行 `verify doctor`。`health` 退出 0，回包含 `core=ready`、Telegram 未启用且未连接、Outbox 为空和 `pin=null`。错误令牌退出 8，返回 `UNAUTHORIZED`，标准输出为空。
- **重启后检查。** 运行 `verify`。core 重启后保持就绪，Telegram 仍关闭。Outbox 保留 Session 创建时已记为 `sent` 的 HTTP 回复。

## Gotchas

空 Outbox 是空库诊断的预期。携带 Telegram 配置的实例会报告自身渠道状态。
