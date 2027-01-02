# Desktop 实机迁移与联合复验

2026-12-29。本页接续[修前验收报告](results.md)。[逐行为准入](baselines.md)已取代整组件前置。未完成项与缺陷都保留。当前结论为产品 **FAIL**，尚不能用这套工具自动验收整组件。

## 联合复验 · 2026-12-30 北京时间

### 前台交互和跨页归因 · joint52

**产品、视觉、Tooltip、Topic + Watch 仍 FAIL，Motion 未验完。** [复核索引](../../../.local/tooltip-parity/evidence/joint52/README.md)按构建区分候选、终版、隐藏 Metal 与独立离屏实验。签名产品 `d77d75e6`，最后生产代码变更 19:35:51。工作区回放修订 `facf90c7` 不改变产品。

- `d77d75e6` 让底栏控件在开始收起时退出，保留等高空间。修前约 222 ms 仍可见，修后两次第二张采样画面都已消失。反向恢复后三行会话和四个底栏按钮边界不变。[前后对照](../../../.local/tooltip-parity/evidence/joint52/collapse.jpg)每两行依次为参考、修前、修后。签名终版另验 37 个长稿位置、组字、边缘收件及跨页触顶，原始差点全部保留。

- `258bf76e` 修正搜索焦点与可访问边框。鼠标点击后 Esc 回按钮，⌘K 后 Esc 回输入框。`8c38d686` 和 `f26d105c` 修按住切窗后误开，保留正常首击和隐藏窗口合法点击。按系统收件前后 AX 与实际指针对照，除快速打断外，参考 9 次符合释放前边界，终版 8 次可判均符合，另 1 次回弹越过指针，保留未判。蓝色焦点环、提示和节拍未过。
- 侧栏两次反向恢复，三次展开后 Esc 回输入框。减弱动效仅验进程内开关，两次侧栏即时帧和稳态帧全窗同像，未证实系统开关及每次刷新。原修饰键采样失败和隐藏侧栏点击首败均保留。
- 长稿在 `258bf76e` 的 37 个位置顶缘与行带数均对齐，三处残边和“先写中”断行修复。终版实机手滚、改字、删除、稿首稿尾及输入法 Esc 撤销有原图。候选窗纵向差 1 pt。编辑器和工作区 Metal 分别有 95、88 条 PASS，独立导航集成另过。WebKit 本地文章缩放及切回保稿通过。
- [终版前台](../../../.local/tooltip-parity/evidence/joint52/footer-audit.json)与旧后台同 272 个增量，17 帧绘图区和两轴逐帧相同，整窗另有顶栏 2019 个差点。首次八段往返 192→249→192 根，光标保持 12 月 27 日 00:00 UTC。第 11 页 24 根、第 12 页空，触顶续滚四段无变化，首反向有效。前台为系统事件，未由物理手轮操作。范围用实际事件和冻结行情复算。
- 首尾跨页两轴零差，原 5363 个有符号 RGBA 差保留并逐点复核。独立原生 Metal 单换仅 104 响应 4803、仅 52 响应 559、双响应 1。转回原 ICC 后严格精确 4308、幅度不同 1043、漏 12、额外 13，峰值残差 2。独立色样覆盖 5325，余 38 缺样。未判渲染等价，未限制历史。原 194、125 分组及三个非加性点见索引。

**本批验证。** `d77d75e6` 于 19:38:19–19:52:41 执行默认 `mise exec -- pnpm check`，2043/2043，通过 [563 份摘要核验](../../../.local/tooltip-parity/evidence/joint52/footer-source.sha256)。Rust 主测试 274 过，BEA 专项样本缺失 1 忽略，独立导航忽略项已另行实跑通过。首轮 `258bf76e` 期间改码，2039/2043，保留三处超时及一次预检延期。中间两轮虽各过 2043 项，均有源码变化，第三轮摘要核验退出 11。签名原图可直接读出[时间标记](../../../.local/tooltip-parity/evidence/joint52/axis-time.png)和[价格轴](../../../.local/tooltip-parity/evidence/joint52/axis-price.png)，精确端点仅复算。迁移表 82 行覆盖 77 处静态提示及 5 个其他入口。系统减动、逐刷新呈现、异 DPI、深色同域、完整浏览器退场与联合权限负例等仍待验证。

### 签名复验与交付 · joint51

**产品、视觉、Tooltip、Topic + Watch 仍 FAIL，Motion 未验完。** [原图与复算入口](../../../.local/tooltip-parity/evidence/joint51/README.md)保留修前后包、窗口信息、事件、冻结行情、非通过项与复算程序。以下各次结果独立适用。

- `a56a303e` 保持手调缩小时首行。37 个顶缘一致，二次收至最小时两端均从稿首开始。首轮四处行尾或残边尚有差异。三次原位 Esc 均收起，保留旧失败与搜索 220 pt 边缘分歧。
- `d6abe62b` 依实际行情扩宽和平移。每段 −215 的 18 段中，签名绘图区从首段有变化变为前九段有变化。冻结第 11 页只取到 24 根，至最早一根后首个反向生效。相同数据八段往返全窗零差，跨页时两轴零差、绘图区差 5363，未判全局通过。真实前台硬件滚轮和原站同分辨率对照尚未全验。
- 带水平线讨论平移后 351.923 小时和全幅 1024 小时各 201，SQLite、首轮模型和本人历史保持五字段。两次冷重开在同一根分别恢复各自四条 EMA，新增历史会影响长周期舍入。纯文字历史无视口，接口保持原样。
- `0558d3f6` 失权后旧消息完整返回，首击与回车窗口各 113、116 帧无旧字，最大采样间隔 101.65、84.02 ms。待核与新拒绝后保稿零提交，配对恢复各单发。未覆盖帧间瞬闪。`cfef9822` 修订 HTTP 测试。前后两轮默认检查均 2043/2043，最终 Rust 274 过、1 忽略，未用绿色结果覆盖既有两次首败。

### 编辑器、跨读取失效与行情范围 · joint51 修前

**产品、视觉、Tooltip、Topic + Watch 仍 FAIL，Motion 未验完。** [本批原件索引](../../../.local/tooltip-parity/evidence/joint51/README.md)列出每条独立路径、原图、失败与未验条件。`2705d4dc` 仅交付编辑器。抓手初始、31 个拖动位置及松开和编辑后的顶缘共 37 点相同。六处[原图](../../../.local/tooltip-parity/evidence/joint51/review-lines.jpg)显示缩小时参考保留上部阅读位置，签名窗口跟随末尾光标，仍须核准阅读位置、失焦及手动滚动语义。搜索边缘 220 pt 两组仍不同。快速展开中 Esc 一次未恢复，保留修饰位缺失的失败样本。不能从另外两条恢复样本判定整体动效通过。

`ef5c5b83` 隔离 Core 的[双向与配对复算](../../../.local/tooltip-parity/evidence/joint51/access-audit.json)将真实双拒绝、客户端先到回执、普通稿建立本人读权和合法配对分开。旧详情晚到未恢复发送。反向旧消息在详情 404 后完整返回，旧原问和原答回显，3,904 ms 后新读拒绝才清空。两个独立旧包场景中正常首击和 Return 各发一次普通稿。两次补录的模型请求全字段未匹配旧原问或原答全文。原现场没有全字段原件。

[浅色同时间窗复算](../../../.local/tooltip-parity/evidence/joint51/audit.json)核对四页、225 个原站 OHLC、右缘残柱与签名抽样。签名端连续 18 段缩小只首段改变画面。原站轮量、像素域、纵轴范围与产品上限尚需分别验证。待续深色同绘图区、连续动效、浏览器退场、底栏、焦点与快捷键、按松和 Tooltip 边界。旧方案中的联合缺口继续保留。

[默认检查](../../../.local/tooltip-parity/evidence/joint51/result.log) 2042/2043，Watch 本次通过，HTTP 的 `read ECONNRESET` 首败仍在。[原文件单跑](../../../.local/tooltip-parity/evidence/joint51/http-file.log) 20/20。另一次隔离复现有 408 回写后迟到的慢正文写入，但无法给原现场唯一归因。修订仅涉及测试客户端，保留所有超时及错误传播。

### 搜索、价格网格与签名滚轮 · joint50

**产品、视觉、Tooltip、Topic + Watch 仍 FAIL，Motion 未验完。** [复算入口与原图](../../../.local/tooltip-parity/evidence/joint50/README.md)分开记录原站、独立库、隐藏 Metal 和签名窗口。

`91c47c45` 修复按住搜索后插入 Left 再松手时中心漏点。[修前](../../../.local/tooltip-parity/evidence/joint47/focus/preview/open.png)与[修后](../../../.local/tooltip-parity/evidence/joint47/focus/fixed/open.png)均有同点按松。只在同一搜索控件仍可见、窗口活动、键盘模式、没有捕获或拖动且松手命中时补偿。普通点击沿用原路径。[三组实窗矩阵](../../../.local/tooltip-parity/evidence/joint50/panels.jpg)中 207、219 pt 均打开，221 pt 均未打开。220 pt 结果随采样轮次变化，未取到应用派发松手时的命中框。独立复核和本轮复算均确认 Esc 原位恢复，切窗原位未重显。旧 `fixed` 切窗开局已有遮罩，仅采用 `fixed2`。该批[默认全检](../../../.local/tooltip-parity/evidence/joint47/focus/result.log) 2043/2043，Watch 5638.80825 ms，签名包[离线构建复签](../../../.local/tooltip-parity/evidence/joint47/focus/signed.log)字节相同。

`3609f6cf` 修正价格跨度在步长阈值上因端点舍入而翻倍的问题。[两路隐藏 Metal](../../../.local/tooltip-parity/evidence/joint48/wheel/GRID-RECOVERY.md)恢复后缺六条横线，修前绘图区差 23,916，修后 0。原起点有铺满窗口按钮悬停，清光标后全窗仍差 1,893。[单独空移及同位置对照](../../../.local/tooltip-parity/evidence/joint48/wheel/light-neutral-fixed/)复现全部 1,893，等位置往返两路全窗均归零。独立库浅色往返绘图区差 58,578，保留失败。

[签名图表包](../../../.local/tooltip-parity/evidence/joint50/Hrafn%20Preview.app/)在系统滚轮两段各收 26 条事件。先缩小触及 240 根上限，反向后同光标绘图区差 518,229。先放大再缩小，同光标全窗零差，清光标后绘图区仍有 37,261 个像素相差一级。[目标回执与逐帧结果](../../../.local/tooltip-parity/evidence/joint50/release/metrics.json)保留实际增量、价格轴、时间轴和时刻。直接定向投递虽有回执，未证缩放。[原站逐点读数](../../../.local/tooltip-parity/evidence/joint50/web-01/scan.json)匹配 178 根连续已收盘小时线的 OHLC，其余 35 个采样点未匹配。绘图内部分辨率与视口仍不一致。未向原站提交图形或订单。

[图表批默认检查](../../../.local/tooltip-parity/evidence/joint50/result.log) 2043/2043，Watch 10833.190042 ms。`41e8f0ca` 解除手调高度与草稿编辑版本的绑定。[同稿按拖松和改字](../../../.local/tooltip-parity/evidence/joint50/grip/three.jpg)显示参考顶缘 612.5 pt，修前输入时从 614 跳到 766.5，修后增删均保持 614。原始 21 pt 差和中间拖动偏差保留。[取消讨论草稿确认、切会话和返回](../../../.local/tooltip-parity/evidence/joint50/grip/reentry.jpg)保留原稿。隐藏回放验证本地发送后恢复自动高度。[签名包](../../../.local/tooltip-parity/evidence/joint50/grip/Hrafn%20Preview.app/)与[复签记录](../../../.local/tooltip-parity/evidence/joint50/grip/signed.log)一致。[双特性 Rust](../../../.local/tooltip-parity/evidence/joint50/grip/rust-final.log) 260 过、1 忽略。

**最新默认全检失败。** [抓手批](../../../.local/tooltip-parity/evidence/joint50/grip/check.log) 2042/2043，Topic 15m Watch 在 `watch-market.test.ts:640` 调用第 591 行等待重启后的下一次 15m 评估请求超时，10843.132875 ms。错过时段的记录和无新增事件断言已通过。原因未证。[整文件单跑](../../../.local/tooltip-parity/evidence/joint50/grip/watch-file.log) 7/7，其中该例 3278.2955 ms。未改超时，未以单跑覆盖失败。

[双序撤权交接表](../../../.local/tooltip-parity/evidence/joint49/adoption-handoff.md)含八场按松、响应、模型时间和 24 条原始路径。另在签名窗口补[模拟拒绝时点击与回车](../../../.local/tooltip-parity/evidence/joint50/denied/synced.jpg)，无 POST，保留长稿和标注。仅模拟跟进 GET 403，独立历史仍可返回 200，首次点击前画面已恢复的样本排除。真实授权拒绝下的带稿发送未验。

### 本批集成复验 · joint47–49

产品代码 `f61a95af`，分支 `test/desktop-tooltip-parity`。[归档签名 Preview](../../../.local/tooltip-parity/evidence/joint47/Hrafn%20Preview.app/) 的可执行文件 SHA-256 为 `a9cc6805d6ba8b23f5ce3e3993b9721c4fe15ac9e2fecea0bcae2498e50fd522`。本批修复已验证，**产品、视觉、Tooltip、Topic + Watch 仍 FAIL，整体动效未验完**。既有三类九维缺口继续有效。

**已确认失效后的采纳。** [逐场时序、原图、请求和接收记录](../../../.local/tooltip-parity/evidence/joint49/README.md)按历史先回和跟进先回分别保留失效后直点、失效前按下再释放。修前 4/4 将依赖线作为无来源的普通标注送入模型活动输入，最终包 0/4。两次补读断连后，再等旧成功响应回来，原位实点仍未写入。复核通过的 3470.5 和手绘的同价 3476.5 随原稿入模。按来源、图形版本和读取代次复核，已附草稿保留。首次离线未知仍无即时判定。隔离 Core 和 Agent 实际运行，本地模型端点只证明收到输入。未测试正式渠道、交易或生产模型如何利用图形。

**阅读与输入。** `6cdcbc3b`。[最终包数据](../../../.local/tooltip-parity/evidence/joint47/release.json)与[同文对照](../../../.local/tooltip-parity/evidence/joint47/layout.jpg)显示正文与输入起点右偏 3 pt 消失，回复首行仍在 147 pt，凭据展开折叠时正文框顶部 141 → 196 → 141 pt。两行输入从低 1.5/1 pt 变为 0/0.5 pt。回复后两行仍早 0.5 pt，问题早 2 pt。消息和输入初始整窗差从 1,225,497 和 1,225,121 变为 1,206,746 和 1,206,554。作者、凭据、交易风险与复杂消息保持分段规则。[长稿原图及收件](../../../.local/tooltip-parity/evidence/joint47/merged/preview-keys/)和[逐行记录](../../../.local/tooltip-parity/evidence/joint47/long.json)覆盖展开、⌘↓、⌘→、键入、Shift↵、退格、Esc 后继续输入。收起从 5 行改到 6 行。展开 12 行首行从 279.5 对齐 276.5 pt，前 11 行墨迹间隔中位数为参考 17.5、旧包 17、新包 18 pt。末行顶缘参考 469、旧包 466.5、新包 471.5 pt，含光标的检测框会受闪烁影响。末行字形和折行仍有差异。行段检测会计入部分可见行及光标，不能直接等同行数。

**按压与退场。** `082605d7`。[目标事件和原图](../../../.local/tooltip-parity/evidence/joint47/phase.json)中右内缘 220 pt 拖后停留 188.52/190.82 ms 时参考与最终包都未开，219 pt 均开。最终包的[首段](../../../.local/tooltip-parity/evidence/joint47/release/)在短停组因前窗变化退出，重新绑定隔离窗口并清理遗留按压后[补齐后段](../../../.local/tooltip-parity/evidence/joint47/resume/)。六组按松和三组再按结果一致。另补了[原包干净二按](../../../.local/tooltip-parity/evidence/joint47/old/prior-edge7/trace.json)，无多余松手。旧包、参考和最终包分别在 8.90/9.19/9.44 ms 二按均未开，不能将该路径归为新修复。悬停提示整体仍未通过。

[退场对照](../../../.local/tooltip-parity/evidence/joint47/buttons.png)及[事件分段](../../../.local/tooltip-parity/evidence/joint47/transitions.json)覆盖浏览器入口、新标签、禁用后退、任务到归档、快速移出再入。浏览器入口旧包退场第二帧即恢复静止，新包有多个中间值，底栏打断后恢复，禁用后退按钮局部无变化。参考新标签、图标、阴影、色阶和时长仍有差异。底栏参考沿用 joint34 深色，当前录制为浅色，仅比较各自的状态变化。未以帧号或局部恢复推断跨端流畅度。[独立库图表](../../../.local/tooltip-parity/evidence/joint48/README.md)使用同一份 400 根 BTC 小时线，2060×1057 物理像素，2×，同时间与价格范围。深浅静帧分别差 82,409 和 82,393 像素。双方离开均恢复初始图，同向拖动 80 pt 位移不同。独立库及隐藏 Metal 回放不能替代 Supercharts 与签名端的同源实机验收。

**检查。** `cb82b82e` 在停机前等澄清事件对应 Run 成功，保留真实重启和 7 秒。[Watch 文件](../../../.local/tooltip-parity/evidence/joint47/watch-market.log) 7/7。14:44:24–14:59:10 默认 `mise exec -- pnpm check` 单次退出 0，[六组结果](../../../.local/tooltip-parity/evidence/joint47/result.log)与[完整日志](../../../.local/tooltip-parity/evidence/joint47/check.log)为 2,043/2,043，Watch 5058.910791 ms。启动时为 `cb82b82e` 加未提交桌面改动，`git diff cb82b82e f61a95af -- desktop tests | shasum -a 256` 与启动记录一致。保留 [joint44 初次超时](../../../.local/tooltip-parity/evidence/joint44/check.log)、[joint45 默认 2,042/2,043](../../../.local/tooltip-parity/evidence/joint45/check.log)、[joint46 并发 3 单次全过](../../../.local/tooltip-parity/evidence/joint46/README.md)。旧失败未唯一归因。[Rust](../../../.local/tooltip-parity/evidence/joint47/full-final.log) 259 通过，1 项依赖真实 BEA 数据忽略。导航[单特性运行](../../../.local/tooltip-parity/evidence/joint47/metal.log)缺少 `progress-replay` 标题探针失败，按项目双特性编译后[导航](../../../.local/tooltip-parity/evidence/joint47/metal-combined.log)及[编辑器](../../../.local/tooltip-parity/evidence/joint47/composer.log)均过。

**独立复核补充。** 修前后矩阵、断连和同价共 11 场由另一会话只读复算至活动输入，结果一致。[跨失效拖动](../../../.local/tooltip-parity/evidence/joint49/drag2-hold/action/contact.jpg)可见原图调整至 3478.6 时的预览，跟进先回后预览消失，继续拖动和释放未写入新图。底栏“更多”[原图](../../../.local/tooltip-parity/evidence/joint47/popup/pair.jpg)及[参考收件](../../../.local/tooltip-parity/evidence/joint47/popup/reference/popup.json)、[最终包收件](../../../.local/tooltip-parity/evidence/joint47/popup/preview/popup.json)显示两次按松均送达各自目标。Alma 悬停即打开独立菜单，移出采样开始后 285.09 ms 仍见，314.45 ms 首次未见。Preview 悬停为提示，点击才在主窗内打开菜单，外点后恢复。入口内容与触发方式不同，不能按同一种 Tooltip 通过。首次录制缺少输出目录，补建后完整重录。窗口焦点原位恢复及按住控件穿插键盘的修正未单独实测。

### 七阶段联合裁决 · 2026-12-30 北京时间

**Product 与 Tooltip 均为 FAIL。** 七阶段的首批改动都已进入原生 Preview。独立实机复验覆盖运行包 `1fe7060c` 的 16 条轨迹，后续独立审查复算既有原图与原请求。`ae2a6e03` 已在签名 Preview 复走图形管理、来源和草稿操作，独立复算覆盖图形管理与前一版附件、分组和复焦。整体验收仍未通过。所有阶段沿用相同的视觉、交互和动效判据。以下证据可以复现已测行为，不能把一条操作路径外推到全部状态。

| 阶段 | 已实测的产品变化 | 阻止整体签收的差异或缺口 |
| --- | --- | --- |
| 1 Design System | [深色整窗](../../../.local/tooltip-parity/evidence/design1/diff.json)进入前差 5,270,486 → 2,126,733，阅读区采样两端均为 RGB 33/35/50。 | [搜索](../../../.local/tooltip-parity/evidence/joint23/trace-check/search1.png)悬停差 363，图标与圆角均有残差。字重、阴影、浅色和动效未齐。 |
| 2 Sidebar | [抓点](../../../.local/tooltip-parity/evidence/joint9/right.jpg)相对漂移从 36 降至 0。实点筛选、分组、置顶和折叠，确认草稿保存。 | 浮影触边裁切，缺同组同内容参考。跨组移入移出已有[系统拖动实测](../../../.local/tooltip-parity/evidence/joint24/drag.jpg)和[可见窗口回放](../../../.local/tooltip-parity/evidence/joint5/nav-fix/visible-290.log)，仍缺对应 Alma 分组样本。 |
| 3 Title Strip 与 Layout | [窄窗标题](../../../.local/tooltip-parity/evidence/joint3/compact-title.jpg)与[按压、回拖](../../../.local/tooltip-parity/evidence/joint17/hold-review/curves.json)有原件。 | [收起](../../../.local/tooltip-parity/evidence/joint23/trace-check/toggle1.png)悬停差 316。内缘释放随回弹时刻改变，不能把一次打开或关闭固定为预期。 |
| 4 Chat View | [实模](../../../.local/tooltip-parity/evidence/astra-gui2/report.json)断线后同一条恢复，重开保留工具详情，停止后无终答。 | 已停止的生成与仍需处理的原消息分列，放弃后重开已核。相同内容下的完整时间线、滚动与多窗口切换仍未验全。 |
| 5 Composer | [签名实测](../../../.local/tooltip-parity/evidence/joint23/clean-check.jpg)包括外部文件拖放、草稿和切换时松开鼠标。 | Esc 后整窗差 2,117,692。取消读取试验没直接观察到旧回调执行。附件已确认带入并撤销，未发送。 |
| 6 Workspace Dock | [十标签](../../../.local/tooltip-parity/evidence/joint5/tabs.jpg)切换保稿，[网页焦点](../../../.local/tooltip-parity/evidence/joint3/web-key.json)下切走再恢复原页。 | 浏览器新标签退场差 7,383 / 7,505 / 7,505。参考端加载、上限与快捷键未完整实测。 |
| 7 Chart | [两版草稿](../../../.local/tooltip-parity/evidence/joint14/jumps.jpg)定位各自来源。HTTP 私有修订与 Watch 同次进入模型。 | 缺相同主题和视口的 TradingView 参考。有效 Watch 与 Topic 引用同发受当前路由限制，历史行没有 Watch 投影。 |

