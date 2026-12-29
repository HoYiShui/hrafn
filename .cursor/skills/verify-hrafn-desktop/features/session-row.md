# 会话行

进入会话列表后，先验证行操作按钮可见，再验证悬停提示。行级提示、状态标记和操作按钮可能落在同一小块区域。

## Sub-features

- `row` 验证真实会话行上的具体操作。匹配会话类型、选中状态、置顶和归档状态、运行状态、可见行、动作及文案后，才做像素配对。
- 行本身的标题或状态提示、置顶快捷行、归档行、右键菜单和焦点显隐各自保留，当前为 `UNVERIFIED`。

## How to get to it (user POV)

在两边打开侧边栏并找到同类型的已有会话。记录目标行是否为当前会话。先将指针移到行内让操作按钮显现，再悬停具体按钮。Hrafn 的省略号提示是 **更多操作**。Alma 的归档按钮有自己的提示，动作与 Hrafn 的菜单不同。Hrafn 整行打开控件还有会话名称与状态提示，置顶快捷行的取消置顶也有独立入口。

## Driving it with verify

按[地图首页](README.md)准备窗口。核对两侧目标行的标题和操作名称，记录控制显现前后的画面。`row` 的计划直接进入坐标，不能编排先悬停行再悬停按钮。只有当前布局下确认按钮热区可达时才运行坐标调查。

```sh
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/session-row" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" --cases row
```

保留操作显现、悬停提示和退出证据。人工确认进入点命中了具体按钮，并检查光标经过相邻行时旧提示是否退出。[Alma 调查帧](../../../../../tooltip-parity/evidence/journeys/row-0-alma/0044.png)可见会话列表，未证实进入点是操作按钮。[Preview 轨迹](../../../../../tooltip-parity/evidence/journeys/row-0-preview/)的 ROI 从进入到离开均未出现像素变化。活动 Alma 复采有画面变化，仍未确认命中具体行操作。`row` 的锚点和可比提示为 `UNVERIFIED`，正式 Preview 输入仍 `BLOCKED`。见 [活动 Alma 会话行调查](../../../../../tooltip-parity/evidence/active-alma2/row-0-alma/)。

## Gotchas

- `row` 的 `label` 为空。标题截断、行高亮和时间文字变化不能证明按键悬停。不同动作或文案按各自入口记录。见 [Alma 会话行](../../../../../tooltip-parity/source/desktop-native/internal/app/sidebar.go)、[Alma 行归档按钮](../../../../../tooltip-parity/source/desktop-native/internal/app/ux38_archive.go)和 [Hrafn 行操作](../../../../desktop/src/desktop/navigation/view/rows.rs)。
- Hrafn 的 **更多操作** 会开菜单。后台不点击。行滚动、未选中行显隐、置顶行、键盘焦点和菜单互斥需人工复核。
