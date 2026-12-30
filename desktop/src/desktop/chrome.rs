use super::{layout::*, *};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::{
    overlays::Popover,
    primitives::{FocusRing, Icon, IconName},
    theme::IconSize,
};
use gpui::prelude::FluentBuilder;
use std::{cell::Cell, rc::Rc};

pub(super) const SIDEBAR_TOOL_SIZE: Pixels = px(26.);
pub(super) const SIDEBAR_TOOL_GAP: Pixels = px(3.25);
const SIDEBAR_TOOLS_WIDTH: Pixels = px(5. * 26. + 4. * 3.25);
const TRAFFIC_LIGHT_INSET: Pixels = px(99.25);
const WORKSPACE_HEADER_INSET: Pixels = px(16.);
// The workspace sidebar width includes its 10 pt outer edge. Inside that,
// the tools share the native sidebar's trailing content inset (2 * 8.125 - 10).
const SIDEBAR_TOOLS_END_INSET: Pixels = px(16.25);
const SIDEBAR_CHROME_CENTER: Pixels = px(3.25 + 39. / 2.);

#[derive(Clone, Copy)]
pub(super) struct SidebarToolbarLayout {
    origin: Pixels,
    scale: f32,
}

impl SidebarToolbarLayout {
    pub(super) fn new(sidebar_width: Pixels, reveal: f32, scale: f32) -> Self {
        let open = (sidebar_width - SIDEBAR_TOOLS_WIDTH - SIDEBAR_TOOLS_END_INSET)
            .max(TRAFFIC_LIGHT_INSET);
        Self {
            origin: TRAFFIC_LIGHT_INSET + (open - TRAFFIC_LIGHT_INSET) * reveal,
            scale,
        }
    }

    // Snap each absolute edge once, as in the native painter. Rounding each
    // flex gap independently would accumulate error across the group.
    fn snap(&self, edge: Pixels) -> Pixels {
        px((f32::from(edge) * self.scale).round() / self.scale)
    }

    pub(super) fn left(&self) -> Pixels {
        self.snap(self.origin)
    }

    pub(super) fn right(&self) -> Pixels {
        self.snap(self.origin + SIDEBAR_TOOLS_WIDTH)
    }

    pub(super) fn top(&self) -> Pixels {
        self.snap(SIDEBAR_CHROME_CENTER - SIDEBAR_TOOL_SIZE / 2.)
    }

