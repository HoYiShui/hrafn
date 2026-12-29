# 侧边栏顶栏

在会话导航顶栏验证搜索、收起侧边栏、前进和新建入口的悬停提示。搜索和收起提示可以按相同文案配对。搜索后打开的界面各有功能范围，Alma 打开命令面板，Hrafn 打开会话搜索。

## Sub-features

| 用例 | 可比条件与可观察结果 | 当前结果 |
| --- | --- | --- |
| `search` | 侧边栏展开，搜索关闭。悬停显示 **搜索会话 ⌘K**，移出后消失。 | `BLOCKED`。Alma 五次有提示像素变化。Preview 无稳定的本地悬停见证。 |
| `toggle` | 侧边栏展开。悬停显示 **收起侧边栏 ⌘B**，不点击按钮。 | `BLOCKED`。Alma 五次有提示像素变化。Preview 部分试次无局部悬停见证。 |
| `forward` | 两侧均无可前进历史。整段悬停和移出都应无提示，同时要求同轮搜索正例成功。 | `BLOCKED`。Alma 五次未检出提示像素。Preview 的局部变化与无变化均缺可比输入条件。 |
| `inside`、`outside` | 在搜索按钮中心左移 `12 pt` 和 `14 pt`，分别验证热区内显示、热区外不显示。 | `BLOCKED`。Alma 分别有提示和无提示，双侧正式对照受阻。 |
| `inside-right`、`outside-right` | 从搜索按钮中心向右 `12 pt`、`14 pt`。 | `BLOCKED`。活动 Alma 内点显示、外点未显示，缺 Preview 配对。 |
| `inside-top`、`outside-top` | 从中心向上 `12 pt`、`14 pt`。 | `BLOCKED`。活动 Alma 内点显示、外点未显示，缺 Preview 配对。 |
| `inside-bottom`、`outside-bottom` | 从中心向下 `12 pt`、`14 pt`。 | `BLOCKED`。活动 Alma 内点显示、外点未显示，缺 Preview 配对。 |
| `new` | 两侧处于可新建的同类会话状态。核实新建动作和 `⌘N`，单独记录文案差异。 | `UNVERIFIED`。活动 Alma 在切换后显示 **新建聊天**。历史 Preview 调查未证实对应提示。 |
| `adjacent` | 从搜索移到相邻的新建按钮，再移出。搜索提示应退场，检查新提示、重叠与时间间隔。 | `BLOCKED`。活动 Alma 已见搜索、新建短暂重叠和随后退出。失焦配对五轮均未走出有效转换，Preview 第二锚点与等效性待证。 |
| `drag-toggle` | 失焦时在中性点按住左键，拖过侧栏收起开关，拖回起点再释放。 | `FAIL`，五轮均复现。Preview 主体填色中心相对锚点右偏 107 物理像素，每轮在独立匹配底图上确认 13,388 个填色差异像素。Alma 退出有 5–7 个填色中间帧，Preview 采样未见中间帧。 |

## How to get to it (user POV)

进入普通会话，展开侧边栏并关闭搜索。依次找到左上方的侧边栏收起、前进、搜索和新建按钮。测相邻切换时从搜索划向右侧的新建按钮。记录前进箭头是否禁用，以及新建入口是否可用。`forward` 属于会话导航。搜索按钮四向的 12 pt 内点与 14 pt 外点只约束采样位置，恰在边界处仍待测。

## Driving it with verify

按[地图首页](README.md)准备窗口。先确认搜索和收起按钮的 AX 名称及矩形。确认 `forward` 与 `new` 的实际锚点后再采集对应行。需要复跑右、上、下热区时，在同一 `capture` 命令的 `--cases` 传入对应的 `inside-*` 和 `outside-*` ID。顶栏正例须单独看到控件响应、提示出现和干净的退出画面。

```sh
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/toolbar-paired" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" \
  --cases search,toggle,forward,inside,outside --repeat 5
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/toolbar-journeys" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" --cases new,adjacent
"$V/compare.py" "$RUN/toolbar-paired" "$RUN/toolbar-paired" "$RUN/toolbar-compare" \
  --release "$V/../../../desktop/target/release/hrafn-desktop"
```

候选和参考可以来自同一个配对目录。当前 `compare.py` 读取候选用例集及可用试次。示例目录只包含五个普通悬停用例的五轮数据，其余样本缺失需保留。`--release` 用于核对本轮已验证的 Preview 构建。省略它时脚本核对原始 Preview。脚本输出 `report.json` 和可读取样本的原图、差分图。当前 `forward` 缺少独立 AX 匹配，比较器会记为 `BLOCKED`。`new`、`adjacent` 由人工检查。对照[配对轨迹](../../../../../tooltip-parity/evidence/paired/)、[新建调查](../../../../../tooltip-parity/evidence/journeys/new-0-preview/)和[比较报告](../../../../../tooltip-parity/evidence/compare01/report.json)。

活动 Alma 切换的 0065、0070、0092 帧分别显示搜索、短暂重叠和新建。退出后顶部还原。参考 [四向热区采集](../../../../../tooltip-parity/evidence/active-alma/)及[相邻切换帧](../../../../../tooltip-parity/evidence/active-alma/adjacent-0-alma/0070.png)。

可离线重算历史拖动差分。输出目录须为新目录。`FAIL` 是这批样本的预期差分结论。获准实机复跑时可用上面的 `capture` 形式指定 `--cases drag-toggle --repeat 5`，并使用新输出目录。

```sh
"$V/gestures.py" "$V/../../../../tooltip-parity/evidence/gesture04" "$RUN/toolbar-drag-diff" \
  --case drag-toggle --repeat 5
```

见 [拖动原始轨迹](../../../../../tooltip-parity/evidence/gesture04/)及[五轮差分报告](../../../../../tooltip-parity/evidence/gesture-diff02/report.json)。

## Gotchas

- 历史正式配对的两侧 `active` 不同，部分还存在不同底图和缺少本地悬停见证。报告中的像素或位置差异只是诊断线索。
- `forward` 的 `label` 为空，`adjacent` 的下一锚点也来自空 `label` 的 `new`。负例须核实前进的禁用状态和输入到达。源代码入口见 [Alma 顶栏](../../../../../tooltip-parity/source/desktop-native/internal/app/sidebar_layer.go)、[Alma 前进按钮](../../../../../tooltip-parity/source/desktop-native/internal/app/chatview_title.go)及 [Hrafn 顶栏](../../../../desktop/src/desktop/navigation/toolbar.rs)。
- 侧栏收起后的 **展开侧边栏**、搜索打开后的 **关闭搜索**、可前进历史、快捷键实际动作、窗口重新激活和浅色主题尚未验收。
