use super::{workspace::DIVIDER, *};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::theme::ActiveTheme;
mod composer;
mod ghost_icon;
#[path = "studio.rs"]
pub(super) mod studio;
pub(super) use composer::{
    COMPOSER_ROWS, ComposerSize, INPUT_HISTORY_LIMIT, InputHistoryItem, PromptStash,
};
use ely_core::{
    buttons::{Button, ButtonVariant},
    forms::{Enter, Submit, Switch},
    motion::{Spinner, SpinnerStyle},
    overlays::Popover,
    primitives::{FocusRing, FocusScope},
    theme::IconSize,
};
pub(super) use ghost_icon::ghost_icon_button;
use gpui::prelude::FluentBuilder;

pub(super) fn row() -> Div {
    div().flex().items_center()
}

pub(super) fn loading_label(
    id: impl Into<ElementId>,
    text: impl Into<SharedString>,
    p: &Palette,
) -> Stateful<Div> {
    let id = id.into();
    row()
        .id(id.clone())
        .role(Role::Status)
        .gap(px(8.))
        .text_color(rgb(p.muted))
        .child(
            Spinner::new((id, "spinner"))
                .style(SpinnerStyle::Dots)
                .size(IconSize::Sm),
        )
        .child(text.into())
}

pub(super) fn glyph(data: &'static [u8], size: f32, color: u32) -> Svg {
    svg()
        .data(data)
        .flex_shrink_0()
        .size(px(size))
        .text_color(rgb(color))
}

pub(super) fn icon(p: &'static Palette, data: &'static [u8]) -> Div {
    row()
        .justify_center()
        .size(px(24.))
        .child(glyph(data, 18., p.muted))
}

const UI_SIZE: Pixels = px(13.);
const UI_LINE: Pixels = px(19.5);
const CONTROL_RADIUS: Pixels = px(6.5);

fn base_button(id: impl Into<ElementId>) -> Stateful<Div> {
    let id = id.into();
    window_button_probe!(row(), id)
        .id(id)
        .cursor_pointer()
        .justify_center()
        .flex_shrink_0()
        .h(px(32.))
        .px(px(8.))
        .gap(px(4.))
        .rounded(CONTROL_RADIUS)
        .text_size(UI_SIZE)
        .line_height(UI_LINE)
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
}

pub(super) fn focusable_button(p: &'static Palette, id: impl Into<ElementId>) -> Stateful<Div> {
    base_button(id)
        .role(Role::Button)
        .tab_index(0)
        .focus_visible(move |s| {
            s.bg(rgb(p.accent_fill)).shadow(vec![
                BoxShadow::new(px(0.), px(0.), rgb(p.focus).into()).spread_radius(px(1.)),
            ])
        })
}

pub(super) fn button(p: &'static Palette, id: impl Into<ElementId>, chosen: bool) -> Stateful<Div> {
    focusable_button(p, id)
        .text_color(rgb(if chosen { p.accent } else { p.muted }))
        .when(chosen, |b| b.bg(rgb(p.accent_fill)))
        .hover(move |s| {
            s.bg(rgb(if chosen { p.accent_hover } else { p.hover }))
                .text_color(rgb(if chosen { p.accent } else { p.text }))
        })
        .active(|s| s.bg(rgb(p.pressed)))
}

pub(super) fn choice_button(
    p: &'static Palette,
    id: impl Into<ElementId>,
    selected: bool,
) -> Stateful<Div> {
    button(p, id, selected)
        .aria_selected(selected)
        .border_1()
        .border_color(rgb(if selected { p.focus } else { p.border }))
        .when(selected, |control| {
            control.shadow(vec![
                BoxShadow::new(px(0.), px(1.), rgba(p.shadow).into()).blur_radius(px(1.)),
            ])
        })
}

