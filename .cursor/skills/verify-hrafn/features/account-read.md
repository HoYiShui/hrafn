# account-read

查看或修改合成账户的只读事实授权。初次预览显示 `revision=0`、`account_facts=false`。授权和 Session 绑定要分别确认。撤权保留绑定和历史，并停止读取该授权周期的账户事实。

## 调用

```sh
pnpm --silent hrafn account-read <account_ref>
pnpm --silent hrafn account-read <account_ref> grant --revision <n> --confirm
pnpm --silent hrafn account-read <account_ref> revoke --revision <n> --confirm
```

`account_ref` 是隔离 core 中配置的合成账户 UUID。使用预览返回的当前 revision。若写请求超时或退出 10，先重新预览实际状态。

## 验证

- 运行 `verify`。无配置的账户退出 9。回放用本机 HTTP/WS 服务提供合成行情和账户记录。CLI 预览保持库中账户数为零，省略 `--confirm` 退出 2。授权及撤销退出 0，revision 随变更递增。过期的确认退出 10，返回 `REVISION_CONFLICT`。
- 配套回放验证撤权后账户请求数不增加，旧授权期间在途返回的观察无法恢复可读状态，重新授权需取得新周期的观察。
- 验证只使用隔离 core 和合成账户。真实账户、私有凭据与交易所鉴权均未验收。[只读事实说明](../../../../docs/READ_ONLY_FACTS.md)
