#[cfg(feature = "progress-replay")]
use super::replay::{PaintedKind, paint_probe};
use super::{
    layout::{button, raven, row},
    selection::MessageText,
    *,
};
use crate::api::{MessageState, ToolStatus};

pub(super) struct Timeline {
    desktop: WeakEntity<Desktop>,
    session: usize,
    unseen_updates: bool,
}

impl Timeline {
    pub fn new(desktop: WeakEntity<Desktop>, session: usize) -> Self {
        Self {
            desktop,
            session,
            unseen_updates: false,
        }
    }
}

impl Render for Timeline {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::get(cx);
        let mut body = div()
            .relative()
            .flex()
            .flex_col()
            .size_full()
            .min_h_0()
            .min_w_0();
        let Some(desktop) = self.desktop.upgrade() else {
            return body;
        };
        let index = self.session;
        let session = &desktop.read(cx).sessions[index];
        let scroll = session.conversation.scroll.clone();
        let disconnected = session.result_poll.disconnected && session.history_error.is_none();
        let following = scroll.is_following_tail();
        if following {
            self.unseen_updates = false;
        }
        let desktop_on_wheel = self.desktop.clone();
        let timeline = cx.weak_entity();
        scroll.set_scroll_handler(move |event, _, cx| {
            if !event.is_following_tail {
                let desktop = desktop_on_wheel.clone();
                let timeline = timeline.clone();
                // GPUI holds a borrow of ListState while dispatching this callback.
                cx.defer(move |cx| {
                    if let Some(desktop) = desktop.upgrade() {
                        desktop.read(cx).sessions[index]
                            .conversation
                            .scroll
                            .set_follow_mode(FollowMode::Normal);
                    }
                    let _ = timeline.update(cx, |_, cx| cx.notify());
                });
            }
        });
        body = body.child(
            list(scroll.clone(), move |row, _, cx| {
                desktop
                    .read(cx)
                    .message(index, row, &desktop, p)
                    .into_any_element()
            })
            .flex_1()
            .min_h_0()
            .min_w_0()
            .px(px(4.)),
        );
        if disconnected || !following {
            body = body.child(
                row()
                    .absolute()
                    .left_0()
                    .right_0()
                    .bottom(px(8.))
                    .px(px(8.))
                    .justify_between()
                    .child(if disconnected {
                        let notice = div()
                            .relative()
                            .rounded(px(8.))
                            .px(px(8.))
                            .py(px(4.))
                            .bg(rgb(p.subtle))
                            .text_color(rgb(p.muted))
                            .child("连接中断 · 正在重连");
                        #[cfg(feature = "progress-replay")]
                        let notice =
                            notice.child(paint_probe(PaintedKind::Reconnecting, "正在重连"));
                        notice
                    } else {
                        div()
                    })
                    .children((!following).then(|| {
                        let label = if self.unseen_updates {
                            "有新内容 · 回到底部"
                        } else {
                            "回到底部"
                        };
                        let follow = button(p, "follow-reply", true)
                            .relative()
                            .bg(rgb(p.surface))
                            .border_1()
                            .border_color(rgb(p.border))
                            .rounded_full()
                            .shadow_xs()
                            .child("↓")
                            .child(label);
                        #[cfg(feature = "progress-replay")]
                        let follow = follow.child(paint_probe(PaintedKind::Follow, label));
                        follow.on_click(cx.listener(move |timeline, _, _, cx| {
                            scroll.set_follow_mode(FollowMode::Tail);
                            timeline.unseen_updates = false;
                            cx.notify();
                        }))
                    })),
            );
        }
        body
    }
}

impl Desktop {
    pub(super) fn invalidate_timeline(&self, index: usize, cx: &mut Context<Self>) {
        self.sessions[index]
            .timeline
            .update(cx, |_, cx| cx.notify());
    }

    pub(super) fn mark_timeline_content_changed(&self, index: usize, cx: &mut Context<Self>) {
        let session = &self.sessions[index];
        session.timeline.update(cx, |timeline, cx| {
            timeline.unseen_updates |= !session.conversation.scroll.is_following_tail();
            cx.notify();
        });
    }

