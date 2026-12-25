use super::{
    workspace::{DIVIDER, SIDEBAR},
    *,
};
use crate::annotation::Direction;
use ely_chat::SendButton;
use ely_core::{
    buttons::{Button, ButtonVariant},
    forms::{Enter, Switch},
    overlays::Popover,
    primitives::{FocusRing, FocusScope, Tooltip},
};
use gpui::prelude::FluentBuilder;

pub(super) const INK: u32 = 0x181818;
pub(super) const MUTED: u32 = 0x6a6a6a;
const ACCENT: u32 = 0x177fa9;
pub(super) const LIGHT: u32 = 0xf5f5f5;
pub(super) const WHITE: u32 = 0xffffff;

pub(super) fn row() -> Div {
    div().flex().items_center()
}
fn icon(data: &'static [u8]) -> Div {
    row()
        .justify_center()
        .size(px(24.))
        .child(svg().data(data).size(px(18.)).text_color(rgb(MUTED)))
}
pub(super) fn button(id: impl Into<ElementId>, chosen: bool) -> Stateful<Div> {
    row()
        .id(id)
        .cursor_pointer()
        .justify_center()
        .flex_shrink_0()
        .h(px(32.))
        .px(px(8.))
        .gap(px(4.))
        .rounded(px(8.))
        .text_size(px(14.))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .text_color(rgb(if chosen { INK } else { MUTED }))
        .bg(rgb(if chosen { 0xeaeaea } else { WHITE }))
        .hover(|s| s.bg(rgb(0xececec)).text_color(rgb(INK)))
}
fn summary(m: Annotation) -> String {
    format!(
        "{}  {}    TP {}    SL {}",
        m.direction.label(),
        m.entry,
        m.take_profit,
        m.stop_loss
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

fn title(text: String) -> Div {
    div()
        .text_size(px(18.))
        .font_weight(FontWeight::SEMIBOLD)
        .truncate()
        .child(text)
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
    fn sidebar(&self, cx: &Context<Self>) -> impl IntoElement {
        let mut list = div()
            .id("sessions")
            .overflow_y_scroll()
            .flex_1()
            .px(px(12.));
        let sessions = self.sessions.iter().enumerate();
        let online = sessions.clone().filter(|(_, s)| s.remote.is_some());
        let offline = sessions.filter(|(_, s)| s.remote.is_none());
        if self.discovery.is_some() {
            if self.discovery_loading {
                list = list.child(div().mx(px(12.)).my(px(12.)).child("正在读取会话"));
            } else if let Some(error) = &self.discovery_error {
                list = list.child(div().mx(px(12.)).child(error.clone())).child(
                    button("retry-discovery", false)
                        .child("重新读取会话")
                        .on_click(
                            cx.listener(|app, _, window, cx| app.discover_sessions(window, cx)),
                        ),
                );
            } else {
                let label = if online.clone().next().is_none() { "暂无在线会话 · 刷新" } else { "刷新会话" };
                list = list.child(
                    button("refresh-discovery", false)
                        .child(label)
                        .on_click(
                            cx.listener(|app, _, window, cx| app.discover_sessions(window, cx)),
                        ),
                );
            }
        }
        let mut group = None;
        for (i, s) in online.chain(offline) {
            let is_online = s.remote.is_some();
            if group != Some(is_online) {
                group = Some(is_online);
                list = list.child(div().mx(px(12.)).my(px(12.)).text_color(rgb(MUTED)).child(
                    if is_online {
                        "会话"
                    } else {
                        "离线示例"
                    },
                ));
            }
            list = list.child(
                row()
                    .id(("session", i))
                    .h(px(44.))
                    .gap(px(8.))
                    .mb(px(4.))
                    .px(px(12.))
                    .cursor_pointer()
                    .rounded(px(12.))
                    .when(self.current == i, |r| {
                        r.bg(rgb(0xe8e8e8)).font_weight(FontWeight::MEDIUM)
                    })
                    .hover(|s| s.bg(rgb(0xececec)))
                    .child(icon(include_bytes!("../../assets/chat.svg")))
                    .child(div().flex_1().truncate().child(s.name.clone()))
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
            .flex()
            .flex_col()
            .bg(rgb(LIGHT))
            .child(
                row()
                    .h(px(64.))
                    .pl(px(104.))
                    .window_control_area(WindowControlArea::Drag)
                    .child(title("Hrafn".into())),
            )
            .child(list)
    }
    fn header(&self, width: Pixels, layout: Layout, cx: &Context<Self>) -> Div {
        let mut controls = row().gap(px(4.));
        if Workspace::is_wide(width) {
            let open = matches!(layout, Layout::Split { .. });
            let label = if open { "收起图表" } else { "展开图表" };
            controls = controls.child(
                button("toggle-chart", open)
                    .role(Role::Button)
                    .aria_label(label)
                    .child(icon(include_bytes!("../../assets/chart.svg")))
                    .child(label)
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(cx.listener(|app, _, _, cx| app.toggle_chart(cx))),
            );
        } else {
            for (label, pane) in [("对话", Pane::Chat), ("图表", Pane::Chart)] {
                controls = controls.child(
                    button(label, layout == Layout::Single(pane))
                        .px(px(16.))
                        .child(label)
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(cx.listener(move |app, _, _, cx| app.select_pane(pane, cx))),
                );
            }
        }
        row()
            .flex_shrink_0()
            .h(px(64.))
            .gap(px(8.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .window_control_area(WindowControlArea::Drag)
                    .child(title(self.sessions[self.current].name.clone())),
            )
            .child(controls.child(self.watch_button(cx)))
    }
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
                    .child(summary(snapshot.mark))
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
        let source = if s.remote.is_none() {
            "模拟行情"
        } else if close_ms < c.as_of_ms - c.as_of_ms % crate::annotation::HOUR {
            "Hyperliquid 永续 · 已滞后"
        } else if c.bars.len() < 100 {
            "Hyperliquid 永续 · 有缺口"
        } else {
            "Hyperliquid 永续 · 快照"
        };
        let compact = width < px(680.);
        let market = row()
            .gap(px(8.))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("BTC · 1h"))
            .child(div().text_color(rgb(MUTED)).child(source));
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
                    tools = tools.child(
                        button(label, active)
                            .when(active, |b| b.bg(rgb(0xe2f1f6)).text_color(rgb(ACCENT)))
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
            .h(px(if compact { 48. } else { 40. }))
            .flex_shrink_0()
            .gap(px(8.));
        let d = &c.drawings;
        if let Some(mark) = c.history.or_else(|| d.selected.map(|i| d.marks[i])) {
            detail = detail.child(
                row()
                    .flex_1()
                    .min_w_0()
                    .flex_wrap()
                    .gap_x(px(8.))
                    .font_weight(FontWeight::MEDIUM)
                    .children(
                        [
                            format!("{} {}", mark.direction.label(), mark.entry),
                            format!("TP {}", mark.take_profit),
                            format!("SL {}", mark.stop_loss),
                        ]
                        .map(|price| div().whitespace_nowrap().child(price)),
                    )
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
            detail = detail.child(div().text_color(rgb(MUTED)).child(format!(
                "UTC   {}   ·   收盘 {:.0}",
                close.strftime("%Y-%m-%d %H:%M"),
                last.close
            )));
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
                    entity.clone().cached(StyleRefinement::default().size_full()),
                ),
            )
            .child(detail)
            .into_any_element()
    }
    fn chat(&self, cx: &Context<Self>) -> AnyElement {
        let s = &self.sessions[self.current];
        let mut chat = div().relative().flex().flex_col().flex_1().min_h_0().min_w_0();
        let history_error = s.history_error.as_ref().map(|error| {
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
            return chat
                .child(
                    row()
                        .flex_1()
                        .min_h_0()
                        .justify_center()
                        .text_color(rgb(MUTED))
                        .child(if s.ready {
                            "暂无消息"
                        } else if s.history_loading {
                            "正在读取会话"
                        } else {
                            "暂无可读消息"
                        }),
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
        let author = div().text_size(px(14.)).text_color(rgb(MUTED));
        let author = match &m.identity {
            Some(id) => author
                .id(id.event_ref)
                .child("你")
                .tooltip(Tooltip::text(format!("请求 {}", id.request_id)))
                .into_any_element(),
            None => author.child("你 · 仅本地").into_any_element(),
        };
        let mut message = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(8.))
            .items_start()
            .pb(px(32.))
            .text_size(px(16.))
            .line_height(px(24.))
            .child(author)
                .child(selection::MessageText {
                    id: m.identity.as_ref().map_or_else(|| format!("local-{n}"), |id| format!("prompt-{}", id.event_ref)).into(),
                    text: m.text.clone().unwrap_or_else(|| "原问题暂不可恢复".into()).into(),
                    scroll: self.sessions[index].conversation.scroll.clone(),
                    bold: false,
                });
        if let Some(discussion) = &m.discussion {
            let context = format!("{}  {}", discussion.instrument, discussion.interval);
            for (k, &mark) in discussion.annotations.iter().enumerate() {
                let desktop = desktop.clone();
                let discussion = discussion.clone();
                message = message.child(
                    button(("snapshot", n * 8 + k), false)
                        .justify_start()
                        .max_w_full()
                        .bg(rgb(LIGHT))
                        .h(px(36.))
                        .text_color(rgb(INK))
                        .child(icon(include_bytes!("../../assets/chart.svg")).flex_shrink_0())
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .child(format!("{context}    {}", summary(mark))),
                        )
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
        message.child(self.render_result(index, m, desktop))
    }
    fn composer(&self, window: &Window, cx: &Context<Self>) -> Div {
        let s = &self.sessions[self.current];
        let field = s.field.read(cx);
        let mut composer = div()
            .flex_shrink_0()
            .w_full()
            .border_1()
            .rounded(px(20.))
            .p(px(16.))
            .flex()
            .flex_col()
            .gap(px(8.))
            .border_color(rgb(if field.focus().is_focused(window) {
                0x9bbac8
            } else {
                0xdddddd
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
                        .child(icon(include_bytes!("../../assets/chart.svg")))
                        .child(summary(mark))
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
        let status = if s.remote.is_none() {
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
                    .gap(px(12.))
                    .text_color(rgb(MUTED))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(error.cloned().unwrap_or_default()),
                    )
                    .child(status)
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
            .hover(|s| s.bg(rgb(0xe2f1f6)))
            .child(
                div()
                    .absolute()
                    .left(px(4.))
                    .w(px(1.))
                    .h_full()
                    .bg(rgb(0xe6e6e6)),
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
            self.chart(width - SIDEBAR - px(48.), cx)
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
                .px(px(24.))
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
                .child(self.sidebar(cx))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .flex()
                        .flex_col()
                        .child(div().px(px(24.)).child(self.header(width, layout, cx)))
                        .child(body),
                )
                .children(self.watch_panel(cx)),
        )
    }
}
