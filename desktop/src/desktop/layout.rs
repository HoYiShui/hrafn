use super::{workspace::DIVIDER, *};
use crate::annotation::Direction;
use ely_chat::SendButton;
use ely_core::{
    buttons::{Button, ButtonVariant},
    forms::{Enter, Switch},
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
    row()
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
        [
            (mark.direction.label(), mark.entry, INK),
            ("TP", mark.take_profit, POSITIVE),
            ("SL", mark.stop_loss, NEGATIVE),
        ]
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
        .w(px(44.))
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
                .w(px(176.))
                .flex()
                .flex_col()
                .gap(px(12.))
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
                    "十字光标吸附",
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
                                c.apply_settings(Default::default());
                                cx.notify();
                            });
                        }),
                )
        },
    )
}

impl Desktop {
    fn chart(&self, width: Pixels, cx: &Context<Self>) -> AnyElement {
        let s = &self.sessions[self.current];
        let Some(entity) = s.visible_chart() else {
            let mut panel = row()
                .flex_1()
                .min_w_0()
                .flex_col()
                .justify_center()
                .gap(px(16.))
                .text_center()
                .text_color(rgb(MUTED));
            if let Some(snapshot) = &s.history_chart {
                panel = panel
                    .child("历史快照")
                    .child(cutoff_label(snapshot.as_of_ms))
                    .child(levels(snapshot.mark))
                    .child(
                        snapshot
                            .error
                            .clone()
                            .unwrap_or_else(|| "正在读取历史行情".into()),
                    )
                    .child(restore_button(cx));
            } else {
                panel = panel
                    .child(if s.market_loading {
                        "正在读取行情".into()
                    } else {
                        s.market_error
                            .clone()
                            .unwrap_or_else(|| "行情暂不可用".into())
                    })
                    .when(!s.market_loading, |r| {
                        r.child(button("retry-market", true).child("重试").on_click(
                            cx.listener(|app, _, _, cx| app.load_market(app.current, cx)),
                        ))
                    });
            }
            return panel.into_any_element();
        };
        let c = entity.read(cx);
        let last = c.bars.last().unwrap();
        let close_ms = last.time.as_millisecond() + crate::annotation::HOUR;
        let (source, source_color) = if s.remote.is_none() {
            ("模拟行情", MUTED)
        } else if close_ms < c.as_of_ms - c.as_of_ms % crate::annotation::HOUR {
            ("Hyperliquid 永续 · 已滞后", 0x986011)
        } else if c.bars.len() < 100 {
            ("Hyperliquid 永续 · 有缺口", 0x986011)
        } else {
            ("Hyperliquid 永续 · 快照", MUTED)
        };
        let compact = width < px(680.);
        let market = row()
            .h(px(26.))
            .gap(px(8.))
            .child(glyph(include_bytes!("../../assets/candles.svg"), 18., INK))
            .child(
                div()
                    .text_size(px(16.))
                    .font_weight(FontWeight::BOLD)
                    .child("BTC"),
            )
            .child(
                div()
                    .text_size(px(12.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .px(px(6.))
                    .py(px(2.))
                    .rounded(px(5.))
                    .bg(rgb(LIGHT))
                    .child("1h"),
            )
            .child(
                div()
                    .min_w_0()
                    .text_size(px(12.))
                    .text_color(rgb(source_color))
                    .child(source),
            );
        let mut tools = row().gap(px(8.)).min_w_0();
        if let Some(snapshot) = &s.history_chart {
            tools = tools
                .child(div().child("历史快照"))
                .child(restore_button(cx));
            if snapshot.mark.start_ms < c.bars[0].time.as_millisecond()
                || snapshot.mark.end_ms > close_ms
            {
                tools = tools.child(div().text_color(rgb(MUTED)).child("标注超出可用 K 线范围"));
            }
        } else {
            let e = entity.clone();
            tools = tools.child(
                button("return-to-latest", false)
                    .child("回到最新")
                    .on_click(move |_, _, cx| {
                        e.update(cx, |c, cx| {
                            c.reset();
                            cx.notify();
                        })
                    }),
            );
            if s.continuity.can_edit() {
                for direction in [Direction::Long, Direction::Short] {
                    let label = direction.label();
                    let e = entity.clone();
                    let active = c.tool == Some(direction);
                    let (tone, tint, arrow) = match direction {
                        Direction::Long => (
                            POSITIVE,
                            0xe9f7f3,
                            include_bytes!("../../assets/trend-up.svg").as_slice(),
                        ),
                        Direction::Short => (
                            NEGATIVE,
                            0xffeef0,
                            include_bytes!("../../assets/trend-down.svg").as_slice(),
                        ),
                    };
                    tools = tools.child(
                        base_button(label)
                            .role(Role::Button)
                            .aria_label(label)
                            .text_color(rgb(tone))
                            .bg(rgb(tint))
                            .border_1()
                            .border_color(if active {
                                rgb(tone).into()
                            } else {
                                transparent_black()
                            })
                            .hover(move |b| {
                                b.bg(rgb(tint))
                                    .text_color(rgb(tone))
                                    .border_color(rgb(tone))
                            })
                            .when(active, |b| b.font_weight(FontWeight::SEMIBOLD))
                            .child(glyph(arrow, 15., tone))
                            .child(label)
                            .on_click(move |_, _, cx| {
                                e.update(cx, |c, cx| {
                                    c.tool = (!active).then_some(direction);
                                    cx.notify();
                                })
                            }),
                    );
                }
            }
            tools = tools.child(chart_settings(entity, cx));
        }
        let toolbar = if compact {
            div()
                .flex()
                .flex_col()
                .gap(px(4.))
                .py(px(4.))
                .child(market)
                .child(tools)
        } else {
            row()
                .gap(px(8.))
                .h(px(44.))
                .child(market)
                .child(div().flex_1())
                .child(tools)
        };
        let mut detail = row()
            .min_h(px(if compact { 48. } else { 40. }))
            .flex_shrink_0()
            .text_size(px(12.))
            .line_height(px(18.))
            .border_t_1()
            .border_color(rgb(LINE))
            .gap(px(8.));
        let d = &c.drawings;
        if let Some(mark) = c.history.or_else(|| d.selected.map(|i| d.marks[i])) {
            detail = detail.child(
                row()
                    .flex_1()
                    .min_w_0()
                    .flex_wrap()
                    .gap_x(px(8.))
                    .child(levels(mark))
                    .when(s.history_chart.is_some(), |d| {
                        d.child(div().text_color(rgb(MUTED)).child(cutoff_label(c.as_of_ms)))
                    }),
            );
            if let Some(i) = d.selected.filter(|_| c.history.is_none()) {
                if !d.attached.contains(&i) {
                    let e = entity.clone();
                    detail = detail.child(
                        button("attach", false)
                            .text_color(rgb(ACCENT))
                            .child("加入对话")
                            .on_click(move |_, _, cx| {
                                e.update(cx, |c, cx| {
                                    c.drawings.attach(i);
                                    cx.notify();
                                })
                            }),
                    );
                }
                let e = entity.clone();
                detail = detail.child(
                    button("remove", false)
                        .child(icon(include_bytes!("../../assets/trash.svg")))
                        .on_click(move |_, _, cx| {
                            e.update(cx, |c, cx| {
                                c.drawings.remove(i);
                                cx.notify();
                            })
                        }),
                );
            }
        } else {
            let close = jiff::Timestamp::from_millisecond(close_ms).unwrap();
            detail = detail
                .text_color(rgb(MUTED))
                .child(format!("{} UTC", close.strftime("%Y-%m-%d %H:%M")))
                .child(div().flex_1())
                .child("收盘")
                .child(
                    div()
                        .text_color(rgb(INK))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(format!("{:.0}", last.close)),
                );
        }
        div()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .child(toolbar.flex_shrink_0())
            .child(
                div().flex_1().min_h_0().child(
                    entity
                        .clone()
                        .cached(StyleRefinement::default().size_full()),
                ),
            )
            .child(detail)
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
            .min_w_0();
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
                .child("你")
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
            .gap(px(6.))
            .child(author);
        if m.text.as_deref() != Some("") || m.discussion.is_none() {
            message = message.child(selection::MessageText {
                id: m
                    .identity
                    .as_ref()
                    .map_or_else(
                        || format!("local-{n}"),
                        |id| format!("prompt-{}", id.event_ref),
                    )
                    .into(),
                text: m
                    .text
                    .clone()
                    .unwrap_or_else(|| "原问题暂不可恢复".into())
                    .into(),
                scroll: self.sessions[index].conversation.scroll.clone(),
                bold: false,
            });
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
        } else if m.attachment_unavailable {
            message = message.child(div().text_color(rgb(MUTED)).child("原标注数据不完整"));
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
            .child(message)
            .when(m.identity.is_some(), |item| {
                item.child(self.render_result(index, m, desktop))
            })
    }
    fn composer(&self, window: &Window, cx: &Context<Self>) -> Div {
        let s = &self.sessions[self.current];
        let field = s.field.read(cx);
        let mut composer = div()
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
                .gap(px(8.))
                .overflow_x_scroll()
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
            composer = composer.child(strip);
            if s.remote.is_some()
                && s.chart
                    .as_ref()
                    .is_none_or(|chart| chart.read(cx).as_of_ms != discussion.as_of_ms)
            {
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
                let receipt_status = match pending
                    .rejection
                    .as_ref()
                    .or_else(|| state.send_errors.get(&request))
                {
                    Some(error) => format!("{error} · 请求 {request}"),
                    None => format!("请求 {request}"),
                };
                pending_list = pending_list.child(
                    row()
                        .gap(px(8.))
                        .text_color(rgb(MUTED))
                        .child(div().whitespace_nowrap().child(if sending {
                            "发送中"
                        } else if pending.rejection.is_some() {
                            "发送被拒绝"
                        } else {
                            "收件待核实"
                        }))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .child(pending.message().text),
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
        let ready = s.ready
            && s.continuity.can_edit()
            && state.is_none_or(|state| !state.data.has_pending_draft())
            && !field.edits().1
            && (discussion.is_some() || !field.committed().trim().is_empty());
        let view = cx.entity().downgrade();
        let send_button = SendButton::new("send", ready, move |_, cx| {
            let _ = view.update(cx, |app, cx| app.send(cx));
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
        let error = state
            .and_then(|state| state.saving_error.as_ref())
            .or(s.error.as_ref());
        composer
            .child(
                div()
                    .text_size(px(16.))
                    .capture_action(cx.listener(|app, _: &Enter, _, cx| {
                        cx.stop_propagation();
                        app.send(cx);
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
                    .child(send_button),
            )
    }
}

impl Desktop {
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
        let width = window.viewport_size().width;
        let layout = self.workspace.layout(width);
        let content = if layout == Layout::Single(Pane::Chart) {
            self.chart(self.workspace.content_width(width) - px(48.), cx)
        } else {
            self.chat(cx)
        };
        let gutter = if layout == Layout::Single(Pane::Chat) {
            ((self.workspace.content_width(width) - px(760.)) / 2.).max(px(24.))
        } else {
            px(24.)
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
                .child(self.composer(window, cx)),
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
        FocusScope::new(&self.focus).root().size_full().child(
            row()
                .size_full()
                .bg(rgb(WHITE))
                .font_family("Geist")
                .text_size(px(14.))
                .text_color(rgb(INK))
                .when(self.workspace.sidebar_visible(), |r| {
                    r.child(self.sidebar(cx))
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
                                .child(self.header(width, layout, cx)),
                        )
                        .child(body),
                )
                .children(self.watch_panel(cx)),
        )
    }
}