### 双向补读、同文问答及回弹 · joint44–45

`test/desktop-tooltip-parity` 从 `7c259df6` 接续。`8991f846` 修来源失效，`fb4f9320` 调整普通问答，`e77e7670` 修回弹命中。[签名 Preview](../../../.local/tooltip-parity/evidence/joint45/Hrafn%20Preview.app/) 用锁定依赖离线增量构建，提交后复建、严格验签和复签字节比对通过。[窗口身份](../../../.local/tooltip-parity/evidence/joint45/final/doctor/preview.json)为 SHA-256 `c5841e51826fde2a70318f1a1f4bea25f52954d8429d1086da72eacb05dcbf8e`。本轮沿用隔离 Alma、合成数据和回环网络，未改授权或共享设置。视觉、Tooltip、Topic 同发仍为 **FAIL**，Motion 仍未验全。

**两路先后顺序。** 在 `ef5c5b83` 回环夹具中，先序列化旧授权下的一路真实响应，再经正式入口撤权并回读版本 2。先放另一侧新响应，给补读设置约 800 ms 的延迟，再于约 1,550 ms 放旧响应。仅控制发回时机。每场的零点是首个有效 200 在 Core 端完成写出的时刻，精度 1 ms。下表时间均相对该零点，屏幕列为首张持续收敛图片的采集区间。截图和 AX 查询均可能跨过一次刷新，不能据此确定 GPUI 收件或提交的精确时刻。[双序列对照](../../../.local/tooltip-parity/evidence/joint44/orders.jpg)上排跟进先回，下排历史先回，依次为中间、收敛与旧响应晚到后。

| 场次 | 首个有效 200，北京时间 | 对侧新读到达 Core | 双读齐 | 旧响应写出 | 首张收敛图 |
| --- | --- | ---: | ---: | ---: | ---: |
| [修前未发稿](../../../.local/tooltip-parity/evidence/joint44/before-draft/measure.json) | 跟进 09:24:53.675 | 6,072 ms，周期读 | 6,080 ms | 1,547 ms | 6,094–6,198 ms |
| [新版未发稿](../../../.local/tooltip-parity/evidence/joint44/after-draft/measure.json) | 跟进 09:39:44.039 | 2 ms | 785 ms | 1,530 ms | 877–2,953 ms，慢截图 |
| [新版未发稿加密采样](../../../.local/tooltip-parity/evidence/joint44/dense-draft/measure.json) | 跟进 09:43:44.424 | 同毫秒 | 797 ms | 1,547 ms | 846–861 ms |
| [修前待发](../../../.local/tooltip-parity/evidence/joint44/before-pending/measure.json) | 历史 09:28:53.002 | 同毫秒 | 795 ms | 1,543 ms | 866–999 ms |
| [新版待发](../../../.local/tooltip-parity/evidence/joint44/after-pending/measure.json) | 历史 09:42:37.436 | 1 ms | 788 ms | 1,538 ms | 738–1,006 ms |

- 跟进先回时，旧 Watch 详情和采纳消失，普通发送仍可用。历史补读前还可见原答及其依赖线。补采的[第 5 帧](../../../.local/tooltip-parity/evidence/joint44/dense-draft/burst/5.png)覆盖 797–816 ms，[第 6 帧](../../../.local/tooltip-parity/evidence/joint44/dense-draft/burst/6.png)已隐藏正文，图层仅剩独立线。最迟在双读后 64 ms 观察到收敛。
- 历史先回时，原答已换成安全摘要，依赖图和旧价退出。跟进未回的[中间画面](../../../.local/tooltip-parity/evidence/joint44/after-pending/burst/2.png)仍有 Watch 详情、原文与启用的[采纳按钮](../../../.local/tooltip-parity/evidence/joint44/after-pending/burst/ax2.json)，同时保留重试。未实点此时尚待核实的采纳。[第 4 帧](../../../.local/tooltip-parity/evidence/joint44/after-pending/burst/4.png)已收起 Watch 和采纳，双读后至多 218 ms。新版三场在双读完成且旧响应写出之后的稳定样本共 127 帧，均未见受限图文恢复。
- **未知依赖与离线边界。** 单页缺席不能确定其他来源已撤权。当前接口没有共同失效版本或完整跨来源依赖关系。两路各自撤下已知失效内容，同时作废相关旧请求并补读对侧。窗口关闭期间首次失效、断网且从未收到失效依据的版本，仍依赖 Core 在请求时复核。测试没有证明两路同帧切换或任意断网时长下的收敛上限。
- **新稿与待发原体分开核。** [重开新发](../../../.local/tooltip-parity/evidence/joint44/after-draft/new-send.json)的五份草稿完全一致。一次点击产生一个 588 字节 POST，201、序号 10，两个用户价格 3480.5、3467.6 均在。新请求和模型输入均不再含失效图编号，模型第 9 次调用只核验独立的 3470.5 → 3467.6，没有 Watch。另一场[待发重开](../../../.local/tooltip-parity/evidence/joint44/after-pending/reopened.jpg)五次核对原键与 802 字节原体一致，自动 POST 为零。未重复手动重试。五场授权版本均为 1 → 2 → 3，交易尝试为零。窗口未前置、旧窗号、旧目录及坐标参数错误均在发送前被拒，按实际成功的收件和 Core 回执统计。

**同文问答。** 普通问答将操作与凭据、作者同排，移除独占的操作行和重复上下间距。带交易信息、工具、图表或跟进的消息保留分段。[原图对照](../../../.local/tooltip-parity/evidence/joint45/layout.jpg)依次为 Alma、joint42 和最终包。[实测](../../../.local/tooltip-parity/evidence/joint45/measured.json)首行墨迹 205.5 → 147 pt，与参考相同，后两段均高 0.5 pt。凭据[展开](../../../.local/tooltip-parity/evidence/joint45/final/receipt.png)和[收起](../../../.local/tooltip-parity/evidence/joint45/final/collapsed.png)时回复框顶点 141 → 196 → 141 pt，作者、盈亏比和手续费滑点说明仍可见。问题、回复和输入文字相对参考均右移 3 pt，输入首行低 1.5 pt，第二行低 1 pt。[展开与 Esc](../../../.local/tooltip-parity/evidence/joint45/expand.jpg)保留草稿，展开后顶部消息可见范围仍不同。消息与输入进入前整窗差分别为 1,261,626 → 1,225,497 和 1,261,240 → 1,225,121。普通输入移出后 Preview 输入区仍差 102 像素。此次覆盖 165 帧问答、180 帧输入、188 帧展开与收回，未覆盖所有窄窗、DPI 或减少动态效果。

**右内缘。** 搜索全尺寸横向区间为 `[194.5, 220.5)`，按到 0.9 倍时右边界为 219.2 pt。Alma 按已提交的控件变换判定，GPUI 候选由按下决定，释放要在实际命中区。新包让回弹中再次按下与释放后的悬停也跟随缩放。稳定按住后拖到 220 立即松手均未开。松手后分别在 10.38 / 14.16 ms 再按边缘拖回中心均未开，258.79 / 257.82 ms 再按均打开，见[目标进程收件及画面差](../../../.local/tooltip-parity/evidence/joint45/measured.json)。

[持续按住的六组手势](../../../.local/tooltip-parity/evidence/joint45/phase.json)均有目标进程按、拖、松、Esc 收件。中心和 219 均开，193 起按拖入均未开。到 220 后约 40、96 ms 释放，参考和最终包均未开。约 188 ms 释放时，Alma 仍未开，旧包与最终包均打开。中间包约 108 ms 释放也打开。最后一次拖动至释放的时长接近，不能证明两端释放时提交的边界一致。连续回弹仍 **FAIL**，保留[参考](../../../.local/tooltip-parity/evidence/joint45/before/alma-207-220-430/trace.json)和[新版](../../../.local/tooltip-parity/evidence/joint45/final/preview-207-220-430/trace.json)原始轨迹。没有用固定缩小热区规避差异。

**命中证据的边界。** 初版分析用大于 3 阶的阈值，实际只量到图标。按钮中线背景红通道只差 3 阶。用[修正后的分析](../../../.local/tooltip-parity/evidence/joint45/phase_report.py)重算原图，在中间 10 行取红通道相对外侧底色的差值中位数，按至少 2 阶统计可见填色宽度。约 188 ms 这组在 Alma、旧包和最终包的松手前末帧分别为 50、49、49 个设备像素，采集结束距松手投递约 10.75、13.85、6.52 ms。这个差值不足以判断事件分发时的逻辑边界。旧包另补的[快速再按](../../../.local/tooltip-parity/evidence/joint45/before/prior-edge7/trace.json)在起按前混入一次松手，且工作区开合状态不同，排除该样本。前窗随后切换，未取得干净的旧包快速再按对照。

**检查。** Rust 格式通过，[完整特性测试](../../../.local/tooltip-parity/evidence/joint45/full.log)通过 254 项，忽略 1 项需真实 Core 导出的 BEA 历史。[Metal 导航](../../../.local/tooltip-parity/evidence/joint45/metal.log)通过 1 项。`mise exec -- pnpm check` [首轮](../../../.local/tooltip-parity/evidence/joint44/check.log)在 recovery 停止，`deployment.test.ts:104` 和 `service-continuity.test.ts:88` 等待 Core 回环启动超时。[两个文件](../../../.local/tooltip-parity/evidence/joint45/recovery.log)单跑 5/5。最终源码[全仓重跑](../../../.local/tooltip-parity/evidence/joint45/check.log)恢复批次 393/393，全仓 **2,042/2,043，退出 1**。`tests/scenarios/watch-market.test.ts:668` 的 Topic Watch 用例于第 170 行 `llm.next(3)` 超时，Core 与 Agent 重启后本地模型夹具 7 秒内未等到第四次请求。该文件[单独复测](../../../.local/tooltip-parity/evidence/joint45/watch-market.log)7/7。两轮失败均保留，原因未证，未修改超时或断言。

### 原生同文复验与交付 · joint42

`test/desktop-tooltip-parity` 的代码截至 `d63e0757`。[签名 Preview](../../../.local/tooltip-parity/evidence/joint42/Hrafn%20Preview.app/)为本地临时签名。提交后以锁定依赖增量复建，复签所得主程序 SHA-256 为 `aa9b339d71ff52f1842c055aef71424e5f26269dc97e650db63a603447a1b6d7`，与[运行记录](../../../.local/tooltip-parity/evidence/joint42/same/doctor/preview.json)及归档包相同。前版的[提交和四次启动核对](../../../.local/tooltip-parity/evidence/joint41/build-identity.json)单独保留。两版均非从空缓存独立构建。

**普通发送与展开。** 参考 `internal/app/composer.go` 中，普通可发送态只设置辅助名称，展开态附发送快捷键。`d63e0757` 移除普通可发态多余的换行提示。仍保留按钮的 AX 名称、键盘焦点、禁发说明与展开态快捷键。[同文对照](../../../.local/tooltip-parity/evidence/joint42/same/pair.jpg)采用前轮只读夹具，单独的数据目录内预置跳过首次引导。问答 171 帧、输入区 159 帧、展开及收回 145 帧。前次后台 Esc 未送达、窗口尺寸不合和非前窗操作被拒，均未计入成功样本。

- [三组原图](../../../.local/tooltip-parity/evidence/joint42/same/send.png)从上到下为修前普通、修后普通、修后展开。左边为 Alma，右边为 Preview。普通态两端各实测约 0.86 秒。设备像素 `[2260,1630,2800,1796)` 内相对进入前的[最大通道差超过 24 的峰值面积](../../../.local/tooltip-parity/evidence/joint42/measured.json)，目标由 3,745 降至 148，参考两次均为 92。残差位于展开图标。展开态仍有提示，键帽、阴影、提示宽度和按钮颜色有差别。阈值只用来定位，不作视觉放行线。
- 上轮参考退出全窗 980,895 个变化像素，956,114 个在左侧 537 列。全窗中 979,823 个仅变一色阶。本轮参考退出整窗 981,425 个变化像素，其中 956,344 个在左侧 537 列，1,457 个超过一色阶，239 个超过 24。Preview 两轮整窗均为 0。输入区上轮 7,665、本轮 7,965 个，超过一色阶的均为 0。两次目标输入区退出原始差均为 0。尚不能区分色彩转换、合成或绘制变化。
- [Esc 后原位续写](../../../.local/tooltip-parity/evidence/joint42/same/focus.jpg)两端均无需点击，数字 6 落在原稿末尾，退格恢复。参考首次记录器的键码类型判断漏发退格，补录了同窗的退格收件和原图。[Preview 键盘](../../../.local/tooltip-parity/evidence/joint42/same/keyboard.jpg)实测 Shift+回车换行后可输入，退格两次回到原稿。清空后回车、悬停、单击，仍[禁用并解释原因](../../../.local/tooltip-parity/evidence/joint42/same/keyboard/after.json)。这一路只验证界面，未做真实投递。

**同文整窗。** 对[参考消息](../../../.local/tooltip-parity/evidence/joint42/same/messages/alma/0023.png)和[目标消息](../../../.local/tooltip-parity/evidence/joint42/same/messages/preview/0010.png)的进入前末幅在原始坐标比较，整窗差 1,261,626 px。输入区测试的进入前整窗差 1,261,240 px。两个场景两端首尾样本的嵌入 ICC 相同。消息退出相对进入前，参考全窗差 1,271，超过一色阶的 790 个均在头像区。目标全窗差 102，全部落在输入插入符 `[1774,1744,1777,1778)` 内。此前输入区退出为零的结论只适用于输入区那组操作。

按任一 RGB 通道小于 148 的墨迹边界，参考问题止于 81 pt，回复始于 147 pt。目标问题止于 79 pt，凭据行占 93.5–106.5 pt，作者行占 173–186.5 pt，回复始于 205.5 pt。凭据末端到作者起点为 66.5 pt，参考问题末端到回复为 66 pt。首段低 58.5 pt，与两行额外信息及行距相关。没有隐藏凭据或作者来消除差值。

**浅色导航。** [六条移动轨迹](../../../.local/tooltip-parity/evidence/joint42/nav/metrics.json)共 901 帧，两端实测前进按钮均禁用，后退状态不同。单独移入禁用前进时，原始 `[330,19,383,72)` 相对各端进入前末帧，92 / 94 帧最大变化均为 0。搜索及新建都出现过高亮和提示。从新建滑向禁用前进时前进本身无明显闪现，新建提示带相对初始底图的通道差超过 1 的像素首次归零，截取区间分别为 139.2–157.9 / 178.6–201.1 ms。[搜索左右](../../../.local/tooltip-parity/evidence/joint42/nav/edges.png)取 x=193、195、219、221 pt，y=23 pt。内点稳定可见，外点稳定消失，退场过程有残差。

[点击与按住后释放](../../../.local/tooltip-parity/evidence/joint42/nav/open.jpg)另有[六条收件轨迹](../../../.local/tooltip-parity/evidence/joint42/nav/click.json)，共 460 帧。中心点打开搜索，鼠标不动按 Esc 后，[高亮和提示](../../../.local/tooltip-parity/evidence/joint42/nav/restore.png)相对各自原悬停区域逐像素差均为 0，全窗仍差 2,497 / 0。由 x=193 外部按下拖到 207 释放，两端均未打开。**右内缘仍 FAIL**，从 207 按下拖到 220 释放，参考未打开，目标打开。两端按住约 439.79 / 423.76 ms，最后一个拖动事件到松开为 274.48 / 268.09 ms。先前长按两种相反结果都保留。本次样本不能支持固定缩短热区，也不能确认同一回弹相位下的释放行为。

**验证范围。** [joint36](../../../.local/tooltip-parity/evidence/joint36/check.log)、[joint38](../../../.local/tooltip-parity/evidence/joint38/check.log)、[joint39](../../../.local/tooltip-parity/evidence/joint39/check.log)、[joint40](../../../.local/tooltip-parity/evidence/joint40/check.log)、[joint41](../../../.local/tooltip-parity/evidence/joint41/check.log)及[最新全检](../../../.local/tooltip-parity/evidence/joint42/check.log)的 `mise exec -- pnpm check` 各有 2,043 通过。最新 [Rust](../../../.local/tooltip-parity/evidence/joint42/full.log) 252 通过、1 忽略，[Metal](../../../.local/tooltip-parity/evidence/joint42/metal.log)单独 1 通过。格式、签名与变更空白检查通过。未改系统减少动态效果，当前系统返回关闭。保留先前首败、复测和未验条件，继续按九维表判定。

**独立复核。** 同一复核人再次对照签名摘要、发送图、续写原图和导航收件，确认普通态未出现提示、展开态仍有快捷键、Esc 后可编辑，禁用前进本身未见闪现。邻近提示有退场过程。右内缘的开启分歧足以否定本次一致性，旧包缺同手势对照，无法归因到发送提示改动。下述补测由主会话完成。

### 快捷发送与空归档 · joint43

复用 [joint37 隔离 Core](../../../.local/tooltip-parity/evidence/joint37/run.sh) 和同一份签名程序。仅合成账户，行情未启用。两个会话独立统计，均有一条预置或新建事件。

- 普通输入框写入 67，[一次回车](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/sent.json)后显示[已收件](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/sent.jpg)。另建会话并展开，按 8、回车、9，原图仍为[两行草稿](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/newline.jpg)，此时数据库共三条事件。再按[一次 ⌘↵](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/expanded.json)后[两行完整显示](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/expanded.jpg)。[Core 只读结果](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/results.json)中两条正文各出现一次，各自为该会话序号 2，状态均为 pending。未运行 Agent。订单、尝试和运行事件均为零。右侧行情错误在键入前已存在。
- [两次进程定向投递与前窗操作](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/compare.jpg)都在归档按钮矩形内。定向投递一次仅按松、一次移动后立即按松，进程收件但列表均未切换。前窗以系统事件[进入、返回、再进、再返回](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/loop.jpg)，再做[近处进出](../../../.local/tooltip-parity/evidence/joint37/joint43-keys/near.jpg)，六次均有目标窗移动、按下、松开各一次，未加入预悬停等待，移动到按下间隔 0.22–1.11 ms。按松坐标均在操作前按钮矩形中，AX 名称和实际列表同步，Core 总事件仍为四条。系统命中链只报窗口，不能据此证明内部节点。两种方式按住时长也不同，未将此前偶现问题判为驱动原因或已修复。

### 设主、重开与迟到回执 · joint36–37

`4844c6d8` 修复设主后仍显示归档列表、重开又回到原会话的问题。旧版 [Metal 回放](../../../.local/tooltip-parity/evidence/joint36/metal-before.log)找不到主会话入口，[修后回放](../../../.local/tooltip-parity/evidence/joint36/metal.log)通过。[拖出取消与切换](../../../.local/tooltip-parity/evidence/joint36/verify/)保留。旧 Alpha 的内容已被前次错位输入污染，那组汇总只比较了稿件集合。

`6389f2fc` 用新 Core 分别写入三份个人稿和一份交易稿。归档编号随当前主会话变化。先打开归档确认文字，再按[唯一命中](../../../.local/tooltip-parity/evidence/joint36/uuid/confirmed-hit.json)直接点击设主，[目标进程](../../../.local/tooltip-parity/evidence/joint36/uuid/confirmed.trace)收到一次按下和抬起，无预悬停等待。[禁发、恢复、同 Core 重开](../../../.local/tooltip-parity/evidence/joint36/uuid/beta-proof.jpg)均显示「第二稿 Beta 23」，[重开画面](../../../.local/tooltip-parity/evidence/joint36/uuid/active.jpg)为正常列表。[四稿基线](../../../.local/tooltip-parity/evidence/joint36/uuid/base-drafts.json)与[重开稿](../../../.local/tooltip-parity/evidence/joint36/uuid/reopenBeta-drafts.json)按 UUID 文件名、正文、版本、待发数一致。[主键](../../../.local/tooltip-parity/evidence/joint36/uuid/reopenBeta-core.json)指向 Beta，事件总计 1，模型调用及订单尝试均为 0。

保留两个异常样本。[设置首击](../../../.local/tooltip-parity/evidence/joint36/uuid/firstReal.trace)夹入与[上一对按松](../../../.local/tooltip-parity/evidence/joint36/uuid/bottom.trace)相同的时间戳、窗口和坐标，未计入独立首击成功。[空列表近处返回](../../../.local/tooltip-parity/evidence/joint36/uuid/first.jpg)的 AX 曾切换而画面仍为归档，[远处返回](../../../.local/tooltip-parity/evidence/joint36/uuid/second.jpg)正常。无法据此确定旧样本的驱动或产品根因。

[两次独立新建](../../../.local/tooltip-parity/evidence/joint37/gui-1/retried-snap.json)在签名窗口各只创建一次，另有一条预置锚点。第一键成功回执延后 3,800 ms，切走后仍在主会话，[无需再点击就能续写](../../../.local/tooltip-parity/evidence/joint37/gui-1/focus.jpg)。第二键已提交后客户端收到 503，手动重试 200，两个回执的输入及会话标识相同。[锚点与重试后画面](../../../.local/tooltip-parity/evidence/joint37/gui-1/overview.jpg)均提示 BTC 行情禁用。`navigation/view/rows.rs` 的会话错误包含行情错误，创建回执单独核对。

### 同文双窗与输入区开合 · joint39

`6389f2fc` 使用[隔离启动说明](../../../.local/tooltip-parity/evidence/joint39/README.md)和合成问答。纯文本版给 Hrafn 启动命令加 `PLAIN=1`，保留[图卡版](../../../.local/tooltip-parity/evidence/joint39/dual.jpg)。参考为本机原生 Alma，目标为签名 Preview。独立目录、只读回环，同屏 1618 × 948 pt、2 倍采样。没有修改日用会话或共享偏好。脚本中的窗口号和进程号只对原批有效，重跑须重新绑定。

