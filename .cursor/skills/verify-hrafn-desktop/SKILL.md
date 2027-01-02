---
name: verify-hrafn-desktop
description: Drive real macOS Alma and signed Hrafn Desktop Preview windows for Tooltip hover, gesture, AX anchor and physical RGBA regression checks. Use for Phase 0 verification and reproduction.
---

# Hrafn Desktop Tooltip 实机复验

从仓库根目录运行。先看[入口地图](features/README.md)、[当前参考](reference.md)及[调用清单](locations.tsv)。2026-12-29 18:34:20 北京时间起按[逐行为冻结与交接规则](baselines.md)执行。每项先核实并记录 Alma 参考、Preview 实测基线、判据及原错检出证据，再实现该项。无需等待其他项冻结。保留全部入口与调用点、九维全状态、每批双窗实操及最终独立复验。首批编译即复测，局部结果不能给整体放行。稳定画面任何非零差异不得自行判通过。见[当前实机迁移记录](progress.md)。

## 三类验收与交接

2026-12-29 19:21 北京时间确认。通用界面对照本机 Alma，专业图表对照 TradingView，交易协作保留 Hrafn 定位及业务语义。Rust + GPUI/Ely 保持不变。Pstack 与仓库规范决定具体实现、取证工具、轮数、角色和顺序。下列命令是可重放的实验配置。换工具仍须保留行为和证明力。

- Visual Parity 验动画前后与各稳定状态的原始画面及控件相对位置。零像素差异，例外带证据交用户裁决。
- Interaction Parity 验功能、触发条件、操作反馈和状态变化，保留命中及消失证据。禁用、错误状态和合法操作均要验证。
- Motion Parity 验实际时机、时长、缓动、轨迹、连续切换、中断恢复、流畅度和减少动态效果。中间帧用于测量变化，不要求逐像素相等。缺中间帧、无法区分掉帧与采样稀疏时单列，不能凭起终点放行。

九维保留所有入口、可达状态与边界，真实双窗与独立复核不减。2026-12-29 23:19:58 北京时间起，Phase 0 试点以 FAIL 交接，Tooltip 作为各模块回归样本。Design System 统一处理排版、字形、主题、配色、阴影、按钮和动效。入口问题由所属模块修复，按 Sidebar、Title Strip & Layout、Chat View、Composer、Workspace Dock 十标签与联动、Chart 的顺序推进并联合复验。局部差异和独立复核与后续工作并行。Personal 摘要只由 Product 发送。

[原始位置](locations.tsv)保留试点时的 75 项。使用[迁移表](migration.tsv)核对本次代码，`old_line` 为 `—` 表示新增。`zero-default` 表示原延时覆盖已归入同一调用，`menu-item`、`submenu` 和 `inline-label` 记录转移到菜单和行内的说明。逐条核对这些目标的操作与提示，不计入静态 Tooltip 调用数。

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

## 旧综合判定暂停用于动效放行

[独立反例](../../../.local/tooltip-parity/evidence/anchor05/independent/tool-audit-complete.json)中 `same-images-different-interior-motion-timing` 改变中段时间后仍获旧 `compare.py` 的 PASS。反方向上，采样时钟相同但中间像素序列不同会触发旧综合 FAIL。旧结果仅供回归调查，不能用来判定 Motion Parity 或整体通过。保留原工具与原基准不变。原始稳定帧、真实输入和位置证据各自独立核查，`stable_visual` 也不能证明热区之外从未出现提示。新动效观察器仅收集数据。待可独立复验中段时钟、轨迹与呈现节拍后再评估自动放行能力。

## Motion evidence

```sh
python3 "$V/motion.py" "$RUN/toolbar-paired" "$RUN/motion.json" \
  --release "$PWD/.local/tooltip-parity/Hrafn Preview.app/Contents/MacOS/Hrafn"
```

`timing` 按事件原始时间给出连通实色区首次变化、稳定、退出区间和最大采样间隔。`rectangle` 另算实色区外接矩形的全部 RGBA，包含正文、键帽及圆角附近的背景。逐帧记录与同侧悬停或初始端点的不同像素数，末尾不足三次连续相同则对应时间记为 `null`。两个字段都不证明整个外框、阴影或按钮已经恢复。实测[第九版上内点](../../../.local/tooltip-parity/evidence/anchor09/rectangle-motion.json)的实色已经相同而矩形仍差 2,632 px。`separated_capture_intervals` 和 `separated_rectangle_intervals` 各自表示两端区间分离的字段，空数组也可能有缺测。逐样本记录原位变化外接矩形、相邻采集是否相同及最终连通实色范围上的颜色响应。颜色响应是前后差向量上的投影，不等于物理透明度。其他画面变化也会改变外接矩形。时间区间分离提示复查，重叠不证明相等。截屏间隔不是呈现间隔，重复截图也不等于掉帧。需要另查连续移入、退出中重入、焦点中断、实际呈现节拍和减少动态效果。该工具只给 `BLOCKED` 或 `UNVERIFIED`。不要用动画中间帧不同否决稳定画面。

