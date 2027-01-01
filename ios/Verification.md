# iOS 原生验证

## 构建与隔离

从仓库根执行。使用现有 Xcode 与已启动的 iPhone 模拟器。`UDID` 取自 `xcrun simctl list devices booted`。不要在命令行传凭据。Debug 模拟器使用隔离 Core 配置，只通过应用数据目录的 `Library/Application Support/preview.pipe` 传入一次 `port`、`session_ref`、`token`。宿主先在目录下建立权限为 0600 的 FIFO，启动写端等待，再用 `xcrun simctl launch` 打开应用。配置仅在进程内存中使用。设备配对尚未接入。

```sh
export DEVELOPER_DIR="$HOME/Workspace/Applications/Xcode.app/Contents/Developer"
export work="$PWD/.local/ios" TMPDIR="$PWD/.local/ios/tmp"
mkdir -p "$work/evidence" "$TMPDIR"
CARGO_BUILD_JOBS=1 sh client/build-ios.sh aarch64-apple-ios-sim
xcodebuild -project ios/Hrafn.xcodeproj -scheme Hrafn -configuration Debug \
  -destination "platform=iOS Simulator,id=$UDID" -jobs 1 -parallel-testing-enabled NO \
  -derivedDataPath "$work/DerivedData" build-for-testing
xcrun simctl install "$UDID" "$work/DerivedData/Build/Products/Debug-iphonesimulator/Hrafn.app"
```

普通构建进入 Personal。测试从已接入的前台应用开始。在上述构建命令中将 `build-for-testing` 换成 `test-without-building -only-testing:HrafnUITests/NavigationTests/testSession`。每条路径从新启动的 Personal 开始，分别选择 `testFreeChart`、`testSession`、`testDraft` 和 `testWatch`。前两类数据来自隔离行情与会话服务，Watch 使用含触发历史的隔离会话。`SIMCTL_CHILD_HRAFN_TEST_WIDTH` 仅在模拟器 Debug 生效。375×812 与 430×932 是同一台设备上的逻辑画框，纵向预留 50 和 32 点。大画框按比例适配屏幕，系统键盘沿用设备尺寸。HTML 04 同路径的对图高度分别为 243、283 点，含图头和时间轴，拖动上下限为 21% 和 62%。

## 跨端与故障窗口

专用联调入口在模拟器 Debug 构建时追加 `SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG HRAFN_JOINT`。只在验证 COMMIT 与 `saved` 之间的进程退出时，给 Rust 构建追加 `--features commit-probe` 并重新链接。`SIMCTL_CHILD_HRAFN_EXIT_AFTER_COMMIT` 选定合成操作 UUID。`SIMCTL_CHILD_HRAFN_OFFLINE=1` 用于禁用启动期间的网络读取。结束后用普通配置重建并重新链接。

- 原联合库从 ETH 1h 远端 v7、3470.5 起步。`BridgeTests/testDrag` 拖动一次，联调入口抽取 30 个预览点，末价 3450.5。保存前后 generation 2→3，撤销 0→1，待提交 0→1，游标 7。进程自发 SIGABRT，离线冷启前后查询一致。这个窗口只证明进程崩溃恢复。截断回执后按原操作核对，v8 游标 8、撤销 1、待提交 0。原提醒仍按 3470.5 触发。
- 原联合 v8 撤权首测有缺陷。线与提醒已消失，宿主仍显示已授权。独立 v7 修复后复测覆盖失权提示、清引用留文字和重授权不自动附回。独立 v7 记录与联合 v8 记录分别保存。
- 并发库另用新会话和新标注。同读 v7 后，手机离线保存 3450.5，另一端独立操作先写 3460。手机重连时快照产生冲突，无新增 POST。宿主独立查原操作为 404。远端操作、增量、手机 SQLite 整项相同，两边只差价格，原截止、锚点、提交引用均未变。冷启前后 `workspace_state` 的 `remote`、`local`、`history`、`cursor` 和 `workspace_pending.edit` 的查询相同。游标 8、撤销 1、待处理 1，保留基版 7 的冲突。
- 同一原生进程运行 `testPrepareDraft`、`testStartHistory`。服务器取得消息 GET 的 200 后扣留响应，轮换访问身份，运行 `testInvalidateAccess` 独立请求增量。401 生效时旧读取仍在途。服务端此时才放行 934 字节响应。`testLateResponse` 观察到旧响应隔离，宿主和磁盘均无引用，2 个标注清零、文字保持、待发 0。新授权启动后用 `testConnect` 和 `testReauthorize` 核实快照恢复冲突和原提醒，未自动附回。代理确认手机 POST 总数 0。上述验证使用联调视图，走实际 URLSession、Dialogue、Workspace 和共享 Runtime。

