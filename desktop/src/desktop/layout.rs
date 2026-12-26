use super::{workspace::DIVIDER, *};
#[path = "studio.rs"]
mod studio;
use ely_chat::SendButton;
use ely_core::{
    buttons::{Button, ButtonVariant},
    forms::{Enter, Submit, Switch},
    overlays::Popover,
    primitives::{FocusRing, FocusScope, Tooltip},
};
use gpui::prelude::FluentBuilder;

pub(super) const INK: u32 = 0x202432;
pub(super) const MUTED: u32 = 0x656e80;
pub(super) const ACCENT: u32 = 0x4659c7;
pub(super) const LIGHT: u32 = 0xf3f5f9;
pub(super) const WHITE: u32 = 0xffffff;
pub(super) const LINE: u32 = 0xe4e7ef;
pub(super) const POSITIVE: u32 = 0x087964;
pub(super) const NEGATIVE: u32 = 0xbd414b;
const ACTIVE: u32 = 0xeff1ff;

pub(super) fn row() -> Div {
    div().flex().items_center()
}

pub(super) fn glyph(data: &'static [u8], size: f32, color: u32) -> Svg {
    svg()
        .data(data)
        .flex_shrink_0()
        .size(px(size))
        .text_color(rgb(color))
}

pub(super) fn raven(size: f32) -> Svg {
    glyph(include_bytes!("../../assets/raven.svg"), size, INK)
}

fn icon(data: &'static [u8]) -> Div {
    row()
        .justify_center()
        .size(px(20.))
        .child(glyph(data, 16., MUTED))
}

fn base_button(id: impl Into<ElementId>) -> Stateful<Div> {
    let id = id.into();
    window_button_probe!(row(), id)
        .id(id)
        .cursor_pointer()
        .justify_center()
        .flex_shrink_0()
        .h(px(32.))
        .px(px(9.))
        .gap(px(5.))
        .rounded(px(8.))
        .text_size(px(13.))
        .line_height(px(18.))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
}

pub(super) fn button(id: impl Into<ElementId>, chosen: bool) -> Stateful<Div> {
    base_button(id)
        .text_color(rgb(if chosen { ACCENT } else { MUTED }))
        .when(chosen, |b| b.bg(rgb(ACTIVE)))
        .hover(move |s| {
            s.bg(rgb(if chosen { 0xe4e8ff } else { 0xebeef4 }))
                .text_color(rgb(if chosen { ACCENT } else { INK }))
        })
        .active(|s| s.bg(rgb(0xdfe4ef)))
}

