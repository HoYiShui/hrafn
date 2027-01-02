# Hrafn Desktop Tooltip 验证地图

Phase 0 以运行中的 Alma 0.4.3188 为参考。连续事件监听版录制 140 条轨迹。搜索、收起和四个内点共 30 轮局部 FAIL。[开发按独立行为冻结](../baselines.md)，顶栏定位和键帽已冻结。见[参考规格](../reference.md)、[逐位置映射](../locations.tsv)、[源码清单](../../../../.local/tooltip-parity/evidence/inventory.tsv)、[完整比较](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-full/report.json)和[局部差分](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/report.json)。

## 当前迁移进度

[新旧调用位置](../migration.tsv)按文件、动作和旧行号连接[历史状态表](../locations.tsv)，覆盖 74 处实际调用、原顶栏延时覆盖和新增浏览器共用入口。旧延时覆盖合入顶栏默认即时提示，新增包装只服务四个浏览器按钮。源码迁移不产生实机通过结果。下表及各入口页原有观察作为历史基准，按[各版实机结果](../progress.md)查看后续证据。失焦拖动和普通悬停分开。稳定画面、真实交互和动效各自判定，缺任何一类不能整体放行。

## Sub-features

下表覆盖 [cases.json](../cases.json) 的 35 个 ID，包括原有 24 项、四个边界调查点、`online-new`、`online-adjacent` 及 `model`、`artifacts`、`draft`、`stop` 和 `online-row`。详见[实测结论](../results.md)。各入口页列出仍需人工定位或补轨迹的状态。

| 入口 | 用例 |
| --- | --- |
| [侧边栏顶栏](sidebar-toolbar.md) | `search`、`toggle`、`forward`、`new`、`inside`、`outside`、`inside-right`、`outside-right`、`inside-top`、`outside-top`、`inside-bottom`、`outside-bottom`、`boundary-left`、`boundary-right`、`boundary-top`、`boundary-bottom`、`adjacent`、`drag-toggle`、`online-new`、`online-adjacent` |
| [侧边栏底栏](sidebar-footer.md) | `archive`、`more`、`activity`、`recent` |
| [会话行](session-row.md) | `row`、`online-row` |
| [个人头像](personal-avatar.md) | `avatar` |
| [编辑区](composer.md) | `attachment`、`send`、`model`、`draft`、`stop` |
| [工作区 Dock](workspace-dock.md) | `dock`、`edge`、`artifacts` |

## How to get to it (user POV)

