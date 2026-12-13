# 合成备份接管演练

[端到端测试](../tests/recovery/takeover.test.ts)使用同一份合成 SQLite 备份和同一模拟器账本。旧 core 退出后，从备份恢复到另一私有目录。恢复库先由独立的 reconciler 核对，再交给新 core。适用范围见 [AC-16、AC-19](../docs/PRD.md#8-验收场景与真实使用评审)和 [W11](../docs/UseCaseAnalysis.md#path-w11)。

## 在目标 Linux 用户态 systemd 上运行

在目标机的仓库根目录运行。使用项目锁定版本的 Node.js 和已离线安装的依赖。用户态 unit 需要能创建私有用户、挂载和网络命名空间。演练在启动角色前检查网络命名空间只包含 `lo`。

```sh
set -eu
umask 077
root=$(mktemp -d "${XDG_RUNTIME_DIR:?}/hrafn-takeover.XXXXXXXX")
node_path=$(MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 mise which node)
systemd-run --user --wait --pipe --collect --working-directory="$PWD" \
	--property=Type=oneshot --property=TimeoutStartSec=110s --property=TimeoutStopSec=5s \
	--property=PrivateUsers=yes --property=PrivateNetwork=yes --property=PrivateTmp=yes \
	--property=ProtectSystem=strict --property="ReadWritePaths=$root" \
	--property=NoNewPrivileges=yes --property=UMask=0077 \
	/usr/bin/env -i HOME="$root" TMPDIR="$root" TSX_DISABLE_CACHE=1 \
	"$node_path" --disable-warning=ExperimentalWarning --import tsx ops/takeover.ts run --bundle "$root/bundle"

env -i HOME="$root" TMPDIR="$root" TSX_DISABLE_CACHE=1 \
	"$node_path" --disable-warning=ExperimentalWarning --import tsx ops/takeover.ts verify --bundle "$root/bundle"
```

`run` 从空库创建合成数据。旧 core 只向该轮的回环模拟器提交一次，用丢回包制造未决 OrderAttempt。独立 reconciler 只读取原模拟器账本。两次启动恢复侧 core 都关闭订单发送。HTTP 和 Telegram 回放使用进程生成的临时令牌，角色只接收本轮的配置，agent 不启动。

两条命令成功时都输出一行 JSON。核对 `simulator_submissions` 为 `[1,1,1]`，`new_submit_jobs` 为 `0`，两次回执比对都等于 `confirmed_ids_checked`。原 HTTP 批准请求返回原回包。用新 HTTP 请求和原 Telegram 按钮重复批准时，发送模式变化使两条新输入都被拒绝。独立的 `verify` 在私有临时副本上复验两份快照的 SHA-256、完整性、外键和原收件身份，再从 SQLite 检查原核对 Job、OrderAttempt、Order、Fill、Watch、提案项和重复批准。`verify` 还会按原 Session 和回调来源核对两条重投记录。交换 HTTP 与 Telegram 的输入引用会使核验失败。回环授权状态、HTTP 回执比对次数和模拟器提交次数来自 `run` 期间的探针，保存在 `summary.json`。

`bundle` 仅包含 `summary.json`、`before.sqlite` 和 `after.sqlite`。目录为 `0700`，文件为 `0600`。源库、运行中的恢复库和校验副本在退出时清理。记录 systemd 退出结果和核验摘要后，移除本轮创建的私有目录。

macOS 可在私有目录用相同的 `env -i` 调用 `run` 和 `verify`。`run` 自动通过 `sandbox-exec` 限制出站到回环并限制演练子进程写入私有目录。

## 逐项证据

| 项目 | 测试中的观察与断言 |
| --- | --- |
| 独立确认记录 | 在备份前，用认证 HTTP 回执查询记录 14 个 `event_ref`，包括 Telegram 创建 Session、HTTP 原批准、Watch、提案和 General 输入。将 ID 写到恢复侧的独立私有目录，交给 `ops/sqlite-recovery.ts restore --confirmed-ids`。恢复工具逐个验证 ID。该合成场景在停机前确认每条用户消息和回调，因此 `verify` 还从 `before.sqlite` 独立读取所有 `user_message` 和 `user_callback` 的 ID。清单可乱序，缺项、重复或多项都会被拒绝。对每条原输入，比对两份快照的 `id`、`scope_id`、`source`、`source_event_id`、`kind` 和 `seq`。接管后再用原请求标识和 scope 查询，逐个比较 `event_ref`、`scope_ref` 和 `seq`。 |
| 同一备份 | 停旧 core 并探测旧端口已关闭。用 `ops/sqlite-recovery.ts backup` 和 `restore` 在两个私有目录发布 `0600` 文件。启动恢复侧进程前用只读 SQLite 查询同一副本，核对 `response_lost` attempt、活跃 Watch、待决提案和未触发定时器。 |
| 只读核对优先 | 使用原模拟器账本注入 `0.004` 的部分成交并撤余。读取令牌可以查询订单历史，用同一令牌请求 `/submit` 得到 `403`。恢复侧仅启动 reconciler，直至原 `reconcile_order` Job 成功。核对原 attempt ID、提案项、绑定、操作键和客户端订单 ID，订单与 Fill 都保留原 Session 归属与模拟器原生 ID。核对期间 core 的 HTTP 端口不可达，模拟器提交回执数组保持原值。 |
| 授权与接管查询 | 新 core 首次启动时关闭发送。新 API 令牌可读取原 Session、封存展示和回执。旧令牌查询原回执返回 `401`。无效令牌读取 Session 或展示、提交文本或批准也返回 `401`。错误 scope、错误 Telegram 用户的回执查询返回 `404`。旧按钮来自原 Topic 已投递消息，非白名单用户和错误 Topic 的点击未进入 Inbox。 |
| 双端重投 | 核对完原待办后，从 HTTP 重投原请求 ID，并同时用新 HTTP 请求 ID 和 Telegram 原按钮重投同一批准。原请求返回完整原回包。`run` 演练保持恢复侧禁发，两条新输入均记录 `binding_or_basis_changed`。常规端到端测试在重投前重新启用模拟发送，两条新输入均记录 `already_decided`。两种场景都只有原决定获接受。提交 Job、attempt、Order 和 Fill 的行与重投前一致，模拟器账本仍只有 1 次提交。 |
| Watch 与提案控制 | 对比恢复前后的 Watch ID、Session、系统版本、revision、触发代次和下次到期时间，也对比原提案的封存展示与原项。来源不可用的 Watch 保持 `interrupted`。旧 revision 撤销被拒，当前 revision 可撤销原活动 Watch。原展示仍允许拒绝原 SOL 项，原 ETH 项维持 `deferred`。同一 Session 和三个 Watch 各只保留一条记录。 |

## 待办和计时口径

- **仍合法待决。** 首次接管扫描后保留 1 条未来 Watch、1 个 `proposed` 项和 1 个 `deferred` 项。权限测试随后才显式撤销未来 Watch 并拒绝原 `proposed` 项。
- **当前依赖下不能清空。** 全程停用 agent。备份里的 General 输入和接管时定时器生成的 `core:follow` 输入都保持 `pending`。General 的原 `session_driver` Job 保持 `queued`。固定提醒可以成功投递，模型分析仍待接续。
- **已到期且达到终态。** 复议定时器在旧 core 停止后到期。恢复库在启动新 core 前仍有原 `active` Watch，触发代次为 0。后台扫描把原 Watch 推进到 `completed`、清空 `next_due_at` 并投递一次固定提醒。再次启动后核对仍只有同一条 Inbox 和 Outbox 记录。原订单核对 Job 单独达到 `succeeded`。

以 `performance.now()` 在启动各角色之前取起点。首次可查以认证读取原批准回执成功为终点。核对一列以原 `reconcile_order` Job 首次读到 `succeeded` 为终点。到期扫描一列以首次同时读到原 Watch `completed` 和提醒 Outbox `sent` 为终点。首次查询和到期扫描从同一次 core 启动起并行观测。观测轮询间隔为 20 ms。三项均包含对应进程启动及调度，备份、恢复、停机等待与随后双端重投另计。

## 既有五轮实跑

以下为增加 `interrupted` Watch 和目标机入口前的记录。五轮均通过。每轮从真实入口重新生成合成库，未填充到指定大小，也未复用同一字节快照。五轮备份恰好均为 716800 字节、175 页。每轮核对 13 个确认 ID，完成 1 个核对 Job、1 条到期 Watch 和 1 条提醒投递。模拟器提交数每轮均为 1，重投期间新增 0 次。

| 轮次 | 备份字节数 | 首次可查（ms） | 核对终态（ms） | 到期扫描终态（ms） |
| --- | ---: | ---: | ---: | ---: |
| 1 | 716800 | 3515 | 750 | 3606 |
| 2 | 716800 | 4307 | 935 | 4331 |
| 3 | 716800 | 3244 | 1940 | 3310 |
| 4 | 716800 | 2712 | 1677 | 2755 |
| 5 | 716800 | 5484 | 2952 | 5584 |
| 中位数 | 716800 | 3515 | 1677 | 3606 |

运行时为 macOS，Node.js `24.13.1`。主机有 10 个逻辑 CPU，五轮启动前的 1 分钟系统负载为 54.02。计时受主机调度与进程启动影响，未分离各部分耗时。这组数据只描述该主机上这五次运行。开发期间曾有一轮在启用发送后的第二次 core 启动超过夹具的 7 秒等待上限。最终版本用 15 秒启动观测上限，并在子进程提前退出时报告退出状态。上表来自最终版本的一次连续五轮运行。

## 重放

在本工作树根目录用预备好的 Node.js `24.13.1`、pnpm `10.29.2` 和项目依赖运行。macOS 的 `sandbox-exec` 限制出站到回环，角色只收到夹具生成的配置。

```sh
set -e
for round in 1 2 3 4 5; do
    printf 'Takeover round %s\n' "$round"
    sandbox-exec -p '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))' \
        env TMPDIR="$PWD/tests/scenarios" TSX_DISABLE_CACHE=1 MISE_OFFLINE=1 MISE_AUTO_INSTALL=0 \
        mise exec -- node --import tsx --test tests/recovery/takeover*.test.ts
done
```

## 相邻校验与限制

备份和部署的 11 条现有测试全部通过。回环沙盒内的 `mise exec -- pnpm check` 已通过类型检查、数据库、bootstrap 和 CLI 测试。恢复组有两条既有测试失败，后续场景组未运行。macOS 沙盒禁止角色环境用例调用 `ps`，单独复跑仍返回 `EPERM`。另一条 Telegram 提醒用例在整组运行时超时，单独复跑通过。

两端用本机 HTTP 和 Telegram 回放独立进件。没有测真实客户端、异机网络、目标 systemd、真实交易所及 Telegram 授权、断电或磁盘丢失。该场景覆盖完整快照和同一模拟器账本可用的接管。需要缺失日志重建或外部结果一直未知时，须另行演练。