fn adjustment_label(
    p: &'static Palette,
    mark: Annotation,
    original: Option<Annotation>,
    pending: bool,
) -> Div {
    let Some(original) = original else {
        return levels(p, mark);
    };
    let status = if pending { "待发送 · " } else { "" };
    let changes = crate::chart::adjustment_changes(original, mark).join(" · ");
    let text = format!("{status}Agent → 我 · {changes}");
    div()
        .text_size(px(14.))
        .text_color(rgb(p.accent))
        .child(text)
        .when(
            matches!(mark, Annotation::Position(_) | Annotation::Fibonacci(_)),
            |detail| detail.child(levels(p, mark)),
        )
}

fn levels(p: &'static Palette, mark: Annotation) -> Div {
    row()
        .gap_x(px(12.))
        .gap_y(px(4.))
        .flex_wrap()
        .min_w_0()
        .max_w_full()
        .children(
            match mark {
                Annotation::Position(position) => vec![
                    (
                        "入场",
                        format!("{} {}", position.direction.label(), position.entry),
                        p.text,
                    ),
                    ("止损", position.stop_loss.to_string(), p.negative),
                    ("目标", position.take_profit.to_string(), p.positive),
                    ("收益/风险", position.reward_risk_label(), p.text),
                ],
                Annotation::Fibonacci(fib) => {
                    let mut entries =
                        vec![("斐波那契回撤", fib.direction_label().to_owned(), p.accent)];
                    entries.extend(
                        fib.levels()
                            .map(|(label, price, _)| (label, price, p.muted)),
                    );
                    entries
                }
                Annotation::Channel(c) => vec![
                    (
                        "平行通道 · 上沿",
                        format!("{} → {}", c.upper_start_price, c.upper_end_price),
                        p.accent,
                    ),
                    (
                        "下沿",
                        format!("{} → {}", c.lower_start_price, c.lower_end_price),
                        p.accent,
                    ),
                ],
                Annotation::Horizontal { price, .. } => {
                    vec![("水平线", price.to_string(), p.accent)]
                }
                Annotation::Trend {
                    start_price,
                    end_price,
                    ..
                } => vec![
                    ("趋势线", start_price.to_string(), p.accent),
                    ("→", end_price.to_string(), p.muted),
                ],
                Annotation::Rectangle {
                    start_price,
                    end_price,
                    ..
                } => vec![
                    ("区间", start_price.min(end_price).to_string(), p.accent),
                    ("–", start_price.max(end_price).to_string(), p.muted),
                ],
            }
            .into_iter()
            .map(|(label, price, tone)| {
                row()
                    .gap(px(4.))
                    .whitespace_nowrap()
                    .line_height(px(20.))
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(tone))
                            .child(label),
                    )
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgb(p.text))
                            .child(price),
                    )
            }),
        )
}

fn attachment_levels(p: &'static Palette, mark: Annotation) -> Div {
    match mark {
        Annotation::Fibonacci(fib) => row()
            .gap(px(8.))
            .flex_wrap()
            .min_w_0()
            .child(div().text_color(rgb(p.accent)).child("斐波那契回撤"))
            .child(format!(
                "{} · 100% {} → 0% {}",
                fib.direction_label(),
                fib.start_price,
                fib.end_price
            )),
        _ => levels(p, mark),
    }
}

fn cutoff_label(as_of_ms: i64) -> String {
    jiff::Timestamp::from_millisecond(as_of_ms).map_or_else(
        |_| format!("行情截止 {as_of_ms} ms"),
        |cutoff| format!("行情截止 {} UTC", cutoff.strftime("%Y-%m-%d %H:%M:%S")),
    )
}

fn restore_button(cx: &Context<Desktop>) -> Stateful<Div> {
    let p = Palette::get(cx);
    button(p, "restore", true)
        .child("返回当前图表")
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(cx.listener(|app, _, _, cx| app.restore_chart(cx)))
}

