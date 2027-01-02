# Alma Desktop Tooltip 参考规格与状态清单

Phase 0 的参考是本机 Alma Desktop 0.4.3188，Go + MyGo。目标是当前 Hrafn Desktop 工作树的 Rust + GPUI/Ely 独立 Preview。源码配置和物理像素分别记录。[顶栏几何与键帽基准](baselines.md)已冻结，其余行为分项核实。

## 来源和复查方式

Alma 运行二进制的 Go 修订为 `bbcf82136e91e4529b954decbfc8a78fbe6058a4`。本页 Go 文件对应[该修订的源码归档](../../../.local/tooltip-parity/source/desktop-native/)，短文件名相对 `internal/app/`。[试点归档](../../../.local/tooltip-parity/evidence/drift01/Hrafn%20Preview.app/)的程序摘要与 `doctor02` 相同。joint23 联合复验使用[签名包 1fe7060c](../../../.local/tooltip-parity/evidence/joint21/Hrafn%20Preview.app/)，窗口及程序身份见[联合复验记录](../../../.local/tooltip-parity/evidence/joint23/doctor/preview.json)。实测 PID、窗口、缩放、系统、色彩配置与签名前后构建身份的核对入口见 [Alma doctor](../../../.local/tooltip-parity/evidence/doctor02/alma.json)、[Preview doctor](../../../.local/tooltip-parity/evidence/doctor02/preview.json)和[验证地图](features/README.md)。

[试点源码清单](../../../.local/tooltip-parity/evidence/inventory.tsv)有 416 条 Alma 匹配，其中 297 条是 `.Tooltip`。Hrafn 原有 74 个调用和 1 个延迟覆盖，详见[逐位置映射](locations.tsv)。[joint23 扫描](../../../.local/tooltip-parity/evidence/joint23/inventory.tsv)命中 Alma 416 条、Hrafn 78 条。`d63e0757` [签名包](../../../.local/tooltip-parity/evidence/joint42/Hrafn%20Preview.app/)移除可发送的普通态提示。[最新扫描](../../../.local/tooltip-parity/evidence/joint42/inventory.tsv)为 416 与 77 条。[迁移表](migration.tsv)另记 4 个已转移入口及保留无障碍名称的普通发送入口。扫描记录包含 helper、调用与配置，同一个入口可能有多个记录，一行也可能服务多个状态。清单的 `UNVERIFIED` 是源码发现状态，行为结论见下文及入口页。Alma 0.4.3155 的 Go 修订为 `33f2be8e8e49b757c16cc49e7852f2dab109e00c`，其[历史归档](../../../../hrafn/.local/tooltip-parity/source/desktop-native/)与[历史清单](../../../../hrafn/.local/tooltip-parity/evidence/inventory.tsv)包含 422 条 Alma 匹配，其中 304 条是 `.Tooltip`。

## 0.4.3155 → 0.4.3188 源码差异

- 两版归档的 `a1_main.go`、`mr_tips.go`、`tip_theme.go` 和 MyGo 的 `tooltip.go`、`layout.go`、`motion.go` 内容一致。顶栏绑定仍使用 `a1KbdTip`。3188 调整了折叠侧栏的对话框分支与未读标记用色，标记和周围底图仍需按本轮状态核对。见 [顶栏调用](../../../.local/tooltip-parity/source/desktop-native/internal/app/sidebar_layer.go)、[快捷键提示](../../../.local/tooltip-parity/source/desktop-native/internal/app/a1_main.go)及 [MyGo 提示](../../../.local/tooltip-parity/source/desktop-native/third_party/mygo/ui/tooltip.go)。
- 3188 在普通 Composer 的工具分支加入权限操作提示，使用 `mrTooltip`。房间成员提示的扫描命中移到新的房间顶栏，顶栏另有两处使用 `tbTip` 的纯文案入口。用量区仍有左侧提示，周／日图表重排后清单中的 `chart-tip` 命中少一条，`heat-tip` 仍在。见 [Composer 权限](../../../.local/tooltip-parity/source/desktop-native/internal/app/composer_perm.go)、[房间顶栏](../../../.local/tooltip-parity/source/desktop-native/internal/app/bots_room_header.go)、[用量图](../../../.local/tooltip-parity/source/desktop-native/internal/app/settings_usage_charts.go)。这些差异按源码记录，运行状态待验。

