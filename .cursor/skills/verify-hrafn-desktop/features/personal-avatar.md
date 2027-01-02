# 个人头像

在侧栏个人会话区检查头像本体、状态标记与独立操作按钮。分开记录头像自身动效和提示层。

## Sub-features

- `avatar` 保留双侧头像验证。3188 实拍出现 Alma。离线 Preview 没有个人会话。Desktop 目录自带的 Core 导航返回 404。使用[现有后端工作树](../SKILL.md#isolated-core)后返回 200。[实拍](../../../../.local/tooltip-parity/evidence/review.ytCJ2e/online-entries/avatar-0/)中 Alma 提示在上方，Preview 显示主会话，提示在右下方。两端名称和锚点范围不一致。
- Alma 的头像本体和状态点分别挂提示。Hrafn 头像绑定名称与状态，可加入运行、草稿、待确认、收藏、出错和未读数。**更多操作** 在组悬停或焦点时出现。状态标记和操作按钮分开验证。选中后实际行高从 52.5 pt 变为 71 pt。有草稿时精确匹配 **主会话 · 有草稿**。独立按钮匹配 **主会话的操作**。见[动态状态](../results.md#在线补录与动态状态)。

## How to get to it (user POV)

展开侧栏，找到个人会话区域的头像。辨认头像本体、状态标记和显现后的操作按钮。先固定空闲状态，再在选中、运行与焦点状态下复核。记录入口缺失时的会话状态。

## Driving it with verify

按[地图首页](README.md)准备窗口。当前 Alma 用例依靠实拍证明坐标落在头像。采集范围应能看到头像、提示和相对位置。

```sh
HRAFN_ACTIVE_HOVER=1 "$V/verify" capture --driver "$RUN/capture" \
  --out "$RUN/personal-avatar" --alma "$AP" "$AW" --cases avatar
```

3188 已有 Alma 侧带输入见证的坐标轨迹，仍需逐帧确认头像归属、提示和退出。`avatar` 在 Preview 上查找 `主会话`，离线空状态找不到此锚点。合成诊断可见主会话行，不能证明头像命中。见 [3188 Alma 轨迹](../../../../.local/tooltip-parity/evidence/entries01/avatar-0-alma/trace.json)。选到有个人会话的适用 Preview 后，先用 AX 或分相位实拍定位，再在新的计划与目录中复跑目标侧。0.4.3155 活动 Alma 曾在头像上方显示名称，旧 Preview 调查的 ROI 未变。见 [历史 Alma 头像帧](../../../../../hrafn/.local/tooltip-parity/evidence/active-alma2/avatar-0-alma/0072.png)和[历史 Preview 轨迹](../../../../../hrafn/.local/tooltip-parity/evidence/journeys/avatar-0-preview/)。

## Gotchas

- 眨眼、头像缩放、状态点变化和提示框分别记证据。比较时固定会话类型、标题、选中、运行状态、主题与 Reduce Motion；菜单和焦点显隐分别取证。见 [Alma 个人头像](../../../../.local/tooltip-parity/source/desktop-native/internal/app/sidebar_personal.go)及 [Hrafn 个人头像](../../../../desktop/src/desktop/navigation/view/personal.rs)。