## 原生与离屏对照

使用[共享 Test Shell](../client/examples/README.md)，每次更换输出目录。`drag.json` 与原生手势记录逐项比较 `y`、价格字符串和 `edited`，30 个预览都相同，松手 1 笔。`duplicate.json` 第 14 和 17 步同一客户端在不同请求身份下归并同一页，第二次为回放。两步游标均为 8、撤销 1、待提交 0，POST 意图总数 1。`revoke-inflight.json` 第 9、10、13 步的附件数为 2、0、0，回复目标有、无、无，文字保留。离屏工具只记录 HTTP 意图，草稿是内存状态。

原生按 360×400 点、3 倍像素、背景 `#fafafa` 渲染。根据旧截图中图表实际边缘裁出 1080×1200 像素区域，撤权前左上角 (63,773)，撤权后 (63,775)。与同一行情页、布局和倍率生成的 RGB 图逐像素比较。原图横线位于 y=592–595，握点在 y=588 的 x=886–903，撤权后均消失。前后非相同像素分别为 3540 和 2451，平均绝对通道差分别为 0.0061 和 0.0055。重跑应重新测量边缘，避免沿用另一布局的裁切坐标。

## 独立回滚和重复增量

两条路径使用不同的隔离库。第二次写入失败后，原生端读到 generation 1、游标和标注版本均为 7、原价 3470.5、撤销 0、待提交 0。重开读数相同。另一次同客户端在游标 8 重新请求增量时，代理回放 `after=7` 的原响应。两次读取均为 generation 7、游标和版本 8、价格 3450.5、撤销 1、待提交 0。核对 `rollback-{after,reopened}.log`、`duplicate-{first,second,http}.log`。

联合样本按同一 `watch_ref` 比对 `pre-reconnect.log` 和 `cross-history.log`。向下穿越阈值保持 3470.5，标注改到 3450.5。Watch 由 active 修订 2 进入 completed 修订 4。`watches_scope_immutable` 保护原始意图，生命周期修订号会随状态变化。普通会话的空 Watch 查询仅验证读取，不能证明提醒触发。

## 04 普通入口

本轮本机证据位于 `.local/ios/evidence`，原图在 `inspect04` 的同名测试目录。保留控制台日志、原始截图和 `.xcresult`，验证时按用例分别核对退出码。

- 同一台 iPhone 17 模拟器的两档画框与 HTML 04 对照，默认图块为 243 和 283 点，键盘弹出均为 145 点。系统状态栏、字体、键盘和安全区仍取自模拟器。两档独立空稿输入一次，冷启后保留锁定引用。`geometry-a.log` 记录此前 16 张图的线心误差。末版以 `prices-k.log` 为准。双击复位和全图返回共四张图，蓝签中心最大偏差 0.177 点，黑签位于右轴内，距绘图区至少 6 点，签间至少 2 点。`icons-k.log` 索引同步、画笔、当时与最新两态。
- `testFreeChart` 拖出选区，`testClosePrices` 点选水平线。新讨论保留所选时段。用原截止和完整落在范围内的 15 分钟蜡烛重算 `range-k.log`，375 档 11:15–13:30 共 9 根，高低收 49356、49085、49139。430 档 10:00–12:30 共 10 根，高低收 49400、49134、49217。`testTenCandleReplay` 另取十根，切 1 小时后发送，按原 15 分钟引用打开，回退四步再推进四步，返回核对原视口和未发送文字。
- 未绑定标注在本地保存并冷启。首次目标读取返回 503，重试并再次绑定，`binding-04.log` 中同一标注只有一次 put，删除另记墓碑。原稿为只读，调整副本使用新标识。`ordinary-checked.json` 核对复制、调整、提交关联三版，按冻结顺序将首个标注关联到已受理事件。`testInterruptedSubmission` 后重启运行 `testResumeSubmission`，按原请求查回事件，保留下一版编辑。提交前价格已变化的对照保持未关联，见 `change-checked.json`。
- `testReconnectDuringSlowReply` 用隔离服务的脚本回复，首段到达后断线四秒。`interrupt-k.log` 的结果路径按 `request_id` 匹配历史，再以 `event_ref` 查输入，以 `message_ref` 查出站正文。`sqlite-interrupt-k.log` 记录先前对照和本次中断各一条。冷启运行 `testReconnectHistory`，导出输入顺序与库逐条比对。停止和插话分别重开检查旧回复与后继消息。
- 实模两类纯文字有传输、历史和落库对照。调整副本追问的三次上游请求均包含会话、附件和提示，模型工具参数错误，最终正文未回答价格调整问题。该项质量未通过，缺少该轮完整流记录。没有用固定回答补足。