- [修前](../../../.local/tooltip-parity/evidence/joint39/before/pair.jpg)与[修后](../../../.local/tooltip-parity/evidence/joint39/after/pair.jpg)按同一问答实拍。标准阅读列上限从 968.5 调到 748.5 pt，回答正文从 13 调到 15 pt。以 [原图墨迹边界](../../../.local/tooltip-parity/evidence/joint39/measured.json)计算，回复首行由 476 到 546.5 pt，与参考相同。后两行宽度各差 0.5 pt。段首间距目标 38 / 38 pt，参考 38.5 / 38 pt。用户问题同为 454 pt，两行草稿各差 0.5 pt。目标含消息凭据及作者行，首段低 58.5 pt，左缘右移 7 pt，仍需检查垂直布局。
- 问答和输入区悬停修前 410 帧、修后 500 帧。[修后动作图](../../../.local/tooltip-parity/evidence/joint39/after/interaction.jpg)中两端均随悬停显示回答操作。发送按钮的提示只在目标样本中可见。消息区域退出两端差 0，输入区退出参考差 7,665、目标差 0。修后消息场景起始整窗差 1,260,693 像素。采样起止按本次事件发出时间计，不能当作收件后绘制耗时。
- [真实展开及 Esc](../../../.local/tooltip-parity/evidence/joint39/after/transitions.jpg)另拍 143 帧。[按草稿首行追踪](../../../.local/tooltip-parity/evidence/joint39/after/trajectories.json)，完整展开上移 579.5 / 578 pt。中断键实际在松开后约 114 / 101 ms 发出，最大位移 559.5 / 493 pt。四条路径最后均回原位。中断时机不同，不按同帧号裁决曲线。没有证明减少动态效果、不同显示器或全部入口的流畅度。

### 真实撤权与原稿 · joint38、40、41

使用 Backend `ef5c5b83` 的正式授权读写与合成账户，跟进未注入故障。`35428143` 修复[重开后比较仍显示旧价](../../../.local/tooltip-parity/evidence/joint38/draft/reopen.jpg)。[未发编辑](../../../.local/tooltip-parity/evidence/joint38/fixed/labels.jpg)及[离线待发](../../../.local/tooltip-parity/evidence/joint38/pending/review.jpg)均保留用户改值。首轮待发体为 790 字符、798 个 UTF-8 字节。早期[旧画布](../../../.local/tooltip-parity/evidence/joint38/fixed/early.jpg)仍可见受限线。仅提前更新画布时，[中间版](../../../.local/tooltip-parity/evidence/joint40/draft/proof.jpg)先消除依赖线，跟进在历史后 2,017 ms 返回，期间 Watch 和采纳仍可见。

`b445ab06` 在前台历史与跟进回读后更新图层缓存。历史图消失且已有 Watch 图时，废弃旧读并立即重读跟进。由各自读取结果确定授权。[签名程序](../../../.local/tooltip-parity/evidence/joint41/Hrafn%20Preview.app/)的 SHA-256 为 `78cab94fc8596d6aa803f19c75569e8ad89d29043db8e70c2da13e5243fec3a7`。复查脚本和[三场对照](../../../.local/tooltip-parity/evidence/joint41/facts.json)在 `joint41`，网关原始记录在相邻 Backend 的 `.local/roadmap/revoke/serve.<批次>/`。服务端两路均返回 200，依赖回复仍为 `reply`。两组授权均 1 → 2 → 3。版本 2 和 3 的受限正文、原图、Watch、对应采纳入口消失，独立图仍可读。用户自己发出的提问含原数字，保留原文。

- [未发送](../../../.local/tooltip-parity/evidence/joint41/draft/proof.jpg)拍摄 86 帧。跟进先返回，约 2,037 ms 后历史返回。中间仍见原答和依赖线，历史更新后隐藏。四份 StateStore 草稿相同，自写正文、3480 和 3468 两条改值均保留。版本 3 重开未恢复旧来源。
- [离线待发](../../../.local/tooltip-parity/evidence/joint41/pending/proof.jpg)拍摄 28 帧。历史先返回，跟进晚 9 ms。采样间隔覆盖了该差值，不能断言两者同帧消失或仅靠此样本证明提速因果。离线、回读、重开三份请求的键和原体相同。收件查询 404 与两路读取 200 分开统计。版本 2 手动重试，按该键只有一条 798 字节 POST，201，HTTP 事件 8 → 9，序号 10，模型调用 9。有效修订仅独立原图 3470.5 → 3468，未上报 Watch。用户原始输入仍含依赖图编号，不能声称受限标识完全未入模。模型、账户与行情均为合成数据，订单尝试为 0。

**范围与旧引用。** 仍未通过有效 Topic 与 Watch 同发，HTTP 样本不能替代。`desktop/src/desktop/attachment.rs` 在本工作树由 `6afe073b` 修改，独立的 `night25-attachments` 工作树未合并。`desktop/README.md` 另有四处旧引用，分别是第 28 行 HTTP 文档的「私有交易会话的研究附件」锚点、第 92 行 `docs/CHART_MARKET_PLAN.md`、第 110 行 `docs/MARKET_STUDIES.md` 与 `ops/STUDY_EVIDENCE.md`。保留原文，未计入本报告链接通过数。

### 停止、分组与图层来源 · joint27–29

**停止和放弃分两步。** `6eda998c` 在停止回执后刷新会话列表，时钟反映整条会话的运行状态。停止不会放弃原输入。保留二次确认与后续交易重新确认要求。[旧版](../../../.local/tooltip-parity/evidence/joint27/baseline/states.jpg)最终也会消退，首轮没有实际写出迟到终答。修后[操作原图](../../../.local/tooltip-parity/evidence/joint27/fixed/flow.jpg)及[事件记录](../../../.local/tooltip-parity/evidence/joint27/fixed/facts.jsonl)显示停止后时钟消失，原消息仍待处理。合成流在停止回执后约 1.3 秒写入迟到终答，历史和结果均无正文。返回不发请求，确认后才写入放弃记录。[重开](../../../.local/tooltip-parity/evidence/joint27/fixed/reopened-fit.png)后同一事件无待处理提示，保留停止状态。消息一次、停止一次、放弃一次，模型调用一次，订单尝试与交易决策均为零。未重复实模断线取证。

**跨组落点。** `ece47c93` 对有效目标隐藏拖影并高亮组名。[旧版](../../../.local/tooltip-parity/evidence/joint24/drag.jpg)和[修后](../../../.local/tooltip-parity/evidence/joint27/drag.jpg)都把 BTC 复盘拖进复核组再拖回未分组。[拖入](../../../.local/tooltip-parity/evidence/joint27/into.log)与[拖出](../../../.local/tooltip-parity/evidence/joint27/out.log)各 16 个拖动事件，分组计数 1 / 2 → 2 / 1 → 1 / 2。[中途移出和重入](../../../.local/tooltip-parity/evidence/joint27/reentry.jpg)后同位置侧栏局部差 0，原组为无效落点，拖影仍会经过其组名。未据此放行屏缘裁切和跨端视觉。[整窗差](../../../.local/tooltip-parity/evidence/joint27/diff.json)进入前、悬停、退出为 1,998,134、2,000,106、1,998,392。

**同会话路由实测。** [签名包](../../../.local/tooltip-parity/evidence/joint28/Hrafn%20Preview.app/)对应 `8c325d94`。使用 Backend `ef5c5b83` 的隔离 Core、Agent、合成模型和 Telegram。真实管理路由切换，未改权限或契约。[四次请求](../../../.local/tooltip-parity/evidence/joint28/serve.3RG2l1u3/message-posts.jsonl)、[模型入参和回执](../../../.local/tooltip-parity/evidence/joint28/serve.3RG2l1u3/evidence.jsonl)、[逐事件对应](../../../.local/tooltip-parity/evidence/joint28/observed.json)均按会话和请求检查。每次只新增一个事件，私下追问未增加投递。普通输入额外存工作区版本，引用类按既有讨论格式存正文和修订、另存父消息，解码后字段相符。201 和历史均不能证明图层进入模型。

- [旧版待发](../../../.local/tooltip-parity/evidence/joint28/old-pending-draft.json)在 HTTP 发布可读时断网留下。切到 Topic 后[重开原稿](../../../.local/tooltip-parity/evidence/joint28/topic-upgrade-draft.json)相同，未自动发送。[手工重试](../../../.local/tooltip-parity/evidence/joint28/retry-tip.jpg)保留原键和请求原文，提示说明引用不代表采用。请求有 Watch 编号，实际模型未收图层或对应编号。
- 引用同一配对 Topic 的[原问](../../../.local/tooltip-parity/evidence/joint28/q-drag-draft.json)和[原答](../../../.local/tooltip-parity/evidence/joint28/reply-attached-draft.json)，独立来源 3470.5 的修订分别为 3463.7 和 3468.4。模型均收对应父消息、修订与 ETH 15 分钟视口，无 Watch 图层。恢复 HTTP 后[旧问答受限](../../../.local/tooltip-parity/evidence/joint28/fresh-sent.jpg)，独立修订仍可见。
- [HTTP 可读、断网、切到 Topic 后恢复连接](../../../.local/tooltip-parity/evidence/joint28/source-trip.jpg)分别显示两层、待刷新和独立 Agent 层。四份未发送草稿逐字节相同。恢复 HTTP 后用原稿新发，本轮上报图层重新出现 3465.5。[打开触发图再撤回来源](../../../.local/tooltip-parity/evidence/joint28/trigger-result.jpg)，下次跟进读取后受限图退出。提醒文本、触发样本与确认线都不作为图层发布凭据。**有效 Topic 引用与 Watch 同发未通过。**
- [独立故障样本](../../../.local/tooltip-parity/evidence/joint29/serve.Z2eW9aCY/evidence.jsonl)仅对签名客户端的跟进 GET 注入错误，不能替代真实授权撤回。[503](../../../.local/tooltip-parity/evidence/joint29/stale-sent.jpg)后旧线标待刷新，新发不附编号。本轮上报为空，原线仍在当时有权读取的历史上下文。退避期间的 `forbidden.png` 早于 403。收到 [403](../../../.local/tooltip-parity/evidence/joint29/denied-actual.jpg) 后整条会话不可读，原图和采纳入口清空。解除模拟后先收到 200 再点击，按自动恢复记录。[恢复后新发](../../../.local/tooltip-parity/evidence/joint29/sent-readable.jpg)的本轮上报含 3465.5。两套夹具订单、尝试、下单任务均为零。

- [最终版 404 对照](../../../.local/tooltip-parity/evidence/joint35/lost.jpg)在跟进 GET 返回 404 后移除 Watch 线、详情、采纳入口，保留独立 Agent 线。故障持续期间[重开](../../../.local/tooltip-parity/evidence/joint35/reopened.jpg)没有自动重发。[读回 200](../../../.local/tooltip-parity/evidence/joint35/serve.8ERimmrZ/evidence.jsonl)后再发，事件 5 → 6，ETH 15 分钟图层带原线 3465.5。四份草稿相同。仅客户端 GET 模拟 404，服务端来源始终可读。两次首次窗口尺寸校验均被拒，重新定位后核对签名、窗口尺寸和显示配置才取图。

**复核范围。** 主会话核对 joint28、29、35 共七次窗口发送。筛除种子请求，逐个关联请求键、201、回执正文的事件与序号、存储记录和模型输入，每项都只有一条匹配。模型为隔离夹具，可证入参，不能证明模型据此推理或写回。独立复算覆盖 joint28 和 29 的原始事件、请求与截图，确认断网、路由撤回和模拟拒绝的区别。403 阻止整条会话读取，不能据此要求显示该会话的独立图。单独失去 Watch 的独立图保留由路由切换和 404 样本支持。真实账户撤权过程及 403 期间带稿发送未实测。

### 底栏、个人历史和会话创建 · joint30–34

**签名包与检查。** 底栏为 459fd6aa，归档发送保护为 54dcc168。[最终签名包](../../../.local/tooltip-parity/evidence/joint33/Hrafn%20Preview.app/)在[非空归档](../../../.local/tooltip-parity/evidence/joint33/doctor/preview.json)和[空归档](../../../.local/tooltip-parity/evidence/joint34/doctor/preview.json)中程序摘要相同。两项 Rust 改动合并后[桌面测试](../../../.local/tooltip-parity/evidence/joint33/full.log)通过 251 项、忽略 1 项。[全仓检查](../../../.local/tooltip-parity/evidence/joint32/check.log)退出 0，2,043 项全部通过。该轮检查开始于最后两项 Rust 微调之前，期间没有变更 TypeScript。[上一轮](../../../.local/tooltip-parity/evidence/joint28/check.log)各批次同样合计 2,043 项通过，外层 zsh 赋值只读变量失败，未据此认定命令退出 0。更早的 HTTP 首败及复试仍保留。

**从后台任务移到归档。** [首轮跨入口原图](../../../.local/tooltip-parity/evidence/joint30/buttons.png)涵盖底栏、标题与 Dock。浏览器到产物在两端相距不同，不能据此验收相邻按钮。第一轮调整[静态图标反而偏亮](../../../.local/tooltip-parity/evidence/joint31/footer.jpg)，继而改用显式图标颜色和悬停透明度。[中间版](../../../.local/tooltip-parity/evidence/joint32/measured.json)静止峰值 RGB 121/127/152。最终静止与悬停的峰值分别为 128/134/160、196/205/241，两端一致。底栏按各自 AX 中心真实移动，参考热区宽 23.375 pt，目标 23.5 pt，高均为 18.5 pt。手动比较保留原始坐标和内容差异，无平移、无去色。

| [空归档双窗](../../../.local/tooltip-parity/evidence/joint34/comparison.png) | 静止 | 后台任务 | 归档 | 退出 |
| --- | ---: | ---: | ---: | ---: |
| 改前两按钮差异像素 | 2,961 | 4,227 | 4,097 | 2,961 |
| 修后两按钮差异像素 | 2,681 | 2,707 | 2,708 | 2,681 |
| 修后整窗差异像素 | 1,985,943 | 1,988,838 | 1,988,124 | 1,985,645 |

[原图统计](../../../.local/tooltip-parity/evidence/joint34/measured.json)的两按钮矩形为设备像素 左上 (81, 1818) 到右下 (201, 1876)，右下不含。参考 144 帧、目标 143 帧，各四次事件均收件。[实际点击](../../../.local/tooltip-parity/evidence/joint34/actions.jpg)可开后台菜单、退出、进入归档和返回。对各自进入前，退出后底栏区域均差 0，整窗分别为 2,111 和 0。表中整窗数值为跨端差。参考含 49 条归档，空归档指 Hrafn。另测 [Hrafn 两条归档](../../../.local/tooltip-parity/evidence/joint33/measured.json)，归档按钮展开到 33 pt，退出后底栏差参考 41、目标 0。参考变化位置在 x 361–439、y 1833–1852，超出两按钮区域。现有结果不能证明图标像素或全程动效一致。

**两种归档。** 普通会话仅改变本机列表。[归档、恢复、撤销](../../../.local/tooltip-parity/evidence/joint32/recovery.jpg)保留本地稿。首次[空列表返回](../../../.local/tooltip-parity/evidence/joint32/back-probe.jpg)未切回，随后同坐标三轮完成，原因未证。[主会话历史菜单](../../../.local/tooltip-parity/evidence/joint32/history-open.jpg)可打开之前的草稿。个人新对话会更换 Core 上的主会话。归档内可编辑本地稿，发送受限。旧版回车产生[会话出错标记](../../../.local/tooltip-parity/evidence/joint32/shared-enter.json)，[恢复后仍残留](../../../.local/tooltip-parity/evidence/joint32/shared-restored.json)。新版保留键盘拦截和辅助功能禁用理由，改为在[输入区提示](../../../.local/tooltip-parity/evidence/joint33/notice.jpg)。

- [同一 Core 升级和复走](../../../.local/tooltip-parity/evidence/joint33/archive.jpg)中先新建，再开归档、展开和关闭纸夹、编辑原稿、点发送、按回车。编辑后和[回车后](../../../.local/tooltip-parity/evidence/joint33/after_enter-drafts.json)草稿相同，待发为零。会话未报错，事件计数仍为 1，模型调用和订单尝试均为零。
- 首次点击设置中的设为主对话，页面关闭但[主键未变](../../../.local/tooltip-parity/evidence/joint33/checked-core.json)，保留为未解释的失败。第二次先悬停再点，主键从[新会话](../../../.local/tooltip-parity/evidence/joint33/created-core.json)切回[原会话](../../../.local/tooltip-parity/evidence/joint33/restore2-core.json)，与[初始值](../../../.local/tooltip-parity/evidence/joint33/original-core.json)一致。发送按钮可用，原稿逐字节相同，未执行发送。
- [两种纯对话布局按 ⌘N](../../../.local/tooltip-parity/evidence/joint33/create.jpg)均创建普通会话并打开图表，个人主会话和个人草稿保持。[事件](../../../.local/tooltip-parity/evidence/joint33/created-events.json)有三条 session 作用域记录，含初始夹具。不能认定支持新建专属纯对话类型。
- [新建失败和重试](../../../.local/tooltip-parity/evidence/joint34/creation.jpg)只暂停本轮无账户 Core。等待时切到 BTC 复盘，超时提示无法确认结果。恢复后未见自动新增，手动重试后会话数 1 → 2。第二次[尝试延迟成功回执](../../../.local/tooltip-parity/evidence/joint34/selection-all.jpg)也出现超时，文件名 late_success 不代表成功。[再次重试](../../../.local/tooltip-parity/evidence/joint34/retry2.jpg)会话数 2 → 3，选中行仍有原稿。未直接捕获重试键或响应与切换的先后，迟到成功回执不抢焦仍只计回放。

独立复算支持共享归档修正前后的差异、第一次恢复未切换及第二次恢复成功。复算 [Alma](../../../.local/tooltip-parity/evidence/joint34/status/alma/trace.json) 和 [Preview](../../../.local/tooltip-parity/evidence/joint34/status/preview/trace.json) 的 640 × 240 px 底栏区域，静止、任务悬停、归档悬停的跨端差分别为 19,658、23,224、22,531。两次新建分别计数。第一次重试结束为 2 条，第二次另按 ⌘N，等待及超时均为 2 条，再重试后为 3 条。证据不支持将两次手动新建合并成一条请求的重复收件。

### 九维复核范围

1. **入口与状态**　[现用调用](../../../.local/tooltip-parity/evidence/joint42/inventory.tsv)与[迁移表](migration.tsv)按文件、行和变体逐项一致。原 75 项加 7 项，现有 77 个调用、4 个转移项与 1 个仅保留无障碍名称的普通态入口。六类入口均有调查，静态发现不能证明每个入口在各状态都可用。
2. **文字与图形**　[按钮边缘读数](../../../.local/tooltip-parity/evidence/joint23/trace-check/control-edges.json)中，搜索和收起静止差 164、116，悬停后差异扩展到外缘。[禁用前进](../../../.local/tooltip-parity/evidence/joint23/trace-check/forward1.png)三态差 32，均在 `[352,37,362,55)`，每点最大通道差 1，未归零。图上从左到右为参考、目标和差异位置，仅放大供定位。
3. **布局与位置**　[同包全窗与局部](../../../.local/tooltip-parity/evidence/joint23/trace-check/latest.json)在原始坐标比较。标题和输入框分别保留长文、省略、展开及拖动样本。多屏窗口边、混排裁剪与同轴翻转没有完整配对。
4. **主题与显示环境**　[混合夹具双窗](../../../.local/tooltip-parity/evidence/joint23/diff.json)主题不同，三个阶段均差 6,134,466，只供调查。深色同包复验和单端浅色分列。实机两块屏均 2×，共享外观、显示模式和减少动态效果未改动。
5. **指针、键盘与辅助功能**　[在线及独立原件复算](../../../.local/tooltip-parity/evidence/joint23/trace-check/report.json)共 72 条、228 个事件、4,619 帧。23 次按实际 AX 中心取设备像素点。70 条有同目录计划，另两条右内点复录仅能对照原计划和本次输入记录。35 对保存 111 幅各阶段原位差分，最近访问和在线会话行没有同态参考。
6. **互斥、遮挡与焦点**　两批搜索切新建的四条轨迹中，两个按钮各自出现过高亮，同时出现指定高亮实色的帧为 0。提示区过渡交叠另计。跨窗遮挡第 4 张对前一张整窗差 1,067,822，纸夹 338 和相邻区域 451 均只有一级变化。[原件对照](../../../.local/tooltip-parity/evidence/joint21/pointer-review/drag-cover.jpg)与[逐通道结果](../../../.local/tooltip-parity/evidence/joint21/pointer-review/residual.json)不足以确认漂移产生于合成还是绘制。
7. **动效与恢复**　两组在线相邻轨迹退出时参考仍差 597 / 594，Preview 均为 0。六条退出序列末三帧不同。独立搜索、收起重入的中断各仅两帧，原右内点退出和补测均余 94,923。不能由此推断连续流畅度。缺完整缓动、快速打断和减少动态效果记录。
8. **动态内容与异常**　[新建会话](../../../.local/tooltip-parity/evidence/joint5/creation-backend.log)回放验证提交后 503、同键重试、迟到回执和离线，保留旧版 404。实机新建、实际模型、模拟投递与离线回放分列，真实论坛投递和机器人回链未验。
9. **跨入口一致性**　[三个入口](../../../.local/tooltip-parity/evidence/joint3/entries-bound/report.json)的新建、附件、Dock 局部见证均为 BLOCKED。其他状态不得借用搜索结果。个人历史和共享归档的签名操作见上，单栏与多窗切换仍缺完整覆盖。独立复核维持 FAIL，不申请引擎豁免。

### `ae2a6e03` · 图形管理、附件与分组实机复验

**图形管理。** [修前](../../../.local/tooltip-parity/evidence/joint24/thin.json)只有一条水平线时两个按钮都变灰，系统仍把两者读作可用。双线首行和末行的不可用方向也报可用。修复沿用绘图命令的 `enabled` 判断，禁用时同时设置辅助功能节点，不改变布局、透明度和命令。用[修后签名包](../../../.local/tooltip-parity/evidence/joint25/doctor/preview.json)复走原路径。将图表向右收窄 64 pt，单线、首行、末行的「上移 / 下移」分别为[禁用 / 禁用](../../../.local/tooltip-parity/evidence/joint25/thin.json)、[禁用 / 可用](../../../.local/tooltip-parity/evidence/joint25/list-2.json)、[可用 / 禁用](../../../.local/tooltip-parity/evidence/joint25/line-top.json)。

