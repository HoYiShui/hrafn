use super::{layout::*, workspace::SIDEBAR, *};
use ely_core::primitives::{FocusRing, Tooltip};
use gpui::prelude::FluentBuilder;

fn titlebar_button(id: &'static str, label: &'static str, chosen: bool, cx: &App) -> Stateful<Div> {
    let p = Palette::get(cx);
    button(p, id, chosen)
        .min_w(px(32.))
        .px(px(7.))
        .border_1()
        .border_color(transparent_black())
        .role(Role::Button)
        .aria_label(label)
        .tab_index(0)
        .focus_ring(cx)
        .tooltip(Tooltip::text(label))
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
}

impl Desktop {
    pub(super) fn sidebar(&self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::get(cx);
        let mut list = div()
            .id("sessions")
            .min_h_0()
            .overflow_y_scroll()
            .flex_1()
            .px(px(8.));
        let sessions = self.sessions.iter().enumerate();
        let online = sessions.clone().filter(|(_, s)| s.remote.is_some());
        let offline = sessions.filter(|(_, s)| s.remote.is_none());
        let count = online.clone().count();
        if self.discovery.is_some() {
            if self.discovery_loading {
                list = list.child(loading_label("discovery-loading", "正在读取会话", p).m(px(10.)));
            } else if let Some(error) = &self.discovery_error {
                list = list
                    .child(
                        div()
                            .id("discovery-error")
                            .role(Role::Alert)
                            .mx(px(10.))
                            .text_color(rgb(p.negative))
                            .child(error.clone()),
                    )
                    .child(
                        button(p, "retry-discovery", false)
                            .child("重新读取会话")
                            .on_click(
                                cx.listener(|app, _, window, cx| app.discover_sessions(window, cx)),
                            ),
                    );
            } else {
                let label = if count == 0 {
                    "暂无在线会话 · 刷新"
                } else {
                    "刷新会话"
                };
                list =
                    list.child(button(p, "refresh-discovery", false).child(label).on_click(
                        cx.listener(|app, _, window, cx| app.discover_sessions(window, cx)),
                    ));
            }
        }
        let mut group = None;
        for (i, s) in online.chain(offline) {
            let is_online = s.remote.is_some();
            if group != Some(is_online) {
                group = Some(is_online);
                let (name, total) = if is_online {
                    ("会话", count)
                } else {
                    ("离线示例", self.sessions.len() - count)
                };
                list = list.child(
                    row()
                        .mx(px(10.))
                        .h(px(40.))
                        .justify_between()
                        .text_size(px(12.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(p.muted))
                        .child(name)
                        .child(total.to_string()),
                );
            }
            let selected = self.current == i;
            list = list.child(
                row()
                    .id(("session", i))
                    .h(px(40.))
                    .gap(px(9.))
                    .mb(px(4.))
                    .px(px(10.))
                    .cursor_pointer()
                    .role(Role::Button)
                    .aria_selected(selected)
                    .tab_index(0)
                    .focus_ring(cx)
                    .rounded(px(10.))
                    .border_1()
                    .border_color(transparent_black())
                    .text_color(rgb(p.muted))
                    .when(selected, |r| {
                        r.bg(rgb(p.surface))
                            .border_color(rgb(p.border))
                            .text_color(rgb(p.text))
                            .font_weight(FontWeight::SEMIBOLD)
                            .shadow_xs()
                    })
                    .hover(|s| s.bg(rgb(p.hover)).text_color(rgb(p.text)))
                    .active(|s| s.bg(rgb(p.pressed)))
                    .child(glyph(
                        include_bytes!("../../assets/chat.svg"),
                        17.,
                        if selected { p.accent } else { p.muted },
                    ))
                    .child(div().flex_1().truncate().child(s.name.clone()))
                    .tooltip(Tooltip::text(s.name.clone()))
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(
                        cx.listener(move |app, _, window, cx| app.select_session(i, window, cx)),
                    ),
            );
        }
        div()
            .w(SIDEBAR)
            .flex_shrink_0()
            .h_full()
            .py(px(8.))
            .pl(px(8.))
            .child(
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .rounded(px(16.))
                    .bg(rgb(p.sidebar))
                    .border_1()
                    .border_color(rgb(p.border))
                    .child(
                        ely_core::shell::drag_region("sidebar-drag", window, cx)
                            .flex()
                            .items_center()
                            .h(px(48.))
                            .flex_shrink_0()
                            .pl(px(92.))
                            .gap(px(5.))
                            .child(raven(p, 23.))
                            .child(
                                div()
                                    .text_size(px(16.))
                                    .font_weight(FontWeight::BOLD)
                                    .child("Hrafn"),
                            ),
                    )
                    .child(list)
                    .when(self.sessions[self.current].remote.is_none(), |bar| {
                        bar.child(
                            row()
                                .mx(px(15.))
                                .gap(px(10.))
                                .py(px(16.))
                                .border_t_1()
                                .border_color(rgb(p.border))
                                .child(glyph(
                                    include_bytes!("../../assets/offline.svg"),
                                    17.,
                                    p.muted,
                                ))
                                .child(
                                    div()
                                        .text_size(px(12.))
                                        .line_height(px(19.))
                                        .child(
                                            div().font_weight(FontWeight::MEDIUM).child("本地练习"),
                                        )
                                        .child(
                                            div()
                                                .text_color(rgb(p.muted))
                                                .child("退出后清空示例对话"),
                                        ),
                                ),
                        )
                    }),
            )
    }

    pub(super) fn header(
        &self,
        width: Pixels,
        layout: Layout,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let focused = self.workspace.is_chart_focused();
        let visible = self.workspace.sidebar_visible();
        let sidebar_label = if visible {
            "收起会话列表"
        } else {
            "展开会话列表"
        };
        row()
            .flex_shrink_0()
            .h(px(60.))
            .gap(px(8.))
            .when(!visible, |bar| bar.pl(px(72.)))
            .when(!focused, |bar| {
                bar.child(
                    titlebar_button("toggle-sidebar", sidebar_label, false, cx)
                        .aria_expanded(visible)
                        .child(glyph(
                            include_bytes!("../../assets/sidebar.svg"),
                            17.,
                            p.muted,
                        ))
                        .on_click(cx.listener(|app, _, window, cx| {
                            app.workspace.toggle_sidebar();
                            if app.workspace.layout(window.viewport_size().width)
                                == Layout::Single(Pane::Chat)
                            {
                                app.cancel_chart_interaction(cx);
                            } else if let Some(chart) = app.sessions[app.current].visible_chart() {
                                chart.update(cx, |chart, cx| {
                                    chart.clear_pointer();
                                    cx.notify();
                                });
                            }
                            cx.notify();
                        })),
                )
            })
            .child(
                titlebar_button("appearance", "外观 · ⌘,", self.appearance_open, cx)
                    .aria_keyshortcuts("Meta+Comma")
                    .aria_expanded(self.appearance_open)
                    .child(glyph(
                        include_bytes!("../../assets/appearance.svg"),
                        16.,
                        p.muted,
                    ))
                    .on_click(cx.listener(|app, _, _, cx| app.open_appearance(cx))),
            )
            .child(
                ely_core::shell::drag_region("header-drag", window, cx)
                    .flex_1()
                    .h_full()
                    .flex()
                    .items_center()
                    .min_w_0()
                    .text_size(px(16.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .child(self.sessions[self.current].name.clone()),
                    ),
            )
            .child(self.layout_controls(width, layout, cx))
    }

    fn layout_controls(&self, width: Pixels, layout: Layout, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let mut controls = row().gap(px(4.));
        if self.workspace.is_chart_focused() {
            return controls.child(
                titlebar_button("restore-layout", "恢复布局", true, cx)
                    .child(glyph(
                        include_bytes!("../../assets/restore-layout.svg"),
                        16.,
                        p.accent,
                    ))
                    .child("恢复布局")
                    .on_click(cx.listener(|app, _, window, cx| app.restore_layout(window, cx))),
            );
        }

        if self.workspace.is_composer_visible() {
            controls = controls.child(self.pane_controls(width, layout, cx)).child(
                titlebar_button("hide-chat", "隐藏对话", false, cx)
                    .aria_expanded(true)
                    .child(glyph(include_bytes!("../../assets/chat.svg"), 16., p.muted))
                    .on_click(cx.listener(|app, _, window, cx| app.hide_chat(window, cx))),
            );
        } else {
            controls = controls.child(
                titlebar_button("show-chat", "返回对话", true, cx)
                    .aria_expanded(false)
                    .child(glyph(
                        include_bytes!("../../assets/chat.svg"),
                        16.,
                        p.accent,
                    ))
                    .child("返回对话")
                    .on_click(cx.listener(|app, _, window, cx| app.return_to_chat(window, cx))),
            );
        }
        controls
            .child(
                titlebar_button("focus-chart", "专注图表", false, cx)
                    .child(glyph(
                        include_bytes!("../../assets/expand-chart.svg"),
                        16.,
                        p.muted,
                    ))
                    .child("专注图表")
                    .on_click(cx.listener(|app, _, window, cx| app.focus_chart(window, cx))),
            )
            .child(self.watch_button(cx))
    }

    fn pane_controls(&self, width: Pixels, layout: Layout, cx: &Context<Self>) -> AnyElement {
        let p = Palette::get(cx);
        if self.workspace.is_wide(width) {
            let open = matches!(layout, Layout::Split { .. });
            let label = if open { "收起图表" } else { "展开图表" };
            return titlebar_button("toggle-chart", label, open, cx)
                .aria_expanded(open)
                .child(glyph(
                    include_bytes!("../../assets/panels.svg"),
                    16.,
                    if open { p.accent } else { p.muted },
                ))
                .on_click(cx.listener(|app, _, _, cx| app.toggle_chart(cx)))
                .into_any_element();
        }

        let mut tabs = row().p(px(3.)).rounded(px(10.)).bg(rgb(p.subtle));
        for (label, pane) in [("对话", Pane::Chat), ("图表", Pane::Chart)] {
            let active = layout == Layout::Single(pane);
            tabs = tabs.child(
                titlebar_button(label, label, false, cx)
                    .px(px(11.))
                    .h(px(28.))
                    .rounded(px(7.))
                    .when(active, |b| {
                        b.bg(rgb(p.surface)).text_color(rgb(p.text)).shadow_xs()
                    })
                    .child(label)
                    .on_click(cx.listener(move |app, _, _, cx| app.select_pane(pane, cx))),
            );
        }
        tabs.into_any_element()
    }
}