## 模拟器计时与设备边界

独立 Debug 测量构建在 `draw(_:)` 内计时，并按手势起止统计主线程 `CADisplayLink` 回调间隔。每档三次拖线、两次平移和一次双指缩放。测量期间仓库检查在运行。`inspect04/frame-native-k.log` 和 `testFrames-*-measure-samples.json` 保留汇总与样本，测量代码已撤下。

| 逻辑宽度 | 绘制次数 | 绘制 P95 | 回调间隔 P95 | 最大回调间隔 | 间隔超过 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 375 | 460 | 0.850 ms | 17.201 ms | 33.922 ms | 12 / 571 |
| 430 | 495 | 0.972 ms | 36.753 ms | 64.697 ms | 142 / 472 |

430 档存在明显长间隔。上述数据不能推断 GPU 呈现时间、真机帧率或时延成因。该模拟器不支持 Instruments Animation Hitches。设备目标仅验证未签名 arm64 Release 构建。未发现配对设备，非模拟器入口仍返回 `noPairing`。配对、异机连接、真实触控、中文组字、后台耗电和设备帧耗均未实测。

## 构建核对和共享测试

`ordinary-relinked-1921.log` 对应撤下计时后的普通构建。`ordinary-verified-1921.log` 保存产物摘要，安装目录的可执行文件和 Debug 动态库均与构建目录逐字节相同。`testReconnectHistory-375-relinked` 在该安装包上运行。`inspect04/reconnect-reopened.log` 核对两条输入的顺序、各自唯一的终答和零订单。设备构建见 `device-k-deps.log` 和 `device-k-release.log`。

共享层在 `client` 目录执行以下命令，`shared-1921.log` 记录 25、1、3、14 共 43 项通过，涵盖进度乱序、来源失效、历史指标预热截止、离线保存和恢复。`workspace_c1_injected_pending_failure_replays_one_save_and_no_submit` 直接断言持久化尝试一次、HTTP 为零。原生路径另核预览点、松手、事务状态和最终操作次数。

```sh
CARGO_TARGET_DIR="$PWD/target" cargo +1.100.0 test --locked -j 1 --lib --test workspace --test ordinary_workspace --test candle_window
```

## 仓库检查

最早的 `pnpm-first.log` 报私有配置目录不安全。工作卷祖先目录允许组写，私有配置保护会拒绝该路径下的测试凭据。使用系统私有临时目录，保持保护与卷权限不变。构建、Node 编译缓存和证据存放在工作卷。

另一次 `pnpm-final-1903.log` 在 recovery 通过 386/393。部署用例重开别名和反馈用例启动 Core 都未在 7 秒内观察到 `core_ready`。SIGKILL 父测试超过 45 秒，第 4 轮提交前子项随父取消，余下三项因父测试已结束而失败。Node 合计 5 失败、2 取消。原限时、默认并发下只选这三个用例及全部子项，`recovery-focused-1914.log` 通过 13/13。范围缩小会改变负载，ingress 子进程环境为空，Core 也显式构造环境。这组对照无法单独证明缓存是原因。

```sh
set -o pipefail
export TMPDIR="$(realpath "$(getconf DARWIN_USER_TEMP_DIR)")"
export XDG_CACHE_HOME="$PWD/.local/cache" NODE_COMPILE_CACHE="$PWD/.local/cache/node-compile"
unset TSX_DISABLE_CACHE NODE_DISABLE_COMPILE_CACHE
test "$(stat -f %OLp "$TMPDIR")" = 700 && mise exec -- pnpm check
```