- [两行操作](../../../.local/tooltip-parity/evidence/joint25/positions.jpg)中点灰色方向未换序，可用方向从 48,375 / 48,882 移到 48,882 / 48,375，再[上移恢复](../../../.local/tooltip-parity/evidence/joint25/up.jpg)。[关面板再开](../../../.local/tooltip-parity/evidence/joint25/reopen.jpg)仍是恢复后的顺序。[原位差分](../../../.local/tooltip-parity/evidence/joint25/native-diffs.json)中，重开对最初列表 `[2554,494,3026,622)` 差 0，整窗 22,585。相同选中行的修前后局部差 0，整窗分别差 73,060 和 73,199。行情、指针与窗口内容变化全部计入。
- [全树连续读取](../../../.local/tooltip-parity/evidence/joint25/ax-stability.log)12 次均为首行上移禁用且无 AXPress，下移可用且有 AXPress。[按坐标查询](../../../.local/tooltip-parity/evidence/joint25/point.log)仅命中窗口。`list.json`、`bottom-disabled.json`、`up.json`、`reopened.json` 有缺行，按钮可见时另有完整树记录和[末行点击后的系统读数](../../../.local/tooltip-parity/evidence/joint25/bottom-disabled.log)。缺行不能当成禁用。未记录每次点击的进程事件序列。
- [本版全仓检查](../../../.local/tooltip-parity/evidence/joint25/check.log) `mise exec -- pnpm check` 2,043 / 2,043，零失败、取消或跳过。上一版 HTTP 首败和两次重试仍单列。归档后的 [Preview](../../../.local/tooltip-parity/evidence/joint25/Hrafn%20Preview.app/) 通过严格验签。三个隔离实例、测试监听及临时状态已回收。
- [Rust](../../../.local/tooltip-parity/evidence/joint25/full.log) 250 通过、1 忽略。[绘图回放](../../../.local/tooltip-parity/evidence/joint25/controls.log)验证合成历史、撤销重做和附件边界，保留 [41 张回放图](../../../.local/tooltip-parity/evidence/joint25/replay/)。[静态清单](../../../.local/tooltip-parity/evidence/joint25/inventory.tsv)与上轮逐字节一致。

**侧栏和 Composer。** `joint24` 使用 `1fe7060c`。系统外部拖入三行文本。[确认、切走、返回](../../../.local/tooltip-parity/evidence/joint24/roundtrip.jpg)后原会话保留 157/4096 摘录，另一会话空白。[撤销与移除](../../../.local/tooltip-parity/evidence/joint24/undo.jpg)后原文保留。原会话的发送状态从待确认、确认、返回、撤销到移除依次为关、开、开、关、开。没有按发送。两个本地 Core 夹具均为零账户、零调用。

- [跨组拖动](../../../.local/tooltip-parity/evidence/joint24/drag.jpg)的[拖入](../../../.local/tooltip-parity/evidence/joint24/into.log)和[拖出](../../../.local/tooltip-parity/evidence/joint24/out.log)分别收到一次按下、16 次拖动、一次松开。复核组 / 未分组计数 1 / 2 → 2 / 1 → 1 / 2。移动时浮影与组名重叠，保留原图。独立复核覆盖同一批证据，没有第二次独立实操。
- [筛选操作](../../../.local/tooltip-parity/evidence/joint24/filter-set.jpg)包括全部、指定组、未分组、运行中、待确认、未读、置顶和收藏。指定组一行，未分组含主会话和两条普通行。置顶和收藏分别实测空态与一条。运行中、待确认此次只有空态。未读的非空样本见 `joint23`。[返回全部](../../../.local/tooltip-parity/evidence/joint24/returned.jpg)可见快捷行、原组行和未发正文。第一次脚本的选项参数未拆开，点击工具在解析坐标时退出，后续按当前菜单逐项传参重测。

**复焦和时序。** [两端 16 个时点](../../../.local/tooltip-parity/evidence/joint24/focus/events.json)中，已显示后失活、原位复焦时，搜索按钮与提示区对各自静止图均差 0。移动 1 pt 后两端都恢复，移开再进入也恢复。复焦瞬间整窗仍差 [6,560 / 2,875](../../../.local/tooltip-parity/evidence/joint24/focus/counts.json)。

| 双窗搜索 | 进入前整窗差 | 悬停整窗差 | 退出整窗差 |
| --- | ---: | ---: | ---: |
| [修前](../../../.local/tooltip-parity/evidence/joint24/diff.json) | 2,115,780 | 2,117,606 | 2,115,828 |
| [修后](../../../.local/tooltip-parity/evidence/joint25/diff.json) | 2,117,359 | 2,117,493 | 2,116,048 |

两轮都以窗口原点比较 RGBA，提示带 `[295,73,535,174)` 悬停差 1,966，进入前与退出均差 304。整窗变化不能归因于绘图按钮。独立复算核对了两轮整窗和身份，未独立验签。主会话复验归档包签名。[368 帧时间记录](../../../.local/tooltip-parity/evidence/joint25/activation.json)按每一事件起点加帧时间计算。提示带首个变化帧起点在进入后 34.01–64.57 ms，退出后持续回到底图的首帧起点为 150.73–164.15 ms。最大采样起点间隔 79.67 ms，首帧时间不等于实际启动时间。中间帧没有逐张跨端判等。

### 同起点、同价手绘与 Watch 周期

[同一签名程序](../../../.local/tooltip-parity/evidence/joint26/doctor/preview.json)运行于原有修订夹具。两个合成演示账户，零其他账户、绑定、订单、尝试和下单任务。以下路径止于草稿。服务记录有一条初始化 HTTP 请求，载荷只有正文和视口，不能计为本次标注发送。

1. 配对 Topic 采纳 [v1 来源](../../../.local/tooltip-parity/evidence/joint26/adopted.jpg)，只移出附件并隐藏副本。在 ETH 15m 的同一坐标 `(1363,548)` 画水平线两次。[手绘前](../../../.local/tooltip-parity/evidence/joint26/pre-state.json)留一条来源线，无附件。[首笔](../../../.local/tooltip-parity/evidence/joint26/drawn-state.json)与[重画](../../../.local/tooltip-parity/evidence/joint26/repeat-state.json)投影完全相同，整窗差 0。两条均为 `1798579800000`、`3470.5`，ID 不同。来源只在下标 0，草稿只附下标 1，无 `adjustments`。[两行分别选中](../../../.local/tooltip-parity/evidence/joint26/select.jpg)后，只有来源副本出现「回原图 · v1」和「原消息」。
2. 独立 HTTP 对照会话从 [Watch seq 5](../../../.local/tooltip-parity/evidence/joint26/watch-card.jpg) 进入触发快照，实点原绘图位置与画布后未新增标注，返回实时图后[恢复绘图工具](../../../.local/tooltip-parity/evidence/joint26/watch-check.jpg)。L 键有发送记录，无进程收件见证。标题区[图形管理悬停和移出](../../../.local/tooltip-parity/evidence/joint26/title.jpg)对进入前整窗差 11,248 → 0。
3. [ETH 1h 手绘 3478](../../../.local/tooltip-parity/evidence/joint26/hour-draft.jpg)留在草稿时，从[提醒定位](../../../.local/tooltip-parity/evidence/joint26/blocked.jpg)与[周期菜单](../../../.local/tooltip-parity/evidence/joint26/manual.jpg)切到 15m 均提示先发出或移除标注。仍停在 1h，原稿未变。移出后同一操作切到 15m，可[采纳 Watch 3465.5](../../../.local/tooltip-parity/evidence/joint26/watch-copy.jpg)，没有会话 Agent 版本链接。
4. [回环记录](../../../.local/tooltip-parity/evidence/joint11/revision-fixture/gui.dvyV1Gyx/evidence.jsonl)见断开和恢复。两个会话的标注、附件、来源和待发数在[断开前](../../../.local/tooltip-parity/evidence/joint26/drafts-prior.json)、[断开时](../../../.local/tooltip-parity/evidence/joint26/drafts-down.json)、[重连后](../../../.local/tooltip-parity/evidence/joint26/drafts-up.json)一致。两端待发均为 0。[切回两个会话](../../../.local/tooltip-parity/evidence/joint26/revisit.jpg)各自正确。以上没有验证配对 Topic 引用与有效 HTTP Watch 同发。

### 上一签名包 `1fe7060c` · 仍未通过产品验收

- [独立复验](../../../.local/tooltip-parity/evidence/joint22/independent/summary.json)与上轮的 16 份采集计划相同。完整画幅 3236 × 1896，1,237 帧、52 次移动，含其他操作和差分共 3,033 张 PNG。[两端 Esc 回执](../../../.local/tooltip-parity/evidence/joint22/independent/esc2/receipt.json)各 7 个事件。独立反查误拼了两次文件名前缀，主会话从 12 张原图重新比较六对整窗，全部吻合。按下 Esc 后差 2,117,692 px，前进禁用两端共 129 帧对各自按钮与提示带无变化，跨端按钮仍差 32 px。不同内容的整窗差不全部归因于组件。
- [实色计数](../../../.local/tooltip-parity/evidence/joint22/independent/esc-audit.json)与按钮全幅计数分开。纸夹悬停、Esc、移出、重入依次为参考 2,665 / 2,721 / 0 / 2,665，Preview 2,784 / 2,858 / 0 / 2,784。禁用 96 帧无按钮或提示变化。[跨窗覆盖](../../../.local/tooltip-parity/evidence/joint22/independent/cover-audit.json)六帧无高亮及提示实色，单帧按钮仍差 338。[此前端点](../../../.local/tooltip-parity/evidence/joint21/pointer-review/caret.png)的 102 px 位于 x=605–607、y=1710–1743，形状和位置对应输入光标，仍计入整窗。保留[拒绝记录](../../../.local/tooltip-parity/evidence/joint22/independent/rejections.json)。
- [两次右抓原图](../../../.local/tooltip-parity/evidence/joint21/pointer-review/rows.jpg)中当前行活动时间分别是 5m 与 1m。`joint17` 和 `joint21` 的 16 组累计事件序列和坐标相同。[侧栏逐组比较](../../../.local/tooltip-parity/evidence/joint21/pointer-review/report.json)两行触边均差 146，范围在 x=452–463、y=434–450。当前行近移差 205，另一行远移差 208，差异也延伸到头像。更早的 143–155 不替换。触边浮影仍有裁切，未取得同态参考，不做归零。独立行拖入纸夹对上一签名版差 602，全部位于按钮右侧 19 列。两次按住的行显示 12m / 3m，AX 宽 180.5 / 186.5 pt。从 x=205 拖到 311 pt，按行宽算得浮影右缘 x=641 / 653 px，与 y=1812 处实测一致。[边缘剖面](../../../.local/tooltip-parity/evidence/joint21/pointer-review/edge-profile.json)另有 26 个采样点不同，仍保留整窗差 162,022。
- [第九至十四版原始轨迹复查](../../../.local/tooltip-parity/evidence/joint21/archive-review/index.json)包含独立采集，覆盖 440 条、1,351 个事件、31,717 张图。逐图解码，记录散列与修正到事件时间轴的采样起止，复检当前归档中的窗口身份、显示器、输入与一一对应关系。第九版外上点进入前仅一帧，维持拒绝。第十四版独立重入的四个中断阶段各两帧，只能证实事件和已录状态。最大同阶段采样间隔约 153 ms，不能据此判定应用掉帧或顺滑。
- [本轮全检首败](../../../.local/tooltip-parity/evidence/joint21/check.log) 2,042 / 2,043，`tests/scenarios/core-http.test.ts:131` 报 `read ECONNRESET`。[原文件](../../../.local/tooltip-parity/evidence/joint21/http-retest.log)随后 20 / 20。[同命令整仓复跑](../../../.local/tooltip-parity/evidence/joint21/check-again.log)退出 0，六组分别通过 69、74、21、47、393、1,439，共 2,043 项，零失败、零取消。未改后端、断言、超时或并发，未证明首败原因。[归档程序](../../../.local/tooltip-parity/evidence/joint21/Hrafn%20Preview.app/)与 joint21、joint22、joint23 的签名摘要一致。归档后再次通过严格验签。

### HTTP 混合来源、真实外部拖放和筛选

- [双来源签名实测](../../../.local/tooltip-parity/evidence/joint23/layers.jpg)使用 `75d7aea0` 隔离真实 Core，合成行情、本地回环模型和模拟 Telegram。同一 ETH 15m 里 HTTP Watch 已发布的 3465.5 与私有 Agent 3470.5 来自不同工具调用。点击同一点显示「Agent / Watch · 2」→「Agent / Watch 已隐藏」→恢复。分别打开来源卡，只有 Watch 有[触发时](../../../.local/tooltip-parity/evidence/joint23/trigger.jpg)。[历史快照](../../../.local/tooltip-parity/evidence/joint23/return.jpg)保留提醒线，原绘图热区只移动十字线，返回实时后两条原线和理由卡恢复。[图形管理](../../../.local/tooltip-parity/evidence/joint23/manager.png)显示 3475.9 用户线。
- [私有修订草稿](../../../.local/tooltip-parity/evidence/joint23/draft.png)中 3470.5 → 3475.9，点击一次发送。核对[原始提交](../../../.local/tooltip-parity/evidence/joint23/mixed/gui.37HoOIk7/message-posts.jsonl)和[服务记录](../../../.local/tooltip-parity/evidence/joint23/mixed/gui.37HoOIk7/evidence.jsonl)，201 一次，`verified_adjustments` 和 `reported_watch_layer` 同次送达回环模型。断线前后与附件操作后的[三次核验](../../../.local/tooltip-parity/evidence/joint23/verified.json)保留。退出后追加一次，原始快照行号 358、376、1844、1854，[四次核验](../../../.local/tooltip-parity/evidence/joint23/trace-check/closed.json)均为回执 200、事件数 7、零绑定零订单。初查误把 `stored.payload_json` 看成 `stored`，又把 HTTP 的交付状态当成内部状态。按配套 `src/runtime/client-scopes.ts:125` 核实内部为 `sent`，HTTP 为 `available`。消息历史保留修订和视口，[重开历史](../../../.local/tooltip-parity/evidence/joint23/history.png)无 Watch 投影，提醒仍有原线。此消息不含 Topic 引用。
- [普通私有引用](../../../.local/tooltip-parity/evidence/joint23/plain.jpg)追加可编辑文字。[前图](../../../.local/tooltip-parity/evidence/joint23/plain-before.png)与[后图](../../../.local/tooltip-parity/evidence/joint23/plain-after.png)的本机文件修改时间为 05:31:31、05:31:34，均晚于该批私有提交记录文件的 05:24:08。画面中 `mixed-joint23` 已有收到的回复，下方才出现新草稿。文件时间仅供定位，不作为事件送达时间。[私下追问](../../../.local/tooltip-parity/evidence/joint23/structured.jpg)另有可独立取消的 Topic 原答卡。两份草稿都没有再次发送。[既有 Core 负例](../../../.local/tooltip-parity/evidence/quote1/new-core.tap)的 `private-http` 父消息返回 404，带 `audience: telegram` 的组合返回 400。未进行真实论坛投递。
- [原生外部拖入](../../../.local/tooltip-parity/evidence/joint23/bad.jpg)由独立 AppKit 进程通过系统文件 URL 拖放，只用合成材料。无效图片报错，[同时拖入两份被拒，随后单份预览三行](../../../.local/tooltip-parity/evidence/joint23/text.jpg)。[OCR 读取中切会话](../../../.local/tooltip-parity/evidence/joint23/ocr.jpg)目标会话不显示附件，回来原会话有截断预览。再次读取中[移除并开启新路径框](../../../.local/tooltip-parity/evidence/joint23/cancel-ocr.jpg)，相隔约 4 秒的两幅原图整窗零差，新路径框仍持焦。未独立见证已取消任务何时完成，未确认、未上传。
- 第一版切换驱动未释放 Control，后续点击样本不用于判定普通左键。用无修饰 Esc 恢复，随后完整发送按下、Control、Tab、释放 Control、释放鼠标。[目标进程回执](../../../.local/tooltip-parity/evidence/joint23/late-confirmed.log)记录四次主要事件的 Control 标志为假、真、真、假。[切换后松开](../../../.local/tooltip-parity/evidence/joint23/clean-check.jpg)目标会话未出现路径框，松开前后全窗差 915，全部在纸夹按钮内。纸夹仍可用，原草稿保留，再点私有引用并展开可看到追加内容。
- [未读筛选](../../../.local/tooltip-parity/evidence/joint23/unread.jpg)从四条到一条再恢复。行内标签在指针进入菜单项时消失，未遮窗控。[最窄侧栏](../../../.local/tooltip-parity/evidence/joint23/narrow.jpg)按 248 pt 内容加 10 pt 边缘，标题省略，草稿、未读数和时间可见。悬停显示全名，更多按钮代替时间。[菜单退出](../../../.local/tooltip-parity/evidence/joint23/menu-review.jpg)后未留菜单或提示。缺少相同内容、分组、头像和相同宽度的 Alma 对照。

### 纸夹 Esc 与分组实机复验

- [修前双端原件](../../../.local/tooltip-parity/evidence/joint19/esc/)先移到空白，移到纸夹中心悬停，按下并释放无修饰 Esc，再移出、重入和移出。参考保留高亮，目标高亮回到静止态。[首版改动](../../../.local/tooltip-parity/evidence/joint20/esc/detail.png)在绘制中用新一帧 hitbox 查询已提交的上一帧，普通悬停对静止态的按钮变化 3,204 → 59，出现回退。保留[完整失败记录](../../../.local/tooltip-parity/evidence/joint20/esc/counts.json)与[全检通过记录](../../../.local/tooltip-parity/evidence/joint20/check.log)，这版没有合入。
- 保留鼠标原查询。键盘输入时只延续已在按钮内的悬停，当前帧提交后按实际位置和遮挡复核。两个签名窗口通过[原驱动](../../../.local/tooltip-parity/evidence/joint19/clip.swift)记录 `[5,5,10,11,5,5,5]`，键码 53。[原图及差分](../../../.local/tooltip-parity/evidence/joint21/esc/)和[同尺度细节](../../../.local/tooltip-parity/evidence/joint21/esc/detail.png)显示提示退场且高亮保留。Esc 对静止态，按钮差参考 3,130、目标 3,186。Esc 对首次悬停，按钮差分别 99、102。重入对首次悬停，两端按钮和上方提示范围各自零差，整窗参考 2,209、目标 0。最后移出目标整窗仍差 102，未作扣除。
- [重复点按](../../../.local/tooltip-parity/evidence/joint21/click.log)仍是路径框持焦，纸夹与发送均禁用。[禁用悬停](../../../.local/tooltip-parity/evidence/joint21/busy/frames.json)102 帧，整窗峰值 407，纸夹和上方区域均为零。[拖出与释放差分](../../../.local/tooltip-parity/evidence/joint21/cancel-diff.png)整窗零差。另有 [Rust](../../../.local/tooltip-parity/evidence/joint21/full.log) 250 过、1 忽略和[附件回放](../../../.local/tooltip-parity/evidence/joint21/attachment.log)。
- 本机重命名弹窗的通用输入工具被拒。先用 Computer Use 确认「名称」唯一持焦，再发只绑定隔离窗口的 Unicode 事件。[长标题和置顶](../../../.local/tooltip-parity/evidence/joint21/titles.jpg)整行省略，悬停完整换行，AX 包含完整标题、状态与时间。[快捷行、分区、原行与更多](../../../.local/tooltip-parity/evidence/joint21/group.jpg)按位置分别命中。通过[原行子菜单](../../../.local/tooltip-parity/evidence/joint21/groups.png)创建观察组。[实点该组加号](../../../.local/tooltip-parity/evidence/joint21/create-result.jpg)后目标组 1 → 2，未分组仍 2，置顶仍 1。点击快捷行图钉后原行仍在，置顶区消失。
- 折叠后[保留当前有草稿的行](../../../.local/tooltip-parity/evidence/joint21/folded.json)，组标题只报「折叠 1 个」。换到另一条再折叠后[汇总隐藏行的草稿](../../../.local/tooltip-parity/evidence/joint21/hidden.json)，展开返回看到[未发送的原文](../../../.local/tooltip-parity/evidence/joint21/draft.jpg)。[本版调用清单](../../../.local/tooltip-parity/evidence/joint21/inventory.tsv)为 Alma 416、Hrafn 78。旧名称在迁移表中作为对应键，当前第 844 行按实际来源显示 Agent、Watch 或两者。
- [浅色原版逐帧复核](../../../.local/tooltip-parity/evidence/joint21/light-review/audit.json)核对 `joint10` 签名身份及输入。纸夹 88 帧，整窗退出差 9,839，按钮和上方区域退出差 0。禁用前进 91 帧，整窗峰值 102、退出 0，按钮及下方范围全程 0。相邻采样起点间隔最大分别为 41.02 和 32.53 ms。未证明两次采样之间没有闪现，亦非浅色双端。
- [浏览器新标签 230 帧](../../../.local/tooltip-parity/evidence/joint21/browser-review/stats.json)按三批原始区域逐帧重算。进入前末幅与退出末幅差 7,383、7,505、7,505，其中 R、G 各减一且 B、A 不变的分别 5,524、5,542、5,542。第六幅退出起与进入第一幅零差。两次独立采集的进入前、首入、悬停末、退出末互比均零差，与主采集相同四态各差 519。保留底图变化，仍不能确定颜色变化来自渲染或窗口合成。

### 原答与独立修订的离线发送

`6afe073b` 的原生签名窗口 4575 / 37051，回环 Core 只用合成数据。首次调整窗口尺寸被拒，第二次定位同时匹配话题行和菜单，坐标工具在发事件前终止。限定唯一话题行后完成以下操作。