## Escape recovery

使用本轮 `doctor`、`native/search-0-{alma,preview}` 和 `click`，对照[固定区域](baselines.md#第七版返回复核--按钮和禁用浏览器)及原始全窗。先用 Computer Use 核实热区、前窗及中性点。两端均在普通会话，搜索已关闭。新采集目录不得存在。

```sh
{ sed '$d' "$V/capture.swift"; cat "$V/recovery.swift"; } | xcrun swiftc - -o "$RUN/recovery-button"
"$RUN/recovery-button" "$RUN/doctor" "$RUN/click"
python3 -B "$V/recovery.py" "$RUN" "$RUN/recovery-review"
```

新驱动按角色及标签要求唯一 AXButton，避免悬停出现的同名 AXHelpTag 混入。保留运行文件、窗口、控件位置、焦点角色及 PNG 摘要。仅对 `$D/evidence/return07` 和 `$D/evidence/anchor08` 的[历史点击驱动](../../../.local/tooltip-parity/evidence/anchor05/replay-click.swift)录制，加 `--legacy` 复算旧图片。旧驱动仅记录带标记的输入，缺逐图摘要，不能据此推断没有干扰。每端依序悬停、按下释放、原地 Esc、移出重入、移出并留存五张全窗 PNG。检查真实弹层打开和关闭，核对焦点和正文，区分 Alma 命令面板与 Hrafn 会话搜索。`recovery.py` 复核各次事件前缀、时钟顺序、锚点、窗口及图片，分别输出按钮、提示、扩展区、正文和整窗差。它可以暴露局部失败，不能证明没有外部输入、像素变化一定源于提示、显示时机同步或跨端一致。零差仍为 `UNVERIFIED`。按住移动须另核按压起点实际命中的控件、释放位置及前次按压历史。

## Evidence

每条轨迹含计划、`trace.json` 和原始物理像素 PNG。记录程序退出零只代表写出了采集。普通悬停须核对 `foreground-move`、`active`、每步 `received`、`exposed`、`exposed_after`、`buttons=0`、`button_or_scroll_events=0`、光标实际位置和窗口稳定。最后一个计数来自目标进程的鼠标按下、拖动、释放和滚轮监听。每阶段末尾检查累计值。记录缺失或非零时拒绝该轮。旧录制仅用于复核当时的观察。查看 `before`、`enter`、可选 `switch`、`leave` 末帧和中间帧。`entries.py` 输出控件内外变化、残留、原图及整图差分。它不能证明控件外的变化一定来自提示。`witness.py` 仅给出同底色差异和相对 AX 中心及下沿的失败证据。检查 `report.json` 的各行和 `fill-diff.png`，实色区域不涵盖边框和阴影。复核 `full-diff.png` 和原图，不丢弃原始噪声。`mutate.py` 在内存中测试已知错误和同源对照，返回 0 表示这些特定反例均被拒且对照符合预期。

可比状态下有任何非零像素差、位置或交互错误均为 FAIL。失去身份、命中或必要可比条件为 BLOCKED。缺样本、证据不足为 UNVERIFIED。只有所有约定断言都成立才能 PASS。比较脚本的非零退出码 1、2、3 分别提示失败、阻塞、未验，混合结果逐行读取。不要在首个非零退出码后丢弃其他结果。`后台任务` 和 `最近访问` 保留单侧记录。证据只留本地，不提交窗口截图或会话数据。

## Cleanup

只停止本轮自己启动的 launcher，前台终端用 Ctrl-C。接入既有实例时交还驱动权。核实 `launch.json` 指定的子进程已经退出、临时状态已经清除、原图和报告仍存在。保留签名应用、所有失败和原图。

```sh
test -s "$RUN/probe/search-0-alma/trace.json" && test -s "$RUN/probe/search-0-preview/0000.png"
test -s "$RUN/controls.json" && test -s "$RUN/rejection/report.json"
```
