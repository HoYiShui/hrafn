# 工作区 Dock

验证会话顶部工作区入口、标签页与产物侧轨。浏览器和产物是当前两侧已定位的同名入口。右缘用例检查各应用实际动作与放置。

## Sub-features

| 用例 | 本轮入口与观察目标 | 证据状态 |
| --- | --- | --- |
| `dock` | 两侧 AX **浏览器**。固定 Dock 开合与当前标签页，确认动作与提示文案后记录方向、位移和退出。 | 3188 五轮出现浏览器 ⇧⌘J，Preview 仅浏览器。各自末帧还原。0.4.3155 的 `dock` 曾命中 Alma 顶部路径，路径提示已见。[历史路径帧](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/dock-0-alma/0073.png) |
| `artifacts` | 两侧 AX **产物**。先核对标签页或侧轨的动作与状态。检查单行、带快捷键、方向和退出。 | `UNVERIFIED`。当前为已定位的取证入口。 |
| `edge` | Alma AX **Outputs & Sources**，Hrafn AX **关闭工作区**。按各自动作记录方向、避让和裁剪。 | 0.4.3155 的 Alma 提示右缘靠近窗口内边距。3188 窗口边缘已拍，实际屏幕边缘与强制翻转待验。[历史边缘帧](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/edge-0-alma/0072.png) |

## How to get to it (user POV)

打开普通会话，显示右侧工作区入口。辨认 Alma 的顶部路径、产物侧轨和页签，以及 Hrafn 的工作区标签页和工具条。Hrafn 工具条还可能显示 **更多标签页**、**产物与来源**、固定、铺满或关闭。记录当前宽度、溢出、选中状态和右侧控件实际动作。右缘样本记录窗口与物理屏幕边缘的距离。

## Driving it with verify

按[地图首页](README.md)准备窗口，固定 Dock 状态、溢出及边缘位置。AX 选择器解析当次实际矩形。采集区应容纳触发控件、完整提示和可用的窗口边缘证据。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/workspace-dock" --alma "$AP" "$AW" --preview "$HP" "$HW" \
  --cases dock,artifacts,edge
```

3188 的三项均已收录双侧轨迹和输入见证。仍需逐帧检查提示相对触发控件的位置、方向、翻转、裁剪、层级及退出。两侧语义和文案可比时才做像素配对。`edge` 的两个控件按单侧操作报告。见 [3188 入口调查](../../../../.local/tooltip-parity/evidence/entries01/)。

## Gotchas

- 物理屏幕边缘避让、窄窗裁剪、嵌套容器、不同方向、折叠、固定、溢出、未读数和菜单互斥仍需专门状态与实拍。右缘单帧可证明当次可见位置。见 [Alma 工具条](../../../../.local/tooltip-parity/source/desktop-native/internal/app/tb_strip.go)、[Alma 产物侧轨](../../../../.local/tooltip-parity/source/desktop-native/internal/app/artifacts_rail.go)、[Alma Dock](../../../../.local/tooltip-parity/source/desktop-native/internal/app/artifacts_dock.go)及 [Hrafn Dock](../../../../desktop/src/desktop/dock.rs)。