1. [原答与独立私有图形](../../../.local/tooltip-parity/evidence/joint18/quoted.png)同时进入 Composer。把 ETH 15m 的 3470.5 改到 3474.9，断开 TCP 后[实点发送](../../../.local/tooltip-parity/evidence/joint18/offline.png)。本地只有一条[待确认请求](../../../.local/tooltip-parity/evidence/joint18/pending-request.json)。[断线画面](../../../.local/tooltip-parity/evidence/joint18/pending.png)保留草稿和修订，父引用原文暂不可查看，普通发送禁用。
2. [首次恢复](../../../.local/tooltip-parity/evidence/joint18/up.png)原答重新可读，侧栏仍显示有草稿及会话出错。两次快照事件数都是 5，未发生自动重发。点击「重试原发送」后只记录到[一条 201 请求](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.oVp0mo8w/message-posts.jsonl)，请求键和请求体逐字节一致。待发数 1 → 0，草稿清空，[侧栏错误消失](../../../.local/tooltip-parity/evidence/joint18/retry.json)。
3. [再次断开又恢复](../../../.local/tooltip-parity/evidence/joint18/restored.png)，[五次存储快照](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.oVp0mo8w/evidence.jsonl)前两次没有匹配事件，手动重试后每次均只有该请求对应的一个事件，引用、修订和视口与请求一致。事件总数 5 → 5 → 6 → 6 → 6，后三次查回执均为 200，订单、绑定、提交及下单尝试均为零。[实点原答](../../../.local/tooltip-parity/evidence/joint18/reply.png)显示「引用定位 · 原回答」。[再点历史图](../../../.local/tooltip-parity/evidence/joint18/historical.png)显示两线，实时编辑工具退出。按实际点击顺序，[显隐图](../../../.local/tooltip-parity/evidence/joint18/layers.jpg)依次为两线、仅原线、无线、仅副本、两线。`mine.png` 和 `agent.png` 文件名表示点掉的按钮。
4. [新 Core 负例](../../../.local/tooltip-parity/evidence/quote1/new-core.tap)中父事件和绘图源不同。未送达的两种父引用各为 404，附 Telegram 受众、仅讨论标记、附件的组合各为 400。撤权后四种组合的新请求及原键重试均为 404，私有历史四行保留图形与视口，移除 `reply_to`。[旧 Core](../../../.local/tooltip-parity/evidence/quote1/old-core-http.tap)和[旧版重开](../../../.local/tooltip-parity/evidence/quote1/desktop-old.tap)各四次 400，重启前后计数不变，重开请求键和正文相同，重开结果另含通知、待发数和草稿。上述路径不包含有效 HTTP Watch 和配对 Topic 的同次发送。

### 上一版独立实机抽验 · 6afe073b

[独立索引](../../../.local/tooltip-parity/evidence/joint17/independent/summary.json)记录 1,915 张连续帧和 85 张动作图。[拒测记录](../../../.local/tooltip-parity/evidence/joint17/independent/rejections.json)保留重复图对索引首败。纸夹禁用后不暴露 AXPress，路径和消息框分别持焦时复点均不抢焦，正反向 Tab 均跳过，移除后恢复。107 帧禁用悬停的按钮及提示带零差，整窗峰值 268。两端禁用前进 212 帧同侧均零变化，跨端按钮差 32。搜索、收起两端相邻提示覆盖区都采到交叠，按钮实色同时高亮为零帧。按钮按下后拖出再移回和空白按下再移入能区分，行拖动经过未见纸夹提示。纸夹悬停实色面积参考 2,665，目标 2,784。整窗进入差 2,137,213。纸夹 Esc 后高亮消失另行复验。[业务历史复核](../../../.local/tooltip-parity/evidence/joint17/independent/fixture-audit.json)覆盖前版两修订草稿和 HTTP Watch。此版[全仓检查](../../../.local/tooltip-parity/evidence/joint17/check.log) 2,043 过。

[双端按压及外点松手 72 图](../../../.local/tooltip-parity/evidence/joint17/press-outside/curves.json)以各端末幅中性态为基准。变化列稳定宽度分别 48 和 47 px。外点松手后两端均经过 26 px 宽的图标差异再归零。时间从采样循环开始计算，包含离散采样间隔，不能据此推断事件到首帧的全部延迟。

### 附件焦点与连续按压

- `6afe073b` 将不可操作的纸夹移出 Tab 顺序，撤下点击与提示，保留 AX 名、禁用状态和当前附件。`e75d487e` 的[全仓检查](../../../.local/tooltip-parity/evidence/joint14/check.log)六组共 2,043 过。`6afe073b` 的 [Rust 检查](../../../.local/tooltip-parity/evidence/joint17/full-clean.log) 250 过、1 忽略。[输入框](../../../.local/tooltip-parity/evidence/joint17/composer.log)和[附件](../../../.local/tooltip-parity/evidence/joint17/attachment.log)回放完成后移除了未使用的导入并重建签名包。
- [实际键盘焦点](../../../.local/tooltip-parity/evidence/joint17/tab2.png)从消息框经展开按钮到纸夹，空格打开。用 Computer Use 再读时可能只有变化行，不能拿缺行当作失焦。仅允许在主消息框打字的工具按预期拒绝路径框。用 `snap --all` 核实[重复点击仍保持路径焦点](../../../.local/tooltip-parity/evidence/joint17/focus-after-click.log)且纸夹、发送均禁用。回到正文两次 Tab 后[跳过禁用纸夹](../../../.local/tooltip-parity/evidence/joint17/skip-2.log)。[移除恢复](../../../.local/tooltip-parity/evidence/joint17/removal.log)后鼠标[重新打开](../../../.local/tooltip-parity/evidence/joint17/mouse.log)仍获焦。未读取任何文件。
- [禁用悬停 106 帧](../../../.local/tooltip-parity/evidence/joint17/busy/frames.json)逐张与首幅对照，整窗变化峰值 4,021。按钮 `[592,1803,651,1862)` 及上方 `[474,1680,750,1803)` 全程差 0。[全部变化](../../../.local/tooltip-parity/evidence/joint17/busy/all-changes.png)含行情区、路径框光标、展开按钮。[按下拖出与行拖动](../../../.local/tooltip-parity/evidence/joint17/right/receipt.json)和[前版同路径](../../../.local/tooltip-parity/evidence/joint16/right/receipt.json)各 16 步。[最新取消至释放](../../../.local/tooltip-parity/evidence/joint17/cancel-diff.png)整窗变化 2,044，全部位于右图 `[2400,226,3196,1476)`，输入框零差。[逐步差分](../../../.local/tooltip-parity/evidence/joint17/right-comparison.json)保留，近移和触边时两版侧栏仍差 143–155。
- [连续按压重算](../../../.local/tooltip-parity/evidence/joint17/hold-review/curves.json)从原始事件纳秒和逐张截取区间计算。90 张原件均校验散列，保存全部相对中性态的整窗差分。在物理区域 `[389,19,441,72)` 计变化列跨度，参考与目标按下稳定分别为 48、47 px，边缘反复回弹的上下限为 48–52 和 47–51 px。各为 4 px 峰谷差，所占范围与中间轨迹不同。这是可见像素，不能据此反推触发阈值或每次释放的结果。
- [在线逐帧复核](../../../.local/tooltip-parity/evidence/joint17/online-review/audit.json)核对 `anchor14/online-doctor` 和 `joint3/doctor` 各自身份、原件、事件与时钟。三个目录共 36 条、2,700 帧、112 阶段。参考两次相邻切换退出相对起始首帧仍有 597、594 px 变化，均只在 y=31–60 和 251–265，提示矩形 `[160,86,350,136)` 零差。两次目标端退出均零差。上、右、下外点两端各自退出均零差。另见[实际 AX](../../../.local/tooltip-parity/evidence/joint3/after-size.json)、[四个内点同底图各 111](../../../.local/tooltip-parity/evidence/joint3/inner-rejection/report.json)和[新建、纸夹、Dock 准入拒绝](../../../.local/tooltip-parity/evidence/joint3/entries-bound/report.json)。拒绝原因包括静息底图变化和采集边界，未从这些差值裁决动效。

### Composer 实机、同源版本和 Watch 回读

- `e75d487e` 沿用 [Alma 输入框](../../../.local/tooltip-parity/source/desktop-native/internal/app/composer.go) 的 18.875 pt 圆角和工具栏左右 3.3 / 4.9 pt 间距。[第一轮回放](../../../.local/tooltip-parity/evidence/joint14/composer.log)退出 134。缩小工具栏使抓手落在 y=680.5–685.5 pt，旧起点 y=680 未命中，编辑区仍高 34 pt。[抓手实测](../../../.local/tooltip-parity/evidence/joint14/drag/)保留。调整正文上下留白后未动脚本、坐标和断言，[原回放](../../../.local/tooltip-parity/evidence/joint14/composer2.log)拖到 136 pt，输入后恢复 34 pt，窄窗展开 374 pt。中文输入法、跨会话切换、暂存历史和[附件回放](../../../.local/tooltip-parity/evidence/joint14/attachment2.log)均已运行。实际覆盖以各条断言为准。
- [暗色输入框细节](../../../.local/tooltip-parity/evidence/joint16/clip/detail.png)依次是前版、参考和修后。上边线 y=1678 → 1676 px，下边线 y=1868 px 保持不动。纸夹 AX 上沿从 899 pt 到 901.5 pt，参考为 901.475 pt。修前参考纸夹范围内除图标 428 个像素外，左下角还有 17 个与图标不连通的边线像素。修后颜色、描边和字形仍不同。[整窗原始差异](../../../.local/tooltip-parity/evidence/joint16/clip/cross.json)依次 2,086,726、2,110,448、2,085,650。目标端对自身退出零差，参考整窗对自身仍差 4,965。[键盘路径](../../../.local/tooltip-parity/evidence/joint16/focus.jpg)从消息框两次 Tab 再按空格打开附件。复点无动作却夺走路径框焦点，且[AX 仍报可用](../../../.local/tooltip-parity/evidence/joint16/space-ax.json)。
- [同一来源两版 Core 记录](../../../.local/tooltip-parity/evidence/joint11/revision-fixture/gui.meMVAsLo/evidence.jsonl)包含工具生成的修订 1 与 2，实际答复序号为 2、3。先采纳 3470.5 并改到 3457.6，再发布 3485.5 并改到 3494.3。两条 `adjustments` 指向同一 `drawing_ref`，索引分别 0、1，修订号 1、2。[完整草稿](../../../.local/tooltip-parity/evidence/joint14/both.png)保留两项。普通高度下两条答复同时可见，点击结果未能区分。展开 Composer 后[分别实点原消息](../../../.local/tooltip-parity/evidence/joint14/jumps.jpg)，选中来源的答复分别位于 y=233.5 pt。断开回环再恢复，同点隐藏和显示副本后，[两次重开原图](../../../.local/tooltip-parity/evidence/joint14/reopened.jpg)各自显示 3470.5 和 3485.5。本批停在草稿，没有发送这两项。
- [单独 HTTP 发布层的重连实录](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.MpFM1gOp/evidence.jsonl)与[请求](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.MpFM1gOp/message-posts.jsonl)同属修后签名包。[切换至 1h](../../../.local/tooltip-parity/evidence/joint15/periods.jpg)被拒并留在 ETH 15m。首次沿用上一轮坐标拖动没有改价。从实际 y=518 pt 再拖至 438 pt 后，副本由 3465.5 变成 3473。单次 201，Agent 收到 3465.5，零私有修订。恢复后客户端再次 GET 会话和消息。前后四份 HTTP 快照均只有同一条消息，其事件、请求、视口和标注与实际请求相符。`follow_up` 的消息和绘图引用均与 `watch_layer` 对应。绑定、订单、下单尝试及提交任务均为零。
- [重连后从消息打开](../../../.local/tooltip-parity/evidence/joint15/open-history.png)只显示 3473。展开提醒后从[发布来源打开](../../../.local/tooltip-parity/evidence/joint15/watch-reopened.png)可见 3465.5、理由卡和副本。两条读回路径相互独立，消息行仍无 `watch_layer` 字段。[来源开关实测](../../../.local/tooltip-parity/evidence/joint15/watch-tip/preview/trace.json)采到 59 帧，悬停与退出整窗相对起始差 15,032、102。本批未证明配对 Topic 引用与有效 Watch 层同发。

### 深色独立复验 · 639ed7df

[独立原始索引](../../../.local/tooltip-parity/evidence/joint13/independent/summary.json)覆盖 957 张全窗、1,046 张 RGB 差分和 25 张透明通道差分。931 帧内前进图标实色均为 RGB 38/39/51，整按钮仍差 32。两行右抓相对指针漂移均为零，释放后对原底图仍差 3,644。附件按压宽 59 → 55 px，提示底色 5,267 → 0，拖出至释放整窗零差。Esc 后高亮保持且提示退场。相邻跳转时两端都有提示过渡交叠。仅据此不能判为新增回退或全过程互斥。

[主会话逐帧纸夹记录](../../../.local/tooltip-parity/evidence/joint13/clip-sampling.json)与[局部原态对照](../../../.local/tooltip-parity/evidence/joint13/clip-status.png)记录旧版即时变色和新版渐变。参考及目标底色第一次稳定采到 RGB 48/51/68 的帧起点分别约为 132 和 127 ms，完整按钮连续稳定首帧区间各为 185–211、191–210 ms。两项量的是不同对象。提示、填充边缘与按钮前景仍有差异。[同包来源核对](../../../.local/tooltip-parity/evidence/joint13/independent/joint12-verification.json)保留，`submitted.png` 仍是发送前草稿，实际提交后见 [sent.png](../../../.local/tooltip-parity/evidence/joint12/sent.png)。[全检](../../../.local/tooltip-parity/evidence/joint12/check.log)六组 2,043 过。

### 最新修订与签名重连

- `639ed7df` 修正只读图层来源。仅有 Watch 的[旧开关](../../../.local/tooltip-parity/evidence/joint11/toggle.jpg)写着「Agent · 1」。按实时图层去重后的来源生成按钮、提示和辅助名称。[新开关](../../../.local/tooltip-parity/evidence/joint12/toggle.jpg)在同一点连续切换「Watch · 1」「Watch 已隐藏」「Watch · 1」，原线随之显隐，副本保持 3471.6。[同窗换会话](../../../.local/tooltip-parity/evidence/joint12/switch.jpg)时，私有图层显示 Agent，返回后 Watch 副本和 15m 草稿保留。只有混合来源才显示「Agent / Watch」。混合与空层仅有 [Rust 覆盖](../../../.local/tooltip-parity/evidence/joint12/full.log)，250 过、1 忽略。[图形回放](../../../.local/tooltip-parity/evidence/joint12/replay.log)覆盖拖动、取消、撤回重做、缩放、重开、采纳、回执、重发和历史。
- `09bf757e` 用共享纸夹按钮替换即时悬停。原始[修前计数](../../../.local/tooltip-parity/evidence/joint8/attachment-evidence/baseline.json)与签名[浅色 88 帧](../../../.local/tooltip-parity/evidence/joint10/clip-light/preview/trace.json)保留。布局 29.3 pt，在 2× 原生 AX 中报 29.5 pt。图标 15 pt，圆角 7 pt，悬停 120 ms，按压 160 ms 至 0.92。第一次点击[路径框获焦](../../../.local/tooltip-parity/evidence/joint10/clip-open/)，再次点击未产生第二个路径框，移除后[输入消息重新获焦](../../../.local/tooltip-parity/evidence/joint10/clip-close/)。未选取或读取个人文件。[全检](../../../.local/tooltip-parity/evidence/joint10/check.log)六组 2,043 过。第一轮预定位拒绝窗口几何，复核仅移动隔离窗后重做。用短名称「前进」命中 0，按[完整 AX 名](../../../.local/tooltip-parity/evidence/joint10/disabled-light-ax/preview/trace.json)复走 91 帧，整窗悬停差 0、退出差 102。此批参考端为深色，未用作浅色等价判定。
- [签名配对 Topic 草稿](../../../.local/tooltip-parity/evidence/joint10/presend.png)同时含已投递原答、独立私有 v1 水平线 3470.5 → 3476.2、ETH 15m。发送前切断隔离 TCP，侧栏报[会话出错](../../../.local/tooltip-parity/evidence/joint10/offline-late.json)，发送仍可用。恢复后只点一次，201。提交后再次切断重连，[历史仍可查看原回答及修订](../../../.local/tooltip-parity/evidence/joint10/history-up.png)。[请求](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.Kan44ENR/message-posts.jsonl)与[三次真实历史](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.Kan44ENR/evidence.jsonl)逐一核对，唯一事件、请求、原答、图形及视口相同。未实点断线时的发送，未声称离线禁发。
- [HTTP 正对照](../../../.local/tooltip-parity/evidence/joint11/watch.png)从已发布提醒打开来源卡，采纳 Watch 3465.5 后拖至 [3471.6](../../../.local/tooltip-parity/evidence/joint11/watch-moved.png)。与其他标的[已有草稿](../../../.local/tooltip-parity/evidence/joint11/blocked.png)冲突或同标的[改选 1h](../../../.local/tooltip-parity/evidence/joint11/interval-block.png)均被拦截，保留原草稿。[修前](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.S2xudP0N/evidence.jsonl)和[修后](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/gui.NOaEc4EP/evidence.jsonl)真实 Core 都收到 201，Agent 上下文含原价 3465.5，编辑副本作为新标注，未附私有修订。
- [真实 Core 反例](../../../.local/tooltip-parity/evidence/joint8/watch-fixture/probe.8wJmltnn/evidence.jsonl)保留。配对引用要求当前 Telegram Topic 路由，Watch 回执要求同会话当前 HTTP 路由。跨会话层提示可以 201 入库，无法进入有效上下文。反向引用 404。历史无 `watch_layer` 投影。不能把独立两条正例合成一次通过。上述夹具均为合成行情、回环模型和 Telegram，两个内置演示占位，零其他账户、绑定、订单、下单尝试与提交任务。

### 侧栏拖影与禁用箭头

- `fe7e1fe4` 修正指针首移。[独立原件](../../../.local/tooltip-parity/evidence/joint8/independent/)共 429 张全窗原图和 372 张差分。独立 `summary.json` 的 `global.joint5` 同名覆盖旧数字，保留原件并从[逐项索引](../../../.local/tooltip-parity/evidence/joint8/independent/diff-joint5/index.json)另存[更正](../../../.local/tooltip-parity/evidence/joint8/joint5-correction.json)。[全检](../../../.local/tooltip-parity/evidence/joint8/check.log) 2,043 过。
- `330e0ab0` 复用标题、抓手、缩进和真实可用宽度。[修前右侧抓取](../../../.local/tooltip-parity/evidence/joint8/right/)和[修后右侧抓取](../../../.local/tooltip-parity/evidence/joint9/right/)从 x=205 到 246 pt，已选、未选两行首笔从 x=125 移到 171 / 207 px，扣除指针位移 82 px 后偏差从 −36 变为 0。[常规路径](../../../.local/tooltip-parity/evidence/joint9/matched/)从 x=100 到 124 pt，首笔 125 → 173 px。首笔在当前行 y=442、另一行 y=500、拖影 y=140 的水平线读取。保留[88 张逐步修前修后及 36 对跨端全幅差分](../../../.local/tooltip-parity/evidence/joint9/all-diffs/)。[导航回放](../../../.local/tooltip-parity/evidence/joint9/navigation.log) 181 断言通过。拖出窗缘时超出窗口部分仍裁切，未据此改变抓取位置。
- 前进禁用时参考控件的 0.2 还受禁用衰减 0.5 影响。只调整历史导航的禁用态。坐标 (354,40) 修前两端各 103 帧分别为 RGB 38/39/51 和 53/54/68，修后[参考 101 帧](../../../.local/tooltip-parity/evidence/joint9/page/alma/trace.json)与[目标 100 帧](../../../.local/tooltip-parity/evidence/joint9/page/preview/trace.json)均为 38/39/51。前进按钮整个外接矩形 `[330,19,383,72)` 三态差 82 → 32，未清零。[修后整窗](../../../.local/tooltip-parity/evidence/joint9/diff.json)仍差 2,050,676、2,050,652、2,049,100。

### 会话拖动与原始事件复核

- [旧版真实拖动](../../../.local/tooltip-parity/evidence/joint3/matched/)在首个移动事件后仍将浮影绘在[起始行](../../../.local/tooltip-parity/evidence/joint7/drag-source.png)。GPUI 用越过阈值的首个移动点计算偏移。保留按下位置后，[实测全窗](../../../.local/tooltip-parity/evidence/joint8/matched/)两端各收 36 个事件。[顶部 800 × 110 px 相对按下时的变化](../../../.local/tooltip-parity/evidence/joint8/drag-diffs/counts.json)在搜索和收起处分别从 0、0 变为 7,748、7,187。首次与先按搜索再移出释放两种路径相同，行拖出及释放时均回到 0。空白拖入的 7,812、8,456 保持不变。参考行首次为 4,200、4,185，浮影文字、底色仍不同。参考空白有按压历史时释放后仍差 14。附[原始全窗变化](../../../.local/tooltip-parity/evidence/joint8/drag-diffs/)及[导航回放](../../../.local/tooltip-parity/evidence/joint8/navigation.log)。
- [双窗原始全图](../../../.local/tooltip-parity/evidence/joint8/diff.json)前、悬停、退场仍差 2,050,772、2,050,682、2,049,460。图表修后[全检](../../../.local/tooltip-parity/evidence/joint6/check.log)六组 2,043 过。侧栏修后 [Rust](../../../.local/tooltip-parity/evidence/joint8/full.log) 247 过、1 忽略。
- [第十四版在线](../../../.local/tooltip-parity/evidence/joint8/a14/checks.json)24 条 1,752 帧 74 阶段，[联合第三批](../../../.local/tooltip-parity/evidence/joint8/j3/checks.json)12 条 948 帧 38 阶段，逐帧解码并保留原区域端点全差。第一次按连续帧时钟断言失败。[采集器](capture.swift)的帧时钟以每次发送为零点，累加事件时间后均有序。两份 JSON 的 `flags` 保留按静态计划比较的差异。按采集器实际规则，对 `selector` 和 `next_selector` 用实测 AX 中心及设备像素舍入，分别解释 20、2 处计划坐标变化。112 阶段收件、实际光标、暴露、按钮和滚轮均符合对应操作。仅坐标定位的负例未升级为 AX 绑定。
- 两组相邻切换的参考端四阶段均有末三帧变化，退场相对各自进入前仍差 592、598，目标端为 0。第十四版这两批中的 `recent`、`online-row` 仅有 Preview，另 11 对保留完整跨端差分。联合第三批的下外点 Preview 差 91,433、右外点 Alma 差 110。新建、附件、Dock [拒绝](../../../.local/tooltip-parity/evidence/joint3/entries-bound/report.json)涉及参考新建触边及残留、参考附件残留和目标 Dock 残留。上述动态端点不能视作稳定状态证明。
- 按同一 [扫描器](inventory.py) 读取历史代码，`289a15a7` 为 77 处，`93c8d5c9` 新增图表版本显隐调用。该版[扫描](../../../.local/tooltip-parity/evidence/joint8/inventory.tsv)为 78 处，含浏览器共用实现及四个调用点。原 75 项与现 78 处分别按文件、行号、种类及重复数核对[迁移表](migration.tsv)的 82 行。菜单、内联说明和已合并的延时覆盖另列。清单覆盖不代表交互通过。

### Esc 及按压反馈 · 仍为 FAIL