## 顶栏带快捷键的提示

`sidebar_layer.go:316–318` 根据是否有快捷键绑定自绘提示或 `.Tooltip`。`a1_main.go:732` 的 `a1KbdTip` 把正文与按键写入无障碍描述。默认朝下居中，按钮下缘到面板上缘的声明间隔为 6。外框使用 Popover、1 单位 Border、圆角 7、垂直内边距 4.875、水平内边距 9.75。正文和键帽水平居中排列，间隔 6.5，均不折行。该入口没有另加图标或分隔线。

正文沿用窗口字体，字号 11，行高 15.5，颜色 PopoverForeground。此路径未单独设字重或字间距。`settings_ui_apply.go` 按用户的 `ui.fontFamily` 和基于 13 的字号缩放设置窗口。实际中文回退字形及其字重尚未逐字核实。键帽用 `internal/theme/assets.go:32` 的 Ioskeley Mono，字号为 13 × 2/3，行高参数 1.3。上下内边距 1.625，左右 4.875，圆角 4，Muted 背景乘 0.5 透明度，文字用 MutedForeground。缺字时需复核系统回退，不能按字体名推断 ⌘ 的实际轮廓。

`hover_fill.go:56` 的两层暗色阴影依次为 `(x, y, blur, spread) = (0, 2, 6, -1)` 和 `(0, 1, 2, 0)`，黑色透明度 0.25、0.18。浅色阴影用 RGB 20/22/30，透明度 0.12、0.06，FlatShadows 会影响模糊。0.4.3155 深色原图抽样的 RGB 为底色 23/24/33、主体 28/29/41、描边 64/68/88、键帽 38/40/55、正文实色 196/205/241。屏幕合成后的 Alpha 与绘制层参数分开看。

## 时序和输入

- `third_party/mygo/ui/tooltip.go:12–13,72–101,141–186` 的基础路径默认等待 600 ms，上次显示后 400 ms 内允许热切换。最内层有效锚点优先，禁用元素排除。键盘焦点可即时触发，依据最近进入的悬停或焦点选择。按下、点击或 Esc 可抑制，离开相关锚点后再判断。Overlay 上的提示和子元素穿透鼠标和滚动。
- `mr_tips.go:36–94` 的 `mrTipBase` 显式把等待覆盖成 0。`motion.go` 定义 150 ms，三次贝塞尔参数为 `(0.25, 0.1, 0.25, 1)`。按锚点保存进度 v，透明度为 v，缩放为 `0.95 + 0.05v`。进入时偏移量乘 `1-v`，顶栏从上方 6 单位移入，变换原点在上边中点。退出保留原布局的独立浮层，淡出并缩小，不平移。切回时可从原进度继续。`third_party/mygo/ui/motion.go:322` 在 Reduce Motion 或即时模式下直接到目标值。
- `third_party/mygo/ui/layout.go:1314–1349` 使用窗口边距 4，按轴计算溢出。反向放置能减少溢出时翻转，沿锚点的另一轴再夹进可用区。需要区分窗口边缘和物理屏幕边缘。实际覆盖关系由原生叠层和容器决定。
- `mr_tips.go:120–154` 的编辑区提示独立按 key 存状态。要求 enabled 和 Hovered，Pressed 或 Clicked 会抑制至离开。可配置上、下和最大宽度，内容由回调构建。`chatview_route.go:133–163` 的 `cvTipDelay` 为零。基础 Tooltip 的互斥、键盘与 Esc 规则不能直接套到每个自绘浮层。

