# 侧边栏底栏

验证归档、更多及各应用独有的底栏入口。Alma 后台任务和 Hrafn 最近访问的业务动作各自取证。

## Sub-features

| 用例 | 本轮入口与观察目标 | 证据状态 |
| --- | --- | --- |
| `archive` | 两侧选择器 `已归档 *`。在普通列表核对计数、文案、向上放置和退出。Alma 零条时入口不渲染，胶囊样式才挂提示。Hrafn 归档视图改为 **返回会话**。 | 0.4.3155 Preview 的旧坐标使最近访问图标高亮。3188 已定位归档按钮，计数与 Preview 不同，未证明双侧提示等效。 |
| `more` | Alma AX **More**，Hrafn AX **更多**。先验证菜单关闭时的悬停，再单独复核菜单开合与提示互斥。 | `BLOCKED`。[独立菜单](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/multi-only/more-0-alma-only-30421.png)已单独捕获，Preview 悬停只显示更多。 |
| `activity` | Alma 单侧，选择器 `后台任务 *`。固定真实可见任务数，检查入口和提示计数。 | 0.4.3155 已见 **后台任务** 及计数。3188 [实拍](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-monitored-diff/activity-0/alma-shown.png)显示按钮及计数 1，未确认独立提示。[历史 Alma 帧](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/activity-0-alma/0071.png) |
| `recent` | Hrafn 单侧，AX **最近访问**。固定已有会话访问历史，检查 **最近访问 ⌃Tab** 的显示与退出。 | 本次[实拍](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-monitored-diff/recent-0/preview-shown.png)显示最近访问和 ⌃Tab。[历史 Preview 轨迹](../../../../../hrafn/.local/tooltip-parity/evidence/journeys/recent-0-preview/) |

## How to get to it (user POV)

展开侧栏，返回普通会话列表。辨认底栏省略号、归档图标和各自应用独有的入口。Alma 的 **后台任务** 受任务状态影响，Hrafn 的 **最近访问** 是时钟图标。控制未显示时，记录当时模式和数量。

## Driving it with verify

按[地图首页](README.md)准备窗口。固定主题、归档数、菜单关闭状态与底栏可见性。`activity` 仅有 Alma 锚点，`recent` 仅有 Preview 锚点。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/footer-shared" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases archive,more
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/footer-activity" --alma "$AP" "$AW" --cases activity
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/footer-recent" --preview "$HP" "$HW" --cases recent
```

3188 已收录四个入口的计划侧输入轨迹，其中 Alma 的归档和后台任务在重采后完成。Alma `more` 悬停会打开独立浮窗。旧移出点被遮挡，改用 `[400,557]` 后三次主窗采集仍未包含浮窗，[配对判定](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/menus-diff/report.json)受阻。归档和后台任务的数值按对应应用真实状态记录。见 [3188 首轮入口调查](../../../../.local/tooltip-parity/evidence/entries01/)、[3188 重采](../../../../.local/tooltip-parity/evidence/entries02/)及 [0.4.3155 旧归档落点](../../../../../hrafn/.local/tooltip-parity/evidence/journeys/archive-0-preview/0055.png)。

## Gotchas

- 底栏数量与模式随状态变化，选择器需要命中本轮唯一可见控件。零条、多条、归档视图的 **返回会话**、焦点和菜单状态分别取证。见 [Alma 底栏](../../../../.local/tooltip-parity/source/desktop-native/internal/app/sidebar.go)、[Alma 后台任务](../../../../.local/tooltip-parity/source/desktop-native/internal/app/ux_bg_runs.go)及 [Hrafn 底栏](../../../../desktop/src/desktop/navigation/view.rs)。
