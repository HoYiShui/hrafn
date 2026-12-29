---
name: verify-hrafn-desktop
description: Drive real macOS Alma and signed Hrafn Desktop Preview windows for Tooltip hover, gesture, AX anchor and physical RGBA regression checks. Use for Phase 0 verification and reproduction.
---

# Hrafn Desktop Tooltip 实机复验

从仓库根目录运行。先看[入口地图](features/README.md)、[当前参考](reference.md)及[调用清单](locations.tsv)。这套工具仍处于基准验证阶段。不能依据它给全组件放行。

## Launch

需要 macOS 图形会话、辅助功能、屏幕录制、Xcode 工具链、Go、mise、Python 3.11+、NumPy、Pillow。每轮只有一个窗口驱动者。前台采集会移动指针和激活窗口，在用户授权期间串行执行。先确认两个进程及真实窗口。不要启动日用 Hrafn、联网包装器或第二个相同 Preview。

```sh
V="$PWD/.cursor/skills/verify-hrafn-desktop"
D="$PWD/.local/tooltip-parity"
mkdir -p "$D/evidence"
RUN=$(mktemp -d "$D/evidence/run.XXXXXX")
export PYTHONDONTWRITEBYTECODE=1
python3 -c 'import numpy,PIL,hashlib; assert hasattr(hashlib,"file_digest")'
xcrun swiftc "$V/capture.swift" -o "$RUN/capture"
ps -axo pid,ppid,comm | grep -E 'MacOS/(Alma|Hrafn)$'
alma cu doctor
```

已有本工作树启动器时接入该实例。空环境先构建，`package` 拒绝覆盖不同版本。旧包须在其进程退出后随旧轮次单独保留。新包放在 `.local/tooltip-parity/Hrafn Preview.app`。不要混用有变化的构建与旧基准。

```sh
(cd desktop && mise exec -- cargo build --release --locked --bin hrafn-desktop --quiet)
"$V/verify" package
"$V/verify" launch --fit --driver "$RUN/capture" --out "$RUN/launch"
```

启动命令占用单独终端。记录 `RUN` 绝对路径。临时状态、深色、无 API 配置。看到 `Sidebar toggle found` 后在驱动终端沿用 `V D RUN`。用 `launch.json` 找子 PID，确认侧栏展开、搜索收起、无浮层。`--fit` 只移动本轮启动的子窗口。参考窗口用当前主窗口，不用 Settings。

## Doctor

从上面的进程列表取 AP 和 HP，依次在 Computer Use 回执的 `window` 行读 AW 和 HW。以下命令以已赋值的 shell 变量为输入。

```sh
alma cu get_app_state "$AP" | head -5
alma cu get_app_state "$HP" | head -5
"$V/verify" doctor --driver "$RUN/capture" --out "$RUN/doctor" --alma "$AP" "$AW" --preview "$HP" "$HW"
lsof -nP -a -p "$HP" -i
```

检查 `doctor/*.json`。本轮参考版本 0.4.3188，Go 修订见参考页，匹配运行 inode 和哈希。双侧同屏、同 ICC、同原点、1658 × 962 pt、2×、Reduce Motion 相同。核对深色、中文、快捷键、控件状态、上下文和底图。离线 Preview 预期无网络连接，`lsof` 空输出只证明检查时刻。版本、状态和窗口不符先查原因，`--survey` 只作调查。不得更改参考去迁就候选。

## Drive

