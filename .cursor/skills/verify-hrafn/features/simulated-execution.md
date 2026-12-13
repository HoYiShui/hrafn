# 模拟执行与独立核对

core 领取已批准项的 `submit_order` 待办，用本机模拟器的发送能力提交。`reconciler` 使用独立的只读能力，可以在 core 停止后补查历史并归并订单、成交和待办。模拟回放只使用 `127.0.0.1`、合成账户、临时令牌和独立临时库。

## 运行专项

按[验证入口](../SKILL.md#launch)准备缓存依赖，在工作树根目录运行。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- env -u NODE_OPTIONS -u NODE_V8_COVERAGE TSX_DISABLE_CACHE=1 .cursor/skills/verify-hrafn/verify simulated-execution
```

1. 从空库启动真实 core，通过 CLI `health` 检查就绪，再用 `inspect --execution --db` 检查空库的执行计数。
2. 回放 [inspect 执行计数](../../../../tests/cli/inspect-execution.test.ts)。核对打开 WAL 时的已提交计数、ConversationScope 隔离、未提交写入的排除、脱敏错误和源文件不变。
3. 通过 [CLI 账户查询](../../../../tests/scenarios/execution-facts.test.ts)刷新 `demo-open` 的持仓，引用返回的版本批准半仓，核实 0.5 BTC 请求和挂单余量。解绑换代后核查新来源。
4. 用 HTTP 和 CLI 读取[原会话通知](../../../../tests/scenarios/execution-notifications.test.ts)。核对未发送、等待、明确拒绝、保护失败、人工复核和逐页读取。撤销读取权后不能用旧游标继续读取。
5. 回放[模拟执行场景](../../../../tests/scenarios/simulated-execution.test.ts)。丢回执场景只跑一轮、一个独立意图。其余用例核对双币等待与恢复、缺少发送或查询能力、解绑后迟到受理、部分成交和保护失败。双币用例在第一笔历史不可见期间读取 CLI 的未知计数和人工复核记录。第二笔须等待第一笔核实。两笔成交后再次读取，未知数归零，人工复核历史保留。

丢回执场景按客户端订单标识比对模拟器去重前的原始接收与 `order_attempts`，再逐笔比对模拟器订单、成交与 `orders`、`fills`。历史暂不可见时，核对保留未知。历史可见后，core 停止期间的 `reconciler` 清空核对待办。core 再启动后，原始接收和数据库终态都保持一致。

保留通过后的场景计数、清理状态和退出码。详见[证据](../SKILL.md#evidence)。

## 单独跑五轮负载

`pnpm test:execution` 用于执行回归。`pnpm test:execution-load` 用于五轮负载，每轮 50 个独立意图。使用离线工具链，清空代理和私有配置环境，再运行对应脚本。默认 `verify` 不运行五轮负载。

需要把进程环境限制到最小时，可在根目录直接运行同一场景。以下命令只传入工具链的 `PATH`、工作树内的 `HOME`、专用 `TMPDIR` 和 tsx 缓存设置。

```sh
MISE_OFFLINE=1 COREPACK_ENABLE_NETWORK=0 mise exec -- sh -c '
  scratch=$(mktemp -d "$PWD/.cursor/skills/verify-hrafn/.execution-load.XXXXXX") || exit 1
  trap '\''rmdir "$scratch"'\'' EXIT
  env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" TSX_DISABLE_CACHE=1 \
    node --import tsx tests/scenarios/simulated-execution.test.ts --five-rounds
'
```

每轮保留合成意图、原始请求、订单、成交计数和核对清空时长。清空时长从启动独立 `reconciler` 到数据库达到预期订单、成交和已完成核对数，包含角色启动时间。汇总中位数和范围。结果仅适用于本机模拟。
