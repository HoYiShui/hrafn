use super::{layout::*, *};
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
    pub(super) fn header(
        &self,
        width: Pixels,
        layout: Layout,
        research: bool,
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
                            app.close_session_search(window, cx);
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
            .when(!visible && !focused, |bar| {
                bar.child(self.compact_session_button(cx))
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
                    .when(visible || focused, |drag| {
                        drag.child(
                            div()
                                .min_w_0()
                                .truncate()
                                .child(self.navigation_title(self.current).to_owned()),
                        )
                    }),
            )
            .when(research, |bar| {
                bar.child(
                    titlebar_button("study-analysis-close", "关闭研究", false, cx)
                        .child("关闭研究")
                        .on_click(
                            cx.listener(|app, _, window, cx| app.close_study_analysis(window, cx)),
                        ),
                )
            })
            .when(
                !research && !self.sessions[self.current].is_personal(),
                |bar| {
                    bar.when(self.sessions[self.current].remote.is_some(), |bar| {
                        bar.child(
                            titlebar_button("session-plans", "交易系统与计划", false, cx)
                                .child("交易计划")
                                .on_click(
                                    cx.listener(|app, _, window, cx| app.open_plans(window, cx)),
                                ),
                        )
                        .child(
                            titlebar_button("decision-review", "决策时间线", false, cx)
                                .child("决策复盘")
                                .on_click(cx.listener(|app, _, window, cx| {
                                    app.open_decision_review(window, cx)
                                })),
                        )
                    })
                    .child(self.layout_controls(width, layout, cx))
                },
            )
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
