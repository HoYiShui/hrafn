# Phase 0 实机迁移记录

2026-12-29。本页接续[修前验收报告](results.md)。[逐行为准入](baselines.md)已取代整组件前置。未完成项与缺陷都保留。当前结论为产品 **FAIL**，尚不能用这套工具自动验收整组件。

## 第七版原生包 · fe130e3c

[隔离 Preview](../../../.local/tooltip-parity/Hrafn%20Preview.app/)及[启动身份](../../../.local/tooltip-parity/evidence/anchor07/launch/launch.json)。遵循 [Launch](SKILL.md#launch) 以临时状态启动，勿指向正式 Core。所有本地证据均在 `.local/tooltip-parity`，不随仓库分发。[迁移表](migration.tsv)按文件、行号、动作与变体双向校验，旧 75 行和新 75 行均覆盖。旧有 74 处实际调用和 1 处延时覆盖。当前 71 处 `desktop_tip` 含浏览器共用包装，另有 4 个浏览器调用。静态扫描没有证明这些入口的全部业务状态。

- **Visual FAIL**。[第七版位置和原始稳定画面](../../../.local/tooltip-parity/evidence/anchor07/native-report/report.json)与第五版主样本同值。搜索五处水平居中，固定采集区域 640 × 256 全图仍差 84,213，连通实色反例 549，垂直距离少 0.5。收起全图 51,324，局部 1,237，主体宽少 1。区域全图包含底图，不能全算作提示差异。另见[三相比较](../../../.local/tooltip-parity/evidence/anchor07/full/report.json) 12 BLOCKED、79 UNVERIFIED，含并未录制的轮次。这是历史配置的覆盖输出，不以其轮数作验收条件。
- **Interaction 存在差异**。[离线](../../../.local/tooltip-parity/evidence/anchor07/native/)、[在线](../../../.local/tooltip-parity/evidence/anchor07/online/)、[草稿](../../../.local/tooltip-parity/evidence/anchor07/draft-bound/)、[新增原窗](../../../.local/tooltip-parity/evidence/anchor07/extra/)分别有 53 / 8 / 1 / 6 条，合计 4,607 张原始采样图、208 个输入阶段均命中且零干扰。另两次草稿在[移出](../../../.local/tooltip-parity/evidence/anchor07/draft/draft-0-preview/trace.json)或[进入](../../../.local/tooltip-parity/evidence/anchor07/draft-clean/draft-0-preview/trace.json)检出两个事件，原样保留 BLOCKED。重新绑定同版进程和原计划后完整三相零干扰，仍只有单侧证据。[离线其他入口](../../../.local/tooltip-parity/evidence/anchor07/entries/report.json)有 17 BLOCKED、4 UNVERIFIED。纸夹残留 312 / 0。在线[相邻切换](../../../.local/tooltip-parity/evidence/anchor07/online-switch/adjacent.json)实测两端第二锚点有响应，未能排除参考端恢复残留。搜索 Esc 已恢复提示，但按钮仍未高亮。最近访问与后台任务保持各自语义，不能作为同一动作。
- **Motion 未通过验收**。[第七版采样](../../../.local/tooltip-parity/evidence/anchor07/motion.json)搜索退场区间 171.7–256.1 / 91.8–154.6 ms，区间分离。最大采样间隔 48.4 / 41.7 ms。旧工具无法可靠识别中段时钟变化。未证明缓动曲线、连续变化轨迹、实际呈现节拍与减少动态效果一致。
- [历史问题实拍](../../../.local/tooltip-parity/evidence/anchor07/extra/history-review.png)控件 y=77 pt，长文向下翻转，320 pt 内中英混排六行。终态内容以实际历史行显示为准。原生输入的文本曾重复，不能把键入的短字符串当成最终消息。[头像操作区域](../../../.local/tooltip-parity/evidence/anchor07/extra/avatar-review.png)只见更多操作。均未获得同内容、同布局的 Alma 正例。
- 真实 WebKit 实点新标签，AX 关闭按钮从一个到两个，地址框获焦。首次地址输入重复，未加载目标，改用整段 Unicode 输入。回环两页 [Local one](../../../.local/tooltip-parity/evidence/anchor07/web-local.png) → [Local two](../../../.local/tooltip-parity/evidence/anchor07/two-loaded.png) → [后退](../../../.local/tooltip-parity/evidence/anchor07/web-back-enabled.png) → [前进](../../../.local/tooltip-parity/evidence/anchor07/web-forward-enabled.png) → [刷新](../../../.local/tooltip-parity/evidence/anchor07/web-reload-enabled.png)，分别核对 AX 页名、启用切换及刷新发出的新 GET。回环服务已关。[逐帧观察](../../../.local/tooltip-parity/evidence/anchor07/extra/browser-onset.png)中禁用后退曾于 552.4–581.4 ms 采到提示，随后消失，实点留在原页。启用后退、前进、刷新在 523.0–559.0、550.7–580.7、537.5–569.9 ms 首次采到大面积变化。[只取末帧](../../../.local/tooltip-parity/evidence/anchor07/extra/nav.png)会漏掉禁用闪现。是否与页面状态切换有关未定。
- 同一包[生成中悬停](../../../.local/tooltip-parity/evidence/anchor07/online/stop-0-preview/0042.png)和[离开后仍在生成](../../../.local/tooltip-parity/evidence/anchor07/after-hover.json)。实际点击后[界面已停止](../../../.local/tooltip-parity/evidence/anchor07/terminal.png)，[同一临时库](../../../.local/tooltip-parity/evidence/core-conditions/gui-seventh/confirmed-stop.json)核实上游 HTTP 200 后 aborted、模型 `generation_stopped`，Agent Run `succeeded`，零账户。预览端停止路径可用，不能推断模型正常完成或 Alma 生成态一致。

## 产品与实测差异

深色 LG UltraFine 2×，窗口 1658 × 962 pt。两端分别激活，原坐标不平移。下表单位为物理像素。局部列只包含原底图相同、至少一端为连通实色的反例。它能证明不等，数值不代表组件总差异。原图、全幅差图、输入、时间区间、局部拒绝结果均在各轮证据目录。

| 构建与原始报告 | 搜索中心差 | 收起差 | 搜索中心水平偏移 | 收起水平偏移 | 搜索实色主体 | 收起实色主体 |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| Alma 0.4.3188 | — | — | 0 | 0 | 190 × 50 | 213 × 50 |
| [修前五轮](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored-fill/report.json) | 8541 | 13118 | +94 | +107 | 184 × 55 | 210 × 55 |
| [首版](../../../.local/tooltip-parity/evidence/anchor01/report/report.json) | 7395 | 7881 | +0.5 | −0.5 | 181 × 51 | 203 × 51 |
| [第二版](../../../.local/tooltip-parity/evidence/anchor02/native-report/report.json) | 731 | 1279 | −0.5 | +0.5 | 191 × 51 | 213 × 51 |
| [全调用迁移第三版](../../../.local/tooltip-parity/evidence/anchor03/native-report/report.json) | 731 | 913 | −0.5 | −0.5 | 191 × 51 | 213 × 51 |
| [第四版](../../../.local/tooltip-parity/evidence/anchor04/native-report/report.json) | 1290 | 1761 | −0.5 | −0.5 | 189 × 49 | 211 × 49 |
| [第五版](../../../.local/tooltip-parity/evidence/anchor05/native-report/report.json) | 549 | 1237 | 0 | 0 | 190 × 50 | 212 × 50 |

- [首版实拍](../../../.local/tooltip-parity/evidence/anchor01/native/)把浮层绑定到真实按钮并加入键帽。搜索左右内点原先会随指针偏到 +70 和 +118，上下间距曾为 −12 和 36。修后三批各自在中心、左、右、上、下内点的横坐标一致。实色区距控件下缘第三版 14，Alma 14.5。位置仍 FAIL。
- [第二版实拍](../../../.local/tooltip-parity/evidence/anchor02/native/)切换到 Ioskeley Mono，使用随应用打包的 OFL 字体，加入独立动画、失焦和按下处理。首版无过渡，第二版搜索有 6/8 个进退中间帧，对照有 7/8 个。帧数不能证明每帧的曲线、透明度或时长一致。主体 RGB 两端均 28/29/41。键帽背景首版 34/36/47，第二版 37/40/55，参考 38/40/55。色差仍 FAIL。
- [第三版实拍](../../../.local/tooltip-parity/evidence/anchor03/native/)改用实际浮层大小计算翻转和边距，避免 `Anchored` 整点取整。搜索和收起采样全幅原坐标分别差 85,811 和 52,160，包含不同底图。对照[搜索局部差](../../../.local/tooltip-parity/evidence/anchor03/native-report/search-0/fill-diff.png)与[全幅差](../../../.local/tooltip-parity/evidence/anchor03/native-report/search-0/full-diff.png)。搜索正文笔画范围按同一 RGB 红通道大于 66 的剖面观察，参考 y101–120，Preview y99–119，键帽文字参考 y102–115，Preview y104–117。剖面只辅助定位，判断继续按全部原像素。未证明引擎固有限制。

- 第四版使用半透明 Muted 叠加后，实拍键帽底色达到 38/40/55。合并后除半的内边距取整反而使两项局部差异上升。第五版分别处理两边内边距和正文、键帽基线。搜索五落点局部差 549，全幅 84,213。收起局部差 1,237，全幅 51,324，局部比第三版多 324。两项相对各自控件下沿 14，参考 14.5。搜索实色区 y85–134，参考 y86–135。收起左端 x135，参考 x133。AX 的收起原点 x107.5 pt，参考 x106.75 pt，两端顶栏 y9.5 和 9.75 pt。`chrome.rs` 声明高度 45.5，GPUI 的实际布局和 AX 边界落在设备像素上。单移浮层会改变相对控件的判定。还不能证明字体栅格、圆角边线和阴影差异是引擎固有。见[搜索全幅差](../../../.local/tooltip-parity/evidence/anchor05/native-report/search-0/full-diff.png)、[收起局部差](../../../.local/tooltip-parity/evidence/anchor05/native-report/toggle-0/fill-diff.png)。

## 三类结果

| 类别 | 直接证据与边界 |
| --- | --- |
| Visual | **FAIL**。上表对应原位差分反例。另见[原始三相比较](../../../.local/tooltip-parity/evidence/anchor05/full/report.json)。未采到的轮次仍保留缺项，不能按整批成功计数。 |
| Interaction | 第五版[原始离线记录](../../../.local/tooltip-parity/evidence/anchor05/native/)共 53 条、3,146 张，161 个阶段分别激活，均命中、未遮挡，落点等于计划，零按键及滚轮。只证明输入送达。[其他入口](../../../.local/tooltip-parity/evidence/anchor05/entries/report.json)17 项 BLOCKED，4 项 UNVERIFIED，含单侧记录。[相邻切换](../../../.local/tooltip-parity/evidence/anchor05/switch/adjacent.json)第二个控件已命中，离线新建与参考可用状态不同。 |
| Motion | [逐样本信号与时钟](../../../.local/tooltip-parity/evidence/anchor05/motion.json)显示搜索稳定区间参考 161.3–211.7 ms、目标 121.4–184.0 ms，退出参考 145.6–200.7 ms、目标 99.4–168.7 ms。收起首次变化及消失区间、搜索上内点首次变化区间分离。搜索最大采集间隔 29.1 / 37.4 ms。不能用重叠证明等时或用不重叠直接归因渲染，需查显示提交、缓动、轨迹、连续切换与中断恢复。没有减少动态效果开启时的双窗实测。中间帧没有像素相等要求。 |

## 输入与业务状态

- 按系统 HID 派发滚轮，按窗口实际回执保留每次事件的时间和两种轴增量。初次按一次投递只会产生一次回执的假设失败。两侧一次实际投递对应 17 个滚动事件，系统把发送的负增量转成正值。[第二版事件](../../../.local/tooltip-parity/evidence/anchor02/gestures4/events.json)和[第三版事件](../../../.local/tooltip-parity/evidence/anchor03/gestures/events.json)记录滚动与静止、焦点各五张全窗帧。第二版搜索原始 640 × 256 区内，滚动后的两次观测与同端静止对照均零差，修前 Preview 相差 38,803。两侧失焦和复焦均收起提示，Preview 按钮高亮仍在，底图红通道由 23 变成 24。见[双窗焦点五态](../../../.local/tooltip-parity/evidence/anchor02/focus-tile.png)。
- [第三版其他入口](../../../.local/tooltip-parity/evidence/anchor03/entries/report.json)中，纸夹实拍已显示[添加文件](../../../.local/tooltip-parity/evidence/anchor03/native/attachment-0-preview/0065.png)，保留原控件无障碍名称。参考残留待分离。Dock 仍为[浏览器](../../../.local/tooltip-parity/evidence/anchor03/native/dock-0-preview/0067.png)，Hrafn 无相同快捷键绑定。最近访问和后台任务不配对。浏览器从[空白页](../../../.local/tooltip-parity/evidence/anchor03/browser.png)实点新增[第二页](../../../.local/tooltip-parity/evidence/anchor03/browser-two.png)，地址栏获焦，Shift+Tab 到关闭页，后退、前进、刷新处于 AX 禁用。未覆盖标签页上限和含真实页面的前进后退。
- 原生 Preview 的个人头像需要隔离 Core。修前实测[正常在线行](../../../.local/tooltip-parity/evidence/core-conditions/gui-pre/clean-row/online-row-0-preview/0077.png)和[物理点击后已停止生成](../../../.local/tooltip-parity/evidence/core-conditions/gui-pre/stopped.png)。另轮悬停中生成已结束，[末帧](../../../.local/tooltip-parity/evidence/core-conditions/gui-pre/stop-0-preview/0074.png)为发送提示，不算停止提示。临时 Core 账户数为零，公开 BTC 1h 历史返回 200、100 根。WebSocket 仅看到 connecting 的时候不认定为实时。Provider 存储仅在启动器内存中，原生模型通过本机服务运行。[清理记录](../../../.local/tooltip-parity/evidence/core-conditions/gui-pre/facts.json)。
- [原始提交与双路采集复算](../../../.local/tooltip-parity/metal-probe/runs/run.k0kGbcHp/drift-analysis.md)核对 191 对全帧和四张 GPU 纹理。静止时 CG 整窗变化 1,079,336，外点和前进区域分别变化 94,967 和 109,062，SC 同期零差。该变化不依赖新的已观测 GPUI 提交。WindowServer、截图取样与颜色转换贡献无法再从这批证据分开。诊断包不参与原生通过判定。

## 复核、失败对照与修正

- [第五版独立复核](../../../.local/tooltip-parity/evidence/anchor05/independent/PRODUCT-HANDOFF.md)重新采了 26 条、1,737 帧、84 阶段，核实修前 +94 / +107、第五版 549 / 1,237。独立颜色区域法得到 590 / 1,382，两者统计集合不同，均证明非零。其他证据包括[纸夹与 Dock](../../../.local/tooltip-parity/evidence/anchor05/independent/pixels-fresh/measurements.json)。纸夹上方间距 8.95 / 14。第五版纸夹移出残留 Alma 180、Preview 0。跨入口暂不通过。
- [反例](../../../.local/tooltip-parity/evidence/anchor05/controls.json)34 个与 2 个对照符合预期。[独立新增测试](../../../.local/tooltip-parity/evidence/anchor05/independent/tool-audit-complete.json)保持图像顺序，仅改六个中间时间戳，旧比较器仍报 PASS。原始工具和基准保留，暂停它的动效及整组件放行用途。新 `motion.py` 不授予 PASS，[故意传入第四版](../../../.local/tooltip-parity/evidence/anchor05/wrong-motion.json)被拒。另一次 Sonnet 静态席位因服务余额不足返回 403，没有计作独立意见。
- [主会话第五版退出中断](../../../.local/tooltip-parity/evidence/anchor05/interruption/)两端在实际 104.28 / 87.57 ms 后重入，回稳相对自身原悬停图均零差。最后退出对起始全幅 Alma 110、Preview 0。第五版[滚轮与复焦](../../../.local/tooltip-parity/evidence/anchor05/gestures/events.json)显示两种滚动与静止对照在搜索区 640 × 256 内均为零差。复焦相对静止中性，Alma 0，Preview 2,612。
- 第三版在途[SSE 请求](../../../.local/tooltip-parity/evidence/anchor03/inflight.json)中悬停拍到[停止生成和 Esc](../../../.local/tooltip-parity/evidence/anchor03/online/stop-0-preview/0032.png)，移出后[仍在途](../../../.local/tooltip-parity/evidence/anchor03/after-hover.json)，再实际点击。界面[已停止生成](../../../.local/tooltip-parity/evidence/anchor03/terminal.png)，[同一临时库](../../../.local/tooltip-parity/evidence/core-conditions/gui-third/confirmed-stop.json)中模型调用为 `failed / generation_stopped`，上游 aborted，Agent Run 正常收尾 `succeeded`，不是 Run 状态为 `stopped`。[资源清理](../../../.local/tooltip-parity/evidence/core-conditions/gui-third/facts.json)确认账户 0、100 根历史、实时通道仅 connecting、临时状态已删。修前 GUI 的同轮数据库没有保留，不能用另一轮停止结果替代。
- [第五版实点](../../../.local/tooltip-parity/evidence/anchor05/main-click/)、[第六版](../../../.local/tooltip-parity/evidence/anchor06/main-click/)与[第七版](../../../.local/tooltip-parity/evidence/anchor07/main-click/review.png)在搜索上按下、释放、Esc，不移动鼠标。第六版只在搜索弹层打开时卸载顶栏提示，仍差 8,592。GPUI 的 `HitboxId::is_hovered` 默认在最后一次输入为键盘时返回 false。第七版仅搜索提示使用 `InputModalityIndependent`。Esc 后提示区与自身悬停的差异两端均 0，与中性均差 8,592。控件区域 x=[389,441)、y=[20,71) 参考恢复高亮，目标与自身悬停差 2,574，与中性相同。弹层为命令面板和会话搜索，功能与焦点尚不能判一致。

## 第七版独立结论与剩余条件

[独立复验报告](../../../.local/tooltip-parity/evidence/anchor07/independent/PRODUCT-HANDOFF.md)的 32 个本地链接由主会话复查。验证者实操在线包，新增 10 条、686 张、32 阶段，另有 10 张全窗点击截图。[独立原位计算](../../../.local/tooltip-parity/evidence/anchor07/independent/hover-pixels/measurements.json)重现搜索与收起主体垂直距离和宽度差，同底图颜色区域差为 590 / 1,382。使用各自的像素集合，不把它们与连通区域结果串成同一趋势。左外点本轮 132 张无变化，正例已见提示。相邻切换有 4 / 5 个新旧信号同时出现的采样，末帧已切换。[Esc 扩展提示区与按钮分开复算](../../../.local/tooltip-parity/evidence/anchor07/independent/search-click-pixels.json)再次证实提示恢复、按钮未恢复。独立方核对了停止原图与 JSON，临时库已经移除，不能二次查库。

| 范围 | 已核实与剩余条件 |
| --- | --- |
| 输入与历史 | [两端各 10 个事件](../../../.local/tooltip-parity/evidence/anchor07/press-return/receipt.json)。按住搜索移出再移回均保持隐藏。随后在 (100,557) 按下再拖入搜索，参考维持隐藏，目标显示。另一次 (124,70) 起拖至收起[两端都显示](../../../.local/tooltip-parity/evidence/anchor07/drag/check.png)。这两项触发控件及历史不同。第一轮参考被遮挡，激活后补采。快捷键、快速点击、跨窗、菜单遮挡、行滚出和完整禁用矩阵仍需配对。 |
| 主题与显示 | [浅色第七版](../../../.local/tooltip-parity/evidence/anchor07/light/search-0-preview/0046.png)在全新临时目录加载，八条单端轨迹。Alma 主题会持久化，未证实独立数据路径。两块显示器均 2×，1× 模式 81 / 141 和开启减少动态效果会改共享设置。需可隔离的参考端或已处于相应模式的设备。既有窗口边、屏缘和长文翻转只证明各自样本。 |
| 多状态覆盖 | 保存[逐入口状态与原因](locations.tsv)，未整体确认纯对话创建、头像在线点、分组内嵌按钮、底栏空白、动态时间线、图表专用动作、同轴屏缘、混排裁剪与键盘焦点。搜索面板功能范围不同，不能将背景或按钮差都归给字体。没有可以自行放行的引擎例外。 |
| 隔离 Core | [深色实例](../../../.local/tooltip-parity/evidence/core-conditions/gui-seventh/facts.json)仅查启动时刻。另一个[浅色实例](../../../.local/tooltip-parity/evidence/core-conditions/gui-light-seventh/facts.json)用同包从只读实时接口每两秒观察，先 2 次 connecting，随后 13 次 live。证明该次连接进入实时状态，不回填早先记录。账户数均 0，4 个进程已退出，`lsof` 核对 61932、61933、59422、59423 均无监听，两个临时状态目录不存在。 |
| 仓库检查 | `cargo fmt --check`、锁版 release、签名校验通过，桌面 224 通过、2 忽略。[全仓第七版](../../../.local/tooltip-parity/evidence/anchor07/check.log) 2,042 / 2,043，`watch-market.test.ts:637` 等待模型超时。[原例与两条 Testnet 串行](../../../.local/tooltip-parity/evidence/anchor07/isolated.log) 3 / 3，[Watch 文件](../../../.local/tooltip-parity/evidence/anchor07/watch-market.log) 7 / 7。早先[七项失败](../../../.local/tooltip-parity/evidence/anchor03/check.log)含 legacy cancels，[串行](../../../.local/tooltip-parity/evidence/anchor04/isolated.log) 7 / 7。[第五版](../../../.local/tooltip-parity/evidence/anchor05/check.log) 1900 ms 预检失败，第七版同例通过。未改后端断言或超时，失败根因未定。 |

## 适用边界

可复用运行文件、PID、窗口、显示器和签名绑定，AX 双锚点，输入监视，原图留存，严格位置和差分拒绝，以及分项冻结和归档。还不能自动判断异底图下的完整 Tooltip、动态内容、跨窗口菜单、字幕与遮挡。下一阶段 Design System 需增加语义配色与主题组合、字体回退与字重、设备比例、各组件状态和动画曲线的配置。初估一个简单控件需要半天到一天配置选择器、状态与差分断言，复杂动效或跨窗口再加一到三天用于事件见证和反例验证，不含产品实现与等待环境的时间。实拍成本按每条轨迹实际耗时和覆盖条件相乘，不把某个轮数定为准入门槛。Sidebar 还需树节点的稳定选择器、展开与折叠两套边界、滚动容器可见范围、选中与焦点、动态标题及多窗口菜单见证。按 19:21 确认的路线，Phase 0 交 Product 复核后由 Product 续派。