    pub(super) fn render_result(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Div {
        let Some(id) = &message.identity else {
            return div();
        };
        let mut result = div().w_full().min_w_0().flex().flex_col().gap(px(8.));
        let text: Option<SharedString> = match &message.state {
            MessageState::Reply { text } => Some(text.clone().into()),
            _ => message.progress.preview().cloned(),
        };
        result = result.child(
            row()
                .gap(px(6.))
                .text_color(rgb(p.text))
                .text_size(px(14.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(raven(p, 21.))
                .child("Hrafn"),
        );
        let status = match &message.state {
            MessageState::Received => Some("已收件 · 等待处理"),
            MessageState::Pending => Some("处理中"),
            MessageState::Unavailable => Some("当前无法读取回复"),
            MessageState::Failed { notice } => Some(notice.as_deref().unwrap_or("处理失败")),
            MessageState::NoReply => Some("已处理 · 无正文回复"),
            MessageState::Withdrawn => Some("已撤回"),
            MessageState::Reply { .. } => None,
        };
        if let Some(status) = status {
            result = result.child(
                div()
                    .text_size(px(13.))
                    .line_height(px(20.))
                    .text_color(rgb(match message.state {
                        MessageState::Failed { .. } | MessageState::Unavailable => p.negative,
                        MessageState::Pending | MessageState::Received => p.accent,
                        _ => p.muted,
                    }))
                    .child(status.to_owned()),
            );
        }
        if let Some(latest) = message
            .progress
            .tools
            .iter()
            .rev()
            .find(|tool| tool.status == ToolStatus::Running)
            .or_else(|| message.progress.tools.last())
        {
            let event = id.event_ref;
            let desktop = desktop.clone();
            let expanded = message.progress.expanded;
            let summary = format!(
                "{} {} · {}{}",
                if expanded { "▾" } else { "▸" },
                latest.label().unwrap_or_default(),
                tool_status(latest.status),
                if message.progress.tools.len() > 1 {
                    format!(" · {} 个调用", message.progress.tools.len())
                } else {
                    String::new()
                }
            );
            let tone = match latest.status {
                ToolStatus::Running => p.accent,
                ToolStatus::Succeeded => p.positive,
                ToolStatus::Failed | ToolStatus::ResponseLost => p.negative,
            };
            let activity = button(p, format!("activity-{event}"), false)
                .relative()
                .role(Role::Button)
                .aria_expanded(expanded)
                .h(px(28.))
                .bg(rgb(p.subtle))
                .gap(px(7.))
                .child(div().size(px(6.)).rounded_full().bg(rgb(tone)))
                .child(summary.clone());
            #[cfg(feature = "progress-replay")]
            let activity = activity.child(paint_probe(PaintedKind::Tool, summary));
            result = result.child(
                row().child(
                    activity
                        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                        .on_click(move |_, _, cx| {
                            desktop.update(cx, |app, cx| {
                                if app.current == index
                                    && app.sessions[index].conversation.toggle_activity(event)
                                {
                                    app.invalidate_timeline(index, cx);
                                }
                            });
                        }),
                ),
            );
            if expanded {
                for tool in &message.progress.tools {
                    let started = jiff::Timestamp::from_millisecond(tool.started_at_ms)
                        .map(|time| format!("{} UTC", time.strftime("%H:%M:%S")))
                        .unwrap_or_default();
                    let duration = tool
                        .finished_at_ms
                        .map(|end| {
                            format!(" · {} ms", end.saturating_sub(tool.started_at_ms).max(0))
                        })
                        .unwrap_or_default();
                    let label = format!(
                        "{} · {} · {started}{duration}",
                        tool.label().unwrap_or_default(),
                        tool_status(tool.status)
                    );
                    let detail = div()
                        .relative()
                        .ml(px(11.))
                        .pl(px(12.))
                        .border_l_1()
                        .border_color(rgb(p.border))
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .text_color(rgb(p.muted))
                        .child(label.clone());
                    #[cfg(feature = "progress-replay")]
                    let detail = detail.child(paint_probe(PaintedKind::Detail, label));
                    result = result.child(detail);
                }
            }
        }
        if let Some(text) = text {
            result = result.child(MessageText {
                id: format!("reply-{}", id.event_ref).into(),
                text,
                scroll: self.sessions[index].conversation.scroll.clone(),
                bold: true,
            });
        }
        result
    }
}

fn tool_status(status: ToolStatus) -> &'static str {
    match status {
        ToolStatus::Running => "运行中",
        ToolStatus::Succeeded => "已完成",
        ToolStatus::Failed => "失败",
        ToolStatus::ResponseLost => "结果未收到",
    }
}