- [第一次修改](../../../.local/tooltip-parity/evidence/joint4/before.log)将左内缘释放写成窗口回归，旧程序多开一次。点击改为以当帧按钮为准，AX 留在原位。[短按五组](../../../.local/tooltip-parity/evidence/joint4/press-results.jpg)符合这轮参考。[独立复核后的负例](../../../.local/tooltip-parity/evidence/joint4/dismiss-before.png)显示，不打开面板直接 Esc 时，参考只隐藏提示，目标还有 8,592 个差异像素。原位按住的[缩放边缘](../../../.local/tooltip-parity/evidence/joint4/long.png)在参考回弹至 52 px，目标保持 47 px。另一次[行拖入](../../../.local/tooltip-parity/evidence/joint4/matched/)沿用旧坐标，Personal 已展开，起点落在分组标题，不能证明会话行行为。按[重读的行位置](../../../.local/tooltip-parity/evidence/joint4/row-check.json)重测后单列。
- [第二次修改](../../../.local/tooltip-parity/evidence/joint5/dismiss-after/)实测当前窗口显示提示时，Esc 后按钮高亮对初始悬停零差，提示区对移出后零差，重入对原悬停零差。按下时指针停在缩放边缘也重新判断。实际打开搜索再按 Esc 的[返回报告](../../../.local/tooltip-parity/evidence/joint5/recovery-bound/report.json)中两端各自按钮和提示恢复，整窗仍差 1,515 和 3,832，目标正文差 57。首次未等齐轨迹的[拒绝](../../../.local/tooltip-parity/evidence/joint5/recovery-review/report.json)保留。两端[AXPress](../../../.local/tooltip-parity/evidence/joint5/ax-native/)均返回 0 并打开面板，参考焦点从文本框回到按钮，Preview 仍报窗口。前进禁用，无 AXPress 动作。嵌套菜单实际收到 [⌃Tab](../../../.local/tooltip-parity/evidence/joint5/nested-recent.json) 和 [⇧⌘J](../../../.local/tooltip-parity/evidence/joint5/nested-browser.json)，[两次 Esc](../../../.local/tooltip-parity/evidence/joint5/menu-escape/) 分别关闭子菜单和主菜单。
- [五组释放](../../../.local/tooltip-parity/evidence/joint5/press-results.jpg)短按 0.5 pt、外点都不打开，轻移、回拖、内移 2 pt 都打开。[长按](../../../.local/tooltip-parity/evidence/joint5/release-edge/)参考开、目标关，[连续记录](../../../.local/tooltip-parity/evidence/joint5/press-trace/)反过来。两轮实际按住时长不同。按下时两端都在约 90 ms 首次记录到最小宽度。用对中性帧有变化的列跨度量，拖入后约 720 ms 内分别 29、28 帧，参考反复在 48–52 px 之间变化，目标为 47–51 px。采样间隔中位约 25 ms，不能据此确认显示流畅度或固定松手结果。按[当前起点](../../../.local/tooltip-parity/evidence/joint5/row-check.json)重走[会话行和空白](../../../.local/tooltip-parity/evidence/joint5/row-verified/)，两端各 36 个事件。首次与曾按住移出后，行起点均不出提示，空白起点均能切换提示。行浮影仅参考可见。独立复核同意以上现象，未作通过裁决。
- [深色双窗](../../../.local/tooltip-parity/evidence/joint5/native/)共 1,459 帧。[整窗](../../../.local/tooltip-parity/evidence/joint5/diff.json)前、进入、退场分别差 2,050,578、2,050,985、2,049,327。[六点拒绝](../../../.local/tooltip-parity/evidence/joint5/rejection/report.json)搜索中心及四内点 111、收起 113。[动效](../../../.local/tooltip-parity/evidence/joint5/motion.json)未验完。禁用前进两端进入及移出各 47、46 帧对进入前全零。新建及附件参考端底图残留，Dock 未验完。

### 同批独立复验和可见导航

- [独立双窗原件](../../../.local/tooltip-parity/evidence/joint5/independent/)含 1,452 张局部和 1,467 张全窗帧。搜索、收起[实色差](../../../.local/tooltip-parity/evidence/joint5/independent/witness/report.json)复现 111、113 px。[固定矩形](../../../.local/tooltip-parity/evidence/joint5/independent/originals/rectangles.json)前、悬停、退场依次为搜索 0 / 974 / 0、收起 508 / 1176 / 508。独立整窗悬停差 2,054,599。直接 Esc 及点击后 Esc 均实际复走，[返回](../../../.local/tooltip-parity/evidence/joint5/independent/recovery/report.json)两端按钮与扩展提示区各自复原，整窗 1,923 / 2,897。
- [拒绝项](../../../.local/tooltip-parity/evidence/joint5/independent/entries/report.json)保留。禁用前进两边各 99 帧，进入与移出合计各 75 / 74 帧对进入前零差，绑定方式仅坐标。新建、附件有参考残留，Dock 有目标残留。浅色 Preview 禁用前进按区域起点 x=100 重新换算，按钮内有 52 个变化像素，下方带为零。不能据此确认或排除跨端闪现。
- [连续切换](../../../.local/tooltip-parity/evidence/joint5/independent/originals/switch.json)两边均有新旧提示交叠。入口脚本缺 `main` 的拒绝保留。按已核窗口、程序摘要和 AX 锚点直接调用原 `gestures.evaluate`，搜索转新建的[首组](../../../.local/tooltip-parity/evidence/joint5/switch-native/)与[独立组](../../../.local/tooltip-parity/evidence/joint5/switch-independent/)移出后，Alma 整个采集区分别差 580、599，Preview 都为零，均未验证动效等价。
- [搜索焦点](../../../.local/tooltip-parity/evidence/joint5/focused-query/)从已聚焦输入框实点搜索后，AX 树报告搜索文本框有焦点。Unicode `BTC` 只保留“BTC 复盘”，Esc 返回后消息框有焦点。首次错误的按键参数和[组合输入态](../../../.local/tooltip-parity/evidence/joint5/focus-btc/)分列。进程级 `AXFocusedUIElement` 仍有报告 `AXWindow` 的记录。
- 导航脚本 `6b43721d` 的[可见 Metal](../../../.local/tooltip-parity/evidence/joint5/nav-fix/visible-290.log)共 13 段，181 条断言成功。分组编辑器获得焦点，Esc 后回输入框，草稿和分组未变。[原命令全仓重跑](../../../.local/tooltip-parity/evidence/joint5/check-retry.log)六组 2,043 通过，退出 0，保留下文 HTTP 首败。

### 侧栏、主题与归档

- [底栏与上半区](../../../.local/tooltip-parity/evidence/joint5/rail/)共 934 帧。空白点也能使 RGB (24,24,33) 变为 (23,24,33)，完整区域差 244,134，ICC 摘要一致。另做[不中断的 234 帧](../../../.local/tooltip-parity/evidence/joint5/rail-cycle/continuous/)，从空白到更多、任务、归档、刷新再回空白。与每步进入前的完整区域比较，任务、归档、刷新分别在 112–183、112–184、107–183 ms 回到零差，与会话开始的第一张底图仍差 244,134。更多与末次空白均遇漂移。取样时钟以每阶段事件发出为零点。单次退出帧不能证明整条路径无色差。
- [浅色](../../../.local/tooltip-parity/evidence/joint5/light-summary.png)通过隔离设置页实点，保留[六条入口](../../../.local/tooltip-parity/evidence/joint5/light-traces/)和[四条侧栏路径](../../../.local/tooltip-parity/evidence/joint5/light-rail/)。搜索与附件移出为零差，禁用前进进入及移出 75 帧共两种画面，3,027 像素变化，最大通道差 3。空白也有 1,187 像素差。未扣除色漂。已[恢复深色](../../../.local/tooltip-parity/evidence/joint5/back.jpg)。未改 Alma 持久设置，浅色未作双窗对照。
- [主会话菜单](../../../.local/tooltip-parity/evidence/joint5/dark-dialog/open-after.txt)只有新对话、本机重命名、收藏、移动到分组。当前 `desktop/src` 和 `desktop/tests` 无 `personal-change-main`。实点分组新建后[会话数从 3 变 4](../../../.local/tooltip-parity/evidence/joint5/group-create/)，进入空白会话及图表。该[普通会话菜单](../../../.local/tooltip-parity/evidence/joint5/negative/menu-after.txt)有置顶、本机重命名、归档、收藏、移动，无设主。头像新对话首次点击后主页面未见变化，未据此确认新建成功。
- [Metal 管理回放](../../../.local/tooltip-parity/evidence/joint5/metal.log)包含切换、头像撤权、历史恢复、保稿禁发及设主后恢复发送。[Dock](../../../.local/tooltip-parity/evidence/joint5/replay-dock.log)十标签与重启、取消固定通过，[浏览器](../../../.local/tooltip-parity/evidence/joint5/replay-browser.log)重载、窄窗、选择截断通过。仅为回放证据。

### 工作区与验收范围

本轮签名包对应 `2dc6ded5` 与 `7488af0b`。同一个隔离零账户实例中，按[当前 AX](../../../.local/tooltip-parity/evidence/joint5/controls-now.json)绑定标题、工作区和绘图操作。输入框的两个锚点首次超出取样范围，保留[原始拒绝](../../../.local/tooltip-parity/evidence/joint5/controls.log)，按[新位置](../../../.local/tooltip-parity/evidence/joint5/current-controls.json)补测，并分开同名的侧栏收藏和标题收藏。[前 21 项](../../../.local/tooltip-parity/evidence/joint5/controls-upper.png)与[后 21 项](../../../.local/tooltip-parity/evidence/joint5/controls-lower.png)共 3,845 帧。逐条核对前台、收件、光标、遮挡、无按键和滚轮干扰，保留各自完整区域的进入与移出差图。15 条移出有差，4 条变化到达取景边缘。盯盘、铺满窗口、关闭工作区、逐根回放已[追加全窗](../../../.local/tooltip-parity/evidence/joint5/control-full/)共 432 帧，[右边界](../../../.local/tooltip-parity/evidence/joint5/control-full/right-edge.png)文字完整。各自提示横带移出差为 0，整窗差 1,765、2,457、3,332、3,017，均在行情区域。不能以 42 个锚点代替 75 个历史位置的所有状态。

[实点十标签](../../../.local/tooltip-parity/evidence/joint5/tabs.jpg)前在[编辑器](../../../.local/tooltip-parity/evidence/joint5/draft-stored/)录入中英文混排草稿。按每次最新 AX 坐标，依次切到研究、浏览器、盯盘、计划、复盘、账户、产物、子 Agent、旁聊、图表，均看到对应页面与原草稿。未发送。各次原始窗口及 AX 位于 `joint5/tab-0` 至 `joint5/tab-9`。单侧可操作不证明参考样式相同。

- [新建回放首次命令](../../../.local/tooltip-parity/evidence/joint5/replay-session-creation.log)缺 `tsx`，按脚本指定入口重跑后，自带旧 Core [导航查询返回 404](../../../.local/tooltip-parity/evidence/joint5/creation-retest.log)。同一进程内仅将脚本使用的 `src/bootstrap/config.ts`、`src/bootstrap/core.ts` 解析到配套 Backend `ef5c5b83`，保持请求和断言不变。[配套回放](../../../.local/tooltip-parity/evidence/joint5/creation-backend.log)覆盖普通会话新建、原有主会话及归档、并发重复、重试冲突、草稿隔离、分组、503、迟到响应和离线。未修改后端，原分支的 404 仍保留。
- [宽窗导航首败](../../../.local/tooltip-parity/evidence/joint5/replay-session-navigation.log)位于 `01-wide` 的 `rename focus`。原坐标在动画中曾成功，待子菜单就绪后再次触发收藏行，最后点击落空。[独立对照](../../../.local/tooltip-parity/evidence/joint5/nav-fix/probe.log)与[操作前后](../../../.local/tooltip-parity/evidence/joint5/nav-compare.png)显示，跨行点 x 从 282 调到 290 后仍越过收藏行，停留时仍切回收藏，连续移动时到达目标。最终点击与焦点断言未改。
- [首版检查](../../../.local/tooltip-parity/evidence/joint4/check.log)六组 2,043 过。修后 [Rust](../../../.local/tooltip-parity/evidence/joint5/full.log) 247 过、1 忽略，保留未聚焦的[首个 Esc 测试失败](../../../.local/tooltip-parity/evidence/joint5/esc.log)。[本轮首检](../../../.local/tooltip-parity/evidence/joint5/check.log)退出 1，2,042 过、1 败，`tests/scenarios/core-http.test.ts:131` 读取时 `ECONNRESET`。[原文件](../../../.local/tooltip-parity/evidence/joint5/http-retest.log)按原设置 20 过。无法仅凭重跑结果确定失败原因。
- 回收六个已核对提交和干净状态的本轮临时工作树，保留[独立补丁和管理回放](../../../.local/tooltip-parity/evidence/joint5/independent-worktrees/)。图表独立原件逐文件一致。另核实[早期 General 重启](../../../.local/tooltip-parity/evidence/anchor15/check.log)在 `general.test.ts:884` 超过等待期限，恢复组 46 / 47，未进后续组。[Dock 第一轮](../../../.local/tooltip-parity/evidence/dock1/check.log) 2,042 / 2,043，模拟预检 9,119.77 ms，均退出 1。旧版本及首败不被后续通过覆盖。

### 浏览器实点、实际限制与源码依据

- 第十二版 9 组共 162 张完整 PNG。[驱动](../../../.local/tooltip-parity/evidence/anchor12/navclick.swift)的 `receipt.json` 对每张 PNG 写入散列。首次误把逐图值当作不变的进程散列，比较被拒。改按每帧文件校验，九组均匹配。每组都核对 doctor 的 PID、窗口和锚点内的移入、按下、抬起，另有前后两次移出。保留[逐帧统计及整幅退出差分](../../../.local/tooltip-parity/evidence/joint12/browser/buttons.json)。
- 空页禁用的后退、前进、刷新各 18 帧。参考按钮全程零差，整窗退出仍有 1,561、2,465、2,192。Preview 三次实点全部 54 张全窗 PNG 合计只有两个散列。三次按住的全部原图相同，相对进入前均差 1,008,945，其中 953,325 个像素只有红通道减一，ICC 相同。三个按钮最大变化各 31、31、80 px，均只变一个通道级，退出后整窗皆零。可排除这批画面随具体按钮位置移动的悬浮提示，未能区分窗口合成和渲染底色变换。第八版与浅色复验仍单列。
- [已加载后退](../../../.local/tooltip-parity/evidence/anchor12/loaded-back/)和[前进](../../../.local/tooltip-parity/evidence/anchor12/loaded-forward/)均有按下及抬起，完整按钮各变化至 2,986 px，退出相对原状态仍差 148。整窗退出各差 2,095 和 1,012,019。第 16 个标签后的[限额点击](../../../.local/tooltip-parity/evidence/anchor12/add-limit/)未增加标签，整窗退出差 1,010,427，按钮内差 6，未放行视觉。
- 参考 [bp_view.go](../../../.local/tooltip-parity/source/desktop-native/internal/app/bp_view.go) 170 行挂新标签提示，425 行的通用按钮用真实历史、页面实例及地址启用。 [bp_state.go](../../../.local/tooltip-parity/source/desktop-native/internal/app/bp_state.go) 327、336 行的当前路径直接追加并聚焦地址栏，未见 16 个上限。Preview 在 [view.rs](../../../desktop/src/desktop/browser/view.rs) 保留 `MAX_TABS = 16`。参考端未对正式会话批量新建标签或写入网页历史，因此不对其实测上限、已加载历史和 WebKit 内持焦快捷键下结论。

### 菜单和浏览器

`25ab68bf` 在 Ely 菜单借用焦点时停用工作区键盘上下文及根层手写快捷键。[修前回放](../../../.local/tooltip-parity/evidence/dock2/menu-before.log)报地址栏意外出现。[修后回放](../../../.local/tooltip-parity/evidence/dock3/menu-after.log)、[导航](../../../.local/tooltip-parity/evidence/dock3/navigation.log)、[单测](../../../.local/tooltip-parity/evidence/dock3/full.log)与[全检](../../../.local/tooltip-parity/evidence/dock3/check.log)分别通过，单测 246 过、1 忽略，六组全检合计 2,043 过。[上版全检](../../../.local/tooltip-parity/evidence/dock2/check.log)也是 2,043 过。历史超时与预检失败继续保留。

- 首轮独立复核指出 ⌃Tab 缺目标进程接收凭据。补测时在「更多 → 设置」展开「个人助手」，[⌃Tab](../../../.local/tooltip-parity/evidence/joint3/nested-recent.json)与[⇧⌘J](../../../.local/tooltip-parity/evidence/joint3/nested-browser.json)的按下和松开均由目标进程收到。菜单未消失，未切换会话或打开网页。[两次 Esc](../../../.local/tooltip-parity/evidence/joint3/exit-menu/)先退到设置，再回到消息。[⌃Tab 恢复](../../../.local/tooltip-parity/evidence/joint3/resumed/)后可切换会话，[⇧⌘J 恢复](../../../.local/tooltip-parity/evidence/joint3/resumed-browser/)后地址栏出现。
- [地址栏](../../../.local/tooltip-parity/evidence/joint3/web/)第一次以 AXFocusedUIElement 查询，被拒为 `field not focused`。Computer Use [确认地址栏焦点](../../../.local/tooltip-parity/evidence/joint3/web-ready/focus-after.txt)后用 Unicode 输入，点击打开。测试服务仅收到一次 `/one`。网页正文属于 WebKit 子视图，按 GPUI 所有者检查的首次点击被拒。按单一签名窗、屏幕覆盖和实际尺寸定位后，[输入框有焦点环和光标](../../../.local/tooltip-parity/evidence/joint3/web-click.png)。[快捷键已投递](../../../.local/tooltip-parity/evidence/joint3/web-key.json)，[地址栏退场](../../../.local/tooltip-parity/evidence/joint3/web-key/)，[再次打开](../../../.local/tooltip-parity/evidence/joint3/web-return/)后原页面仍在，焦点在消息框。未验证参考端同一网页持焦的组合键。
- 第八版三组新标签悬停与退场见下文。按原始 640 × 450 区域从上至下分段，差值只出现在顶栏、标签和地址行，网页范围 y ≥ 236 三组均为零。退场第六帧起与首个进入帧相同。相对真正的进入前底图，7,383、7,505、7,505 个差异仍计入。旧版[空页禁用实点](../../../.local/tooltip-parity/evidence/anchor12/browser-disabled.json)及[16 标签上限](../../../.local/tooltip-parity/evidence/anchor12/browser-limit.json)各按原版保留。

### 图表联合操作

`5fbbf8f6` 固定实时图右侧的“我的版本”并为采纳、选中、原图、原消息提供 AX 标签。历史图顺序未改。修前[选中](../../../.local/tooltip-parity/evidence/joint6/adopt.json)时开关在 x=1375，隐藏后清除选中及来源操作，开关[右移至 1522](../../../.local/tooltip-parity/evidence/joint6/hidden.json)，[同点第二击](../../../.local/tooltip-parity/evidence/joint6/repeat-before/)未能恢复。修后[同点三次实按](../../../.local/tooltip-parity/evidence/joint7/repeat.jpg)均在 x=1522，宽 70 pt，纵向位置为 830 pt，开关可逆，选中手柄随隐藏消失。重新选中[已有草稿并打开原图](../../../.local/tooltip-parity/evidence/joint7/history.jpg)，价格依次为 3475.4、3470.5、3475.4。[独立签名实测](../../../.local/tooltip-parity/evidence/joint7/independent/)另选第二条派生线复走，附件区域零差，重选整窗仍差 170 像素。

- [移出附件保留图形](../../../.local/tooltip-parity/evidence/joint7/marker/remove-preview/marker.png)，隐藏副本，同时间和价格[画线](../../../.local/tooltip-parity/evidence/joint7/coincident/)再[重画](../../../.local/tooltip-parity/evidence/joint7/repeat/)。两个管理行、一个附件。[隔离状态取出的几何](../../../.local/tooltip-parity/evidence/joint7/geometry.json)显示两条起点均为 `1798545600000`，价格均为 `3475.4`，第 0 条来自 v1，第 1 条无来源，仅附第 1 条。[结束回执](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.ldmJD9dK/evidence.jsonl)共 1 个种子 POST、0 非演示账户、0 绑定、0 下单尝试。该次到草稿即止。另有[调整回放](../../../.local/tooltip-parity/evidence/joint6/replay-adjustments.log)验证历史、窄窗、取消、撤销重做、重开与重发。

- `25ab68bf` 的[修订及手绘](../../../.local/tooltip-parity/evidence/dock3/layers/)同时保留。首次隐藏后按钮右移，用旧坐标再点误触时间轴，见[原始过程](../../../.local/tooltip-parity/evidence/dock3/versions/)。重新从 AX 定位后，显示并选中调整线仍为 3,475.9。撤销、重做使附件 2 → 1 → 2。[回原图](../../../.local/tooltip-parity/evidence/dock3/origin/)显示 Agent v1 的 3,470.5，两条草稿均未丢失。回当前图后加原问引用，发送一次，HTTP 201。[提交载荷](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.gbolnI8W/message-posts.jsonl)与[最终历史](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.gbolnI8W/evidence.jsonl)均为修订 3,475.9、手绘 3,483.9，修订索引为 0。零订单尝试。历史第一项的[双层开关](../../../.local/tooltip-parity/evidence/dock3/toggles.jpg)四种组合可见，第二项打开[独立手绘快照](../../../.local/tooltip-parity/evidence/dock3/second.jpg)。[Metal 回放](../../../.local/tooltip-parity/evidence/joint3/drawings.log)另验重开和历史。相同价位几何已在 `5fbbf8f6` 补测。该合成服务仅提供 v1，同一图源下一修订仍仅有 Rust 用例。
- 首次复采沿用 Dock 展开时的点位，面板已收起，保留[无效采样](../../../.local/tooltip-parity/evidence/joint3/chart-samples.png)。按 [AX 现位](../../../.local/tooltip-parity/evidence/joint3/open-bounds.json)打开后，[页头、绘图栏、价格区、页脚](../../../.local/tooltip-parity/evidence/joint3/graph-samples.png)在原四点取样均为 RGB (24, 24, 25)，绘图栏由 (33, 35, 50) 恢复一致，x = 2398、2399 的分界为 (50, 50, 54)。[打开前](../../../.local/tooltip-parity/evidence/joint3/graph-open/)、[打开后](../../../.local/tooltip-parity/evidence/joint3/graph-menu/)与[收回](../../../.local/tooltip-parity/evidence/joint3/graph-close/)对初版整图分别差 300,757、379,880、300,570 像素。行情和时间已变化，不能全归为样式差。[1120 × 800 窗口](../../../.local/tooltip-parity/evidence/joint3/compact/manage/)中管理按钮实点后高亮和菜单同开同关，切到 Personal 后标题操作随宽度变位。未取得同主题、同数据的交易图参考。

