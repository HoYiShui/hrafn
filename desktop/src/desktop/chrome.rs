use super::{layout::*, workspace::SIDEBAR, *};
use ely_core::primitives::Tooltip;
use gpui::prelude::FluentBuilder;

impl Desktop {
    pub(super) fn sidebar(&self, cx: &Context<Self>) -> impl IntoElement {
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
                list = list.child(
                    div()
                        .m(px(10.))
                        .text_color(rgb(MUTED))
                        .child("正在读取会话"),
                );
            } else if let Some(error) = &self.discovery_error {
                list = list
                    .child(
                        div()
                            .mx(px(10.))
                            .text_color(rgb(NEGATIVE))
                            .child(error.clone()),
                    )
                    .child(
                        button("retry-discovery", false)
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
                    list.child(button("refresh-discovery", false).child(label).on_click(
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
                        .text_color(rgb(MUTED))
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
                    .rounded(px(10.))
                    .border_1()
                    .border_color(transparent_black())
                    .text_color(rgb(0x474d5d))
                    .when(selected, |r| {
                        r.bg(rgb(WHITE))
                            .border_color(rgb(0xe3e6ee))
                            .text_color(rgb(INK))
                            .font_weight(FontWeight::SEMIBOLD)
                            .shadow_xs()
                    })
                    .when(!selected, |r| {
                        r.hover(|s| s.bg(rgb(0xeceef4)).text_color(rgb(INK)))
                    })
                    .child(glyph(
                        include_bytes!("../../assets/chat.svg"),
                        17.,
                        if selected { ACCENT } else { MUTED },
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
                    .bg(rgb(0xf5f6fa))
                    .border_1()
                    .border_color(rgb(0xedeff4))
                    .child(
                        row()
                            .h(px(48.))
                            .flex_shrink_0()
                            .pl(px(92.))
                            .gap(px(5.))
                            .window_control_area(WindowControlArea::Drag)
                            .child(raven(23.))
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
                                .border_color(rgb(LINE))
                                .child(glyph(
                                    include_bytes!("../../assets/offline.svg"),
                                    17.,
                                    MUTED,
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
                                                .text_color(rgb(MUTED))
                                                .child("退出后清空示例对话"),
                                        ),
                                ),
                        )
                    }),
            )
    }

    pub(super) fn header(&self, width: Pixels, layout: Layout, cx: &Context<Self>) -> Div {
        let mut controls = row().gap(px(4.));
        if self.workspace.is_wide(width) {
            let open = matches!(layout, Layout::Split { .. });
            let label = if open { "收起图表" } else { "展开图表" };
            controls = controls.child(
                button("toggle-chart", open)
                    .role(Role::Button)
                    .aria_label(label)
                    .child(glyph(
                        include_bytes!("../../assets/panels.svg"),
                        16.,
                        if open { ACCENT } else { MUTED },
                    ))
                    .child(label)
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(cx.listener(|app, _, _, cx| app.toggle_chart(cx))),
            );
        } else {
            let mut tabs = row().p(px(3.)).rounded(px(10.)).bg(rgb(LIGHT));
            for (label, pane) in [("对话", Pane::Chat), ("图表", Pane::Chart)] {
                let active = layout == Layout::Single(pane);
                tabs = tabs.child(
                    button(label, false)
                        .px(px(16.))
                        .h(px(28.))
                        .rounded(px(7.))
                        .when(active, |b| {
                            b.bg(rgb(WHITE)).text_color(rgb(INK)).shadow_xs()
                        })
                        .child(label)
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(move |app, _, _, cx| app.select_pane(pane, cx))),
                );
            }
            controls = controls.child(tabs);
        }
        let visible = self.workspace.sidebar_visible();
        let hint = if visible {
            "收起会话列表"
        } else {
            "展开会话列表"
        };
        row()
            .flex_shrink_0()
            .h(px(64.))
            .gap(px(8.))
            .when(!visible, |bar| bar.pl(px(72.)))
            .child(
                button("toggle-sidebar", false)
                    .w(px(32.))
                    .px(px(0.))
                    .role(Role::Button)
                    .aria_label(hint)
                    .aria_expanded(visible)
                    .tooltip(Tooltip::text(hint))
                    .child(glyph(
                        include_bytes!("../../assets/sidebar.svg"),
                        17.,
                        MUTED,
                    ))
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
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
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .window_control_area(WindowControlArea::Drag)
                    .text_size(px(17.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .truncate()
                    .child(self.sessions[self.current].name.clone()),
            )
            .child(controls.child(self.watch_button(cx)))
    }
}
