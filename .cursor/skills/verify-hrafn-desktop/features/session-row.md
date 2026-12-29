# 会话行

验证具体行操作、行级提示和状态标记。先确认行操作显现，再悬停该按钮。

## Sub-features

- `row` 记录真实行操作。固定会话类型、选中、置顶、归档、运行状态及可见行。3188 当前计划的 Alma 侧是待目视确认的坐标，Preview 侧使用本轮行操作的 AX 名称。Alma 行归档和 Hrafn **更多操作** 分别描述实际动作。
- 行标题、状态、置顶快捷行、归档行、右键菜单、滚动和焦点显隐仍为 `UNVERIFIED`。

## How to get to it (user POV)

打开侧栏并找到同类型的已有会话，记录双侧目标是否为当前会话。先移到行内让操作按钮显现，再悬停具体按钮。Hrafn 还有整行的名称与状态提示，以及置顶快捷行的取消置顶入口。

## Driving it with verify

按[地图首页](README.md)准备窗口。Preview 的选择器是当前被测行的「会话标题 + 的操作」，换行时复核实际 AX 名称与操作。Alma 需核对落点。本用例直接从中性区进入目标，若按钮要先由行悬停显现，分相位见证该过程再运行或编排相应轨迹。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/session-row" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases row
```

保存行操作显现、进入、悬停、相邻行切换和退出证据。3188 已收录双侧输入见证，提示归属与状态等效仍待逐帧复核。0.4.3155 的 Alma 调查见会话列表和画面变化，未确认命中行操作。旧 Preview ROI 未变。见 [3188 Alma 轨迹](../../../../.local/tooltip-parity/evidence/entries01/row-0-alma/trace.json)、[3188 Preview 轨迹](../../../../.local/tooltip-parity/evidence/entries01/row-0-preview/trace.json)、[历史 Alma 行调查](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/row-0-alma/)及[历史 Preview 轨迹](../../../../../hrafn/.local/tooltip-parity/evidence/journeys/row-0-preview/)。

`online-row` 使用[真实临时 Core](../SKILL.md#isolated-core)的隔离复盘行。选中和未选中时都能观察到更多操作。点击后菜单出现五项，Esc 后消失。这条会话因行情禁用带有错误标记。另录的无错误标志行来自 [Desktop 内建的离线会话](../../../../desktop/src/desktop.rs)，正常在线行仍未验。混排四行提示和置顶快捷行仅验证了 Preview 一侧。见[实测记录](../results.md#真实隔离-core)。

## Gotchas

- 标题截断、行高亮和时间文字变化分别记录。按实际动作和文案判断是否可比。滚动、选中与未选中状态、置顶行、键盘焦点和菜单互斥分别复核。见 [Alma 会话行](../../../../.local/tooltip-parity/source/desktop-native/internal/app/sidebar.go)、[Alma 行归档](../../../../.local/tooltip-parity/source/desktop-native/internal/app/ux38_archive.go)及 [Hrafn 行操作](../../../../desktop/src/desktop/navigation/view/rows.rs)。
