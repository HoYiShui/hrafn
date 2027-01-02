# 侧边栏底栏

验证底栏入口各自的提示、计数和显示条件。Alma 后台任务和 Hrafn 最近访问分别记录。

## Sub-features

| 用例 | 可比条件与可观察结果 | 当前结果 |
| --- | --- | --- |
| `archive` | 在普通会话列表核对归档入口的计数、文案、向上放置和退出。Alma 零条时不渲染归档入口，胶囊样式才挂载提示。Hrafn 普通列表为 **已归档** 加计数，归档视图为 **返回会话**。 | `UNVERIFIED`。Alma 调查帧未变。Preview 有局部变化，画面高亮在最近访问图标，未证明归档提示。 |
| `more` | 两侧处在同一侧栏模式，菜单关闭。先确认底栏 **更多** 的悬停预期，再复核菜单打开、关闭时的提示互斥。 | `UNVERIFIED`。现有 `journeys` 无 `more` 实拍。 |
| `activity` | Alma 单侧。用已有可见后台任务固定数量，检查后台入口存在、提示和数量。 | 单侧已见 **后台任务** 及动态计数。旧 `journeys` 帧未变，活动 Alma 后续复采已见提示。计数变化过程和退出判据仍待核实，双端无配对。[活动 Alma 帧](../../../../../tooltip-parity/evidence/active-alma2/activity-0-alma/0071.png) |
| `recent` | Hrafn 单侧。用已有会话访问历史固定列表状态，核对 **最近访问 ⌃Tab**。 | `UNVERIFIED`。单侧调查有画面变化，未证实提示出现和退出。正式 Preview 输入仍 `BLOCKED`。 |

## How to get to it (user POV)

展开侧边栏并回到普通会话列表。辨认底栏省略号、归档图标和当前应用独有的入口。Alma 有符合展示条件的任务时查看 **后台任务**。在 Hrafn 找到时钟图标 **最近访问**。若入口未出现，记录当时模式和数量。

## Driving it with verify

按[地图首页](README.md)准备窗口。固定主题、归档数量、菜单关闭状态和底栏可见性。在每侧辨认实际控件后，按用例分别采集。`activity` 只有 Alma 锚点，`recent` 只有 Preview 锚点。

```sh
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/footer-archive" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" --cases archive
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/footer-activity" \
  --alma "$AP" "$AW" --cases activity
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/footer-recent" \
  --preview "$HP" "$HW" --cases recent
```

逐组比对进入前、稳态和离开画面。归档数取自对应应用的真实列表状态。`more` 只做获准的前台人工复核。记录关闭菜单时有无提示、菜单打开时提示是否退出、关闭后是否恢复。对照[归档调查帧](../../../../../tooltip-parity/evidence/journeys/archive-0-preview/0055.png)、[后台任务轨迹](../../../../../tooltip-parity/evidence/journeys/activity-0-alma/)和[最近访问轨迹](../../../../../tooltip-parity/evidence/journeys/recent-0-preview/)。

## Gotchas

- 所有底栏用例的 `label` 都为空。需要实拍或 AX 确认热区。归档数量或侧栏模式变化会挪动按钮。旧 `archive` 的 Preview 落点高亮的是最近访问，归档热区需重新确认。底栏 **更多** 会开菜单，不在后台触发。
- 后台任务和最近访问的动作不同。分别报告单侧行为，不作像素配对。两端归档的计数呈现也要先核对。见 [Alma 底栏](../../../../../tooltip-parity/source/desktop-native/internal/app/sidebar.go)、[Alma 后台任务](../../../../../tooltip-parity/source/desktop-native/internal/app/ux_bg_runs.go)和 [Hrafn 底栏](../../../../desktop/src/desktop/navigation/view.rs)。
- 零条与多条计数、归档视图的 **返回会话**、菜单互斥和键盘焦点均待人工复核。
