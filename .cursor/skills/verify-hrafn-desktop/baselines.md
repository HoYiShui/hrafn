# Phase 0 独立行为基准与交接

2026-12-29 18:34:20 北京时间用户批准，Product 转达。Baseline First 逐行为生效，替代全组件开发前置条件。每项记录 Alma 实测、同路径修前 Preview、判据和检出已有错误的证据，冻结对应行为后即可开发。已冻结项若发现基准或验证器问题，暂停该项，保留反证和原判据供复核。缺少无关状态或显示环境不阻止其他项。原有角色均已结束，后续角色和恢复会话沿用本页。

## 浏览器快捷键切换 · 行为基准

[双窗提示](../../../.local/tooltip-parity/evidence/run.gIyj4I/summary.md)和[本机点击](../../../.local/tooltip-parity/evidence/anchor12/dock-alma/)确认参考窗口中的浏览器标签。Alma [快捷键分派](../../../.local/tooltip-parity/source/desktop-native/internal/app/ux15_keys.go)使用 `artTabPreview`，该标识在[标签定义](../../../.local/tooltip-parity/source/desktop-native/internal/app/artifacts_dock.go)显示为浏览器。[开关分支](../../../.local/tooltip-parity/source/desktop-native/internal/app/ux17_dock.go)在目标已显示时收起，否则打开。参考窗口在后台，Computer Use 未投递组合键，按键实测单列。`31c48291` 的[原生修前连续三次按键](../../../.local/tooltip-parity/evidence/settings3/dock-key-before/)均显示地址栏，输入焦点始终在消息。验收按第一次打开、再次收起、第三次打开，切换不丢草稿或网页。新建网页标签另验地址栏聚焦。后台工具未投递不计作参考端收到快捷键。

## 会话筛选提示不得被窗口按钮遮挡 · 已冻结

第十四版[同点双窗](../../../.local/tooltip-parity/evidence/anchor14/upper-review/grid0.png)及[原始事件](../../../.local/tooltip-parity/evidence/anchor14/upper-left/)在 LG 2×、1618 × 948 pt 取窗口左上 860 × 450 px。Alma 同点是工作区选择，三色按钮保持可见，没有相同业务提示。Preview 的 AX「筛选会话，当前全部」框为 `[18,47,83,28]`，两侧实际进入 `(59.5,61)`，使用中性点 `(100,557)`。Preview [修前原图](../../../.local/tooltip-parity/evidence/anchor14/filter-top.png)的三色原生窗口按钮盖住「筛选会话 · 全部」文字，悬停相对静止在 y < 84 的全宽带差 10,234 px，在 y ≥ 150 差 0，完整采样区差 20,304，退出差 0。以不遮挡、完整文案、锚点不变、上方无新增绘制、下方出现完整气泡且移开消失为判据。复测须保留整图、带宽计数和实际按钮热区。跨端功能不同，不能以参考没有同文案为由删除 Hrafn 筛选说明。此项不改变其他入口的定位规则和视觉零差标准。

## 顶栏控件定位与键帽结构 · 已冻结

- 基线为 `aba3dd3d` 的 [cases.json](cases.json)、[witness.py](witness.py)、[compare.py](compare.py) 及其版本绑定。[实拍原图与输入](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored/) 和 [30 次局部拒绝报告](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/report.json) 保留原位，报告 SHA256 `d3af716c25fff3ae04b0a6c30beb753387a7d28639d9826e2458a7ece97e935a`。LG 2× 深色，窗口 1658 × 962 pt，各自激活，无按键、无滚动，按实际 AX 控件定位。详见[规格与源码依据](reference.md)和[独立复验](results.md)。
- 搜索中心、左内、右内、上内、下内、收起中心各五轮。Alma 主体相对控件中心水平偏移均 0，实色区上边距控件下缘均 14.5 物理像素。搜索 190 × 50，收起 213 × 50。声明间距 6 pt 位于外框处，独立圆角键帽与正文间隔 6.5 pt。按真实控件边界计算，不平移基准或截图。
- 原生 Preview 六处偏移依次为 +94、+70、+118、+94、+94、+107 px，间距依次为 12、12、12、−12、36、12 px，尺寸分别为 184 × 55 和 210 × 55。同行快捷键缺独立底色。搜索、收起中心局部差分别 8541、13118 px，30 次均 FAIL。检查相同触发点、跨落点不跟随指针、实际出现与消失、面板相对锚点的位置及间距、键帽结构和像素。保留全图及差分，独立测几何，禁止用对齐抵消位置差。局部拒绝器不能授予通过。