## 其他实现路径

| 文件与行 | 内容、方向和状态 | 实机范围 |
| --- | --- | --- |
| `tip_theme.go:15`、`internal/theme/theme.go` | 通用文本走主题钩子，默认上方居中、间距 6、最大宽度 320，允许布局换行。 | 0.4.3155 头像和底栏见短文本及计数。3188 头像实拍显示 Alma。已有 Preview 四行长标题，缺同文参考。 |
| `tb_strip.go:434–441`、`artifacts_rail.go:302`、`bots_room_header.go:327,354` | 工具条向下，侧轨富提示向左，间距 6.2。工具条可以省略快捷键。 | 0.4.3155 见顶部路径提示。3188 房间顶栏与侧轨方向待验。 |
| `chatview_route.go:155`、`ap_panel.go:535` | 会话区可限制宽度、下方显示。审批提示向上，标签单行。 | 待验。 |
| `composer.go:583,603`、`composer_perm.go:106`、`model_tip.go:13` | 编辑区富内容、提交状态及权限提示。模型提示在菜单关闭、有有效模型时向上，最大宽 420，标题字重 500，可加供应商和等宽模型 ID，允许换行。 | 附件已核对，模型入口已采到高亮，未确认富提示。权限与提交状态未配对。 |
| `ux29_hovercard.go:89`、`bots_room_header.go`、`bots_room_create.go:171` | 会话动态卡片向右，间距 8，最大宽 320，标题 500、最多三行、省略号。房间成员说明最大宽 280，描述最多三行。 | 会话行历史采集未确认命中操作按钮。成员卡片待验。 |
| `sz_handoff.go:40`、`z6_herdrtips.go:18`、`ux9_elapsed.go:25` | 仿系统标题的独立路径，起始边对齐。标题截断 helper 只在截断时补全，当前归档仅发现定义和测试。 | 59 条系统标题类扫描匹配需到实际入口复核。 |
| `gwlive_window.go`、`speech.go`、`prompt_optimize.go`、`settings_about_support.go` | 独立 hover 状态。直播窗口按位置选上、下，语音与优化使用单行文本，支持面板向下。 | 待验。 |
| `settings_usage.go:526`、`lz_gwcap.go:74`、`menus_tray.go:154` | 用量图侧向展示并计算宽度，捕获框依主题空间定位，托盘使用原生系统提示。 | 待验，托盘与普通窗口分别取证。 |

## 0.4.3188 已观察状态与缺口

`probe05` 两侧均在 LG ULTRAFINE、2×、深色、1658 × 962 pt 窗口及 Reduce Motion 关闭的条件下录制。各自处于活动窗口。三相位的 `mouseMoved` 都见证无按钮、落点可见且事件送达。两侧搜索图标均进入悬停，显示提示，移开后消失。Alma 的提示居于搜索图标下方，带边框和独立键帽。Preview 的提示向右偏，快捷键与正文同排且没有独立键帽。见 [Alma 稳态](../../../.local/tooltip-parity/evidence/probe05/search-0-alma/0082.png)、[Preview 稳态](../../../.local/tooltip-parity/evidence/probe05/search-0-preview/0080.png)、[Alma 轨迹](../../../.local/tooltip-parity/evidence/probe05/search-0-alma/trace.json)及 [Preview 轨迹](../../../.local/tooltip-parity/evidence/probe05/search-0-preview/trace.json)。

离线复算这对样本时，Alma 稳态在触发控件外变化 13,182 个物理像素。以事件与采样时间估算，首次变化约 29–60 ms，稳定约 159–193 ms，移出后完全消失约 166–207 ms，期间采到 5 个退出中间帧。Preview 末帧也已消失，本次采样未检出退出中间帧。两端初始内容不同，比较器计到 72,908 个底图差异像素，配对状态为 `BLOCKED`。整块采样区的差分含底图与其他控件变化，组件像素差分须用可比底图复核。定量位置须相对实际锚点计算，保留亚像素。