最小跨入口复验含两端搜索、热区外点、浏览器和附件。保留无按键三相回执、实际控件局部变化和显隐全程。检查每侧的原图，尤其是键帽和不同文案。若初始帧有焦点环及新建聊天提示，保存这轮键盘焦点证据。用 Computer Use 点窗口内无动作的空白区域，确认提示消失，再用新目录复采普通悬停。只跑最小路径时不要把全量缺项记成通过。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/probe" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases search,outside,dock,attachment
"$V/mutate.py" "$RUN/probe" "$RUN/controls.json"
"$V/entries.py" "$RUN/probe" --cases search,outside,dock,attachment --out "$RUN/activity"
"$V/witness.py" "$RUN/probe" "$RUN/rejection" --repeat 1 --cases search
```

跨入口复验时，另录五轮搜索、收起、Dock 与纸夹。`panel_controls.py` 比较 Alma 同实例独立轮次的局部底图、稳态、位置和恢复，注入单级色差、闪烁和退出残留。检查每项 `mutations` 的拒绝原因。局部通过只适用于该矩形。相邻操作必须在切换时读取第二个 AX 锚点，缺 `next_selector` 或 `next_anchor` 的旧录制无法复用。边界四点为距中心恰好 13 pt 的调查样本，逐侧对照同轮中心图。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/cross" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases search,toggle,dock,attachment,adjacent --repeat 5
python3 "$V/panel_controls.py" "$RUN/cross" "$RUN/panels.json" --cases search toggle dock attachment
"$V/gestures.py" "$RUN/cross" "$RUN/cross-switch" --case adjacent
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/boundary" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases search,boundary-left,boundary-right,boundary-top,boundary-bottom
"$V/entries.py" "$RUN/boundary" --cases search,boundary-left,boundary-right,boundary-top,boundary-bottom --out "$RUN/boundary-change"
```

常规顶栏和其余入口分开记录。仅同一基准轮次中断时为 `capture` 加 `--resume` 指向旧原图目录。新目录通过符号链接引用合格的普通轨迹，保留原目录。独立复跑必须使用新录制。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/paired" --alma "$AP" "$AW" --preview "$HP" "$HW" --repeat 5
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/entries" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases new,archive,more,activity,recent,avatar,row,attachment,send,dock,edge,model,artifacts
"$V/entries.py" "$RUN/entries" --cases new,archive,more,activity,recent,avatar,row,attachment,send,dock,edge,model,artifacts --out "$RUN/change"
"$V/gestures.py" "$RUN/paired" "$RUN/switch" --case adjacent
"$V/repeat.py" "$RUN/paired" "$RUN/repeat.json"
"$V/compare.py" "$RUN/paired" "$RUN/paired" "$RUN/full" --release "$D/Hrafn Preview.app/Contents/MacOS/Hrafn"
"$V/witness.py" "$RUN/paired" "$RUN/fill" --release "$D/Hrafn Preview.app/Contents/MacOS/Hrafn"
"$V/inventory.py" "$D/source/desktop-native" desktop/src "$RUN/inventory.tsv"
```

拖动的起点、按键和窗口暴露要求见[顶栏](features/sidebar-toolbar.md)。拖动和普通悬停独立计证。`compare.py` 会列出未提供的拖动等缺项。`--release` 指已由 doctor 验签的包内可执行文件。

## Isolated Core

先退出本轮离线 Preview。选用已有、具备 `GET /v1/sessions?navigation=1` 的本地后端工作树。列出运行前的修订和改动。`isolated-core.mjs` 从指定目录加载 Core，创建临时数据库和配置，使用空账户及回环端口，核实个人主会话，创建一个隔离空会话，再检查双方消息数。无驱动参数时只验证 Core 并退出。第二条启动命令在单独终端持续运行。

```sh
BACKEND="$PWD/../hrafn-backend"
git -C "$BACKEND" status --short
TMPDIR="$D" mise exec -- node --import tsx "$V/isolated-core.mjs" "$BACKEND" "$RUN/core-probe"
TMPDIR="$D" mise exec -- node --import tsx "$V/isolated-core.mjs" "$BACKEND" "$RUN/online" "$RUN/capture"
```

用 `online/launch.json` 和 Computer Use 重新获取 `HP HW`。核实主会话和隔离复盘行，保留实际 AX 名称及错误状态。使用新的目录执行 doctor。退出时终止本次启动器，确认子进程退出、回环端口关闭和 `state-*` 目录清理。此路径不启动 Agent，不能凭空会话证明正在推理。

```sh
"$V/verify" doctor --driver "$RUN/capture" --out "$RUN/online-doctor" --alma "$AP" "$AW" --preview "$HP" "$HW"
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/online-hover" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases avatar,online-row,online-new,search,send
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" --out "$RUN/online-shift" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases online-adjacent --repeat 5
"$V/gestures.py" "$RUN/online-shift" "$RUN/online-switch" --case online-adjacent
```

## Diagnostics

先停止本人启动的空状态 Preview。用单独的 `--fixture` 启动器检查无法通过当前 Core 访问的合成会话。不要把参数用于日常采集。在驱动终端更新 `HP HW`，用 Computer Use 确认 `隔离复盘` 与 `隔离生成` 均出现。状态由进程内只读回环服务提供。生成行可带错误，选中后验证停止按钮即可，不点击停止。退出照常用 Ctrl-C，确认回环监听和临时状态消失。所有轨迹仅作调查。

```sh
"$V/verify" launch --fixture --fit --driver "$RUN/capture" --out "$RUN/diagnostic"
```

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --fixture --driver "$RUN/capture" --out "$RUN/survey" --preview "$HP" "$HW" --cases avatar,online-row
# 用 Computer Use 选中隔离生成并核实 AX 状态
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --fixture --driver "$RUN/capture" --out "$RUN/generating" --preview "$HP" "$HW" --cases stop
```

