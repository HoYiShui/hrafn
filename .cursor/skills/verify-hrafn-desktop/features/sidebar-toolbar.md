# 侧边栏顶栏

在普通会话的展开侧栏验证搜索、收起侧栏、前进和新建。搜索和收起可按相同提示文案配对。Alma 的搜索动作打开命令面板，Hrafn 的搜索动作打开会话搜索。

## Sub-features

| 用例 | 可比条件与可观察结果 | Phase 0 证据 |
| --- | --- | --- |
| `search` | 侧栏展开、搜索关闭。悬停显示 **搜索会话 ⌘K**，移出后消失。 | 0.4.3188 `probe05` 双侧均见提示与退出。Alma 有居中面板、边框和独立键帽，Preview 面板偏右且使用行内快捷键。底图不同，整块配对 `BLOCKED`。见 [Alma 稳态](../../../../.local/tooltip-parity/evidence/probe05/search-0-alma/0082.png)及 [Preview 稳态](../../../../.local/tooltip-parity/evidence/probe05/search-0-preview/0080.png)。 |
| `toggle` | 侧栏展开。悬停显示 **收起侧边栏 ⌘B**。 | 0.4.3188 五轮局部 FAIL。每轮右偏 107 物理像素，确认 13,118 个差异像素。[局部差分](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/report.json) |
| `forward` | 两侧均无可前进历史。整段悬停和移出应无提示，同轮需要有效搜索正例与独立禁用见证。 | 0.4.3155 Alma 五次未检出提示，旧配对 `BLOCKED`。3188 五轮 Alma 进入和退出末帧与初始帧相同。Preview 每轮均差 109,062 px，缺独立禁用状态见证，仍为 `BLOCKED`。 |
| `inside`、`outside` | 搜索按钮中心向左 12、14 pt，分别采热区内、外。 | 连续监听版左内五轮各 9,045 px 不同。早期两轮全幅漂移仍保留。外点须结合对应正例判定。 |
| `inside-right`、`outside-right` | 从中心向右 12、14 pt。 | 3188 内点五轮局部 FAIL，外点见[重复性分析](../results.md)。 |
| `inside-top`、`outside-top` | 从中心向上 12、14 pt。 | 3188 内点五轮局部 FAIL，外点见[重复性分析](../results.md)。 |
| `inside-bottom`、`outside-bottom` | 从中心向下 12、14 pt。 | 3188 内点五轮局部 FAIL，外点见[重复性分析](../results.md)。 |
| `new` | 两侧处于可新建的同类状态，核实动作及 `⌘N`。当前调查选择器是 Alma **新建聊天 ⌘N** 和隔离 Preview **连接 Hrafn 后可新建会话 ⌘N**。 | 0.4.3155 Alma 切换后见 **新建聊天**。3188 已录启用与离线两种对照，动作状态和文案需分开。 |
| `adjacent` | 搜索移至右侧新建，再移出。记录两提示出现、退出与重叠。 | 0.4.3155 活动 Alma 见两个提示短暂重叠且最终退出。历史失焦配对缺有效转换。3188 复采已核第二锚点。`online-new` 与 `online-adjacent` 使用启用的新建会话按钮。[在线五轮](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/events-switch/report.json)均见新建动作的提示，文案不同。 |
| `drag-toggle` | 在中性点按住左键，拖过收起开关、返回、释放。采集与普通悬停独立。 | 0.4.3155 历史五轮 `FAIL`。Preview 主体右偏 107 物理像素，每轮有 13,388 个经匹配底图确认的填色差异像素。Alma 退出采到 5–7 个填色中间帧，Preview 未采到。3188 [连通填色复算](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/drag-ax2/report.json)五轮各 13,118 px 不同。[历史拖动报告](../../../../../hrafn/.local/tooltip-parity/evidence/gesture-diff02/report.json) |

## How to get to it (user POV)

进入普通会话，展开侧栏并关闭搜索。找到左上方收起、前进、搜索和新建。记录前进箭头是否禁用、新建入口是否可用。相邻切换从搜索划向右侧新建。四向 12 pt 和 14 pt 只定义现有采样点，`boundary-left`、`boundary-right`、`boundary-top`、`boundary-bottom` 分别测距中心 13 pt 处的行为。

## Driving it with verify

按[地图首页](README.md)准备窗口和变量。搜索、收起及四向内外点使用 `label` 核对 AX 矩形。`new` 用当前实际 AX 选择器。`forward` 需要禁用状态证据。`adjacent` 切换前解析新建选择器，核对 `next_anchor` 内实际响应。先复现搜索正例，再批量采集。每次输出目录取新名。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/toolbar-paired" --alma "$AP" "$AW" --preview "$HP" "$HW" \
  --cases search,toggle,outside,outside-right,outside-top,outside-bottom,forward,inside,inside-right,inside-top,inside-bottom --repeat 5
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/toolbar-journeys" --alma "$AP" "$AW" --preview "$HP" "$HW" \
  --cases new,adjacent
"$V/compare.py" "$RUN/toolbar-paired" "$RUN/toolbar-paired" "$RUN/toolbar-compare" \
  --release "$PWD/.local/tooltip-parity/Hrafn Preview.app/Contents/MacOS/Hrafn"
```

同一个目录可同时提供参考与候选。`--release` 的校验对象是轨迹记录的已签名 Preview 可执行文件，省略时使用 `cases.json` 固定的 Preview 校验值。比较器输出原图、差分和报告，默认遍历全部用例并检查每项正式试次，示例没采的用例会缺证。动态状态、不同文案和单侧入口用各页的可观察断言复核。当前离线局部取证可通过 `"$V/witness.py" "$RUN/toolbar-paired" "$RUN/toolbar-fill"` 补充匹配底图下的主体填色和相对锚点几何。当前五轮局部差异及滚轮实测见[实测记录](../results.md)。

单独采集拖动时使用 `env -u HRAFN_ACTIVE_HOVER "$V/verify" capture --driver "$RUN/capture" --out "$RUN/toolbar-drag" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases drag-toggle --repeat 5`。用 `"$V/gestures.py" "$RUN/toolbar-drag" "$RUN/toolbar-drag-diff" --case drag-toggle --repeat 5` 复算本轮。核对两侧窗口失焦与落点暴露条件；历史数据用同版工具。见 [0.4.3155 原始拖动](../../../../../hrafn/.local/tooltip-parity/evidence/gesture04/)。

## Gotchas

- 0.4.3155 活动切换帧 0065、0070、0092 分别见搜索、短暂重叠和新建。历史普通配对的两侧存在不同激活状态、不同底图和局部悬停见证缺失。见 [历史四向调查](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma/)及 [相邻切换帧](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma/adjacent-0-alma/0070.png)。
- ⌘K 在 Alma 打开命令面板，在 Preview 打开会话搜索。Esc 后两端重新悬停可见。展开侧栏、可前进历史、浅色主题与再激活瞬态仍需复核。见 [Alma 顶栏](../../../../.local/tooltip-parity/source/desktop-native/internal/app/sidebar_layer.go)、[Alma 前进按钮](../../../../.local/tooltip-parity/source/desktop-native/internal/app/chatview_title.go)及 [Hrafn 顶栏](../../../../desktop/src/desktop/navigation/toolbar.rs)。