fn chart_settings(chart: &Entity<Chart>, paired: Option<bool>, cx: &Context<Desktop>) -> Popover {
    let p = Palette::get(cx);
    let desktop = cx.weak_entity();
    let trigger = button(p, "chart-settings-trigger", false)
        .w(px(32.))
        .px_0()
        .border_1()
        .border_color(transparent_black())
        .role(Role::Button)
        .aria_label("图表设置")
        .tab_index(0)
        .focus_ring(cx)
        .desktop_tip(Tooltip::text("图表设置"))
        .child(icon(p, include_bytes!("../../assets/gear.svg")));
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
                .when_some(paired, |menu, paired| {
                    menu.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .pb(px(8.))
                            .border_b_1()
                            .border_color(rgb(p.border))
                            .child(
                                Switch::new("chart-pair", paired)
                                    .label("双图布局")
                                    .on_change(move |enabled, _, cx| {
                                        let _ = desktop.update(cx, |app, cx| {
                                            app.set_chart_pair(enabled, cx);
                                        });
                                    }),
                            )
                            .when(paired, |group| {
                                group.child(
                                    div()
                                        .text_size(px(12.))
                                        .text_color(rgb(p.muted))
                                        .child("按 UTC 联动，Shift + 点击固定时刻"),
                                )
                            }),
                    )
                })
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
    // These shortcuts never copy a trading message into the personal conversation.
    fn personal_follow_up(&self, cx: &Context<Self>) -> Option<Div> {
        let current = &self.sessions[self.current];
        if !current.is_personal()
            || current.history_error.is_some()
            || self.discovery_error.is_some()
        {
            return None;
        }
        let (client, _) = current.remote.as_ref()?;
        let mut unread = 0;
        let mut pending = 0;
        let mut latest = None;
        let mut confirm = None;
        for index in self.list_navigation_sessions(false, "") {
            let session = &self.sessions[index];
            let Some((source, _)) = session.remote.as_ref() else {
                continue;
            };
            if source.port != client.port || session.history_error.is_some() {
                continue;
            }
            let count = session.watch.current_unread_count();
            if count > 0 {
                unread += count;
                latest = latest.max(Some((session.watch.latest_activity_ms(), index)));
            }
            if session.navigation_activity.awaiting_confirmation {
                pending += 1;
                confirm.get_or_insert(index);
            }
        }
        if latest.is_none() && confirm.is_none() {
            return None;
        }
        let p = Palette::get(cx);
        let mut strip = row()
            .flex_shrink_0()
            .gap(px(8.))
            .mx(px(8.))
            .mb(px(8.))
            .overflow_hidden();
        for (target, key, title, watch) in [
            (
                confirm,
                "personal-confirm",
                format!("{pending} 个会话待确认"),
                false,
            ),
            (
                latest.map(|(_, i)| i),
                "personal-follow",
                format!("{unread} 条未读跟进"),
                true,
            ),
        ] {
            let Some(index) = target else { continue };
            let label = self.navigation_title(index).to_owned();
            strip = strip.child(
                button(p, key, false)
                    .min_w_0()
                    .overflow_hidden()
                    .bg(rgb(p.hover))
                    .text_size(px(14.))
                    .child(
                        div()
                            .text_color(rgb(if watch { p.accent } else { p.warning }))
                            .child(title),
                    )
                    .child(div().min_w_0().truncate().child(label))
                    .child("›")
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if !app.sessions[app.current].is_personal()
                            || app.is_session_archived(index)
                        {
                            return;
                        }
                        app.select_session(index, window, cx);
                        app.workspace.return_to_chat(window.viewport_size().width);
                        if watch {
                            app.open_dock(dock::Tab::Watch, window, cx);
                        } else {
                            app.sessions[index].watch.open = false;
                        }
                        cx.notify();
                    })),
            );
        }
        Some(strip)
    }

    fn chat(&self, gutters: (Pixels, Pixels), cx: &mut Context<Self>) -> AnyElement {
        let p = Palette::get(cx);
        let s = &self.sessions[self.current];
        let mut chat = div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .child(self.conversation_controls(cx))
            .children(self.overview_panel(cx))
            .children(self.personal_follow_up(cx))
            .children(self.study_bar(cx));
        let history_error =
            s.history_error.as_ref().map(|error| {
                row()
                    .id("history-error")
                    .role(Role::Alert)
                    .flex_shrink_0()
                    .mx(px(8.))
                    .my(px(4.))
                    .justify_between()
                    .max_w_full()
                    .rounded(px(8.))
                    .bg(rgb(p.error_fill))
                    .px(px(8.))
                    .gap(px(8.))
                    .text_color(rgb(p.negative))
                    .child(div().min_w_0().child(format!("对话暂不可用 · {error}")))
                    .child(button(p, "retry-history", false).child("重试").on_click(
                        cx.listener(|app, _, _, cx| app.load_history(app.current, None, cx)),
                    ))
            });
        chat = chat
            .children(history_error)
            .children(s.conversation.reference.notice().map(|text| {
                window_button_probe!(div(), "dialogue-reference-notice")
                    .id("dialogue-reference-notice")
                    .role(Role::Status)
                    .flex_shrink_0()
                    .mx(px(8.))
                    .my(px(4.))
                    .px(px(8.))
                    .rounded(px(8.))
                    .bg(rgb(p.subtle))
                    .text_size(px(14.))
                    .text_color(rgb(p.text))
                    .child(text)
            }));
        if let Some(before) = s.conversation.next_before {
            chat = chat.child(
                row().justify_center().flex_shrink_0().child(
                    button(p, "older-messages", false)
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
            if s.memory.is_some() {
                return chat.into_any_element();
            }
            if let Some(card) = self.watch_standalone(cx) {
                return chat.child(card).into_any_element();
            }
            let (title, hint) = if s.history_loading {
                ("正在读取会话", "")
            } else if !s.ready || s.history_error.is_some() {
                ("暂无可读消息", "")
            } else if s.draft_discussion(cx).is_some() {
                ("标注已附上", "写下想核对的价位，或直接发送标注。")
            } else if s.remote.is_none() {
                ("从图表开始复盘", "")
            } else {
                return chat.into_any_element();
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
                            div()
                                .text_size(px(18.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .when(s.history_loading, |slot| {
                                    slot.child(loading_label("history-loading", title, p))
                                })
                                .when(!s.history_loading, |slot| slot.child(title)),
                        )
                        .when(!hint.is_empty(), |view| {
                            view.child(
                                div()
                                    .text_color(rgb(p.muted))
                                    .text_size(px(14.))
                                    .line_height(px(24.))
                                    .child(hint),
                            )
                        }),
                )
                .into_any_element();
        }
        let timeline = &s.timeline;
        if timeline.read(cx).reading_gutters != gutters {
            timeline.update(cx, |timeline, cx| {
                timeline.reading_gutters = gutters;
                cx.notify();
            });
        }
        // Give the timeline the whole pane so it can place the rail in its own strip.
        chat.child(
            div()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .ml(-gutters.0)
                .mr(-gutters.1)
                .child(timeline.clone()),
        )
        .into_any_element()
    }
    pub(super) fn message(&self, index: usize, n: usize, desktop: &Entity<Self>, cx: &App) -> Div {
        let p = Palette::get(cx);
        let m = &self.sessions[index].conversation.messages[n];
        let watch_before = self.watch_before_history(index, n, desktop, p);
        let study = self.study_card(index, m, desktop, p);
        let watch_after = self.watch_after_message(index, n, desktop, p);
        let reference = self.render_reference_target(
            index,
            n,
            m,
            crate::api::DialoguePart::Question,
            desktop,
            p,
        );
        let plain_question = m.http_identity().is_some()
            && m.text.as_ref().is_some_and(|text| !text.trim().is_empty())
            && m.reply_to.is_none()
            && m.audience.is_none()
            && m.discussion.is_none()
            && m.attachment.is_none()
            && !m.discussion_only
            && !m.attachment_unavailable
            && m.evidence.memories.is_empty()
            && reference.is_none();
        let (result, compact) = self
            .render_result(
                index,
                n,
                m,
                plain_question
                    && watch_before.is_none()
                    && study.is_none()
                    && watch_after.is_none(),
                desktop,
                cx,
            )
            .map_or((None, false), |(result, compact)| (Some(result), compact));
        let question_actions =
            self.render_message_actions(index, m, find::Part::Question, desktop, p);
        let (receipt_actions, question_actions) = if compact {
            (question_actions, None)
        } else {
            (None, question_actions)
        };
        let author = div()
            .min_w_0()
            .text_size(px(12.))
            .line_height(px(16.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgb(p.muted));
        let author = match &m.identity {
            Some(id) => window_button_probe!(author, format!("question-{}", id.event_ref))
                .id(id.event_ref)
                .child(if let Some(file) = &m.attachment {
                    format!("你 · 全文 {} · {} 行 · 仅讨论", file.name, file.line_count)
                } else if m.is_telegram() {
                    "你 · Telegram".to_owned()
                } else if m.discussion_only {
                    "你 · 仅讨论重答".to_owned()
                } else {
                    "你".to_owned()
                })
                .desktop_tip(Tooltip::text(format!("请求 {}", id.request_id)))
                .into_any_element(),
            None => author.child("你 · 仅本地").into_any_element(),
        };
        let mut message = div()
            .min_w_0()
            .max_w(relative(0.8))
            .flex()
            .flex_col()
            .items_start()
            .rounded(px(24.))
            .rounded_tr(px(4.))
            .bg(rgb(p.subtle))
            .px(px(13.))
            .pt(px(9.75))
            .pb(px(if compact { 6. } else { 9.75 }))
            .gap(px(if compact { 2. } else { 4.875 }))
            .when(self.is_question_target(index, m.id()), |bubble| {
                bubble.shadow(vec![
                    BoxShadow::new(px(0.), px(0.), rgb(p.focus).into()).spread_radius(px(1.)),
                ])
            });
        if m.identity.is_none() || m.attachment.is_some() || m.is_telegram() || m.discussion_only {
            message = message.child(author);
        } else {
            message = window_button_probe!(message.relative(), format!("question-{}", m.id()));
        }
        message = message
            .children(self.render_dialogue_reference(index, m, desktop, p))
            .children(dialogue_reference::render_forum_audience(
                m,
                self.personal == Some(index),
                p,
            ))
            .children(reference);
        if let Some(document) = m.question_document() {
            message = message.child(markdown_view::MarkdownText {
                id: format!("question-{}", m.id()).into(),
                document,
                scroll: self.sessions[index].conversation.scroll.clone(),
                find: self.sessions[index]
                    .find
                    .marks(m.id(), find::Part::Question, n),
                reply: false,
                origin: (desktop.downgrade(), m.id()),
                watch: false,
            });
        } else if m.text.is_none() && m.discussion.is_none() {
            message = message.child(div().text_color(rgb(p.muted)).child("原问题暂不可恢复"));
        }
        if let Some(discussion) = &m.discussion {
            let event = m.id();
            let context = format!("{}  {}", discussion.instrument, discussion.interval);
            for (k, &mark) in discussion.annotations.iter().enumerate() {
                let desktop = desktop.clone();
                let discussion = discussion.clone();
                message = message.child(
                    button(p, ("snapshot", n * 8 + k), false)
                        .justify_start()
                        .flex_col()
                        .items_start()
                        .w_full()
                        .min_w_0()
                        .flex_shrink_0()
                        .whitespace_normal()
                        .bg(rgb(p.subtle))
                        .h_auto()
                        .min_h(px(36.))
                        .py(px(8.))
                        .px_0()
                        .gap(px(4.))
                        .desktop_tip(Tooltip::text("打开历史快照"))
                        .child(
                            row()
                                .gap(px(4.))
                                .text_color(rgb(p.accent))
                                .child(glyph(
                                    include_bytes!("../../assets/candles.svg"),
                                    15.,
                                    p.accent,
                                ))
                                .child(context.clone()),
                        )
                        .child(
                            if discussion
                                .adjustments
                                .iter()
                                .any(|a| a.annotation_index == k)
                            {
                                adjustment_label(
                                    p,
                                    mark,
                                    self.sessions[index]
                                        .conversation
                                        .original_annotation(&discussion, k),
                                    false,
                                )
                            } else {
                                attachment_levels(p, mark)
                            },
                        )
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(move |_, window, cx| {
                            desktop.update(cx, |app, cx| {
                                if app.current == index {
                                    app.close_study_analysis(window, cx);
                                    app.open_snapshot(
                                        index,
                                        event,
                                        discussion.clone(),
                                        k,
                                        window,
                                        cx,
                                    );
                                }
                            });
                        }),
                );
            }
        }
        message =
            message.children(self.render_dialogue_evidence(index, m, receipt_actions, desktop, p));
        if m.attachment_unavailable {
            let notice = if m.discussion.is_some() {
                "部分标注无法在此图显示"
            } else {
                "原标注无法在此图显示"
            };
            message = message.child(div().text_color(rgb(p.muted)).child(notice));
        }
        div()
            .w_full()
            .flex()
            .flex_col()
            .items_end()
            .text_size(px(14.))
            .line_height(px(22.))
            .pt(px(8.))
            .pb(px(16.))
            .gap(px(if compact { 4. } else { 16. }))
            .children(watch_before)
            .when(
                m.text.is_some()
                    || m.discussion.is_some()
                    || order_proposals::order_view_ref(m).is_none(),
                |item| {
                    item.child(
                        div()
                            .w_full()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .items_end()
                            .gap(px(4.))
                            .group(conversation_actions::QUESTION_HOVER)
                            .child(message)
                            .children(question_actions),
                    )
                },
            )
            .children(result)
            .children(study)
            .children(watch_after)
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
        let p = Palette::get(cx);
        let desktop = cx.entity().downgrade();
        div()
            .id("chart-divider")
            .relative()
            .flex_shrink_0()
            .h_full()
            .w(DIVIDER)
            .cursor(CursorStyle::ResizeLeftRight)
            .tab_index(0)
            .role(Role::Splitter)
            .aria_label("调整对话与图表宽度")
            .aria_keyshortcuts("ArrowLeft ArrowRight")
            .desktop_tip(Tooltip::text("拖动分隔条 · ← / → 调整宽度"))
            .when(self.workspace.is_resizing(), |s| s.bg(rgb(p.accent_fill)))
            .hover(|s| s.bg(rgb(p.accent_hover)))
            .focus_visible(|s| s.bg(rgb(p.accent_hover)))
            .on_key_down(cx.listener(|app, event: &KeyDownEvent, window, cx| {
                if event.keystroke.modifiers.modified() {
                    return;
                }
                let step = match event.keystroke.key.as_str() {
                    "left" => px(24.),
                    "right" => px(-24.),
                    _ => return,
                };
                app.workspace
                    .adjust_chart_width(window.viewport_size().width, step);
                cx.stop_propagation();
                cx.notify();
            }))
            .child(div().absolute().left(px(4.)).w(px(1.)).h_full().bg(rgb(
                if self.workspace.is_resizing() {
                    p.focus
                } else {
                    p.border
                },
            )))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|app, e: &MouseDownEvent, window, cx| {
                    window.prevent_default();
                    app.workspace
                        .start_resize(window.viewport_size().width, e.position.x);
                    cx.notify();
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
                                        if app.workspace.is_resizing() {
                                            app.workspace.end_resize();
                                            cx.notify();
                                        }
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
                                    if app.workspace.is_resizing() {
                                        app.workspace.end_resize();
                                        cx.notify();
                                    }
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
        let p = Palette::get(cx);
        // Never present sample prices while resolving the initial online session.
        if self.initial_discovery {
            return div()
                .size_full()
                .bg(rgb(p.background))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .child(loading_label("session-startup", "正在连接会话…", p))
                .into_any_element();
        }
        if let Some(view) = self.render_research_skill(cx) {
            return view;
        }
        if let Some(view) = self.render_order_proposal(cx) {
            return view;
        }
        if let Some(view) = self.render_sample_replay(window, cx) {
            return view;
        }
        self.sync_workspace(cx);
        self.update_find(false, cx);
        let width = window.viewport_size().width;
        let now = std::time::Instant::now();
        self.workspace.fit_sidebar(
            width,
            self.sessions[self.current].is_personal(),
            self.navigation.resize_origin.is_some(),
            now,
        );
        if self
            .workspace
            .update_sidebar_transition(now, super::motion::is_motion_reduced(cx))
        {
            window.request_animation_frame();
        }
        let research_width = self.workspace.research_width(width);
        let analysis = if let Some(view) = self.render_study_analysis(research_width.is_some(), cx)
        {
            self.workspace.end_resize();
            self.sync_fill_target(Layout::Single(Pane::Chat), cx);
            let Some(panel_width) = research_width.filter(|_| !self.analysis_maximized()) else {
                return view;
            };
            Some((view, panel_width))
        } else {
            None
        };
        let docked = analysis.is_some();
        let layout = if docked
            || (self.sessions[self.current].is_personal()
                && !self.sessions[self.current].dock.personal_open)
        {
            Layout::Single(Pane::Chat)
        } else {
            self.workspace.layout(width)
        };
        if self.trade_replay.is_some() && !self.sessions[self.current].ready {
            self.exit_trade_replay(window, cx);
        }
        if !docked {
            self.sync_fill_target(layout, cx);
        }
        if let Some(replay) = &self.trade_replay {
            return self.render_trade_replay(replay, window.viewport_size().width, cx);
        }
        let content_width = self.workspace.content_width(width);
        let (left_gutter, right_gutter) = match layout {
            Layout::Single(Pane::Chat) => workspace::chat_gutters(
                content_width
                    - analysis
                        .as_ref()
                        .map_or(px(0.), |(_, width)| *width + DIVIDER),
            ),
            Layout::Split { chart_width } => {
                workspace::chat_gutters(content_width - chart_width - DIVIDER)
            }
            Layout::Single(Pane::Chart) if !self.workspace.is_composer_visible() => {
                (px(16.), px(16.))
            }
            Layout::Single(Pane::Chart) => (px(24.), px(24.)),
        };
        self.fit_composer(window, cx);
        self.refresh_agent_layer(cx);
        let panel_view = if !matches!(layout, Layout::Single(Pane::Chat)) {
            let scope_notice = |message: &'static str| {
                div()
                    .w_full()
                    .p(px(16.))
                    .text_size(px(13.))
                    .text_color(rgb(p.muted))
                    .child(message)
                    .into_any_element()
            };
            match self.dock_tab() {
                dock::Tab::Chart => None,
                dock::Tab::Watch => self.watch_panel(cx),
                dock::Tab::Plans => Some(
                    self.render_plans(cx)
                        .unwrap_or_else(|| scope_notice("请在已连接的交易会话中查看计划")),
                ),
                dock::Tab::Review => Some(
                    self.render_decision_review(cx)
                        .unwrap_or_else(|| scope_notice("请在已连接的交易会话中查看复盘")),
                ),
                dock::Tab::Research => Some(self.research_panel(cx).into_any_element()),
                dock::Tab::Accounts => Some(self.accounts_panel(cx).into_any_element()),
                dock::Tab::Outputs if self.sessions[self.current].dock.sources => {
                    Some(self.resources_panel(cx).into_any_element())
                }
                dock::Tab::Outputs => Some(self.outputs_panel(cx).into_any_element()),
                dock::Tab::Agents => Some(self.agents_panel(window, cx).into_any_element()),
                dock::Tab::Browser => Some(self.browser_panel(window, cx).into_any_element()),
                dock::Tab::SideChat => Some(self.side_chat_panel(window, cx).into_any_element()),
            }
        } else {
            None
        };
        let mut panel_view = panel_view;
        let chart_only = layout == Layout::Single(Pane::Chart) && panel_view.is_none();
        let content = if layout == Layout::Single(Pane::Chart) {
            panel_view
                .take()
                .unwrap_or_else(|| self.chart(content_width, cx))
        } else {
            self.chat((left_gutter, right_gutter), cx)
        };
        let mut body = row().flex_1().min_h_0().child(
            div()
                .flex_1()
                .min_w_0()
                .h_full()
                .flex()
                .flex_col()
                .gap(px(8.))
                .when(!chart_only, |pane| {
                    pane.pl(left_gutter).pr(right_gutter).pb(px(
                        if layout == Layout::Single(Pane::Chart) {
                            24.
                        } else {
                            13.
                        },
                    ))
                })
                .child(content)
                .when(docked || self.workspace.is_composer_visible(), |pane| {
                    let draft = (layout != Layout::Single(Pane::Chart))
                        .then(|| self.discussion_draft_panel(cx))
                        .flatten();
                    let composer = self.composer(window, cx);
                    if chart_only {
                        pane.child(
                            div()
                                .flex_shrink_0()
                                .pl(left_gutter)
                                .pr(right_gutter)
                                .pb(px(24.))
                                .child(composer),
                        )
                    } else {
                        pane.children(draft).child(composer)
                    }
                }),
        );
        if let Some((view, chart_width)) = analysis {
            body = body
                .child(
                    div()
                        .w(DIVIDER)
                        .h_full()
                        .flex_shrink_0()
                        .border_r_1()
                        .border_color(rgb(p.border)),
                )
                .child(
                    div()
                        .w(chart_width)
                        .h_full()
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(view),
                );
        } else if let Layout::Split { chart_width } = layout {
            body = body.child(self.divider(cx)).child(
                div()
                    .flex()
                    .flex_col()
                    .flex_shrink_0()
                    .w(chart_width)
                    .h_full()
                    .overflow_hidden()
                    .child(panel_view.unwrap_or_else(|| self.chart(chart_width, cx))),
            );
        } else {
            self.workspace.end_resize();
        }
        let workspace = row()
            .relative()
            .size_full()
            .bg(rgb(p.background))
            .font(Font {
                fallbacks: Some(FontFallbacks::from_fonts(vec![
                    "PingFang SC".into(),
                    "Noto Sans CJK SC".into(),
                ])),
                ..font(cx.theme().font_family.clone())
            })
            .text_size(UI_SIZE)
            .text_color(rgb(p.text))
            .child(self.sidebar(window, cx))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(self.header(width, layout, docked, window, cx))
                    .child(body),
            )
            .when(!self.workspace.is_chart_focused(), |r| {
                r.child(self.sidebar_chrome(window, cx))
            })
            .children(self.navigation_overlay(window, cx))
            .children(self.settings_dialog(cx));
        self.navigation_actions(div().size_full(), cx)
            .when(!ely_core::primitives::lent(window, cx), |root| {
                root.key_context("HrafnDesktop")
            })
            .on_action(cx.listener(move |app, _: &dock::OpenBrowser, window, cx| {
                if app.is_settings_open()
                    || app.is_session_navigation_open()
                    || app.sessions[app.current].find.is_overlay_open()
                {
                    return;
                }
                if app.sessions[app.current].studies.analysis_open() {
                    app.close_study_analysis(window, cx);
                } else if layout != Layout::Single(Pane::Chat)
                    && app.dock_tab() == dock::Tab::Browser
                {
                    app.close_dock(window, cx);
                    return;
                }
                app.open_dock(dock::Tab::Browser, window, cx);
            }))
            .on_action(cx.listener(|app, _: &dock::ToggleDockFill, window, cx| {
                app.toggle_dock_fill(window, cx)
            }))
            .on_action(
                cx.listener(|app, _: &appearance::OpenAppearance, _, cx| app.open_appearance(cx)),
            )
            .on_key_down(cx.listener(|app, event: &KeyDownEvent, window, cx| {
                if ely_core::primitives::lent(window, cx) {
                    return;
                }
                if app.archive_shortcut(event, window, cx)
                    || app.prompt_stash_shortcut(event, window, cx)
                    || app.redirect_composer_input(event, window, cx)
                    || (event.keystroke.key == "escape"
                        && !app.sessions[app.current].find.open
                        && app.close_watch_if_open(cx))
                {
                    cx.stop_propagation();
                } else {
                    app.conversation_key(event, window, cx);
                }
            }))
            .child(
                FocusScope::new(&self.focus)
                    .root()
                    .size_full()
                    .child(workspace),
            )
            .into_any_element()
    }
}