[五轮实测与对照](results.md)按批次记录搜索、收起、内外点、滚轮与拖动。批次间不合并进程。参考版的局部面板可重复，仍存在原始窗口按钮和头像区域未还原的样本。旧 `paired02` 混入跨进程链接，不用于冻结。各变体的未验状态见[验证地图](features/README.md)。

## 0.4.3155 历史运行证据

| 场景 | 实际结果与证据 |
| --- | --- |
| 活动窗口搜索与热区 | 历史五次搜索稳态变化均为 13,182 px。首次可见变化约 40–61 ms，稳定约 200 ms。四向距 26 pt 方形控件中心 12 pt 时显示，14 pt 时未显示。恰在边界的归属待测。[搜索轨迹](../../../../hrafn/.local/tooltip-parity/evidence/paired/) · [四向轨迹](../../../../hrafn/.local/tooltip-parity/evidence/active-alma/) |
| 活动窗口相邻切换 | 0065、0070、0092 帧依次显示搜索、两层短暂叠现、新建聊天，退出后顶部还原。失焦配对五轮未获得可比转换。[相邻切换轨迹](../../../../hrafn/.local/tooltip-parity/evidence/active-alma/adjacent-0-alma/) |
| 失焦拖过收起开关 | 历史双侧各五次均 `FAIL`。Preview 主体相对锚点右偏 107 物理像素，每轮确认 13,388 个填色差异像素。Alma 退出采到 5–7 个填色中间帧。Preview 未采到中间帧。[五轮拖动报告](../../../../hrafn/.local/tooltip-parity/evidence/gesture-diff02/report.json) |
| 失焦普通悬停 | 两端未见有效悬停，历史记录为 `BLOCKED`，实际后台悬停行为仍待确认。[原始轨迹](../../../../hrafn/.local/tooltip-parity/evidence/gesture03/) |
| 底栏、头像、工作区 | Alma 单侧见后台任务与计数、头像名称、顶部路径及靠近窗口右缘的 **Outputs & Sources**。会话行和编辑区调查未确认目标锚点。[历史活动窗口调查](../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/) |

## Hrafn 调用与验证范围

Hrafn 顶栏使用 Ely `Tooltip::with_meta` 和零等待。其余调用使用文本、底栏包装、自定义闭包或四个浏览器字符串入口。当前 Ely 修订为 `fa389be224ac769db763c24557c936ddc38cb555`。以下路径相对于该依赖修订。`vendor/gpui-pre/src/window.rs:4267–4295` 按指针右下各 1 pt 确定起点，越界时再尝试翻转。`capture.swift:265` 已经把真实光标换算成窗口内坐标。未翻转时，用 `(光标横坐标 − AX 中心横坐标 + 1 pt) × 缩放倍数 + 实色面板宽度 / 2` 预测相对控件的水平偏移。对[六个落点各五轮](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/report.json)逐次代入，30 次预测与实际偏移的差均为 0 px。搜索左内、中心、右内的实测偏移依次为 70、94、118 px。Alma 同三点均为 0 px。这里的预测误差为零，产品位置仍为 FAIL。

`crates/ely-core/src/primitives/tooltip.rs:20–39,96–101` 使用主题字体、小号字、浮层阴影和独立的进场动画。`meta_row` 以 0.6 倍文字透明度绘制同行快捷键，没有键帽背景。`motion/curve.rs:8,17` 声明 120 ms 和 4 pt，进入时按三次缓出改变透明度和上边距。Alma 顶栏的键帽、缩放及退出层另见上文。字体、栅格化、混色与绘制参数各自造成多少像素差异仍待隔离。零像素差异仍是判定标准。见 [顶栏源码](../../../desktop/src/desktop/navigation/toolbar.rs)与 [Cargo 依赖](../../../desktop/Cargo.toml)。