fn levels(mark: Annotation) -> Div {
    row().gap_x(px(10.)).flex_wrap().min_w_0().children(
        match mark {
            Annotation::Position(p) => vec![
                (p.direction.label(), p.entry, INK),
                ("TP", p.take_profit, POSITIVE),
                ("SL", p.stop_loss, NEGATIVE),
            ],
            Annotation::Horizontal { price, .. } => vec![("水平线", price, ACCENT)],
            Annotation::Trend {
                start_price,
                end_price,
                ..
            } => vec![("趋势线", start_price, ACCENT), ("→", end_price, MUTED)],
            Annotation::Rectangle {
                start_price,
                end_price,
                ..
            } => vec![
                ("区间", start_price.min(end_price), ACCENT),
                ("–", start_price.max(end_price), MUTED),
            ],
        }
        .into_iter()
        .map(|(label, price, tone)| {
            row()
                .gap(px(4.))
                .whitespace_nowrap()
                .line_height(px(18.))
                .child(
                    div()
                        .text_size(px(11.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(tone))
                        .child(label),
                )
                .child(
                    div()
                        .text_size(px(13.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(INK))
                        .child(price.to_string()),
                )
        }),
    )
}

fn cutoff_label(as_of_ms: i64) -> String {
    jiff::Timestamp::from_millisecond(as_of_ms).map_or_else(
        |_| format!("行情截止 {as_of_ms} ms"),
        |cutoff| format!("行情截止 {} UTC", cutoff.strftime("%Y-%m-%d %H:%M:%S")),
    )
}

fn restore_button(cx: &Context<Desktop>) -> Stateful<Div> {
    button("restore", true)
        .child("返回当前图表")
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(cx.listener(|app, _, _, cx| app.restore_chart(cx)))
}

fn chart_settings(chart: &Entity<Chart>, cx: &App) -> Popover {
    let trigger = button("chart-settings-trigger", false)
        .w(px(32.))
        .px_0()
        .border_1()
        .border_color(transparent_black())
        .role(Role::Button)
        .aria_label("图表设置")
        .tab_index(0)
        .focus_ring(cx)
        .tooltip(Tooltip::text("图表设置"))
        .child(icon(include_bytes!("../../assets/gear.svg")));
    let chart = chart.clone();
    let trigger_chart = chart.clone();
    Popover::with_opener(
        ("chart-settings", chart.entity_id()),
        |toggle| {
            trigger.on_click(move |_, window, cx| {
                trigger_chart.update(cx, |chart, cx| {
                    chart.cancel();
                    cx.notify();
                });
                toggle(window, cx);
            })
        },
        move |_, _, cx| {
            let settings = chart.read(cx).settings;
            let switch = |id: &'static str, label: &'static str, on, set: fn(&mut _, bool)| {
                let chart = chart.clone();
                Switch::new(id, on)
                    .label(label)
                    .on_change(move |on, _, cx| {
                        chart.update(cx, |c, cx| {
                            let mut settings = c.settings;
                            set(&mut settings, on);
                            c.apply_settings(settings);
                            cx.notify();
                        });
                    })
            };
            div()
                .w(px(192.))
                .flex()
                .flex_col()
                .gap(px(12.))
                .child(switch(
                    "monochrome",
                    "灰阶蜡烛",
                    settings.monochrome,
                    |s, on| s.monochrome = on,
                ))
                .child(switch("grid", "网格线", settings.grid, |s, on| {
                    s.grid = on
                }))
                .child(switch(
                    "last-price",
                    "最新价线",
                    settings.last_price,
                    |s, on| {
                        s.last_price = on;
                    },
                ))
                .child(switch("ohlc", "开高低收", settings.ohlc, |s, on| {
                    s.ohlc = on
                }))
                .child(switch(
                    "magnet",
                    "磁吸对齐",
                    settings.magnet,
                    |s, on| {
                        s.magnet = on;
                    },
                ))
                .child(switch(
                    "hollow-up",
                    "空心阳线",
                    settings.hollow_up,
                    |s, on| {
                        s.hollow_up = on;
                    },
                ))
                .child(switch(
                    "auto-scale",
                    "价格轴自动缩放",
                    settings.auto_scale,
                    |s, on| {
                        s.auto_scale = on;
                    },
                ))
                .child(
                    Button::new("reset-chart-settings", "恢复默认")
                        .variant(ButtonVariant::Ghost)
                        .on_click(move |_, _, cx| {
                            chart.update(cx, |c, cx| {
                                c.reset_display_settings();
                                cx.notify();
                            });
                        }),
                )
        },
    )
}

impl Desktop {
    fn chart(&self, width: Pixels, cx: &Context<Self>) -> AnyElement {
        let studio = self.chart_studio(width, cx);
        let Some(agent_layer) = self.agent_layer_panel(cx) else {
            return studio;
        };
        div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .child(studio)
            .child(agent_layer)
            .into_any_element()
    }
    fn chat(&self, cx: &Context<Self>) -> AnyElement {
        let s = &self.sessions[self.current];
        let mut chat = div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .child(self.conversation_controls(cx));
        let history_error =
            s.history_error.as_ref().map(|error| {
                row()
                    .absolute()
                    .top(px(8.))
                    .right(px(8.))
                    .max_w_full()
                    .rounded(px(8.))
                    .bg(rgb(LIGHT))
                    .px(px(8.))
                    .gap(px(8.))
                    .text_color(rgb(MUTED))
                    .child(div().min_w_0().child(format!("对话暂不可用 · {error}")))
                    .child(button("retry-history", false).child("重试").on_click(
                        cx.listener(|app, _, _, cx| app.load_history(app.current, None, cx)),
                    ))
            });
        if let Some(before) = s.conversation.next_before {
            chat = chat.child(
                row().justify_center().flex_shrink_0().child(
                    button("older-messages", false)
                        .child(if s.history_loading {
                            "正在读取"
                        } else {
                            "加载更早消息"
                        })
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(move |app, _, _, cx| {
                            app.load_history(app.current, Some(before), cx)
                        })),
                ),
            );
        }
        if s.conversation.messages.is_empty() {
            if let Some(card) = self.watch_standalone(cx) {
                return chat.child(card).children(history_error).into_any_element();
            }
            let (title, hint) = if s.history_loading {
                ("正在读取会话", "")
            } else if !s.ready || s.history_error.is_some() {
                ("暂无可读消息", "")
            } else if s.draft_discussion(cx).is_some() {
                ("标注已附上", "写下想核对的价位，或直接发送标注。")
            } else if s.remote.is_none() {
                ("从图表开始复盘", "选中多头或空头，在图上拖出你的计划。")
            } else {
                ("开始讨论", "直接提问，或附上图表里的标注。")
            };
            return chat
                .child(
                    row()
                        .flex_col()
                        .flex_1()
                        .min_h_0()
                        .overflow_hidden()
                        .justify_center()
                        .text_center()
                        .gap(px(8.))
                        .child(
                            svg()
                                .data(include_bytes!("../../assets/perch.svg").as_slice())
                                .w(px(148.))
                                .h(px(84.))
                                .text_color(rgb(ACCENT)),
                        )
                        .child(
                            div()
                                .text_size(px(18.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(title),
                        )
                        .child(
                            div()
                                .text_color(rgb(MUTED))
                                .text_size(px(13.))
                                .line_height(px(21.))
                                .child(hint),
                        ),
                )
                .children(history_error)
                .into_any_element();
        }
        chat.child(div().flex_1().min_h_0().min_w_0().child(s.timeline.clone()))
            .children(history_error)
            .into_any_element()
    }
    pub(super) fn message(&self, index: usize, n: usize, desktop: &Entity<Self>) -> Div {
        let m = &self.sessions[index].conversation.messages[n];
        let author = div()
            .text_size(px(12.))
            .line_height(px(16.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgb(MUTED));
        let author = match &m.identity {
            Some(id) => author
                .id(id.event_ref)
                .child(if m.discussion_only { "你 · 仅讨论重答" } else { "你" })
                .tooltip(Tooltip::text(format!("请求 {}", id.request_id)))
                .into_any_element(),
            None => author.child("你 · 仅本地").into_any_element(),
        };
        let mut message = div()
            .min_w_0()
            .max_w_full()
            .flex()
            .flex_col()
            .items_start()
            .rounded(px(14.))
            .rounded_tr(px(5.))
            .bg(rgb(LIGHT))
            .px(px(14.))
            .py(px(11.))
            .gap(px(4.))
            .group(conversation_actions::QUESTION_HOVER)
            .when(self.is_question_target(index, m.id()), |bubble| {
                bubble.border_1().border_color(rgb(0xb0bced))
            })
            .child(
                row()
                    .min_w_0()
                    .w_full()
                    .justify_between()
                    .gap(px(6.))
                    .h(px(25.))
                    .child(author)
                    .child(self.message_actions(index, m, find::Part::Question, desktop)),
            );
        if let Some(document) = m.question_document() {
            message = message.child(markdown_view::MarkdownText {
                id: format!("question-{}", m.id()).into(),
                document,
                scroll: self.sessions[index].conversation.scroll.clone(),
                find: self.sessions[index]
                    .find
                    .marks(m.id(), find::Part::Question, n),
                reply: false,
            });
        } else if m.text.is_none() && m.discussion.is_none() {
            message = message.child(div().text_color(rgb(MUTED)).child("原问题暂不可恢复"));
        }
        if let Some(discussion) = &m.discussion {
            let context = format!("{}  {}", discussion.instrument, discussion.interval);
            for (k, &mark) in discussion.annotations.iter().enumerate() {
                let desktop = desktop.clone();
                let discussion = discussion.clone();
                message = message.child(
                    base_button(("snapshot", n * 8 + k))
                        .justify_start()
                        .max_w_full()
                        .min_w_0()
                        .flex_wrap()
                        .bg(rgb(WHITE))
                        .h_auto()
                        .min_h(px(36.))
                        .py(px(7.))
                        .border_1()
                        .border_color(rgb(LINE))
                        .gap_x(px(12.))
                        .hover(|b| b.border_color(rgb(0xb9c2f5)).bg(rgb(WHITE)))
                        .tooltip(Tooltip::text("打开历史快照"))
                        .child(
                            row()
                                .gap(px(5.))
                                .text_color(rgb(ACCENT))
                                .child(glyph(
                                    include_bytes!("../../assets/candles.svg"),
                                    15.,
                                    ACCENT,
                                ))
                                .child(context.clone()),
                        )
                        .child(levels(mark))
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(move |_, window, cx| {
                            desktop.update(cx, |app, cx| {
                                app.open_snapshot(index, n, discussion.clone(), mark, window, cx)
                            });
                        }),
                );
            }
        }
        if m.attachment_unavailable {
            let notice = if m.discussion.is_some() {
                "部分标注无法在此图显示"
            } else {
                "原标注无法在此图显示"
            };
            message = message.child(div().text_color(rgb(MUTED)).child(notice));
        }
        div()
            .w_full()
            .flex()
            .flex_col()
            .items_end()
            .text_size(px(15.))
            .line_height(px(24.))
            .pt(px(8.))
            .pb(px(16.))
            .gap(px(14.))
            .children(self.watch_before_history(index, n, desktop))
            .child(message)
            .when_some(m.identity.as_ref(), |item, id| {
                let result = self
                    .render_result(index, n, m, desktop)
                    .children(self.chart_drawing_links(index, id.event_ref, desktop));
                item.child(result)
            })
            .children(self.watch_after_message(index, n, desktop))
    }
    fn composer(&self, window: &Window, cx: &Context<Self>) -> Div {
        let s = &self.sessions[self.current];
        let field = s.field.read(cx);
        let mut composer = div()
            .relative()
            .flex_shrink_0()
            .w_full()
            .border_1()
            .rounded(px(17.))
            .px(px(14.))
            .pt(px(13.))
            .pb(px(11.))
            .bg(rgb(WHITE))
            .flex()
            .flex_col()
            .gap(px(8.))
            .border_color(rgb(if field.focus().is_focused(window) {
                0x8996e3
            } else {
                0xd6dae4
            }));
        let index = self.current;
        let discussion = s.draft_discussion(cx);
        if let Some(discussion) = &discussion {
            let mut strip = row()
                .id(("attachments", index))
                .gap(px(6.))
                .flex_wrap()
                .max_h(px(148.))
                .overflow_y_scroll()
                .w_full();
            for (i, &mark) in discussion.annotations.iter().enumerate() {
                strip = strip.child(
                    row()
                        .gap(px(8.))
                        .flex_shrink_0()
                        .pl(px(12.))
                        .rounded(px(8.))
                        .bg(rgb(LIGHT))
                        .whitespace_nowrap()
                        .child(glyph(
                            include_bytes!("../../assets/candles.svg"),
                            16.,
                            ACCENT,
                        ))
                        .child(levels(mark))
                        .child(
                            button(("detach", i), false)
                                .bg(rgb(LIGHT))
                                .px(px(4.))
                                .child(icon(include_bytes!("../../assets/x.svg")))
                                .on_click(cx.listener(move |app, _, _, cx| {
                                    app.detach_draft_mark(index, i, cx)
                                })),
                        ),
                );
            }
            composer = composer.child(
                row()
                    .min_w_0()
                    .items_start()
                    .gap(px(6.))
                    .child(
                        div()
                            .mt(px(7.))
                            .flex_shrink_0()
                            .text_size(px(11.))
                            .text_color(rgb(MUTED))
                            .child(format!(
                                "{} {} · {}",
                                discussion.instrument,
                                discussion.interval,
                                discussion.annotations.len()
                            )),
                    )
                    .child(strip.min_w_0().flex_1()),
            );
            if s.remote.is_some() {
                composer = composer.child(
                    div()
                        .text_color(rgb(MUTED))
                        .child(cutoff_label(discussion.as_of_ms)),
                );
            }
        }
        let state = s.continuity.online();
        if let Some(state) = state.filter(|state| !state.data.pending.is_empty()) {
            let mut pending_list = div()
                .id("pending-submissions")
                .max_h(px(100.))
                .overflow_y_scroll();
            for pending in &state.data.pending {
                let request = pending.request_id;
                let sending = state.sending.contains(&request);
                let submitted = pending.message();
                let send_error = pending.rejection.as_ref().or_else(|| state.send_errors.get(&request));
                let receipt_status = match send_error {
                    Some(error) => format!("{error} · 请求 {request}"),
                    None => format!("请求 {request}"),
                };
                let status = match (submitted.discussion_only, sending, pending.rejection.is_some()) {
                    (true, true, _) => "正在提交重答",
                    (true, false, true) => "重答请求被拒绝",
                    (true, false, false) => "重答收件待核实",
                    (false, true, _) => "发送中",
                    (false, false, true) => "发送被拒绝",
                    (false, false, false) => "收件待核实",
                };
                pending_list = pending_list.child(
                    row()
                        .gap(px(8.))
                        .text_color(rgb(MUTED))
                        .child(div().whitespace_nowrap().child(status))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .child(match send_error.filter(|_| submitted.discussion_only) {
                                    Some(error) => error.clone(),
                                    None => submitted.text,
                                }),
                        )
                        .when(!sending && s.ready, |r| {
                            r.child(
                                button(request, false)
                                    .tooltip(Tooltip::text(receipt_status))
                                    .child("重试原发送")
                                    .on_mouse_down(MouseButton::Left, |_, window, _| {
                                        window.prevent_default()
                                    })
                                    .on_click(cx.listener(move |app, _, _, cx| {
                                        app.retry_submission(index, request, cx)
                                    })),
                            )
                        }),
                );
            }
            composer = composer.child(pending_list);
        }
        if let Continuity::Unavailable(error) = &s.continuity {
            composer = composer.child(
                row()
                    .gap(px(8.))
                    .text_color(rgb(MUTED))
                    .child(div().flex_1().child(error.clone()))
                    .child(
                        button("reload-draft", false)
                            .child("重试读取")
                            .on_click(cx.listener(move |app, _, _, cx| app.load_draft(index, cx))),
                    ),
            );
        }
        let over_limit = discussion
            .as_ref()
            .is_some_and(|d| d.annotations.len() > MAX_ATTACHED);
        let ready = s.ready
            && !over_limit
            && s.continuity.can_edit()
            && state.is_none_or(|state| !state.data.has_pending_draft())
            && !field.edits().1
            && (discussion.is_some() || !field.committed().trim().is_empty());
        let view = cx.entity().downgrade();
        let send_button = SendButton::new("send", ready, move |window, cx| {
            let _ = view.update(cx, |app, cx| app.send(window, cx));
        });
        let status = if s.remote.is_none() && !self.workspace.sidebar_visible() {
            "离线示例 · 退出清空"
        } else if s.remote.is_none() {
            "仅本地"
        } else if matches!(s.continuity, Continuity::Loading) {
            "正在恢复草稿"
        } else if discussion.is_some() {
            "仅讨论"
        } else {
            ""
        };
        #[cfg(feature = "progress-replay")]
        {
            use super::replay::{PaintedKind, paint_probe};
            composer = composer.child(paint_probe(PaintedKind::Composer, ""));
        }
        let limit_error = over_limit.then(|| ATTACHMENT_LIMIT.to_string());
        let error = state
            .and_then(|state| state.saving_error.as_ref())
            .or(limit_error.as_ref())
            .or(s.error.as_ref().filter(|e| e.as_str() != ATTACHMENT_LIMIT));
        composer
            .children(self.message_action_notice().map(|notice| {
                div()
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
                    .child(notice)
            }))
            .child(
                div()
                    .text_size(px(16.))
                    .capture_action(cx.listener(|app, _: &Enter, window, cx| {
                        if app.sessions[app.current].field.read(cx).edits().1 {
                            cx.propagate();
                        } else {
                            cx.stop_propagation();
                            app.send(window, cx);
                        }
                    }))
                    .capture_action(cx.listener(|app, _: &Submit, window, cx| {
                        cx.stop_propagation();
                        app.send(window, cx);
                    }))
                    .child(s.field.clone()),
            )
            .child(
                row()
                    .gap(px(10.))
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .text_color(rgb(MUTED))
                    .child(
                        div()
                            .id("draft-hint")
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .when_some(error, |slot, reason| {
                                slot.text_color(rgb(NEGATIVE))
                                    .tooltip(Tooltip::text(reason.clone()))
                                    .child(reason.clone())
                            })
                            .when(error.is_none(), |slot| slot.child("Shift + Enter 换行")),
                    )
                    .child(div().flex_shrink_0().child(status))
                    .children(self.generation_stop_button(cx))
                    .child(send_button),
            )
    }
}

impl Desktop {
    pub(super) fn hide_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.workspace.hide_chat();
        self.refresh_workspace_layout(window, cx);
    }

    pub(super) fn focus_chart(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_session_search(window, cx);
        self.workspace.focus_chart();
        self.refresh_workspace_layout(window, cx);
    }

    pub(super) fn restore_layout(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.workspace.restore_layout();
        self.refresh_workspace_layout(window, cx);
    }

    pub(super) fn return_to_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.workspace.return_to_chat(window.viewport_size().width);
        self.refresh_workspace_layout(window, cx);
    }

    fn refresh_workspace_layout(&self, window: &mut Window, cx: &mut Context<Self>) {
        let session = &self.sessions[self.current];
        let focus = if self.workspace.is_composer_visible() {
            session.field.read(cx).focus()
        } else {
            &self.focus
        };
        window.focus(&focus.clone(), cx);
        if let Some(chart) = session.visible_chart() {
            chart.update(cx, |chart, cx| {
                chart.clear_pointer();
                cx.notify();
            });
        }
        cx.notify();
    }

    fn divider(&self, cx: &Context<Self>) -> impl IntoElement {
        let desktop = cx.entity().downgrade();
        div()
            .id("chart-divider")
            .relative()
            .flex_shrink_0()
            .h_full()
            .w(DIVIDER)
            .cursor(CursorStyle::ResizeLeftRight)
            .hover(|s| s.bg(rgb(0xe2e6fc)))
            .child(
                div()
                    .absolute()
                    .left(px(4.))
                    .w(px(1.))
                    .h_full()
                    .bg(rgb(LINE)),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|app, e: &MouseDownEvent, window, _| {
                    window.prevent_default();
                    app.workspace
                        .start_resize(window.viewport_size().width, e.position.x);
                }),
            )
            .child(
                canvas(
                    |_, _, _| {},
                    move |_, _, window, _| {
                        let moving = desktop.clone();
                        window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                            if phase.capture() {
                                let _ = moving.update(cx, |app, cx| {
                                    if e.pressed_button != Some(MouseButton::Left) {
                                        app.workspace.end_resize();
                                    } else if app
                                        .workspace
                                        .resize_chart(window.viewport_size().width, e.position.x)
                                    {
                                        cx.stop_propagation();
                                        cx.notify();
                                    }
                                });
                            }
                        });
                        window.on_mouse_event(move |e: &MouseUpEvent, phase, window, cx| {
                            if phase.capture() && e.button == MouseButton::Left {
                                let _ = desktop.update(cx, |app, cx| {
                                    if app
                                        .workspace
                                        .resize_chart(window.viewport_size().width, e.position.x)
                                    {
                                        cx.stop_propagation();
                                        cx.notify();
                                    }
                                    app.workspace.end_resize();
                                });
                            }
                        });
                    },
                )
                .absolute()
                .size_full(),
            )
    }
}