    pub(super) fn button_bounds(&self, index: usize) -> ToolbarButtonBounds {
        let left = self.origin + (SIDEBAR_TOOL_SIZE + SIDEBAR_TOOL_GAP) * index as f32;
        let top = SIDEBAR_CHROME_CENTER - SIDEBAR_TOOL_SIZE / 2.;
        let snapped_left = self.snap(left);
        let snapped_top = self.top();
        ToolbarButtonBounds {
            layout: Bounds::new(
                point(snapped_left - self.left(), px(0.)),
                size(
                    self.snap(left + SIDEBAR_TOOL_SIZE) - snapped_left,
                    self.snap(top + SIDEBAR_TOOL_SIZE) - snapped_top,
                ),
            ),
            offset: point(left - snapped_left, top - snapped_top),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct ToolbarButtonBounds {
    pub(super) layout: Bounds<Pixels>,
    offset: Point<Pixels>,
}

impl ToolbarButtonBounds {
    pub(super) fn resolve(self, layout: Bounds<Pixels>) -> Bounds<Pixels> {
        Bounds::new(
            layout.origin + self.offset,
            size(SIDEBAR_TOOL_SIZE, SIDEBAR_TOOL_SIZE),
        )
    }

    pub(super) fn scaled(bounds: Bounds<Pixels>, scale: f32) -> Bounds<Pixels> {
        bounds.inset(bounds.size.width * (1. - scale) / 2.)
    }

    pub(super) fn wrap(self, control: Stateful<Div>) -> impl IntoElement {
        ToolbarButtonElement {
            control,
            bounds: self,
            disabled: false,
            hit_scale: 1.,
            click_target: None,
            track_hitbox: Some(|_: Bounds<Pixels>, _: &Hitbox, _: &mut Window, _: &mut App| {}),
        }
    }

    pub(super) fn wrap_button(
        self,
        control: Stateful<Div>,
        enabled: bool,
        hit_scale: f32,
        track_hitbox: impl FnOnce(Bounds<Pixels>, &Hitbox, &mut Window, &mut App) + 'static,
    ) -> impl IntoElement {
        let click_target = enabled.then(|| Rc::new(Cell::new(Point::<Pixels>::default())));
        let control = control.when_some(click_target.clone(), |control, target| {
            control.on_a11y_action(AccessibleAction::Click, move |_, window, cx| {
                let position = target.get();
                window.dispatch_event(
                    PlatformInput::MouseDown(MouseDownEvent {
                        button: MouseButton::Left,
                        position,
                        modifiers: Modifiers::default(),
                        click_count: 1,
                        first_mouse: false,
                    }),
                    cx,
                );
                window.dispatch_event(
                    PlatformInput::MouseUp(MouseUpEvent {
                        button: MouseButton::Left,
                        position,
                        modifiers: Modifiers::default(),
                        click_count: 1,
                    }),
                    cx,
                );
            })
        });
        ToolbarButtonElement {
            control: control.occlude(),
            bounds: self,
            disabled: !enabled,
            hit_scale,
            click_target,
            track_hitbox: Some(track_hitbox),
        }
    }
}

// GPUI snaps layout and element offsets before Element::prepaint. Pass the
// logical rectangle directly to Div, keeping its children on their snapped
// layout. AccessKit and pointer hits follow the same pressed face.
struct ToolbarButtonElement<F> {
    control: Stateful<Div>,
    bounds: ToolbarButtonBounds,
    disabled: bool,
    hit_scale: f32,
    click_target: Option<Rc<Cell<Point<Pixels>>>>,
    track_hitbox: Option<F>,
}

struct ToolbarButtonFrame {
    hitbox: Option<Hitbox>,
    bounds: Bounds<Pixels>,
    scale: f32,
}

impl<F> Element for ToolbarButtonElement<F>
where
    F: FnOnce(Bounds<Pixels>, &Hitbox, &mut Window, &mut App) + 'static,
{
    type RequestLayoutState = <Stateful<Div> as Element>::RequestLayoutState;
    type PrepaintState = ToolbarButtonFrame;

    fn id(&self) -> Option<ElementId> {
        Element::id(&self.control)
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        self.control.source_location()
    }

    fn a11y_role(&self) -> Option<Role> {
        self.control.a11y_role()
    }

    fn write_a11y_info(&self, node: &mut gpui::accesskit::Node) {
        self.control.write_a11y_info(node);
        if self.disabled {
            node.set_disabled();
        }
    }

    fn a11y_synthetic_children(
        &mut self,
        frame: &mut ToolbarButtonFrame,
        builder: &mut A11ySubtreeBuilder,
    ) {
        let bounds = ToolbarButtonBounds::scaled(frame.bounds, self.hit_scale);
        let [x0, y0, x1, y1] = [bounds.left(), bounds.top(), bounds.right(), bounds.bottom()]
            .map(|edge| f64::from(f32::from(edge)) * f64::from(frame.scale));
        builder
            .parent_node()
            .set_bounds(gpui::accesskit::Rect { x0, y0, x1, y1 });
    }

    fn request_layout(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        self.control.request_layout(id, inspector, window, cx)
    }

    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        layout: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> ToolbarButtonFrame {
        let bounds = self.bounds.resolve(layout);
        let control_bounds = ToolbarButtonBounds::scaled(bounds, self.hit_scale);
        let hitbox = self
            .control
            .prepaint(id, inspector, control_bounds, state, window, cx);
        if let Some(target) = &self.click_target {
            target.set(bounds.center());
        }
        ToolbarButtonFrame {
            hitbox,
            bounds,
            scale: window.scale_factor(),
        }
    }

    fn paint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        layout: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        frame: &mut ToolbarButtonFrame,
        window: &mut Window,
        cx: &mut App,
    ) {
        if let (Some(track_hitbox), Some(hitbox)) = (self.track_hitbox.take(), &frame.hitbox) {
            track_hitbox(frame.bounds, hitbox, window, cx);
        }
        self.control
            .paint(id, inspector, layout, state, &mut frame.hitbox, window, cx);
    }
}

fn titlebar_button(id: &'static str, label: &'static str, chosen: bool, cx: &App) -> Stateful<Div> {
    let p = Palette::get(cx);
    button(p, id, chosen)
        .min_w(px(32.))
        .px(px(4.))
        .border_1()
        .border_color(transparent_black())
        .role(Role::Button)
        .aria_label(label)
        .tab_index(0)
        .focus_ring(cx)
        .desktop_tip(Tooltip::text(label))
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
}

pub(super) fn reveal_on_hover(control: Stateful<Div>, group: &'static str) -> Stateful<Div> {
    // Invisible controls keep their layout but skip GPUI mouse listeners and tab stops.
    control
        .invisible()
        .group_hover(group, |s| s.visible())
        .focus(|s| s.visible())
}

impl Desktop {
    fn workspace_menu(&self, research: bool, layout: Layout, cx: &Context<Self>) -> Popover {
        let session = &self.sessions[self.current];
        let trading = !research && !session.is_personal() && session.remote.is_some();
        let chatting = layout != Layout::Single(Pane::Chart);
        let follow = if self.workspace_following() {
            "✓ 跟随 Agent"
        } else {
            "跟随 Agent"
        };
        let desktop = cx.weak_entity();
        let trigger = titlebar_button("workspace-more", "更多操作", false, cx).child(icon(
            Palette::get(cx),
            include_bytes!("../../assets/more.svg"),
        ));
        Popover::with_opener(
            "workspace-actions",
            move |toggle| trigger.on_click(move |_, window, cx| toggle(window, cx)),
            move |close, _, cx| {
                let p = Palette::get(cx);
                type Action = fn(&mut Desktop, &mut Window, &mut Context<Desktop>);
                let item =
                    |id: &'static str, label: &'static str, keys: &'static str, action: Action| {
                        let close = close.clone();
                        let desktop = desktop.clone();
                        button(p, id, false)
                            .aria_label(label)
                            .w_full()
                            .justify_between()
                            .text_size(px(13.))
                            .font_weight(FontWeight::NORMAL)
                            .text_color(rgb(p.text))
                            .child(label)
                            .when(!keys.is_empty(), |row| {
                                row.child(
                                    div()
                                        .text_size(px(12.))
                                        .text_color(rgb(p.muted))
                                        .child(keys),
                                )
                            })
                            .on_click(move |_, window, cx| {
                                close(window, cx);
                                let _ = desktop.update(cx, |app, cx| action(app, window, cx));
                            })
                    };
                div()
                    .w(px(184.))
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .when(chatting, |menu| {
                        menu.child(item("find-open", "查找本会话", "⌘F", Desktop::open_find))
                            .child(item(
                                "question-history",
                                "历史问题",
                                "",
                                Desktop::toggle_question_history,
                            ))
                    })
                    .when(trading, |menu| {
                        menu.child(item("session-plans", "交易计划", "", |app, w, cx| {
                            app.open_dock(dock::Tab::Plans, w, cx)
                        }))
                        .child(item(
                            "decision-review",
                            "决策复盘",
                            "",
                            |app, w, cx| app.open_dock(dock::Tab::Review, w, cx),
                        ))
                    })
                    .child(item("workspace-follow", follow, "", |app, _, cx| {
                        app.toggle_workspace_follow(cx)
                    }))
                    .child(item("appearance", "外观", "⌘,", |app, _, cx| {
                        app.open_appearance(cx)
                    }))
            },
        )
    }

    fn sidebar_toolbar_layout(&self, window: &Window) -> SidebarToolbarLayout {
        SidebarToolbarLayout::new(
            self.workspace.sidebar_width(),
            self.workspace.sidebar_reveal(),
            window.scale_factor(),
        )
    }

    pub(super) fn sidebar_chrome(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let layout = self.sidebar_toolbar_layout(window);
        row()
            .absolute()
            .left_0()
            .top_0()
            .items_start()
            .h(SIDEBAR_CHROME_CENTER * 2.)
            .child(
                ely_core::shell::drag_region("sidebar-drag", window, cx)
                    .w(layout.left())
                    .h_full(),
            )
            .child(self.sidebar_toolbar(layout, window, cx))
    }

    pub(super) fn header(
        &self,
        width: Pixels,
        layout: Layout,
        research: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let available = self.workspace.content_width(width);
        let padding = (self.sidebar_toolbar_layout(window).right() + px(8.)
            - self.workspace.sidebar_extent())
        .max(WORKSPACE_HEADER_INSET);
        let panel = match layout {
            Layout::Split { chart_width } => Some(chart_width),
            Layout::Single(Pane::Chart) => Some(available),
            Layout::Single(Pane::Chat) if research => self.workspace.research_width(width),
            _ => None,
        };
        let only = layout == Layout::Single(Pane::Chart);
        let mut bar = row()
            .group("workspace-header")
            // Empty slots left by hidden buttons must not focus the workspace root.
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .flex_shrink_0()
            .h(px(45.5))
            .border_b_1()
            .border_color(rgb(p.border));
        if self.initial_discovery {
            return bar.child(
                ely_core::shell::drag_region("header-drag", window, cx)
                    .flex_1()
                    .h_full(),
            );
        }
        if only {
            let inset = if self.workspace.is_chart_focused() {
                TRAFFIC_LIGHT_INSET
            } else {
                padding
            };
            let focused = self.workspace.is_chart_focused();
            return bar
                .pl(inset)
                .when(!focused, |b| {
                    b.child(
                        titlebar_button("show-chat", "显示对话", false, cx)
                            .child(glyph(include_bytes!("../../assets/chat.svg"), 14., p.muted))
                            .on_click(
                                cx.listener(|app, _, window, cx| app.return_to_chat(window, cx)),
                            ),
                    )
                })
                .child(
                    ely_core::shell::drag_region("header-drag", window, cx)
                        .flex_1()
                        .h_full(),
                )
                .child(self.dock_header(
                    (available - inset - px(if focused { 28. } else { 56. })).max(px(0.)),
                    true,
                    research,
                    cx,
                ));
        }
        let title = self.navigation_title(self.current).to_owned();
        let session = &self.sessions[self.current];
        let (group, favorite, pinned) = self.get_title_marks();
        let room = available - padding - panel.unwrap_or(px(360.));
        let accessible = !self.is_navigation_revoked(self.current);
        let group = group.filter(|_| room >= px(370.));
        let show_marks = accessible && room >= px(245.);
        let turns = session.conversation.messages.len();
        let show_count = accessible && room >= px(350.) && turns > 0;
        bar = bar.pl(padding).gap(px(3.25)).child(
            ely_core::shell::drag_region("header-drag", window, cx)
                .flex_1()
                .h_full()
                .flex()
                .items_center()
                .min_w_0()
                .text_size(px(13.))
                .line_height(px(18.2))
                .font_weight(FontWeight::MEDIUM)
                .gap(px(6.5))
                .when_some(group, |row, name| {
                    row.child(
                        div()
                            .max_w(px(124.))
                            .truncate()
                            .text_color(rgb(p.muted))
                            .child(name.to_owned()),
                    )
                    .child(div().flex_shrink_0().text_color(rgb(p.muted)).child("/"))
                })
                .child(progress_replay!({
                    div()
                        .min_w_0()
                        .truncate()
                        .child(title.clone())
                        .on_children_prepainted(move |_, _, _| {
                            crate::window_replay::record_navigation_title_for_tests(&title)
                        })
                } else {
                    div().min_w_0().truncate().child(title)
                })),
        );
        if show_marks {
            let index = self.current;
            let mark =
                |id: &'static str, label: &'static str, key: &'static str, icon, selected| {
                    button(p, id, false)
                        .size(px(24.))
                        .px_0()
                        .focus_ring(cx)
                        .aria_label(label)
                        .aria_selected(selected)
                        .desktop_tip(Tooltip::with_meta(label, key).below())
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .child(Icon::new(icon).size(IconSize::Sm).color(rgb(if selected {
                            p.accent
                        } else {
                            p.muted
                        })))
                };
            bar = bar.child(
                mark(
                    "title-favorite",
                    if favorite { "取消收藏" } else { "收藏" },
                    "⌘D",
                    IconName::Star,
                    favorite,
                )
                .on_click(cx.listener(move |app, _, _, cx| {
                    if app.current == index && !app.is_navigation_revoked(index) {
                        app.toggle_favorite(index, cx);
                    }
                })),
            );
            if !session.is_personal() {
                bar = bar.child(
                    mark(
                        "title-pin",
                        if pinned { "取消置顶" } else { "置顶" },
                        "⇧⌘P",
                        IconName::Pin,
                        pinned,
                    )
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if app.current == index && !app.is_navigation_revoked(index) {
                            app.toggle_pin(index, cx);
                        }
                    })),
                );
            }
        }
        if show_count {
            let count = if session.conversation.next_before.is_some() {
                format!("已加载 {turns} 轮")
            } else {
                format!("{turns} 轮对话")
            };
            bar = bar.child(
                button(p, "title-history", false)
                    .h(px(24.))
                    .px(px(4.))
                    .text_size(px(12.))
                    .font_weight(FontWeight::NORMAL)
                    .aria_label(format!("历史问题，{count}"))
                    .desktop_tip(Tooltip::text("历史问题").below())
                    .child(count)
                    .on_click(
                        cx.listener(|app, _, window, cx| app.toggle_question_history(window, cx)),
                    ),
            );
        }
        if panel.is_some() && !research && !self.sessions[self.current].is_personal() {
            bar = bar.child(
                reveal_on_hover(
                    titlebar_button("hide-chat", "隐藏对话", false, cx),
                    "workspace-header",
                )
                .child(glyph(include_bytes!("../../assets/chat.svg"), 14., p.muted))
                .on_click(cx.listener(|app, _, window, cx| app.hide_chat(window, cx))),
            );
        }
        bar = bar.child(self.workspace_menu(research, layout, cx));
        if let Some(panel) = panel {
            bar.child(self.dock_header(
                if research {
                    panel
                } else {
                    panel + workspace::DIVIDER / 2.
                },
                true,
                research,
                cx,
            ))
        } else {
            bar.pr(px(10.)).child(self.dock_header(
                (available - padding - px(174.)).max(px(70.)),
                false,
                false,
                cx,
            ))
        }
    }
}