使用 `/Applications/Alma.app` 和按[隔离启动步骤](../SKILL.md#launch)从当前版本打包的独立 Preview。[试点归档](../../../../.local/tooltip-parity/evidence/drift01/Hrafn%20Preview.app/)仅对应早期运行记录。当前 Alma 的 Go 修订是 `bbcf82136e91e4529b954decbfc8a78fbe6058a4`。独立 Preview 由工作树的 `desktop/target/release/hrafn-desktop` 打包，现有 [launch 记录](../../../../.local/tooltip-parity/evidence/launch02/launch.json)和两侧 [doctor 记录](../../../../.local/tooltip-parity/evidence/doctor02/)可用于追溯该次运行。

两侧匹配显示器、色彩配置、系统版本、主题、语言、窗口几何、文案、背景、控件状态、窗口激活状态和 Reduce Motion。现有正式用例预期窗口 1658 × 962 pt、2×。按功能页准备控件并核实中性起点、移出点和锚点。以本轮的应用、PID、窗口号和可见内容选定窗口。若同时使用两个应用，将实际输入串行执行，保留各自激活状态和桌面遮挡记录。需要定位时可用 `--survey` 收集诊断，正式像素比较仍需匹配条件。

## Driving it with verify

从 Hrafn Desktop 仓库根目录运行。`RUN` 取本轮新证据目录，以下子目录由工具创建。`AP`、`AW` 为本轮 Alma PID 和窗口号，`HP`、`HW` 为本轮 Preview PID 和窗口号。已有正确 Preview 时直接接入。需要独立实例时，`verify package` 核对或创建当前工作树的专用包，`verify launch --fit` 以临时状态启动并定位本次启动的子窗口。启动器保留在单独终端，采集结束后用 Ctrl-C 收回实例。见 [verify](../verify) 和 [capture.swift](../capture.swift)。

```sh
V="$PWD/.cursor/skills/verify-hrafn-desktop"
RUN="$(mktemp -d "$PWD/.local/tooltip-parity/evidence/run.XXXXXX")"
xcrun swiftc "$V/capture.swift" -o "$RUN/capture"

# 需要启动独立 Preview 时在单独终端运行，沿用同一 V 和 RUN。
"$V/verify" package
"$V/verify" launch --driver "$RUN/capture" --out "$RUN/launch" --fit
```

```sh
"$V/verify" doctor --driver "$RUN/capture" --out "$RUN/doctor" \
  --alma "$AP" "$AW" --preview "$HP" "$HW"

HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/search-probe" --alma "$AP" "$AW" --preview "$HP" "$HW" --cases search
```

`doctor` 核对运行文件、窗口归属、Alma 版本与校验值、Preview 签名及其与当前 release 的关系。它记录检查当下的激活状态。普通悬停通过 `HRAFN_ACTIVE_HOVER=1` 让驱动逐侧激活并确认焦点窗口，从中性区发送无按键的全局 `mouseMoved`，记录 `before`、`enter`、可选 `switch` 和 `leave`。核对 `input=foreground-move`、`active=true`、`stable_window=true`，每相位的 `cursor` 等于落点，`buttons=0` 且 `button_or_scroll_events=0`，`received`、`exposed` 和 `exposed_after` 为真，再检查控件局部响应。`drag-toggle` 使用单独的 PID 定向按下、拖动、返回与释放，复跑时使用不带 `HRAFN_ACTIVE_HOVER=1` 的命令。返回 0 表示驱动完成了记录。

每次 `--out` 使用尚不存在的目录。保留输入计划、`trace.json`、PNG 和存在时的 `blocked.json`。`--resume` 可向新目录链接通过当前身份、输入、窗口及环境检查的既有普通悬停轨迹，其他项会重采。用 `compare.py` 输出 `report.json` 及可比较试次的原图和差分图。用例、可比条件及当前比较器范围见 [顶栏复跑](sidebar-toolbar.md#driving-it-with-verify)。

## Gotchas

- `selectors` 按 Alma、Preview 排列，匹配 `AXTitle`、`AXDescription` 或 `AXHelp`，末尾 `*` 匹配前缀。驱动要求唯一可见矩形，使用其中心作为进入点，并将选择器与解析出的锚点写入轨迹。固定 `label` 的用例仍核对原锚点矩形。两种字段都未提供时，用 AX 或实拍补证坐标。`adjacent` 切换前再次查找新建按钮，记录第二选择器和实测矩形。`forward` 的负例还需要本轮有效搜索正例与禁用状态证据。无对应锚点的侧会被跳过，个人头像仍保留双侧验收范围。
- 静态像素、相对位置、延迟、动效、消失和负例分别判定。固定原始坐标与底图，保留未对齐样本。采样区间重叠时保留时序不确定性。
- 可比且断言全部等效记 `PASS`。稳定画面的任何非零像素差异或已证实的行为差异记 `FAIL`。动画中间帧记录时间和变化轨迹，逐帧像素相等不作判据。按[旧比较器审计](../SKILL.md#旧综合判定暂停用于动效放行)暂停旧综合动效放行。输入、身份、锚点或比较条件受阻记 `BLOCKED`。未采集、未覆盖或缺可比样本的项目记 `UNVERIFIED`，附原因。单侧观察写入所属入口页。
- 后台任务和最近访问的功能独立。点击与按下、滚轮、键盘和快捷键、重新激活、菜单／Popover／Modal 互斥，以及长文混排、浅色、不同显示器或缩放、Reduce Motion 开启需对应实拍。现有采集器支持的相位见各入口页。
- 0.4.3155 的旧 Preview、调查和拖动差分保存在兄弟仓库 `hrafn` 的历史目录。历史普通比较报告有 25 项 `BLOCKED`、12 项 `UNVERIFIED`。后续组件可复用实例识别、锚点见证、串行取证和比较结构，再分别建立组件自己的匹配状态、区域及断言。见 [0.4.3155 历史普通比较](../../../../../hrafn/.local/tooltip-parity/evidence/compare01/report.json)和 [历史拖动差分](../../../../../hrafn/.local/tooltip-parity/evidence/gesture-diff02/report.json)。
