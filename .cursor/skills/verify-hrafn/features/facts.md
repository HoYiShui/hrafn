# facts

读取有效 Session 的行情和账户事实。省略 `--refresh` 时读取已有观察，刷新可触发配置好的只读查询。账户查询要求有效绑定和当前授权。行情可独立刷新。返回的 `unknown` 或 `stale` 属于业务状态，命令仍可退出 0。

## 调用

```sh
pnpm --silent hrafn facts <session_ref> [--refresh]
```

`session_ref` 使用创建 Session 返回的 UUID。通过环境传入隔离 core 的 `API_PORT` 和 `API_AUTH_TOKEN`。

## 验证

- 运行 `verify`。未配置行情且未绑定账户时，普通查询和刷新均退出 0。`market` 为 `not_configured`，`account` 为 `no_active_binding`。错误令牌退出 8，缺失 Session 退出 9。
- 回环交易所回放以 CLI 刷新已绑定的合成账户。断言持仓数量保留十进制字符串精度。配套 HTTP/WS 场景验证跨账户隔离、Backpack 同时间戳的连续序号、断流后的过期与恢复，以及撤权、在途响应、重新绑定和重启的边界。
- Session 的 `monitoring` 为 `false`。Mark 和 SOL spot hedge 留作事实缺口。账户值和引用属于私有数据，只保留回放确认的状态与计数。[只读事实说明](../../../../docs/READ_ONLY_FACTS.md)