## 共享显示、材质与交互 · 已冻结的部分

- [首版同屏数据](../../../.local/tooltip-parity/evidence/anchor01/report/report.json) 中，搜索主体 RGB 参考 28/29/41、首版 26/27/36，主体 190 × 50 和 181 × 51。键帽底色 38/40/55 和 34/36/47。保留同一落点全图、独立键帽、文本、外框及阴影像素。不同配色条件单列。进退场的参考为 150 ms CSS ease、95% 至原尺寸、进入滑动；首版搜索进退场都没有中间帧，Alma 有 7 和 8 帧。帧数只证明该错误，判据仍为完整时间区间及像素变化。
- [滚动与复焦](results.md) 按同端不滚动对照实测，Alma 系统滚动保持，Preview 提示消失差 38,803 px。失焦再激活时 Alma 不保留，修前 Preview 仍显示。系统 HID 两种单位、真实失焦复焦分别复走，不以投进程代替。真实重入与停在按钮内的负例分别应拒绝稳态中断和未恢复，证据在 [drift01](../../../.local/tooltip-parity/evidence/drift01/)。
- [普通文本和快捷键共用绘制](../../../.local/tooltip-parity/evidence/run.gIyj4I/summary.md) 按现有纸夹、浏览器、会话行和边缘实拍冻结共用的表面、锚点、间距、换行、窗边避让。原生 Preview 纸夹为「添加附件」，Alma 为「添加文件」。[右窗缘两端](../../../.local/tooltip-parity/evidence/drift01/edge-view/edge-0/) 分别按控件居中避让和按鼠标向左翻，功能不同，只对照放置策略。共用入口可迁移，功能特有的文案、禁用、手势和动态内容按位置分别核实，未证实的行为保留现有语义并列未验。禁止给未绑定的动作添加虚假快捷键，禁止将最近访问当后台任务。

## 搜索弹层关闭恢复 · 已冻结

[独立实拍](../../../.local/tooltip-parity/evidence/anchor05/independent/interaction/)和[主会话复拍](../../../.local/tooltip-parity/evidence/anchor05/main-click/)均有移动、按下、释放、Esc 按下与释放回执。指针停在搜索控件。检查真实打开、关闭、正文恢复、移出重入和最终消失。固定窗口物理坐标 x=[323,502)、y=[86,134) 内，Alma 两次 Esc 后与悬停相同，相对中性帧差 8,592 px。第五版两次 Esc 后与中性相同，差 8,592 px 才能回到悬停，重新移入后与悬停相同。要求按 Esc 后原位恢复提示，且不得覆盖弹层、劫持按键或改实际搜索语义。矩形仅证明恢复差异，完整截图、AX 焦点和输入需分别核对。

## 第七版返回复核 · 按钮和禁用浏览器

- [第七版独立按钮测量](../../../.local/tooltip-parity/evidence/anchor07/independent/search-click-pixels.json)和[重新实点](../../../.local/tooltip-parity/evidence/return07/click/)均检查搜索悬停、打开、Esc 原位、移出再进入及退出。固定按钮区域 [389,20,441,71) 与提示扩展区域 [305,72,525,159) 分开。参考 Esc 对自身悬停均零差。第七版依次为 2,574 和 0。参考按钮半径 12 pt、悬停 Muted，实色 48/51/68，原目标半径 6 pt、37/37/47。依据 `sidebar_layer.go` 的 `sbIconButton`，分别检查按钮形状、前景、背景、实际触发和恢复。不得替换搜索动作或将会话改称聊天。
- [两端空白浏览器](../../../.local/tooltip-parity/evidence/return07/browser/)在同一视觉状态按 AX 角色、标签、所在窗右半部、尺寸和 enabled 标志识别独立控件。禁用后退、前进、刷新悬停 1,200 ms，参考 62、42、52 帧逐帧与自身进入前的 640 × 450 区域相同。第七版三者均出现提示，[末帧](../../../.local/tooltip-parity/evidence/return07/browser/held.png)确认。启用的新标签两端有提示。要求禁用三项没有提示，包括短暂闪现，保留禁止点击和 AX 语义。启用动作单独检查，禁用状态不能代替启用正例。

