# 工作区 Dock

验证会话顶部和右侧的工作区提示。现有 `dock` 命中 Alma 顶部路径入口，`edge` 命中 Alma 右上 **Outputs & Sources**。工作区标签页与侧轨需要确认各自热区。

## Sub-features

| 用例 | 可比条件与可观察结果 | 当前结果 |
| --- | --- | --- |
| `dock` | 先识别路径、标签页和侧轨各自的动作。仅在动作和文案可比时配对。核对提示方向、锚点偏移和退出。 | 活动 Alma 已见顶部路径提示。旧 Alma 调查帧未变，Preview 离开阶段有顶部像素变化。双端同类入口与退出仍为 `UNVERIFIED`。[活动 Alma 路径帧](../../../../../tooltip-parity/evidence/active-alma2/dock-0-alma/0073.png) |
| `edge` | 逐侧确认最右控件动作。固定窗口与屏幕边缘距离，检查提示出现时是否翻转、避让或裁剪。 | 活动 Alma 已见 **Outputs & Sources**，提示右缘靠近窗口内边距。现有两侧坐标的动作不同，等效与翻转仍为 `UNVERIFIED`。[活动 Alma 边缘帧](../../../../../tooltip-parity/evidence/active-alma2/edge-0-alma/0072.png) |

## How to get to it (user POV)

打开普通会话，找到右侧工作区入口。逐侧辨认 Alma 的顶部路径、产物侧轨与页签，以及 Hrafn 的工作区标签页和工具条。Hrafn 工具条可能显示 **更多标签页**、**产物与来源**、固定、铺满或关闭。先确认指针下的具体动作，再记录是否可配对。再观察最右控件，按实际动作记录单侧证据。若页签藏在溢出菜单，记录当前宽度与显示条件。

## Driving it with verify

按[地图首页](README.md)准备窗口。固定 Dock 开合、页签选中、溢出及屏幕边缘位置。先用 AX 或实拍核对锚点和实际动作。采集时保留会话标题栏、触发控件和窗口边缘。

```sh
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/workspace-dock" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" --cases dock,edge
```

人工检查提示框距锚点的偏移、出现方向、翻转、裁剪、层级和离开状态。对照 [Alma Dock 调查帧](../../../../../tooltip-parity/evidence/journeys/dock-0-alma/0056.png)和 [Preview 边缘调查帧](../../../../../tooltip-parity/evidence/journeys/edge-0-preview/0055.png)。历史 Preview 边缘画面在离开阶段有顶部像素变化，未证明提示或避让。Alma 单侧画面只证明本轮窗口右缘落点。物理屏幕边缘、强制翻转和嵌套容器裁剪仍待验。正式 Preview 输入仍 `BLOCKED`。

## Gotchas

- `dock` 和 `edge` 的 `label` 均为空。右上坐标临近页签、菜单和会话级按钮。先证明归属，结论按可比的动作和文案限定。见 [Alma 产物栏](../../../../../tooltip-parity/source/desktop-native/internal/app/artifacts_rail.go)、[Alma Dock](../../../../../tooltip-parity/source/desktop-native/internal/app/artifacts_dock.go)和 [Hrafn Dock](../../../../desktop/src/desktop/dock.rs)。
- 背景采集不点击 **更多标签页**。折叠、固定、溢出、未读数、不同屏幕边缘、窄窗口裁剪和菜单互斥均待人工复核。
