# Phase 0 实测记录 · 2026-12-29

**修前产品 FAIL。** 2026-12-29 18:34:20 北京时间起，按[独立行为基准](baselines.md)逐项实施和复测。下文为 `aba3dd3d` 修前记录。 同屏真实悬停已能重现位置、键帽和填色差异。独立验证者可以复用驱动。未解决底图、动作归属和完整时序前，工具不能授予组件通过。修前批次未改产品。

后续版本、三类判定与实际复核见[迁移实测记录](progress.md)。旧综合比较器的动效放行已因[独立时间反例](SKILL.md#旧综合判定暂停用于动效放行)暂停。下文历史结论不覆盖新包。

## 连续事件监听版

以本节为当前工具结果。下文的 `paired`、`run.cjgepi` 和 `online-hover` 等早期轨迹使用按键状态轮询。它们保留实机差异和发现问题的过程，不能用来证明两帧之间没有短按。新版读取会拒绝[缺少事件计数的旧轨迹](../../../.local/tooltip-parity/evidence/review.ytCJ2e/legacy-event-check/report.json)。

- [新驱动原图](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored/)共 140 条，15,168 张 PNG，零软链接。[两侧实例](../../../.local/tooltip-parity/evidence/review.ytCJ2e/events-doctor/)分别固定。430 个阶段实测落点、目标事件回执、窗口激活与遮挡检查全部满足，按键状态和按下、拖动、释放、滚轮事件累计值均为 0。[短按反例](../../../.local/tooltip-parity/evidence/review.ytCJ2e/events-interference/search-0-preview/trace.json)三个阶段的按键状态均为 0，事件累计值均为 2，读取被拒绝。
- [局部比较](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/report.json)六个落点各五轮均 FAIL，左内点这五轮也都复现 9,045 px。各行数值与下文对应位置相同。[搜索差分](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/search-0/fill-diff.png)只显示独立确认的像素。[整块差分](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/search-0/full-diff.png)保留所有变化。[全量报告](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-full/report.json)为 55 BLOCKED、36 UNVERIFIED。此目录没有拖动和在线组，不能计入通过。
- [新控制报告](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-controls.json)34 项注入与两个同源对照符合预期。新增两项在内存中用还原的参考周期检查跨应用分支。整块提示保持到退出末段判 FAIL，孤立的无关色漂判 BLOCKED。它们只验证代码分支，不是候选应用实拍。
- [四个入口局部控制](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-panels.json)有 14 组通过，附件第 3、4 轮与第 0 轮配对均受阻。原始面板矩形 `[644,256,770,307)` 内有 102 px 未恢复。它们占两列，沿输入框左边线延伸到矩形外。见[起点](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored/attachment-3-alma/0025.png)和[退出](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored/attachment-3-alma/0097.png)。未屏蔽这些像素。
- [Alma](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-alma.json)有 106/110 对原始端点相同，50 PASS、50 BLOCKED、10 UNVERIFIED。[Preview](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-preview.json)有 110/110 对端点相同，50 BLOCKED、60 UNVERIFIED。五轮左外点均有跨越整个区域的 94,967 px 单级变化。相同端点可以反复带有同样的残留。
- 新启动器在[故障注入](../../../.local/tooltip-parity/evidence/review.ytCJ2e/core-drop/launch.json)中实测临时 Core 先停，返回 1，原生 Preview 退出、端口关闭、临时状态已移除。

### 连续采样的时序和残留

按 `monitored-fill/report.json` 的 `settled_ms`、`gone_ms` 取五轮最早下界和最晚上界。单位为毫秒，区间反映相邻采样的时间范围。判定位置固定在各自稳定的面板填色区，无整窗动画结论。

| 入口 | Alma 进入稳定 | Preview 进入稳定 | Alma 移出后恢复 | Preview 移出后恢复 |
| --- | --- | --- | --- | --- |
| 搜索 | 143.36–206.10 | 87.71–135.33 | 140.04–209.74 | 0.07–36.70 |
| 收起 | 140.20–209.56 | 91.24–137.49 | 131.13–207.90 | 0.08–34.09 |

两端首次变化的采样区间有重叠，不能断言触发延迟一致。进入稳定和移出恢复区间均分离。两入口各五轮中，Alma 移出时各采到 6–8 个中间帧，Preview 均未采到。无法从帧数反推具体缓动曲线。

用每条轨迹的 `roi` 原点还原到窗口物理坐标。逐通道以有符号整数计算移出末帧减进入前末帧，比较两入口公共范围，不平移面板，也不屏蔽残留。

- `search-0-alma` 与 `toggle-0-alma` 的公共区域为 480 × 256 px。全部通道差分相同，110 px 非零，位于窗口 `[247,251,281,256)`。收起另有窗口按钮附近 64 px，范围 `[31,31,153,61)`。两条路径各五轮的残留都与各自首轮逐像素一致。
- `outside-0-preview` 与 `forward-0-preview` 的公共区域为 580 × 256 px。94,787 px 非零，两张有符号差分逐通道完全相同。整区分别为 94,967 与 109,062 px，各自五轮重复。`long-outside-preview` 的局部 `[0,90,80,170)` 在指针进入前就有 6,394 px 往返变化。现有数据能确认跨入口、进入前也会发生这类变化，未能分离应用绘制、系统合成和截图环节。前进按钮另缺独立禁用状态见证。
- Alma 纸夹第 3、4 轮在面板范围内的残留均为第 669、670 列各 51 px。整张采样区残留分别为 4,987 和 3,836 px。即使边线变化与提示无关，也会改变同位置的底图。

## 最终驱动的独立复验

[第三次复验](../../../.local/tooltip-parity/evidence/run.gIyj4I/summary.md)由未参与实现的验证者重编驱动，再接入同一对原生窗口。搜索中心、左外点、浏览器和附件各录双侧一次。共 8 条新轨迹、894 张原图。[24 个阶段](../../../.local/tooltip-parity/evidence/run.gIyj4I/input-audit.json)都有回执和实际落点，按键及滚轮计数为零。主会话复算了图片数、事件字段和[搜索报告](../../../.local/tooltip-parity/evidence/run.gIyj4I/rejection/report.json)。

搜索仍右偏 94 px，差 8,541 px。浏览器缺 ⇧⌘J，附件分别显示添加文件和添加附件。Preview 左外点末帧仍差 94,967 px。[34 个反例及两个对照](../../../.local/tooltip-parity/evidence/run.gIyj4I/controls.json)符合预期。逐阶段删除或改写事件计数的六次尝试均被拒绝。独立复验覆盖了当前构建与工具，未覆盖任何修复后的产品。

## 在线补录与动态状态

[本轮启动记录](../../../.local/tooltip-parity/evidence/review.ytCJ2e/events-online/launch.json)显示已有后端工作树为 `5224076b`，带本地修改。该轮只读入现有实现，独立临时库的导航状态为 200。与下文 `239108a0` 分开看。临时库未配置交易账户，未启动 Agent。退出时启动器返回 0，子进程、回环监听和临时状态均已清理。

- [常规入口](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-monitored-diff/report.json)共 26 条轨迹、2,572 张图，12 项 BLOCKED、3 项 UNVERIFIED。[启用新建的相邻切换](../../../.local/tooltip-parity/evidence/review.ytCJ2e/events-switch/report.json)另有 10 条、1,318 张图，五轮均确认第二控件响应，未确认叠层互斥。两批 118 个阶段的落点、激活、可见和事件检查均通过。右上角响应分别为 Outputs & Sources 和关闭工作区，动作不同。
- Alma 的[菜单单窗原图](../../../.local/tooltip-parity/evidence/review.ytCJ2e/multi-only/more-0-alma-only-30421.png)为 666 × 830 px。按该进程新增的窗口号单独抓取。悬停时出现，移出后消失。[系统合成图](../../../.local/tooltip-parity/evidence/review.ytCJ2e/multi-more/more-0-alma-overlay-30421.png)包含父窗。[Preview](../../../.local/tooltip-parity/evidence/review.ytCJ2e/multi-more-diff/more-0/preview-shown.png)只显示更多。单窗比较器不能验证两个窗口之间的层级。
- [未选中行](../../../.local/tooltip-parity/evidence/review.ytCJ2e/events-idle-row-diff/row-0/preview-shown.png)无错误标记。实际 AX 中心为 `[233.5,250]` pt，按钮提示为更多操作。[Desktop 初始化代码](../../../desktop/src/desktop.rs)第 266–277 行即使在线也会添加两个 `SessionOrigin::Offline` 会话。本次命中的是其中的 `btc-review`。无错误在线行仍未验证。
- [头像选中](../../../.local/tooltip-parity/evidence/review.ytCJ2e/avatar-selected-diff/avatar-0/preview-shown.png)显示主会话。输入草稿后固定选择器[匹配失败](../../../.local/tooltip-parity/evidence/review.ytCJ2e/avatar-draft/blocked.json)。用实际名称另录[有草稿](../../../.local/tooltip-parity/evidence/review.ytCJ2e/avatar-draft-state/0049.png)、[移出](../../../.local/tooltip-parity/evidence/review.ytCJ2e/avatar-draft-state/0066.png)和[独立操作按钮](../../../.local/tooltip-parity/evidence/review.ytCJ2e/avatar-option/0054.png)。未发送这份草稿。
- 在临时库使用本机重命名。83 字符中英混排标题在列表中截断，[行提示](../../../.local/tooltip-parity/evidence/review.ytCJ2e/long-title/0053.png)换成四行并显示状态，[后退按钮](../../../.local/tooltip-parity/evidence/review.ytCJ2e/history-name/0055.png)显示省略号和快捷键。[分组](../../../.local/tooltip-parity/evidence/review.ytCJ2e/row-group/0056.png)显示三个会话。[置顶后](../../../.local/tooltip-parity/evidence/review.ytCJ2e/pinned.png)同名选择器命中两处，驱动拒绝采集。悬停[取消置顶](../../../.local/tooltip-parity/evidence/review.ytCJ2e/unpin/0081.png)，点击后[快捷行消失](../../../.local/tooltip-parity/evidence/review.ytCJ2e/unpinned.png)。重命名后输入框里也出现了重复文本，无法据此判断输入法或应用的原因。草稿只用于观察非空状态。
- Preview 的[外观弹窗](../../../.local/tooltip-parity/evidence/review.ytCJ2e/modal-dark.png)打开时，[后方搜索按钮](../../../.local/tooltip-parity/evidence/review.ytCJ2e/modal-block/search-0-preview/0072.png)未见提示，但有 154,986 px 单级变化。只在临时状态切换到浅色，[五项调查](../../../.local/tooltip-parity/evidence/review.ytCJ2e/light-traces/)中搜索、外点和附件退出端点与初始帧相同，收起和发送分别残留 3,545 和 12,050 px。未改 Alma 外观或系统设置，不能与深色参考配对。

以上额外状态的 `survey` 记录仅供诊断。按原名读取保留的计划与原图，不把它们拼入正式比较。

## 对照条件

从 `dev/desktop` 的 `ea5be225` 切出 `test/desktop-tooltip-parity`。本轮只改验证目录。最终同批记录在 [review.ytCJ2e](../../../.local/tooltip-parity/evidence/review.ytCJ2e/) 下，以下相对证据名均指该目录，另有链接的除外。证据为本机私有文件，仓库不包含窗口截图、状态和原始会话。

- [运行版 Alma](../../../.local/tooltip-parity/evidence/review.ytCJ2e/doctor/alma.json) 为 0.4.3188，Go 修订 `bbcf82136e91e4529b954decbfc8a78fbe6058a4`。检查运行进程映射的文件和 inode，再校验版本与摘要。旧版本只作历史调查。
- [本次 Preview](../../../.local/tooltip-parity/evidence/review.ytCJ2e/doctor/preview.json) 为离线原生 Release 的单独签名副本，使用临时状态。LG ULTRAFINE、2×、1658 × 962 pt、同原点、同显示配置、深色、中文、Reduce Motion 关闭。双侧轮流激活。操作命令在 [Skill](SKILL.md)。
- [第一批续采](../../../.local/tooltip-parity/evidence/paired02/) 中的两条 Preview 软链接跨进程，整批仅供诊断。修正续采时增加进程、窗口和末帧还原检查。`old-process` 传入旧进程的 `series03` 后实际重采。最终 [paired](../../../.local/tooltip-parity/evidence/review.ytCJ2e/paired/) 无链接，两个固定进程各 60 条，含五轮相邻操作，共 9,474 张 PNG。每次有真实无按键移动、实际光标、事件回执、窗口曝光及焦点记录。录制完整度与产品判定分别统计。

## 早期顶栏局部失败

[原始轨迹](../../../.local/tooltip-parity/evidence/review.ytCJ2e/paired/) · [物理差分](../../../.local/tooltip-parity/evidence/review.ytCJ2e/witness/report.json) · [完整比较](../../../.local/tooltip-parity/evidence/review.ytCJ2e/full/report.json) · [搜索原图及差分](../../../.local/tooltip-parity/evidence/review.ytCJ2e/witness/search-0/)

数值均为物理像素。横向偏移为实色区域中心相对实测 AX 中心，间隔为区域上缘到控件下缘。Alma 各行均居中，间隔 14.5。最后一列只统计原位、底色相同、稳定且恢复、至少一端属于该连通填色的 RGBA 差异。其余像素保留在 `full-diff.png`。局部方法只能证明有差异。

| 入口与落点 | FAIL / BLOCKED | Preview 横向偏移 | Preview 间隔 | 每次已确认差异 px |
| --- | --- | --- | --- | --- |
| 搜索中心 | 5 / 0 | +94 | 12 | 8,541 |
| 收起中心 | 5 / 0 | +107 | 12 | 13,118 |
| 搜索左内 12 pt | 3 / 2 | +70 | 12 | 9,045 |
| 搜索右内 12 pt | 5 / 0 | +118 | 12 | 8,499 |
| 搜索上内 12 pt | 5 / 0 | +94 | −12 | 10,076 |
| 搜索下内 12 pt | 5 / 0 | +94 | 36 | 10,094 |

`gpui-pre/src/window.rs:4267–4290` 在锁定的 Ely 修订 `fa389be` 中从指针右侧 1 pt 开始摆放，越界时改向。搜索填色宽 184 px，收起宽 210 px。两者半宽加 2 px 与中心偏移吻合。横向落点移动 12 pt 后偏移同步增减 24 px，纵向落点也会改变间隔。上内点的提示压到按钮。这个现象可以追溯到定位策略。Alma 搜索有描边和独立键帽，Preview 为行内快捷键。没有证据表明字形栅格化必然阻止零差。

旧 [witness03](../../../.local/tooltip-parity/evidence/witness03/report.json) 的 8,724 和 13,388 包含不连通的同色像素。旧算法还可能把阴影选成面板，遇到整幅漂移曾选出高 4 px 的细条。现以最长等色水平段所在的连通域作局部调查，拒绝歧义、整幅漂移、触边及面板内不稳定像素。手工核对原图。该方法对其他结构没有通用保证，尤其不能直接套到 Preview 的 Dock 或纸夹阴影。两轮左内点保持 BLOCKED。

## 搜索滚轮与持续悬停

同一系统窗口截图、同一物理区域 `[310,82,611,149)`，指针停留在两侧各自的搜索按钮中心，鼠标按键均为零。每步等待 1.2 秒。第一轮 `wheel-*-1-*` 原地等待，两侧均与悬停稳态逐像素相同。第 2、3 轮仅增加一次 −30 像素滚轮事件。Alma 相对稳态仍是零差，Preview 两次均变化 14,786 px，与进入前逐像素一致。移出后两侧均恢复。见[参考滚动后](../../../.local/tooltip-parity/evidence/review.ytCJ2e/wheel-alma-2-hold.png)与[候选滚动后](../../../.local/tooltip-parity/evidence/review.ytCJ2e/wheel-preview-2-hold.png)。`replay-*-scroll.png` 的独立前测也有相同差异，随后 Esc 使 Alma 恢复。Preview 在 Esc 前已经消失。首次短等待的 Preview 未建立可见起点，Tab 截图与系统窗口截图采集方式不同，均不用于推断键盘焦点。这些为交互实测，尚未集成至连续帧判定。

### 相同停留时间的滚动对照

在线窗口另做了十条调查。两端各在搜索中心停 2.7 秒。对照组仅停留。在其余四组进入约 1.2 秒时各发一次滚轮，分别按 −30 像素或 −1 行，以系统 HID 或目标进程方式投递。每组在进入前、进入约 1 秒、移出前、移出后比较同端原位 640 × 256 px 的全部 RGBA。滚轮组累计监听值均为 0、17、17，对照均为 0。计数记录回调次数。

| 与本端等时停留对照相比 | Alma 移出前 | Preview 移出前 |
| --- | --- | --- |
| 系统滚动，按像素或行 | 0 px，提示保持 | 38,803 px，提示消失 |
| 直接投给进程，按像素或行 | 0 px，提示保持 | 0 px，提示保持 |

其余三个时刻两端各自与对照均为零差。检查[参考系统滚动](../../../.local/tooltip-parity/evidence/review.ytCJ2e/wheel-survey-alma-hid-pixel/)、[候选系统滚动](../../../.local/tooltip-parity/evidence/review.ytCJ2e/wheel-survey-preview-hid-pixel/0185.png)、[候选进程滚动](../../../.local/tooltip-parity/evidence/review.ytCJ2e/wheel-survey-preview-pid-pixel/0154.png)和[候选停留](../../../.local/tooltip-parity/evidence/review.ytCJ2e/wheel-survey-preview-still/0177.png)。这组与早期 14,786 px 的比较对象、面积和应用状态不同。直接投给进程会漏掉这项系统滚轮差异。

### 等待、失焦与重新激活

把进入前、悬停、移出分别延长至 2.6 秒。在[外侧负例](../../../.local/tooltip-parity/evidence/review.ytCJ2e/long-outside-preview/)中，仅进入前就有 86 帧不同于该阶段末帧，悬停末帧差 95,130 px，最大通道差 1，移出末帧又变回零差。额外等待无法保证稳态。[Alma 搜索](../../../.local/tooltip-parity/evidence/review.ytCJ2e/long-search-alma/)退出后约 1.19 秒才恢复，收起在 2.6 秒后仍残留 64 px。不能把头像区域变化归成提示的退出时长。

两窗交替前置，记录进入前、悬停、失焦、重新激活、移出五张单窗截图。失焦和复焦时不移动指针，每步核对前台窗口号和实际指针位置。[Alma 复焦](../../../.local/tooltip-parity/evidence/review.ytCJ2e/focus-cycle-alma-return.png)后搜索提示仍未出现，面板区域与进入前零差。Preview 在[失焦](../../../.local/tooltip-parity/evidence/review.ytCJ2e/focus-cycle-preview-blur.png)和[复焦](../../../.local/tooltip-parity/evidence/review.ytCJ2e/focus-cycle-preview-return.png)时仍显示搜索提示。五张图只证明采样时刻的状态。连续悬停的安静输入检查与这项有意切换窗口的调查独立。

## 早期完整判定与重复性

`full/report.json` 有 60 项 BLOCKED、21 项 UNVERIFIED。包括缺少对应拖动目录的记录，另见[实际拖动五轮](../../../.local/tooltip-parity/evidence/drag04/report.json)。整块比较包含不同背景和其他控件，局部已证实的 FAIL 仍独立成立。状态不能跨报告相加。`adjacent` 五轮有可见转换，第二锚点和叠层互斥未独立确证。搜索和收起退出时 Alma 分别采到 5–7、6–7 个中间帧，Preview 均为 0。采样不能证明帧间发生了什么。

- [Alma 重复性](../../../.local/tooltip-parity/evidence/review.ytCJ2e/alma.json) 的 110 对三相端点彼此相同。50 对负例记录稳定，60 对正例有未还原像素。搜索底部头像区域残留 110 px，收起还有窗口左上 64 px。收起 10 对闪烁注入因参考周期无效，未确认拒绝。还不能冻结时序。
- [Preview 重复性](../../../.local/tooltip-parity/evidence/review.ytCJ2e/preview.json) 的 100/110 对端点彼此相同，57 对 BLOCKED，53 对 UNVERIFIED。连续同窗另有 [30 对相同端点](../../../.local/tooltip-parity/evidence/review.ytCJ2e/old-steady2.json)，其中 20 对仍有恢复问题。外侧负例曾出现 94,967 px 的单级通道跳变并持续到退出。采集链与应用合成各自贡献仍未分离。没有使用容差。
- [工具控制](../../../.local/tooltip-parity/evidence/review.ytCJ2e/controls.json) 在新录制的搜索与外侧样本上拒绝 32 个注入错误，同源对照 2 个符合预期。`skip2.json` 证明 `--cases outside,adjacent` 不再跳过相邻切换返回成功。`repeat-old2.json` 保留初始帧不同、持有和退出相同的同版阻塞，避免误报位置。`legacy-full` 记录受阻条件下未归因的信号。
- [顶栏局部控制](../../../.local/tooltip-parity/evidence/review.ytCJ2e/top-controls3.json) 和 [Dock 与纸夹控制](../../../.local/tooltip-parity/evidence/review.ytCJ2e/lower-controls3.json) 分别用 Alma 第 0 轮与 1–4 轮比较。16 组局部底图、位置、稳态和还原一致。每组都能拒绝修改中心像素一个颜色等级、进入稳态后闪退一帧和退出末帧仍显示。首次报告 `top-controls.json`、`lower-controls.json` 未准确归因残留，修正后先按参考位置查退出。第二批 `*controls2.json` 通过原两项，第三批扩展了闪烁注入。局部控制不授予整帧或产品通过。

## 其他入口和独立复核

| 真实路径 | 实测边界 |
| --- | --- |
| 顶栏和浮层 | [⌘K 与 Esc](../../../.local/tooltip-parity/evidence/ui04/) 显示 Alma 全局命令面板与 Preview 会话搜索。曾丢一次中性点回执，补采保留在 `ui04/recheck`。历史可用、关闭搜索、精确热区边界和重新激活瞬态尚未全部判定。 |
| 底栏 | `menu-alma.png`、`menu-preview.png` 为菜单实拍。Alma 更多悬停会打开独立浮窗，原移出点被覆盖。`menus` 改用无遮挡移出点后双侧各录三轮，单窗采集仍不含独立浮窗。计数不同。后台任务与最近访问分开记录。 |
| 个人头像和行操作 | [Alma 头像](../../../.local/tooltip-parity/evidence/entry-diff03/avatar-0/alma-shown.png) 显示名称。早期使用 Desktop 自带 Core 时导航返回 404，切换已有后端后返回 200。合成回环实例拍到[主会话与更多操作](../../../.local/tooltip-parity/evidence/diag-survey04/)和[停止生成](../../../.local/tooltip-parity/evidence/diag-stop04/)，同时有会话错误。比较器拒绝合成实例。已补录真实在线行菜单，同态和状态点仍受阻。 |
| 编辑区 | `dock-diff` 可见添加文件和添加附件，文案、位置、背景不同。[输入法候选](../../../.local/tooltip-parity/evidence/run.68Rwkl/ime/)与[确认后草稿](../../../.local/tooltip-parity/evidence/run.68Rwkl/typed/)只在本次离线 Preview 操作，未发送。模型、排队和上传尚未形成可比对照。 |
| 工作区 | `dock-series` 记录两端浏览器各五轮。Alma 有 ⇧⌘J，Preview 没有。右边缘 Outputs & Sources 与关闭工作区动作不同，未视为对应入口。 |

[独立复验](../../../.local/tooltip-parity/evidence/run.sSTPEa/summary.md) 由未参与实现的验证者重新编译驱动并接入两扇原生窗口。共 12 条新轨迹、642 张原图。复现搜索右偏 94 px、浏览器缺键帽、附件文案不同和负例跳变。主会话以修正后的局部算法重放其原始搜索记录，见 `independent/report.json`。独立验证对象是修改产品前的构建，后续工具修订由主会话复测。

## 修订后独立复验

[第二次复验](../../../.local/tooltip-parity/evidence/run.cjgepi/summary.md)使用新编译驱动和新进程，实录 76 条、3,577 张原图。74 条通过窗口和输入检查。纯采集约 4 分 20 秒，证据约 132 MiB。首批[键盘焦点原图](../../../.local/tooltip-parity/evidence/run.cjgepi/probe-visual-top.png)显示未进入时已经有新建提示，悬停搜索后切回新建。旧 `mutate.py` 在这一前态仍返回 0。修正后先用同轮中心正例和外侧负例检验可分离的面板、初始画面和整段负例。相同原图现在返回 [BLOCKED](../../../.local/tooltip-parity/evidence/review.ytCJ2e/precheck-run.cjgepi.json)。[主会话冷启动](../../../.local/tooltip-parity/evidence/review.ytCJ2e/precheck-run.68Rwkl.json)和[五轮批次](../../../.local/tooltip-parity/evidence/review.ytCJ2e/precheck-review.ytCJ2e.json)仍通过 32 项注入和两项对照。这个检查不能排除所有静止浮层，采集前仍须亲核。

焦点样本中 [12 组局部控制通过，搜索 4 组受阻](../../../.local/tooltip-parity/evidence/run.cjgepi/panels.json)。[清除焦点后的搜索](../../../.local/tooltip-parity/evidence/run.cjgepi/focus-recheck/rejection/report.json)再次右偏 94 px，差 8,541 px。带焦点的收起样本只能确认 9,403 px，不能与无焦点的 13,118 px 混用。新版拒绝[旧相邻轨迹](../../../.local/tooltip-parity/evidence/review.ytCJ2e/old-ax2/report.json)缺失的第二锚点。独立验证者[重录五轮](../../../.local/tooltip-parity/evidence/run.cjgepi/cross-switch/report.json)中四轮观察到按钮响应，一轮缺回执。主会话另录[无焦点相邻切换](../../../.local/tooltip-parity/evidence/review.ytCJ2e/clean-switch-report/report.json)和[精确边界](../../../.local/tooltip-parity/evidence/review.ytCJ2e/clean-boundary/)。距中心 13 pt 时两端左、上显示搜索，右、下未见搜索提示。Preview 右、下存在全幅漂移，不能用肉眼观察替代零差。手势按连通域[复算五轮](../../../.local/tooltip-parity/evidence/review.ytCJ2e/drag-ax2/report.json)每轮确认 13,118 px 不同。

## 真实隔离 Core

Desktop 自带 Core 的 404 原因是 `src/adapters/http/api.ts` 没有导航 GET 分支。现有后端工作树提供该路由。[第一次探测](../../../.local/tooltip-parity/evidence/review.ytCJ2e/core-probe/core.json)使用当时带本地修改的 `d48e5d6e`。[正式实操](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online/launch.json)启动时为 `239108a0`，`src` 无本地修改。回环 Core 在全新临时库返回 200，个人主会话和一个隔离会话均为零消息。仅启动 Core 和[同一签名 Preview](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-doctor/preview.json)。两次均未修改后端代码。

- [双侧头像](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-entries/avatar-0/)实拍分别显示 Alma 和主会话。前者向上，后者在指针右下。Alma 使用坐标，Preview 使用整行 AX，尚不能证明头像本体几何等效。
- [在线相邻切换](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-switch/report.json)五轮均确认两个锚点，第二按钮各有 2,284 和 2,656 px 变化。两端分别为新建聊天和新建会话。文案不同，叠层互斥和完整动效仍为 UNVERIFIED。
- [隔离复盘行](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-entries/online-row-0/preview-shown.png)显示更多操作。切换选中行后再拍[未选中状态](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-draft-diff/online-row-0/preview-shown.png)。[菜单打开](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-row-menu.png)后有五项，按 [Esc](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-row-dismiss.png) 后 AX 菜单项消失。[行情未启用](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-initial.png)导致 `online.rs:760` 的 `market_error`，`navigation/view/rows.rs:114` 将其计入会话出错。关闭工作区再新建会话仍出现。该批未得到无错误的普通行，后续另录无错误标记的未选中行。
- Preview 的[普通草稿](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-draft-diff/draft-0/preview-shown.png)提示含换行说明和 ↵，[展开草稿](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-expanded-diff/draft-0/preview-shown.png)显示 ⌘↵。点击后仅进入[本机临时库等待处理](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-local-receipt.png)，未启动 Agent 或外发。[停止生成](../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-pending/blocked.json)的 AX 匹配数为零。收件状态无法证明真实推理、排队或取消。已核实本轮子进程退出、端口关闭和临时状态清理。

## 构建与检查

在 `test/desktop-tooltip-parity` 上，产品源代码沿用 `dev/desktop` 的 `ea5be225`。`59f7b41d` 修改验证工具。在 `desktop` 下执行 `mise exec -- cargo build --release --locked --bin hrafn-desktop --quiet` 成功。`codesign --verify --deep --strict` 通过。[试点归档包](../../../.local/tooltip-parity/evidence/drift01/Hrafn%20Preview.app/)保留的是修复前实现。使用 [Skill 的启动与核验步骤](SKILL.md#launch)运行，避免读入日用状态。构建与验签不代表视觉通过。

`mise exec -- pnpm check` 第四轮六组共 2,043 项通过。停止采集后第五轮退出 1。前五组通过 604 项，场景组输出 1,438 项通过、`fail 0`，同时列出 `tests/scenarios/core-telegram.test.ts:263` 的健康消息置顶场景未通过。该轮输出过滤没有保留取消数和完整错误栈。按名称单跑该项通过，`mise exec -- node --import tsx --test tests/scenarios/core-telegram.test.ts` 全文件 27 项通过，零取消。更早的恢复组和模拟审批预检也出现过失败，分别串行重测 14 项和单跑 1 项通过。未证实这些问题的成因，未改测试、后端或超时设置。单跑结果不覆盖最后一次全仓退出码。

## 复用建议

同一签名核验、窗口身份检查、输入驱动、分相位录制和原图保留可用于多个 Tooltip。每个新入口要提供两侧真实状态、选择器、采样区域、可安全移出的位置及动作语义。独立浮窗需要单独捕获。动态背景、模型富内容和缺键帽需要专用断言。[独立复验](../../../.local/tooltip-parity/evidence/run.gIyj4I/summary.md)表明，切换到浏览器和纸夹时无需改驱动。要自动判定缺键帽、文案和方向，仍得增加入口对应的期望值，核实底图与状态。第二轮独立复验的 76 条轨迹约用 4 分 20 秒、132 MiB，只可作为当次采集成本。

对后续组件的判断仅为推断。Sidebar 还要检查列表重排、选中和滚动恢复。Chat View 需要可重放的消息序列、流式更新与滚动锚点。Composer 要记录输入法候选、光标和发送状态。Workspace Dock 要检查折叠、溢出、跨窗口层级与边缘避让。以上场景都不能直接沿用 Tooltip 的连通填色比较，也没有跨组件通过的实测依据。

两个可用显示器均为 2×，内屏 1470 × 956 pt 放不下本轮 1658 × 962 pt 对照窗口。浅色、异缩放、开启 Reduce Motion、多行长文本、动态内容、四向强制翻转与裁剪尚无完整配对。其余位置见[逐项清单](locations.tsv)。完整验收还需要双端同态的正常会话与生成状态、相同显示和主题条件、可复现的完整交互证据。没有改动后端、正式数据或其他组件。
