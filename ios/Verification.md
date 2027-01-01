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
- 并发库另用新会话和新标注。先同读 v7，手机离线保存本地 3450.5，另一端独立操作应先写 3460。对照 `workspace_state` 的 `remote`、`local`、`history`、`cursor` 与 `workspace_pending.edit` 的原操作、基版、截止和来源。不能按同一修订号判定成功。

## 原生与离屏对照

使用[共享 Test Shell](../client/examples/README.md)，每次更换输出目录。`drag.json` 与原生手势记录逐项比较 `y`、价格字符串和 `edited`，30 个预览都相同，松手 1 笔。`duplicate.json` 第 14 和 17 步同一客户端在不同请求身份下归并同一页，第二次为回放。两步游标均为 8、撤销 1、待提交 0，POST 意图总数 1。`revoke-inflight.json` 第 9、10、13 步的附件数为 2、0、0，回复目标有、无、无，文字保留。离屏工具只记录 HTTP 意图，草稿是内存状态。

原生按 360×400 点、3 倍像素、背景 `#fafafa` 渲染。根据旧截图中图表实际边缘裁出 1080×1200 像素区域，撤权前左上角 (63,773)，撤权后 (63,775)。与同一行情页、布局和倍率生成的 RGB 图逐像素比较。原图横线位于 y=592–595，握点在 y=588 的 x=886–903，撤权后均消失。前后非相同像素分别为 3540 和 2451，平均绝对通道差分别为 0.0061 和 0.0055。重跑应重新测量边缘，避免沿用另一布局的裁切坐标。

## 仓库检查

工作卷祖先目录允许组写时，私有配置保护会拒绝该路径下的测试凭据。只将测试临时目录切到系统的私有目录，保持保护与卷权限不变。构建、缓存、证据存放在工作卷。

```sh
TMPDIR="$(realpath "$(getconf DARWIN_USER_TEMP_DIR)")" TSX_DISABLE_CACHE=1 NODE_DISABLE_COMPILE_CACHE=1 mise exec -- pnpm check
```