impl Render for Desktop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_workspace(cx);
        self.update_find(false, cx);
        let width = window.viewport_size().width;
        let layout = self.workspace.layout(width);
        self.sync_fill_target(layout, cx);
        if let Some(replay) = &self.trade_replay {
            return self.render_trade_replay(replay, cx);
        }
        let content_width = self.workspace.content_width(width);
        let gutter = match layout {
            Layout::Single(Pane::Chat) => ((content_width - px(760.)) / 2.).max(px(24.)),
            Layout::Single(Pane::Chart) if !self.workspace.is_composer_visible() => px(16.),
            _ => px(24.),
        };
        self.refresh_agent_layer(cx);
        let content = if layout == Layout::Single(Pane::Chart) {
            self.chart(content_width - gutter * 2., cx)
        } else {
            self.chat(cx)
        };
        let mut body = row().flex_1().min_h_0().child(
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .flex()
                .flex_col()
                .gap(px(8.))
                .px(gutter)
                .pb(px(24.))
                .child(content)
                .when(self.workspace.is_composer_visible(), |pane| {
                    pane
                        .children(
                            (layout != Layout::Single(Pane::Chart))
                                .then(|| self.discussion_draft_panel(cx))
                                .flatten(),
                        )
                        .child(self.composer(window, cx))
                }),
        );
        if let Layout::Split { chart_width } = layout {
            body = body.child(self.divider(cx)).child(
                div()
                    .flex()
                    .flex_col()
                    .flex_shrink_0()
                    .w(chart_width)
                    .h_full()
                    .px(px(16.))
                    .pb(px(24.))
                    .child(self.chart(chart_width - px(32.), cx)),
            );
        } else {
            self.workspace.end_resize();
        }
        self.navigation_actions(div().size_full().on_key_down(cx.listener(Self::conversation_key)), cx).child(
            FocusScope::new(&self.focus).root().size_full().child(
                row()
                    .size_full()
                    .bg(rgb(WHITE))
                    .font_family("Geist")
                    .text_size(px(14.))
                    .text_color(rgb(INK))
                    .when(self.workspace.sidebar_visible(), |r| {
                        r.child(self.sidebar(window, cx))
                    })
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .h_full()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .pl(px(16.))
                                    .pr(px(24.))
                                    .child(self.header(width, layout, window, cx)),
                            )
                            .child(body),
                    )
                    .when(!self.workspace.is_chart_focused(), |r| {
                        r.children(self.watch_panel(cx))
                    })
                    .children(self.navigation_overlay(window, cx)),
            ),
        ).into_any_element()
    }
}