## 拖动起点与按住重入

[第七版原坐标](../../../.local/tooltip-parity/evidence/return07/raised/origin.png)中 `(100,557)` 在 Alma 是会话行，在离线 Preview 是空白。保留这条行为差异。另按全窗和实际内容匹配会话行与空白，分别按下后拖到搜索、收起，再增加一次先按搜索、移出、移回、移出释放的历史。保留[第七版两端画面](../../../.local/tooltip-parity/evidence/return07/matched/held.png)和[第八版两端画面](../../../.local/tooltip-parity/evidence/anchor08/matched/held.png)，每行左 Alma 右 Preview。会话行起拖应隐藏两条提示，空白起拖应显示两条提示。搜索本身按住再移回，提示应保持隐藏，图标应保持亮度。参考按压缩放 0.9，依据 `sidebar_layer.go` 与 `motion.go` 的 `mgPress`，触发区域单独检查。第八版回拖后图标前景从 196/205/241 变成 130/136/162，第七版和两轮参考均维持原亮度。两轮均在两种历史下复核，不可用固定坐标代替起点身份。

## 复焦、快捷键与短按

[第九版复焦](../../../.local/tooltip-parity/evidence/anchor09/focus/review.png)和[按钮内轻移](../../../.local/tooltip-parity/evidence/anchor09/nudge-test/review.png)的每一行都依实际输入排序。核对同目录 `events.json` 和全窗。前窗切换时光标原地不动，参考失活和重新激活均隐藏按钮高亮及提示，控件内移动 1 pt 后两者都恢复。目标两次均可见，须修复。两端系统像素与行滚轮应保持悬停。不能用是否含某个精确颜色判定是否可见。

[快捷键和短按](../../../.local/tooltip-parity/evidence/anchor09/keyboard/matrix.png)要求 ⌘K 与快速实点都能打开各自面板，搜索提示不遮住面板，原位 Esc、未完成退场时重入均能恢复，移出后消失。对照 `receipt.json`、`measured.json` 与同目录双端 `timeline.json`。参考 `sidebar_layer.go` 的 `sbIconButton` 在指针移入时切换背景，透明度在 200 ms 内从 0.6 到 1，移出时反向渐变。第九版目标移出时按钮立即恢复，实测两端提示退出后按钮是否还在变化可区分该差异。显示时钟只覆盖捕获到的呈现，不拿丢失样本证明掉帧。

## 交接边界

19:21 北京时间起按 [三类验收与交接](SKILL.md#三类验收与交接) 执行。以下零像素要求适用于所有稳定状态，包括动画前后。动画中间帧保留用于评估时间和运动，不要求逐像素相等。原有记录中的轮数与采集工具仅用于重放。2026-12-29 23:19:58 北京时间起，Phase 0 按 FAIL 交接，Phase 1 与各所属模块并行修复，沿用上述原始失败。

保留六入口 Feature Map、全部调用点和九维全状态。每批在 Alma 和本批隔离的原生 Preview 重走路径和交互边界，保留原图、事件、差分、修前修后数值。非零差异 FAIL，干扰未分清 BLOCKED，缺证据 UNVERIFIED。只有严格证明设计参数一致、跨引擎差异固有且不可修的项才列待用户裁决，获准前不通过。不得用容差、掩膜或人工豁免。其他项仍按各自证据推进，最终由未参与实现者独立复跑。报告复用范围及下一组件新增配置和工作量，交 Product 核实和通知 Personal。独立差异继续保留在对应模块的回归清单中。