### 压下与释放的修前证据

[深色整窗](../../../.local/tooltip-parity/evidence/joint3/diff.json)进入前、悬停、移出后的差值为 2,023,341、2,023,613、2,022,232。两边内容不同，整窗失败。`dock3` 的图表夹具与参考主题不同，单列。搜索中心及四个内点各 111 像素差，收起中心 113，见[中心](../../../.local/tooltip-parity/evidence/joint3/rejection/report.json)和[内缘](../../../.local/tooltip-parity/evidence/joint3/inner-rejection/report.json)。[普通点击返回](../../../.local/tooltip-parity/evidence/joint3/recovery-review/report.json)中按钮和提示在双方各自恢复零差，参考整窗尚差 2,192。[时序](../../../.local/tooltip-parity/evidence/joint3/motion.json)只保留首变、稳定和消失区间。禁用前进两侧各 67 帧与进入前逐像素一致。右外点参考漂移 110、下外点目标漂移 91,433，均未放行。首轮误用离线新建标签、缺帧及窗口绑定拒绝保留，另见[在线原件](../../../.local/tooltip-parity/evidence/joint3/online/)和[入口拒绝](../../../.local/tooltip-parity/evidence/joint3/entries-bound/)。

[实按拖动](../../../.local/tooltip-parity/evidence/joint3/matched/)每端收到 36 个事件。行拖入时参考有浮影，目标未见。空白拖入均可依次点亮搜索和收起。先从搜索按下再移出、回拖、移出释放后重复，行与空白仍各自一致。[第一轮短按](../../../.local/tooltip-parity/evidence/joint3/press-short/)在左内缘 0.5 pt 松开，参考未开，目标打开且一次 Esc 后仍在，第二次关闭。[五组复测](../../../.local/tooltip-parity/evidence/joint3/press-results.jpg)未再见 Esc 残留。短按内缘仍误开，外缘均未开，轻移、回拖中心和内移 2 pt 均打开。参考按压态与松手均通过 `ui/transform.go` 当帧逆变换判定。静止 AX 范围和按住时的命中分别验证。

### AX 与 Dock 首轮

- 归档行移除重复入口后，发送动作被拦截，但禁发按钮的 AX 状态仍为可用。`31c48291` 沿用原禁发原因，给相应节点写入禁用状态。修后[空白](../../../.local/tooltip-parity/evidence/settings3/ax.json)、[已输入](../../../.local/tooltip-parity/evidence/settings3/ready.json)、[归档查看](../../../.local/tooltip-parity/evidence/settings3/held.json)、[重新设主](../../../.local/tooltip-parity/evidence/settings3/restored.json)分别为禁用、可用、禁用、可用。[三次草稿](../../../.local/tooltip-parity/evidence/settings3/drafts.png)内容一致。首次输入落在隔离复盘，空主对话无历史，保留[首次拒绝](../../../.local/tooltip-parity/evidence/settings3/archive/past-pre.txt)。[全仓检查](../../../.local/tooltip-parity/evidence/settings3/check.log)2043 通过。
- `33c09efe` 修复 ⇧⌘J 只能打开。修前[Metal 回放](../../../.local/tooltip-parity/evidence/settings3/browser-before.log)检出第二次地址栏仍在，修后[同一回放](../../../.local/tooltip-parity/evidence/dock2/browser-after.log)和[原生三次按键](../../../.local/tooltip-parity/evidence/dock2/cycle/)按打开、收起、再打开切换。切面板时焦点留在消息，点击新标签时[地址栏聚焦](../../../.local/tooltip-parity/evidence/dock2/tabs/)，从地址栏收起后焦点回到消息，重开保留两个标签。回环网页加载、缩放和摘录只按 WebKit 回放计。独立暴露[菜单内误开浏览器](../../../.local/tooltip-parity/evidence/dock2/layer/key.jpg)和[菜单内误切会话](../../../.local/tooltip-parity/evidence/dock2/layer-after/tab-after.txt)。
- [筛选行](../../../.local/tooltip-parity/evidence/dock2/sidebar/)中的当前范围与悬停说明分开，AX 按钮为 x=18 至 103，x=168 仍能看见行内说明，移出后消失。打开菜单后 Esc 退回。选中态和未分组新建也保留进入、退出图。[底栏](../../../.local/tooltip-parity/evidence/dock2/footer/)每次从同一空白点进入，更多、后台任务、归档和刷新均有提示，底栏空白无提示，移开后消失。这里只核 JPEG 和 AX，未判定像素或退场时序。[双窗整图差](../../../.local/tooltip-parity/evidence/dock2/diff.json)仍有 2,023,627、2,023,605、2,022,276 个不同像素，三个状态都未通过。
- [本地扫描](../../../.local/tooltip-parity/evidence/settings3/inventory.tsv)与[迁移表](migration.tsv)核对了原 75 个位置、当时的 78 个静态调用。75 个原记录中 1 项延时覆盖归入顶栏，2 个入口移到更多菜单，1 个改为行内说明。另有 7 个新增调用点，含浏览器共用入口。首次将第十四版轨迹送进试点反例工具，因窗口或缩放不匹配被拒。改用[原试点轨迹](../../../.local/tooltip-parity/evidence/review.ytCJ2e/monitored/)，[36 个反例和 2 个对照](../../../.local/tooltip-parity/evidence/dock2/controls-monitored.json)符合预期。此处只验证工具能检出已知错误。

### 图表与引用组合

Desktop `93c8d5c9` 和 `c202cf42` 分两批。两版 Core 各验四种组合，私有交易会话引用已送达 Topic 的原问或原答，同时附一条新手绘线或独立 Agent 原图的调整。合成行情、模型与 Telegram 均在回环运行。四次结束快照均有两个演示账户、零真实账户、零绑定、零下单尝试。未经认证的历史请求返回 401。撤权返回 404 的独立证据见[接口复核](../../../.local/tooltip-parity/evidence/quote1/README.md)。

| Core | 第一批 | 第二批 | 历史结果 |
| --- | --- | --- | --- |
| `75d7aea0` | [初批](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.XyZT7lVd/evidence.jsonl) | [补齐](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.AaQIOnsC/evidence.jsonl) | 均 201。每批 HTTP 事件 1 → 3。原始请求与历史的正文、引用和图表逐项一致。 |
| `7092dab3` | [两次手绘](../../../.local/tooltip-parity/evidence/quote-chart/gui-old.bBBFsWG6/evidence.jsonl) | [两次修订](../../../.local/tooltip-parity/evidence/quote-chart/gui-old.Dore9wXl/evidence.jsonl) | 均 400。每批 HTTP 事件保持 1，无额外投递。 |

[新端初批请求](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.XyZT7lVd/message-posts.jsonl)中的原答与修订组合没有 `chart_context`，其余三次成功请求均有视口。后来的 `joint18` 原答带视口重试是独立样本。八次请求均无 `watch_layer`。[同次两笔标注](../../../.local/tooltip-parity/evidence/quote-chart/gui-new.gbolnI8W/message-posts.jsonl)另证原问、3475.9 修订与 3483.9 手绘一次 201。新端两条手绘为 BTC 66,792。修订为 ETH 3,470.5 → 3,475.9，保留 v1 的图形标识，源消息与被引用消息各自独立。旧端[拒绝、编辑、再次拒绝](../../../.local/tooltip-parity/evidence/joint-old2/refused.jpg)后用 ⌃Tab [返回](../../../.local/tooltip-parity/evidence/joint-old2/recent/back.jpg)，同一调整和编辑后的正文仍在。没有额外请求。[首个无行情夹具](../../../.local/tooltip-parity/evidence/chart1/new-gui.tap)退出断言失败仍保留。

## 联合包 c202cf42 · 2026-12-30 北京时间

Phase 0 试点仍为 **FAIL**。设计系统、侧栏、标题与布局、聊天、输入框、工作区和图表进入联合复验。以下只记录对应行为，不据此判定整页视觉或动效通过。

- `63447087` 的归档行设主位置不符。`d10e4bb5` 在保留旧入口时先用[管理列表恢复同一草稿](../../../.local/tooltip-parity/evidence/settings1/draft-comparison.png)，随后才移除重复操作。[头像历史](../../../.local/tooltip-parity/evidence/settings2/avatar/)仅在有历史时出现。[归档行菜单](../../../.local/tooltip-parity/evidence/settings2/manager/archived.jpg)和[普通会话](../../../.local/tooltip-parity/evidence/settings2/before/trade.jpg)均无设主。更多 → 设置 → 个人助手 → 历史对话分开提供打开和设主。[四次输入区](../../../.local/tooltip-parity/evidence/settings2/drafts.png)按新建前、头像打开、管理页打开、设主后排列。原图与辅助功能树见[最终操作](../../../.local/tooltip-parity/evidence/settings2/final/)。两种打开都禁发，设主后同一草稿可发。
- `ef5c5b83` 零账户 Session 经已授权本机代理访问真实 Messages 模型。没有改写流式响应。见[逐次请求与结果](../../../.local/tooltip-parity/evidence/astra-gui2/report.json)。收件序号 2 有 55 次带正文预览的进度响应，含工具前后的预览，不能当作独立画面数。[原生预览与工具展开](../../../.local/tooltip-parity/evidence/astra-gui2/stream-view.png)显示终答三行，重开后用原请求和 scope 重查 `progress=1`，同一工具快照仍可[再次展开](../../../.local/tooltip-parity/evidence/astra-reopened/tools/opened.jpg)。历史行仅用于校验正文。
- 序号 3 断开前已完成。序号 4 在客户端[断开时](../../../.local/tooltip-parity/evidence/astra-gui2/forest-off/offline.jpg)仍为 `pending`，145 字符预览和[重开的终答](../../../.local/tooltip-parity/evidence/astra-reopened/return/after.jpg)前缀一致。相同请求、事件和 scope 恢复到 `reply`，900 字符与历史、窗口全文相同。一次提交、一行历史、一次推理。Core 始终运行。重开窗口尺寸变化，原同轴采集拒绝保留，仅验功能。
- 序号 5 在尝试停止前已自然完成。序号 6 在[预览可见](../../../.local/tooltip-parity/evidence/astra-reopened/gull-stop/visible.jpg)时点击停止，HTTP 200，结果和历史都为 `stopped`，无最终正文。[原生窗口](../../../.local/tooltip-parity/evidence/astra-reopened/gull-stop/final.jpg)提示消息仍待处理。退出时账户、下单尝试均为零。
- 旧 Core `7d777f12` 的本机 Ollama 三次 `invalid_protocol` 独立保留，见[流式](../../../.local/tooltip-parity/evidence/side1/live/)、[非流式工具展开](../../../.local/tooltip-parity/evidence/dock1/live/expanded.jpg)、[短句预览](../../../.local/tooltip-parity/evidence/chart2/orchid/)。错误码取自进程标准错误，旧运行未保留同轮原始 SSE，不能凭另一模型的成功推断已修正。
- [导航 Metal 回放](../../../.local/tooltip-parity/evidence/settings2/replay.log)通过，[桌面测试](../../../.local/tooltip-parity/evidence/settings2/full.log)246 通过、1 忽略，[全仓检查](../../../.local/tooltip-parity/evidence/settings2/check.log)2043 通过。先前[预检首败](../../../.local/tooltip-parity/evidence/dock1/check.log)与[单跑](../../../.local/tooltip-parity/evidence/dock1/preflight-retry.log)分列。

## 第十四版原生包 · 66c997aa · 实机 FAIL

**Visual Parity 为 FAIL。** [第十四版原始序列](../../../.local/tooltip-parity/evidence/anchor14/native/)与[独立复验](../../../.local/tooltip-parity/evidence/anchor14/independent/summary.md)均在 LG 2×、深色、减少动态效果关闭的原生双窗上完成。第十二至十四版各有 38 条主序列、116 个阶段，依次为 2,802、3,309、3,896 帧。阶段起止均暴露并收到事件，按钮与滚动干扰计数为 0。实色区域仅提供拒绝证据，完整截图和未消除的差异另存。

| 版本和报告 | 搜索五处各自同底色差异 | 收起同底色差异 | 搜索中心、收起的 640 × 256 全幅差异 | 变更 |
| --- | ---: | ---: | --- | --- |
| [十二](../../../.local/tooltip-parity/evidence/anchor12/native-report/report.json) | 481 | 710 | 见原报告 | 首绘起算、反向续动、单行绘制、图标及按压 |
| [十三](../../../.local/tooltip-parity/evidence/anchor13/native-report/report.json) | 169 | 189 | 74,815 / 40,628 | `998bcbe7` 原生按钮共享逻辑热区，按压归属、AX 禁用、中心点击 |
| [十四](../../../.local/tooltip-parity/evidence/anchor14/native-report/report.json) | 111 | 110 | 74,497 / 40,413 | `66c997aa` 保留塑形和回退，按设备字号定位单行非表情字形 |

第十三、十四版实色主体相对 AX 水平居中，下沿净距 14.5 物理像素，搜索 190 × 50、收起 213 × 50。以实色外接矩形向四边各扩 5 px 另算完整 RGBA，搜索 1,772 → 1,454，收起 1,937 → 1,722。[搜索](../../../.local/tooltip-parity/evidence/anchor14/first-report/search-0/inspect.png)和[收起](../../../.local/tooltip-parity/evidence/anchor14/first-report/toggle-0/inspect.png)仍见中文轮廓、圆角描边和边缘差异。全幅差异还包括不同侧栏内容、图标与底色。不能凭子区改善将整图差异豁免。

**Interaction Parity 有可见分歧。** [第十二版相邻释放](../../../.local/tooltip-parity/evidence/anchor12/release-adjacent/compare.png)在 Preview 按住时提前显示提示，松开又缺少高亮。[第十三版](../../../.local/tooltip-parity/evidence/anchor13/release-adjacent/compare.png)与[十四版释放图](../../../.local/tooltip-parity/evidence/anchor14/released.png)双端均交接到收起按钮。第十三版左内缘 0.5 pt 释放的[七轮实测](../../../.local/tooltip-parity/evidence/anchor13/edge-series/review.json)为 Alma 五次打开、两次未开，Preview 七次打开。旧独立报告把复测判反，依[实际面板与回执](../../../.local/tooltip-parity/evidence/anchor14/independent/history-actions.png)更正，旧记录保留。第十四版主测参考未开、目标打开，[独立两轮](../../../.local/tooltip-parity/evidence/anchor14/independent/edge-actions.png)参考一次打开、目标两次打开。`sidebar_layer.go` 的 `mgPress` 缩到 0.9，`ui/input.go` 的 `Pressed` 与松手调用 `contains`，`ui/transform.go` 使用当帧逆变换。静态热区相同不能证明缩放时的命中相同。未取得释放瞬间的变换值，不能据此固定缩窄按钮或推断每轮原因。

[原生 AXPress](../../../.local/tooltip-parity/evidence/anchor14/independent/ax-native/receipt.json)双端打开搜索，Esc 关闭。参考面板焦点为 AXTextField，目标查询只返回 AXWindow。两端前进均禁用。[两种滚轮与复焦](../../../.local/tooltip-parity/evidence/anchor14/independent/interaction-actions.png)均见滚动保持、原位复焦隐藏。[四外点](../../../.local/tooltip-parity/evidence/anchor14/entries/report.json)参考退场差 0，Preview 每处 94,923，禁用前进 109,018。保留全幅漂移，负例仍受阻。左、上边界采样见提示，右、下未见。参考与目标两类起拖分别保留在[按压原图](../../../.local/tooltip-parity/evidence/anchor14/matched/)。

**Motion Parity 为 UNVERIFIED。** [第十四版矩形](../../../.local/tooltip-parity/evidence/anchor14/motion.json)搜索中心首变、稳定区间分离，右内点退场区间分离。十二版六处退场均重叠，十三版搜索中心退场分离。对齐起算点、保留 150 ms 不足以证明呈现轨迹相同。[主测窗口流](../../../.local/tooltip-parity/evidence/anchor14/stream-review/)实收 259 / 205 帧。⌘K 后原位 Esc，参考提示和按钮回稳约 207–225、257–274 ms，目标 182–197、214–232 ms。短按后参考约 213–230、263–280 ms，目标 174–191、224–242 ms。[同侧恢复](../../../.local/tooltip-parity/evidence/anchor14/recovery/report.json)按钮、提示、扩区与正文均为零，窗口差 2,396 / 0。[独立中断重入](../../../.local/tooltip-parity/evidence/anchor14/independent/reentry/)搜索及收起各自重入回稳后矩形零差，实际离开间隔分别 186.59 / 90.85、155.31 / 85.32 ms。收起目标最后退场仍有底图变化。缓动、完整呈现节拍和开启减少动态效果仍未证实。

[跨版本复算](../../../.local/tooltip-parity/evidence/anchor13/audit-rect.py)使用各版原包、各自 PID、实际事件和全幅端点。第九至十三版的边界、相邻及其他入口依次核对 2,816、852、1,849、1,990、2,234 帧，共 9,741 帧。第九版 `ext/outside-top-0-alma` 阶段不足，单列 BLOCKED。其余仅作为时序诊断，版本间样本数不同。第十四版离线[旧锚点拒绝](../../../.local/tooltip-parity/evidence/anchor14/switch/report.json)，按真实 9.75 pt 复算仍因[离线新建不可用](../../../.local/tooltip-parity/evidence/anchor14/switch-bound/report.json)而受阻。

### 隔离在线复验

采用第七版已验证的 Core `7d777f12`，临时独立检出，未混入在途后端联调。无账户，公开 BTC 1h 行情，模型仅回环。[导航探测](../../../.local/tooltip-parity/evidence/anchor14/core-probe/core.json)为 HTTP 200，含个人主会话及一个零消息隔离会话。[在线双窗](../../../.local/tooltip-parity/evidence/anchor14/online-review/review.json)24 条、1,752 帧、74 阶段。[新建与切换](../../../.local/tooltip-parity/evidence/anchor14/online-review/grid0.png)两端均见第二按钮高亮和提示。保留 Alma「新建聊天 ⌘N」与 Hrafn「新建会话 ⌘N」。[纸夹与 Dock](../../../.local/tooltip-parity/evidence/anchor14/online-review/grid1.png)两侧实拍均见「添加文件」。浏览器参考有快捷键，目标只显示名称。未找到 Hrafn 对应的 ⇧⌘J 绑定，⌘J 已经定位会话，不虚构快捷键。右窗缘分别为 Outputs & Sources 和关闭工作区，功能不同。动态底图、会话数据和图表更新均保留在原始差异内。

### 测试和反例

十二至十四版默认 Rust 通过 231、232、233 项，各忽略 2 项。十二版[首轮编译失败](../../../.local/tooltip-parity/evidence/anchor12/tooltip.log)和修后通过均保留，无单独 pnpm 全检。十三、十四版 GPUI 专项分别通过 13、14 项。[十三版全检](../../../.local/tooltip-parity/evidence/anchor13/check.log)退出 1，2,022 / 2,032。10 项均在 `core-fixture.ts` 等待 `core_ready` 超过 7 秒，3 个父用例下的 11 项子测试未执行。[按原名串行](../../../.local/tooltip-parity/evidence/anchor13/serial-ten.log)含这 11 个子例共 21 / 21。未改超时、后端或断言，无法确定负载是否为原因。`5ec08af0` 的整矩形时序与 Esc 取证工具不授予整组件通过。[36 个反例和 2 个对照](../../../.local/tooltip-parity/evidence/anchor14/controls-original.json)符合预期。

## 第十一版原生包 · 373bb2ad · 实机 FAIL

2026-12-29 北京时间 21:19 暂停操作。用户于 21:59:16 明确恢复主会话与必要下游的双窗及输入权限。暂停期间只处理离线材料和内存测试。恢复后仅退出身份匹配的旧 Preview，[归档第十版](../../../.local/tooltip-parity/evidence/anchor10/Hrafn%20Preview.app/)，重建隔离签名包。[参考窗口尺寸已变](../../../.local/tooltip-parity/evidence/anchor11/original-size-rejected/alma.json)，原基准拒绝，保留原记录。仅调整本轮 Preview，第一次只更改了尺寸，第二次位置也匹配。两端[身份及位置](../../../.local/tooltip-parity/evidence/anchor11/doctor/)相同的项目包括 LG 2×、色彩配置、窗口 `[1617,-72,1618,948]` 和未开启减少动态效果。用[固定本轮参数](../../../.local/tooltip-parity/evidence/anchor11/window.py)按原准入条件重录，右侧和底部采集区域随窗缘移动，未缩放图片。第十一版的跨端差值按当次实测计算，与前版比较同时存在窗口及当前会话变化。

