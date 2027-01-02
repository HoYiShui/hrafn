# 编辑区

验证附件、发送和模型入口。发送提示随草稿、快捷键设置、权限和会话运行状态变化。模型提示有独立富内容路径。

## Sub-features

| 用例 | 本轮入口与观察目标 | 证据状态 |
| --- | --- | --- |
| `attachment` | Alma AX **添加文件**，Hrafn AX **添加附件**。关闭选择器，固定草稿和附件状态，记录回形针提示文案、出现和退出。 | 0.4.3155 Alma 有回形针画面，进入点偏离图标，Preview ROI 未变。3188 与当前 Preview 均实拍显隐。文案、底图和相对位置不同。 |
| `send` | 当前 AX 为 Alma **发送消息**、隔离 Preview **暂不可发送…**。另测普通与展开模式、空草稿、可发送、排队、停止和上传。 | 0.4.3155 两侧画面变化未确认同态。在同文、同尺寸、有草稿时，Alma 0.4.3188 与 Preview 均无普通发送提示，展开有提示。Preview 普通回车和展开 ⌘↵ 的[两条正文](../../../../.local/tooltip-parity/evidence/joint37/joint43-keys/results.json)各入库一次。排队等状态另验。 |
| `model` | Alma 单侧，选择器 `Model: *`。在菜单关闭且有效模型存在时悬停。检查型号、供应商和等宽 ID 的长文换行、最大宽度、方向及退出。 | `UNVERIFIED`。隔离 Preview 的计划暂无对应锚点。 |

## How to get to it (user POV)

打开带 Composer 的普通会话，找到回形针、发送按钮以及模型名。记录输入区普通或展开、草稿是否为空、上传、按键发送设置、会话是否运行以及模型菜单开合。悬停采集可以用已有状态完成。需要验证发送或选择器互斥时另录输入与相位。

## Driving it with verify

按[地图首页](README.md)准备窗口。选择器自动解析实际控件矩形，仍要看录制中提示所附控件、文案与状态。附件与发送两侧均采，模型按本轮用例单侧采。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/composer" --alma "$AP" "$AW" --preview "$HP" "$HW" \
  --cases attachment,send
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/composer-model" --alma "$AP" "$AW" --cases model
```

3188 已收录带输入见证的附件和发送轨迹，Alma 模型也在重采后取得轨迹。逐帧核对焦点、草稿变化、提示内容和退出仍待完成。见 [3188 首轮入口调查](../../../../.local/tooltip-parity/evidence/entries01/)、[3188 重采](../../../../.local/tooltip-parity/evidence/entries02/)、[历史附件调查](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/attachment-0-alma/)及[历史发送调查](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/send-0-alma/)。

`draft` 用离线 Preview。在空白输入框键入测试文字，候选态用 `send` 录制，确认候选后改用 `draft`，不按回车。[真实隔离 Core](../results.md#真实隔离-core)已实拍普通和展开草稿。临时库只到等待处理，`stop` 无匹配。合成诊断中可打开隔离生成，确认停止生成按钮可见后悬停。见[诊断启动](../SKILL.md#diagnostics)。

## Gotchas

- AX 名称用于定位。Alma 普通发送允许没有提示，停止、排队、展开分别走独立分支。`d63e0757` 的普通可发态仅保留无障碍名称，展开模式用 `⌘↵`，受阻时提示原因。见[修前、修后、展开对照](../../../../.local/tooltip-parity/evidence/joint42/same/send.png)和[空稿实测](../../../../.local/tooltip-parity/evidence/joint42/same/keyboard.jpg)。分别记录变体，再选同态样本。见 [Alma 普通编辑区](../../../../.local/tooltip-parity/source/desktop-native/internal/app/composer.go)、[Alma 展开编辑区](../../../../.local/tooltip-parity/source/desktop-native/internal/app/hdc_composer.go)、[Hrafn 附件](../../../../desktop/src/desktop/attachment.rs)及 [Hrafn 编辑区](../../../../desktop/src/desktop/layout/composer.rs)。
- 3188 增加工具分支的权限提示。权限切换、键盘焦点、禁用、选择器和模型菜单的互斥都需对应的真实状态与输入见证。见 [模型提示](../../../../.local/tooltip-parity/source/desktop-native/internal/app/model_tip.go)和[权限提示](../../../../.local/tooltip-parity/source/desktop-native/internal/app/composer_perm.go)。