冷启动复跑还要对比连续同一窗口和交替前台。保持焦点连续录制五轮 `search,outside,toggle`，两侧分别使用 `--alma` 或 `--preview`。`repeat.py` 的 `--side preview` 只核三相端点一致性。热区外负例需同目录、同轮次、同状态的真实中心正例。见[本次实测](results.md)。

## Evidence

每条轨迹含计划、`trace.json` 和原始物理像素 PNG。记录程序退出零只代表写出了采集。普通悬停须核对 `foreground-move`、`active`、每步 `received`、`exposed`、`exposed_after`、`buttons=0`、`button_or_scroll_events=0`、光标实际位置和窗口稳定。最后一个计数来自目标进程的鼠标按下、拖动、释放和滚轮监听。每阶段末尾检查累计值。记录缺失或非零时拒绝该轮。旧录制仅用于复核当时的观察。查看 `before`、`enter`、可选 `switch`、`leave` 末帧和中间帧。`entries.py` 输出控件内外变化、残留、原图及整图差分。它不能证明控件外的变化一定来自提示。`witness.py` 仅给出同底色差异和相对 AX 中心及下沿的失败证据。检查 `report.json` 的各行和 `fill-diff.png`，实色区域不涵盖边框和阴影。复核 `full-diff.png` 和原图，不丢弃原始噪声。`mutate.py` 在内存中测试已知错误和同源对照，返回 0 表示这些特定反例均被拒且对照符合预期。

可比状态下有任何非零像素差、位置或交互错误均为 FAIL。失去身份、命中或必要可比条件为 BLOCKED。缺样本、证据不足为 UNVERIFIED。只有所有约定断言都成立才能 PASS。比较脚本的非零退出码 1、2、3 分别提示失败、阻塞、未验，混合结果逐行读取。不要在首个非零退出码后丢弃其他结果。`后台任务` 和 `最近访问` 保留单侧记录。证据只留本地，不提交窗口截图或会话数据。

## Cleanup

只停止本轮自己启动的 launcher，前台终端用 Ctrl-C。接入既有实例时交还驱动权。核实 `launch.json` 指定的子进程已经退出、临时状态已经清除、原图和报告仍存在。保留签名应用、所有失败和原图。

```sh
test -s "$RUN/probe/search-0-alma/trace.json" && test -s "$RUN/probe/search-0-preview/0000.png"
test -s "$RUN/controls.json" && test -s "$RUN/rejection/report.json"
```
