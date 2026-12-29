# 个人头像

在侧边栏的个人会话区检查头像、状态标记和独立操作按钮的悬停行为。头像自身的动效需要与 Tooltip 分开取证。

## Sub-features

- `avatar` 调查个人会话头像热区。匹配会话类型、标题、选中状态、空闲或运行状态、主题与 Reduce Motion，再核对提示是否出现、显示什么以及如何消失。
- 头像上的状态标记和相邻 **更多操作** 保留独立复核。Alma 的头像本体和状态点各有提示。Hrafn 头像本体绑定名称与状态，可追加运行、草稿、待确认、收藏、出错和未读数。独立的 **更多操作** 在组悬停或焦点时显现。

## How to get to it (user POV)

展开侧边栏，在个人会话区找到个人头像。分别辨认头像本体、状态标记和显现后的操作按钮。先用空闲会话固定状态，再单独复核选中、运行及焦点变化。

## Driving it with verify

按[地图首页](README.md)准备窗口。先记录头像实际边界并确认指针所处控件。留足裁图范围，能同时看到头像、提示和提示相对头像的位置。

```sh
"$V/verify" capture --driver "$RUN/capture" --out "$RUN/personal-avatar" \
  --alma "$AP" "$AW" --preview "$HP" "$HW" --cases avatar
```

检查进入前、悬停、离开画面。用相位或 AX 证明 Tooltip 属于头像。若只看到眨眼、头像缩放、状态变化或一侧无动静，继续保留 `UNVERIFIED`。现有 [Alma 轨迹](../../../../../tooltip-parity/evidence/journeys/avatar-0-alma/)仅在离开阶段有像素变化，[Preview 轨迹](../../../../../tooltip-parity/evidence/journeys/avatar-0-preview/)的 ROI 从进入到离开均未变。活动 Alma 复采已在头像上方显示名称。状态点提示、状态组合及双端等效仍为 `UNVERIFIED`，正式 Preview 输入仍 `BLOCKED`。见 [活动 Alma 头像帧](../../../../../tooltip-parity/evidence/active-alma2/avatar-0-alma/0072.png)。

## Gotchas

- `avatar` 的 `label` 为空，两端矩形大小也不同。头像上的局部变化须确认来自提示，状态点和省略号分别记证据。见 [Alma 个人头像](../../../../../tooltip-parity/source/desktop-native/internal/app/sidebar_personal.go)和 [Hrafn 个人头像](../../../../desktop/src/desktop/navigation/view/personal.rs)。
- 个人会话入口不可用、头像与按钮重叠、窗口激活改变头像动效时，记录具体条件。菜单互斥、状态变化、键盘焦点及 Reduce Motion 尚待人工复核。后台不点击 **更多操作**。