- [原始轨迹](../../../.local/tooltip-parity/evidence/anchor11/native/)30 条、3,023 张无损帧、92 个阶段。两端窗口稳定，收到事件并暴露，鼠标按键、拖动或滚轮干扰计数均为 0。[六落点](../../../.local/tooltip-parity/evidence/anchor11/native-report/report.json)搜索五处差 501，收起差 1,162。原始 640 × 256 整图搜索中心差 77,665，收起差 45,094。正文和按键字符高度已恢复，但搜索边框顶部为参考 y84、目标 y83。实色净距 14.5 与 14，收起宽度仍为 213 与 212。水平相对中心偏移均 0。
- [标准实点回执](../../../.local/tooltip-parity/evidence/anchor11/click/)成功补录，Esc 及复悬的按钮、提示、扩展区及正文在两侧各自均恢复零差。参考整窗另有 3,378 与 2,310 px，目标均为 0，故[恢复分析](../../../.local/tooltip-parity/evidence/anchor11/recovery/report.json)只记未验。另录[快捷键及快速点击](../../../.local/tooltip-parity/evidence/anchor11/stream-review/)实收 248 与 201 帧，⌘K 后 Esc 的按钮及提示稳定首样本依次为参考 280.74、231.16 ms，目标 250.37、184.51 ms。短按后相应为 280.83、247.49 与 234.25、184.00 ms。
- [按住与回拖](../../../.local/tooltip-parity/evidence/anchor11/matched/feedback.png)每侧 36 个事件。参考按前与按下实色 1,824 → 1,469，目标为 1,934 → 1,459。前景实色按下时 20 对 58，悬停时 94 对 64。目标缩小已恢复，轮廓仍不同。行起点在 Alma 触发会话行拖动浮影。空白起点、行起点与按下历史分开保留。[复焦参考](../../../.local/tooltip-parity/evidence/anchor11/nudge-test/alma-series.png)和[目标](../../../.local/tooltip-parity/evidence/anchor11/nudge-test/preview-series.png)原位隐藏和 1 pt 轻移恢复均可见。目标最后移出相对最早静止在 220 × 145 区仍差 31,705，未扣除。
- [外点与其他入口](../../../.local/tooltip-parity/evidence/anchor11/entries/report.json)四外点各自参考残差 110 px，全部在底边 `[87,251,121,256)`，目标 94,967 px 遍及全图。第九版收起参考退场差 174 中，红黄绿边缘分别 24、24、16，另 110 在窗口 `[247,251,281,256)`。本轮纸夹两侧均显示“添加文件”。[参考原图](../../../.local/tooltip-parity/evidence/anchor11/entries/attachment-0/alma-shown.png)退出残差 814 在两个运行点 `[651,137,701,163)`，[目标原图](../../../.local/tooltip-parity/evidence/anchor11/entries/attachment-0/preview-shown.png)退出差 0。Dock 同侧退出均为 0。
- [第九版](../../../.local/tooltip-parity/evidence/anchor09/rectangle-motion.json)上内点 Preview 在实色稳定时 `0020.png` 整个外接矩形还差 2,632。实色稳定在 88.47–153.00 ms，含文字的矩形在 120.49–183.53 ms，与参考 158.06–213.31 ms 重叠。保留[第十版重算](../../../.local/tooltip-parity/evidence/anchor10/rectangle-motion.json)。两版原字段逐一相等。新[36 个反例与 2 个对照](../../../.local/tooltip-parity/evidence/anchor11/controls.json)包括单像素迟变和不足三个连续恢复样本。第十一版[矩形退场](../../../.local/tooltip-parity/evidence/anchor11/motion.json)在搜索中心、收起、右内、下内出现目标早于参考的分离区间。中心参考 192.24–234.06 ms，目标 126.45–158.68 ms。仅判断采样所见，保留原始曲线与完整退场，不由重叠推断等价。

### 无界面修正和全检

第十一版的场景命令为 `node --import tsx --test tests/scenarios/*.test.ts`，未传 `--test-concurrency`。当前 `mise` 下 Node 24.13.1 的内置进程隔离默认值是 `max(availableParallelism() - 1, 1)`，本机复查为 10 个可用逻辑核、默认上限 9 个测试文件。原始日志没有记录当时的可用核数和并发实测值，不能把本次结果当作当时的实际负载。

[第十版全检](../../../.local/tooltip-parity/evidence/anchor10/check.log)和[第十一版全检](../../../.local/tooltip-parity/evidence/anchor11/check.log)均退出 1，2,041 / 2,043，失败 1、取消 1。健康置顶时限 15,000 ms，两次实测 15,044.58、15,163.54 ms，场景须启动 Core 两次及 CLI 七次。Testnet 模拟减仓每读 1,900 ms，实测 9,623.38、9,602.25 ms，断言位置 `hyperliquid-testnet-approval-preflight.test.ts:1201`，作业的可执行时间晚于创建时间。模拟账户时间在启动前固定，时效 10,000 ms 并要求剩余超过 1,000 ms，三轮读的计划等待合计 5,700 ms。日志没有记录判定当刻的账户年龄，不能把用例总耗时等同于实际年龄，也无法判定并发是唯一原因。Watch 两次均通过，9,441.21 和 7,355.05 ms。第十版[两例串行](../../../.local/tooltip-parity/evidence/anchor10/serial-recheck.log)均通过。第十一版[Telegram 整文件](../../../.local/tooltip-parity/evidence/anchor11/telegram-file.log) 27 / 27，健康置顶 3,587.23 ms，[四个模拟预检](../../../.local/tooltip-parity/evidence/anchor11/preflight-series.log) 4 / 4，减仓 6,601.66 ms。未改后端、阈值和断言。

- `5fca5297` 清除失活前的悬停，按实际移动恢复高亮及提示，支持 200 ms 渐变中途反向。第十版在悬停时移除了 `group_hover`，GPUI 的 `should_insert_hitbox` 不因 `group_active` 单独注册命中区，按压层没有收到按下。现在保持组悬停绑定，图标尺寸随按钮面变化，外层保持 26 pt。内存平台 2× 下模拟已悬停、按下、移出、回到边缘、松开，宽度 26 → 23.5 → 23.5 → 26 pt。按压过渡曲线和实际图标仍待测。
- `373bb2ad` 使用 GPUI 塑形返回的实际宽度，保留小数至绘制，换行与超宽文本走原有布局。`font-kit` 的 CoreText 适配层把下伸量存为负数，GPUI 的塑形行拿到正距离。原计算的 13 pt 基线应为 11 pt，恰好相差 4 个物理像素。现在先取长度，再按行高分配留白。修复前[两项回归均复现](../../../.local/tooltip-parity/evidence/anchor10/red.log)，修复后[专项 9 项通过](../../../.local/tooltip-parity/evidence/anchor11/memory-tests.log)，[默认测试](../../../.local/tooltip-parity/evidence/anchor11/rust.log) 228 通过、2 忽略。`cargo fmt --check` 与 `cargo check --locked --offline` 通过。专项使用 GPUI TestPlatform，未与用户桌面交互。
- [静态调用清单](../../../.local/tooltip-parity/evidence/anchor11/inventory.tsv)参考 416、目标 75。[迁移表](migration.tsv)旧行以文件、行号、变体、动作及用例关联，空用例在表中记为 `—`。新行按文件、行号、变体核验。74 个原调用和 1 个旧延时覆盖映射到 74 个新调用，外加 1 个浏览器共用入口。双向比较均为 75 项，四个方向差集都为空。
- 可复用窗口与签名绑定、双 AX 锚点、事件前缀、相对时间、全图留存、同一端点回归及局部反证。屏幕流需另配录制区域和控件状态，尚不能通用自动验收。未完成的环境、状态、完整流畅度及独立复验继续保留。实机恢复后先重建签名并重绑窗口，复走原位 Esc、失活轻移、匹配起点拖动、六落点和边界，再补全下面未验项。禁止用旧包证明新代码。

## 第十版原生包 · 实机 FAIL

[隔离启动回执](../../../.local/tooltip-parity/evidence/anchor10/launch/launch.json)和[窗口绑定](../../../.local/tooltip-parity/evidence/anchor10/doctor/)对应本轮修复前的实测构建。第十版没有单独的产品提交。以下仅分析暂停前的原图，保留原始失败。

- [普通悬停](../../../.local/tooltip-parity/evidence/anchor10/native/)有 27 条有效轨迹、1,555 张原图和 83 个阶段，窗口稳定，输入均收到，鼠标按键、拖动和滚轮干扰计数为零。[六落点](../../../.local/tooltip-parity/evidence/anchor10/native-report/report.json)中搜索五处均差 1,180，收起差 1,761。中心横偏移仍为零，垂直净距 14.5 对 14 px。搜索主体均为 190 × 50，收起为 213 × 50 对 212 × 50。[原位对照](../../../.local/tooltip-parity/evidence/anchor10/first-report/check.png)中参考搜索文字上沿 y=101，目标 y=105，键帽文字也下沉 4 px。即使修正字形，原始锚点吸附仍影响几何。整数中心与奇数实色宽度无法同时满足整像素边缘和零横偏移，后续仍需解决布局源头。
- [失活复焦及轻移](../../../.local/tooltip-parity/evidence/anchor10/nudge-test/review.png)中，两个窗口失活与原位返回后均隐藏提示和高亮，在同一控件内移动 1 pt 后均恢复。[原位按压及拖入](../../../.local/tooltip-parity/evidence/anchor10/matched/feedback.png)每侧各 36 个事件。在原图 `[387,18,443,73)` 比较各自按压及回拖与按前悬停，两个起点历史下参考均差 875，第九版目标差 710，第十版目标差 0。第十版丢失按下缩小反馈，不能因亮度恢复而放行。两次普通点击录制都因前窗、遮挡或输入条件失效而拒绝，保留[中断回执](../../../.local/tooltip-parity/evidence/anchor10/click-interrupted/)及第二次空目录。快捷键和短按另录，不补写普通点击证据。
- [四外点与跨入口](../../../.local/tooltip-parity/evidence/anchor10/entries/report.json)受底图变化、未绑定坐标或缺证影响。Alma 纸夹同名匹配两处，未取得有效轨迹。[初次相邻比较](../../../.local/tooltip-parity/evidence/anchor10/switch/report.json)使用默认原版身份被拒。以实际包摘要核对启动及窗口回执后，调用原有 `gestures.evaluate` 显式传入摘要，[仍为 BLOCKED](../../../.local/tooltip-parity/evidence/anchor10/switch-bound/report.json)。参考新建按钮响应 2,284 px，离线目标禁用为 0，确有[连接后可新建的说明](../../../.local/tooltip-parity/evidence/anchor10/switch-bound/adjacent-0/target-switch.png)。业务状态不同，须以在线同态实测补齐。

### Esc 出现与稳定时间

第九、十版[首次采集](../../../.local/tooltip-parity/evidence/anchor09/keyboard/)和[后续采集](../../../.local/tooltip-parity/evidence/anchor10/keyboard/)共 1,196 个 580 × 180 原始 BGRA 流样本。每端另有 9 张完整窗口及 15 个输入回执。[离线脚本](../../../.local/tooltip-parity/evidence/anchor11/inspect_stream.py)核对应用、窗口、锚点、事件顺序、按键与修饰键、坐标、各阶段时间和 PNG 摘要，将每个流样本与同侧静止及悬停端点原位比较。[第九版明细](../../../.local/tooltip-parity/evidence/anchor09/stream-review/)和[第十版明细](../../../.local/tooltip-parity/evidence/anchor10/stream-review/)逐帧留存。原始流采集时没有逐帧摘要，明细中的 BGRA 摘要只标识此次离线读到的文件。

以下单位为 ms，零点为 Esc 按下。先看到遮罩消失、按钮与提示都回到静止图，再测局部首变。稳定区间为最后一次观测到与同侧悬停图不同，至此后持续相同的首个样本。顺序均为按钮、提示。

| 版本与触发 | 窗口 | 首变样本 | 按钮稳定区间 | 提示稳定区间 |
| --- | --- | --- | --- | --- |
| 九 · ⌘K | Alma | 82.8、99.5 | 265.93–282.86 | 215.73–232.43 |
| 九 · ⌘K | Preview | 39.4、39.4 | 172.71–190.05 | 172.71–190.05 |
| 九 · 短按 | Alma | 66.3、79.5 | 246.51–262.77 | 196.22–212.88 |
| 九 · 短按 | Preview | 36.9、36.9 | 167.67–183.14 | 167.67–183.14 |
| 十 · ⌘K | Alma | 60.4、76.6 | 243.12–260.24 | 193.60–210.14 |
| 十 · ⌘K | Preview | 47.0、47.0 | 215.59–231.16 | 164.33–182.24 |
| 十 · 短按 | Alma | 64.0、80.2 | 263.14–280.07 | 213.74–230.30 |
| 十 · 短按 | Preview | 61.0、61.0 | 228.02–244.63 | 178.33–194.80 |

独立只读复算也在四组参考中发现按钮先变、提示区仍与静止图完全相同的画面。主会话重新比较未设阈值的原始像素，第十版两次均先见按钮 2,162 px 变化，提示及扩展区零差。目标首变在同一采样帧，无法排除采样间先后。第十版两端均为提示先稳定约 50 ms，目标更早到达两种稳态。不同搜索面板的退出时间也在测量内。[参考](../../../.local/tooltip-parity/evidence/anchor10/stream-review/alma-endpoints.png)及[目标](../../../.local/tooltip-parity/evidence/anchor10/stream-review/preview-endpoints.png)的短按时长为 22.83 与 24.67 ms。两次 Esc 和退出中重入的按钮与提示相对同侧悬停均零差，目标整窗也零差。未确认同帧出现、完整缓动、流畅度或减少动态效果。保留[动效六项未验](../../../.local/tooltip-parity/evidence/anchor10/motion.json)。

## 第九版原生包 · 55976132

- [常规原图](../../../.local/tooltip-parity/evidence/anchor09/native/)、[其余入口](../../../.local/tooltip-parity/evidence/anchor09/ext/)与[外侧复测](../../../.local/tooltip-parity/evidence/anchor09/outer/)共 66 条、3,910 张、200 个阶段，普通悬停期间监听到的鼠标按键、拖动和滚轮干扰计数为零。离线 `主会话` 的 AX 匹配仍缺失。搜索 5 个落点均差 549，收起差 1,237，见[局部拒绝](../../../.local/tooltip-parity/evidence/anchor09/native-report/report.json)。首次外侧缺同目录正例且上外点采样过短。[新录同轮正例](../../../.local/tooltip-parity/evidence/anchor09/outer-report/report.json)仍有 Preview 底图漂移。两批纸夹退出后参考残留为 730 和 182 px，在原 1280 × 414 区域里的 `[691,138,740,162)` 与 `[695,142,736,158)`，均落在[运行状态点](../../../.local/tooltip-parity/evidence/anchor09/paperclip.png)。没有扣除原始差异。
- [同类起点与按压历史](../../../.local/tooltip-parity/evidence/anchor09/matched/feedback.png)各 36 个输入事件。移出后按住返回，目标按钮前景恢复 196/205/241，提示维持隐藏。参考与目标按压底色面积 1,469 与 1,439，前景实色 20 与 64，轮廓仍不同。搜索原位 [Esc 和复悬](../../../.local/tooltip-parity/evidence/anchor09/recovery/report.json) 对自身按钮与提示相差 0，Preview 整窗亦零差。第一次诊断遇到显示中的同名 AXHelpTag，[拒绝原始记录](../../../.local/tooltip-parity/evidence/anchor09/help-tag-conflict/)保留。独立诊断限定唯一 AXButton 后复测，原采集工具未变。
- [真实系统滚轮与失活复焦](../../../.local/tooltip-parity/evidence/anchor09/focus/review.png)各 20 张整窗。行与像素两种滚轮均未使提示消失。原位失活复焦后 Preview 仍显示高亮和提示，参考隐藏。再次录制[在按钮内移动 1 pt](../../../.local/tooltip-parity/evidence/anchor09/nudge-test/review.png)，参考恢复，目标原有提示仍在。此项 FAIL。目标有时不包含预期主色但整条提示可见，不能把主色计数零当消失。
- [快捷键、快速点击、原位 Esc 及退出中重入](../../../.local/tooltip-parity/evidence/anchor09/keyboard/matrix.png)合计 18 张全窗及每端 15 个输入回执。实按 27.04 / 29.41 ms，退出后 103.71 / 97.46 ms 再入。两端都打开各自面板，Esc 后提示和按钮恢复，快捷键打开时没有提示覆盖。参考焦点有 AXTextField，目标只见 AXWindow。ScreenCaptureKit 实收 276 / 174 个窗口画面，保存 580 × 180 原始 BGRA、显示时钟和每帧到两端点的差异，[时间记录](../../../.local/tooltip-parity/evidence/anchor09/keyboard/measured.json)。最后移出后参考采到按钮变动至 233.13 ms，目标首个可见变化样本 43.19 ms 时按钮已恢复，提示到 173.19 ms 才恢复。两侧稳态不能替代时序。显示时钟和采样时间均保留，无法保证流没有丢样，不能据此给流畅度放行。

## 第八版原生包 · a68bb25b

[原生包](../../../.local/tooltip-parity/evidence/anchor08/Hrafn%20Preview.app/)已归档。[独立复验](../../../.local/tooltip-parity/evidence/anchor08/independent/REPORT.md)同样拒绝稳态。两轮浏览器禁用导航共 518 个停留样本未见提示。后退两轮均差 8,979，每张图等于无提示的两个端点之一，不能排除采样间闪现。独立交互显隐断言未涵盖按压图标亮度，保留下述回归。[全检](../../../.local/tooltip-parity/evidence/anchor08/check.log) 2,043 / 2,043，Watch 同例 6,504 ms。保留第七版超时，原因未证实。

Product 复核第七版为 FAIL，继续 Phase 0。以下对照来自[第七版重新绑定](../../../.local/tooltip-parity/evidence/return07/doctor/)和[第八版重新绑定](../../../.local/tooltip-parity/evidence/anchor08/doctor/)。两端原生 1658 × 962 pt、2×、同一显示器。证据和签名包仅保存在本机。

- [搜索和收起](../../../.local/tooltip-parity/evidence/anchor08/native-report/report.json)原位完整采样差为 82,281 和 49,525，匹配底图上的局部差为 549 和 1,237，水平偏移均为零。垂直净距为参考 14.5、目标 14 物理像素。搜索实色区均为 190 × 50，收起为 213 × 50 和 212 × 50。稳态仍 FAIL。四边及禁用会话前进[五项受阻](../../../.local/tooltip-parity/evidence/anchor08/entries/report.json)。14 条普通轨迹共 1,228 张原图。GPUI 对 45.5 pt 行中居中的 26 pt 按钮先吸附设备像素，9.75 pt 取成 9.5 pt。AX、命中区和子元素拿到同一吸附后边界。单移面板 1 px 会把相对间距改成 15 px，未采用。文字和键帽宽度还需分离字形 advance 与边缘取整。
- [原位 Esc 修前](../../../.local/tooltip-parity/evidence/return07/recovery/report.json)、[修后](../../../.local/tooltip-parity/evidence/anchor08/recovery/report.json)和[实际面板变化](../../../.local/tooltip-parity/evidence/anchor08/click/returned.png)。Preview 按钮差由 2,574 降到 0，提示差保持 0。Esc、重入与首次悬停比较，Preview 两张整窗也均零差。参考 Esc 整窗差 2,453，分别位于[头像及六处会话标记](../../../.local/tooltip-parity/evidence/anchor08/recovery/changed-rows.png)的 1,450 与 696 像素、[运行状态点](../../../.local/tooltip-parity/evidence/anchor08/recovery/body-review.png)的 307 像素。无掩膜。参考焦点从文本框回到搜索按钮，目标仅可见 AXWindow。实点后的两端面板功能、焦点和出现时序未获同等证明。
- 参考和目标悬停实色均为 48/51/68，按钮半径均为 12 pt。第七版[独立点击原图](../../../.local/tooltip-parity/evidence/anchor07/independent/search-click/)与[两端悬停素材](../../../.local/tooltip-parity/evidence/anchor07/independent/hover/)中，参考更圆更亮。`online-adjacent` 的「新建聊天 ⌘N」对应「新建会话 ⌘N」，Hrafn 绑定 `NewSession` 并调用 `start_session`。保留本产品名称与业务动作，快捷键、键帽、留白和转场另核。异步同编号图不能判定动效偏差。
- [第七版同类起点](../../../.local/tooltip-parity/evidence/return07/matched/)与[第八版同类起点](../../../.local/tooltip-parity/evidence/anchor08/matched/)分别有 72 张全窗与逐步回执。会话行起拖均隐藏提示，空白起拖均显示，先按搜索再复试结果相同。原坐标跨控件反例仍保留。第八版按住搜索移出再回到原位时图标变暗，见[回拖原图](../../../.local/tooltip-parity/evidence/anchor08/matched/held.png)，此项 FAIL。无动画中间帧放行。
- [空白浏览器原始证据](../../../.local/tooltip-parity/evidence/anchor08/browser-raised/)中，Alma 禁用后退、前进和刷新各 51、56、51 帧与进入前零差。Preview 前进、刷新 51 和 49 帧零差。后退前 6 帧零差，后 46 帧有 8,654 像素变化，持续到离开。差异横跨 640 × 450 采集区，未见后退提示，保留 BLOCKED。新标签两端均出现，目标退出后仍差 7,383。首次前窗未通过的目录[单独保留](../../../.local/tooltip-parity/evidence/anchor08/browser/)。
- 第八版 Preview 新标签实点后，两个标签页关闭按钮可见且地址框聚焦。WebKit [第一页](../../../.local/tooltip-parity/evidence/anchor08/one/)、[第二页](../../../.local/tooltip-parity/evidence/anchor08/two/)、[返回第一页](../../../.local/tooltip-parity/evidence/anchor08/returned/)分别实录。后退或前进禁用时 42、42、33、30 帧零差，启用时显示并实际完成前后切换。三次刷新短停 175 ms、移出再录 880 ms，逐帧只在 56 × 56 按钮内变化。持续悬停出现刷新提示，实点重新请求第二页，见[回环 HTTP 200](../../../.local/tooltip-parity/evidence/anchor08/web.log)。启用历史、短停和刷新均为单端，不能推断参考端结果。

### 浏览器退场复算

[三批 Preview 原图逐帧统计](../../../.local/tooltip-parity/evidence/anchor08/browser-review/report.json)和[离线脚本](../../../.local/tooltip-parity/evidence/anchor11/inspect_browser.py)均保留。原批及两批独立复测的禁用后退共 136 张进入帧，每张与无提示的前或后端点完全相同。后退离开后，前进及刷新动作开始前的静止图，与后退离开图在实际窗口重合的 576 × 450 和 512 × 450 区域逐像素相同。三批六次都为零差，原始后退进入前图在同一区域则有 8,270–8,787 px 不同。后退散点延续到其他控件开始前，不能将这些散点归为可见提示。该组相邻采样起点最大间隔 37.7 ms，不能排除间隔内的闪现。

[新标签对照及全部差异](../../../.local/tooltip-parity/evidence/anchor08/browser-review/browser-raised-new/endpoints.png)每轮第一张进入图与退出末图均零差，稳态悬停与退出均差 14,179 px。相对真正进入前图仍差 7,383、7,505、7,505 px。按最大通道变化分组，幅度大于 1 的各 20 px 全在 `[598,0,640,39)` 窗缘。其余差异仍计入，未设容差。无法仅据此区分合成、采集和渲染来源，禁用点击、16 标签上限、加载切换及参考已加载网页动作仍未验。

## 第七版原生包 · fe130e3c

[隔离 Preview](../../../.local/tooltip-parity/evidence/return07/Hrafn%20Preview.app/)及[启动身份](../../../.local/tooltip-parity/evidence/anchor07/launch/launch.json)。遵循 [Launch](SKILL.md#launch) 以临时状态启动，勿指向正式 Core。所有本地证据均在 `.local/tooltip-parity`，不随仓库分发。[迁移表](migration.tsv)按文件、行号、动作与变体双向校验，旧 75 行和新 75 行均覆盖。旧有 74 处实际调用和 1 处延时覆盖。当前 71 处 `desktop_tip` 含浏览器共用包装，另有 4 个浏览器调用。静态扫描没有证明这些入口的全部业务状态。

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
