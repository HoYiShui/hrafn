# 编辑区

验证会话编辑区工具栏的附件和发送入口。发送提示随编辑内容、快捷键设置和会话运行状态变化。

## Sub-features

| 用例 | 可比条件与可观察结果 | 当前结果 |
| --- | --- | --- |
| `attachment` | 关闭选择器并固定草稿和附件状态。Alma 源文案为 **Attach files**，Hrafn 为 **添加附件**。按实际回形针热区记录文案、出现与退出。 | `UNVERIFIED`。Alma 稳态帧能看到回形针，但计划进入点偏离图标。Preview ROI 从进入到离开无像素变化。 |
| `send` | 分别匹配空草稿禁用、可发送、有运行任务时的停止或排队状态。固定按键发送设置。Alma 普通模式常规发送不挂载提示，停止、排队和展开模式有独立分支。Hrafn 普通发送显示发送与换行说明，展开模式显示 `⌘↵`，受阻时按状态显示原因。 | `UNVERIFIED`。两端调查有像素变化，尚无相同发送状态下的提示证据。 |

## How to get to it (user POV)

打开带编辑区的普通会话。找到输入框工具栏的回形针与发送按钮。记录输入框是普通还是展开、草稿是否为空、附件是否正在上传、会话是否运行，以及按键发送设置。只悬停观察。使用已有的安全状态，无需发送消息或打开文件选择器。

## Driving it with verify

按[地图首页](README.md)准备窗口。逐侧确认回形针和发送按钮实际热区。当前计划坐标偏离控件时，记录 `BLOCKED` 及偏移证据，保留既有计划和参考帧。正式采集要求窗口条件与控件状态均可比。

```sh
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/composer" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" --cases attachment,send
```

逐项检查动作前、提示时及退出后画面，区分焦点、草稿内容和 Tooltip。保留[附件调查帧](../../../../../tooltip-parity/evidence/journeys/attachment-0-alma/0055.png)及[发送调查轨迹](../../../../../tooltip-parity/evidence/journeys/send-0-preview/)。活动 Alma 复采仍缺能确认控制身份与状态的证据。两项正式 Preview 输入仍 `BLOCKED`。见 [活动 Alma 附件调查](../../../../../tooltip-parity/evidence/active-alma2/attachment-0-alma/)和[活动 Alma 发送调查](../../../../../tooltip-parity/evidence/active-alma2/send-0-alma/)。

## Gotchas

- 两个 `label` 都为空。附件文案和发送状态分别记差异。Hrafn 附件提示为 **添加附件**。Hrafn 发送可能显示禁用原因或按键说明。Alma 普通编辑区的发送提示和展开编辑区有不同分支。见 [Alma 普通编辑区](../../../../../tooltip-parity/source/desktop-native/internal/app/composer.go)、[Alma 展开编辑区](../../../../../tooltip-parity/source/desktop-native/internal/app/hdc_composer.go)、[Hrafn 附件](../../../../desktop/src/desktop/attachment.rs)及 [Hrafn 编辑区](../../../../desktop/src/desktop/layout/composer.rs)。
- 空草稿、可发送、排队、停止、上传、禁用、键盘焦点和选择器互斥仍需分别复核。负例须有输入到达证据。