#[cfg(all(test, feature = "replay-gpu"))]
mod tests {
    #[gpui::test]
    fn hidden_header_button_skips_clicks_and_tab_navigation(cx: &mut gpui::TestAppContext) {
        use super::{reveal_on_hover, row};
        use gpui::*;
        struct Header {
            first: FocusHandle,
            secondary: FocusHandle,
            clicks: usize,
        }
        impl Render for Header {
            fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                row()
                    .group("workspace-header")
                    .size(px(80.))
                    .child(div().id("first").size(px(40.)).track_focus(&self.first))
                    .child(
                        reveal_on_hover(
                            div()
                                .id("hide-chat")
                                .size(px(40.))
                                .track_focus(&self.secondary),
                            "workspace-header",
                        )
                        .on_click(cx.listener(|header, _, _, _| header.clicks += 1)),
                    )
            }
        }
        let (header, cx) = cx.add_window_view(|_, cx| Header {
            first: cx.focus_handle().tab_stop(true),
            secondary: cx.focus_handle().tab_stop(true),
            clicks: 0,
        });
        let target = point(px(60.), px(40.));
        let outside = point(px(100.), px(100.));
        cx.simulate_mouse_move(outside, None, Modifiers::default());
        cx.run_until_parked();
        let tab_to_secondary = |cx: &mut gpui::VisualTestContext| {
            cx.update(|window, cx| {
                window.focus(&header.read(cx).first.clone(), cx);
                window.focus_next(cx);
                let focused = header.read(cx).secondary.is_focused(window);
                window.focus(&header.read(cx).first.clone(), cx);
                focused
            })
        };
        let hidden_tab = tab_to_secondary(cx);
        cx.simulate_click(target, Modifiers::default());
        let clicks = cx.read(|cx| header.read(cx).clicks);
        assert_eq!((hidden_tab, clicks), (false, 0));
        cx.simulate_mouse_move(outside, None, Modifiers::default());
        cx.simulate_mouse_move(target, None, Modifiers::default());
        cx.run_until_parked();
        assert!(tab_to_secondary(cx));
        cx.simulate_click(target, Modifiers::default());
        assert_eq!(cx.read(|cx| header.read(cx).clicks), 1);
    }
}
