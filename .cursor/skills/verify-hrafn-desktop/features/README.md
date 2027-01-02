# Hrafn Desktop Tooltip 验证地图

当前参考与验收规则尚未冻结，产品开发准入未完成。普通悬停配对仍为 `BLOCKED`，五轮失焦拖过收起开关已证实 `FAIL`。六类入口均无正式等效 `PASS`。参考行为、源码调用和结果以各自证据为准。见 [参考规格](../reference.md)、[逐位置映射](../locations.tsv)及[五轮拖动差分](../../../../../tooltip-parity/evidence/gesture-diff02/report.json)。

## Sub-features

当前 [用例文件](../cases.json) 实际列出 24 个 ID。下表覆盖全部 ID。

| 入口 | 用例 |
| --- | --- |
| [侧边栏顶栏](sidebar-toolbar.md) | `search`、`toggle`、`forward`、`new`、`inside`、`outside`、`inside-right`、`outside-right`、`inside-top`、`outside-top`、`inside-bottom`、`outside-bottom`、`adjacent`、`drag-toggle` |
| [侧边栏底栏](sidebar-footer.md) | `archive`、`more`、`activity`、`recent` |
| [会话行](session-row.md) | `row` |
| [个人头像](personal-avatar.md) | `avatar` |
| [编辑区](composer.md) | `attachment`、`send` |
| [工作区 Dock](workspace-dock.md) | `dock`、`edge` |

## How to get to it (user POV)

使用 `/Applications/Alma.app` 和 `.local/night28/Hrafn Preview.app` 的原生窗口。候选参考是 Alma `0.4.3155`，Go 构建修订为 `33f2be8e8e49b757c16cc49e7852f2dab109e00c`。先匹配显示器、色彩配置、系统版本、主题、语言、窗口位置条件、内容、背景、控件状态、窗口激活状态和 Reduce Motion。当前采集计划要求 `1658 × 962 pt` 与 `2×`。按功能页准备会话和控件，并核实起点及移出点均落在中性区。有多个窗口时按应用、PID、窗口号和实际内容选定目标。记录显示器、桌面空间、遮挡和窗口激活状态。比较活动窗口时分别在匹配的活动状态取证。应用切换、失焦和重新激活各留相位记录。目标窗口不在当前桌面或输入未获见证时，将受影响的普通悬停保留为 `BLOCKED`。

## Driving it with verify

从 Hrafn 仓库根目录设置 `V`。让 `RUN` 指向本轮证据目录。首次准备该目录时，用 `xcrun swiftc "$V/capture.swift" -o "$RUN/capture"` 生成驱动。若目录已有驱动，保留原件。`AP`、`AW` 是本轮 Alma PID 和窗口号，`HP`、`HW` 是本轮 Preview PID 和窗口号。使用本轮实测值。历史 [doctor 记录](../../../../../tooltip-parity/evidence/doctor/) 仅供核对身份。

```sh
V="$PWD/.local/day27-gui/.cursor/skills/verify-hrafn-desktop"
"$V/verify" doctor --driver "$RUN/capture" --out "$RUN/doctor" \
  --alma "$AP" "$AW" --preview "$HP" "$HW"
```

`doctor` 检查二进制身份、窗口归属、指定 Alma 版本、Preview 签名、窗口尺寸和缩放。每次传给 `--out` 的目录须尚未创建。复跑时换新目录，保留原始计划、`trace.json`、PNG 和存在时的 `blocked.json`。普通悬停发送 `mouseMoved`，记录 `before`、`enter`、可选 `switch` 和 `leave`。`drag-toggle` 另记录 `before`、`press`、`drag`、`return` 和 `release`，包含左键按下、拖动和释放。同时保留锚点身份、热区，以及目标确实收到本次输入的可见证据。返回 0 或存在轨迹只表示驱动完成记录。

正式配对按功能页核对入前、显示、离开和消失后的画面。检查文案和快捷键、像素、锚点相对位置、显示延迟、退出、动效和负例。以同条件的 Alma 证据为参考。单侧结果保留在对应入口，双端等效仍需配对证据。可比且有输入见证后，任何非零像素差异或已证实的行为差异记为 `FAIL`。全部断言有证据且等效才记为 `PASS`。输入、身份、锚点或可比条件受阻时记为 `BLOCKED`。未采集、未覆盖或尚无可比样本的项目记为 `UNVERIFIED`，附具体原因。

## Gotchas

- [`cases.json`](../cases.json) 中空 `label` 的坐标只是调查线索。每侧先用 AX 或带相位的实拍确认该锚点的真实控件和状态。锚点未证明或缺少实拍时不得判通过。`adjacent` 的第二锚点也适用。
- [源码清单](../../../../../tooltip-parity/evidence/inventory.tsv) 的状态均为 `UNVERIFIED`。[配对轨迹](../../../../../tooltip-parity/evidence/paired/) 与[单次调查轨迹](../../../../../tooltip-parity/evidence/journeys/) 需结合 [比较报告](../../../../../tooltip-parity/evidence/compare01/report.json) 阅读。报告有 25 条 `BLOCKED` 和 12 条 `UNVERIFIED`。窗口身份通过和诊断局部变化无法证明正式 Preview 输入送达。
- 后台只做悬停采集。会打开菜单的 **更多** 按钮留给获准的前台人工复核。后台任务和最近访问分别验收。
- 将静态裁图、延迟、位置和动效分别记录。按锚点对齐后的局部裁图会掩盖位置差异。采样区间重叠时保留时间不确定性。
- 拖动失败证据限于 `drag-toggle`。独立点击、滚轮、键盘焦点、快捷键、窗口切换、Popover 或 Modal 互斥，以及长文本、混排、换行、浅色主题、不同显示器或缩放、Reduce Motion 开启仍缺覆盖。
- 本轮仅核查本地既有证据。实机复跑须有窗口操作授权和输入送达证据。保留原始计划、轨迹和截图。截图可能包含会话内容、个人名称和本地路径，仅供本地复核。外发未获授权。
