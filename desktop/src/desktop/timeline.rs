use crate::desktop::tooltip::{Tooltip, TooltipExt};
progress_replay!({
    use super::replay::{PaintedKind, paint_probe};
});
use super::{
    layout::{button, row},
    markdown_view::MarkdownText,
    *,
};
use crate::api::MessageState;
use gpui::prelude::FluentBuilder;
mod turns;

pub(super) struct Timeline {
    desktop: WeakEntity<Desktop>,
    session: usize,
    pub(super) reading_gutters: (Pixels, Pixels),
    turn_preview: Option<Uuid>,
    unseen_updates: bool,
}

impl Timeline {
    pub fn new(desktop: WeakEntity<Desktop>, session: usize) -> Self {
        Self {
            desktop,
            session,
            reading_gutters: (px(0.), px(0.)),
            turn_preview: None,
            unseen_updates: false,
        }
    }
}

impl Render for Timeline {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::get(cx);
        let mut body = div().flex().flex_col().size_full().min_h_0().min_w_0();
        let Some(desktop) = self.desktop.upgrade() else {
            return body;
        };
        let index = self.session;
        let session = &desktop.read(cx).sessions[index];
        let scroll = session.conversation.scroll.clone();
        let disconnected = session.result_poll.disconnected && session.history_error.is_none();
        let following = scroll.is_following_tail();
        // Opening evidence may resize the list. Pausing follow during a selection
        // must leave the text under the pointer at its original position.
        let evidence_open = session
            .conversation
            .messages
            .iter()
            .any(|m| m.evidence_open || m.web_source_open.is_some());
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
        let turn_rail = self.turn_rail(&desktop, cx);
        let (left, right) = self.reading_gutters;
        body = body.child(
            div()
                .relative()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .when(evidence_open, |area| area.pb(px(40.)))
                .child(
                    list(scroll.clone(), move |row, _, cx| {
                        desktop
                            .read(cx)
                            .message(index, row, &desktop, cx)
                            .into_any_element()
                    })
                    .flex_1()
                    .min_h_0()
                    .min_w_0()
                    .pl(left)
                    .pr(right),
                )
                .children(turn_rail),
        );
        if disconnected || !following {
            body = body.child(
                row()
                    .flex_shrink_0()
                    .pl(left)
                    .pr(right)
                    .pt(px(4.))
                    .flex_col()
                    .gap(px(5.))
                    .justify_center()
                    .children(disconnected.then(|| {
                        let notice = div()
                            .relative()
                            .rounded(px(8.))
                            .px(px(8.))
                            .py(px(4.))
                            .bg(rgb(p.subtle))
                            .text_color(rgb(p.muted))
                            .child("连接中断 · 正在重连");
                        progress_replay!({
                            let notice =
                                notice.child(paint_probe(PaintedKind::Reconnecting, "正在重连"));
                        });
                        notice
                    }))
                    .children((!following).then(|| {
                        let label = if self.unseen_updates {
                            "有新内容 · 回到底部"
                        } else {
                            "回到底部"
                        };
                        let follow = button(p, "follow-reply", false)
                            .relative()
                            .h(px(40.))
                            .min_w(px(40.))
                            .text_size(px(12.))
                            .on_mouse_down(MouseButton::Left, |_, window, _| {
                                window.prevent_default()
                            })
                            .bg(rgb(p.surface))
                            .border_1()
                            .border_color(rgb(p.border))
                            .rounded_full()
                            .shadow_xs()
                            .aria_label(label)
                            .desktop_tip(Tooltip::text(label))
                            .child(row().size(px(24.)).justify_center().child(
                                super::layout::glyph(
                                    include_bytes!("../../assets/arrow-down.svg"),
                                    17.,
                                    p.text,
                                ),
                            ))
                            .when(self.unseen_updates, |b| b.child("有新内容"));
                        progress_replay!({
                            let follow = follow.child(paint_probe(PaintedKind::Follow, label));
                        });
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
        row_index: usize,
        message: &Message,
        plain_question: bool,
        desktop: &Entity<Self>,
        cx: &App,
    ) -> Option<(Div, bool)> {
        let id = message.identity.as_ref()?;
        let p = Palette::get(cx);
        let reference = self.render_reference_target(
            index,
            row_index,
            message,
            crate::api::DialoguePart::Reply,
            desktop,
            p,
        );
        let activity = super::activity::tool_activity(index, message, desktop, p);
        let proposal = self.render_order_proposal_entry(index, message, desktop, p);
        let sources = self.render_web_sources(index, message, desktop, p);
        let research = self.render_research_skill_entry(index, message, desktop, p);
        let watch_links = self.watch_result_links(index, row_index, desktop, p);
        let mut drawing_links = self
            .chart_drawing_links(index, id.event_ref, desktop, p)
            .peekable();
        let study_links = self.study_links(index, message, desktop, p);
        let mut actions =
            self.render_message_actions(index, message, find::Part::Reply, desktop, p);
        // Keep the same action slots while streaming and after the handoff.
        // Switching to compact layout only on completion moves both messages.
        let answering =
            matches!(message.state, MessageState::Pending) && message.progress.preview().is_some();
        let compact = plain_question
            && (answering
                || matches!(&message.state, MessageState::Reply { text, .. } if !text.trim().is_empty()))
            && !message.has_hidden_reply()
            && reference.is_none()
            && activity.is_none()
            && proposal.is_none()
            && sources.is_none()
            && research.is_none()
            && watch_links.is_empty()
            && drawing_links.peek().is_none()
            && study_links.is_none();
        let author = window_button_probe!(row(), format!("reply-{}", id.event_ref))
            .min_w_0()
            .min_h(px(24.))
            .gap(px(8.))
            .text_color(rgb(p.text))
            .text_size(px(13.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(self.render_reply_avatar(index, cx))
            .child(if message.is_telegram() {
                "Hrafn · Telegram"
            } else {
                "Hrafn"
            })
            .when(answering, |author| {
                author.child(
                    div()
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .font_weight(FontWeight::NORMAL)
                        .text_color(rgb(p.accent))
                        .child("正在回答…"),
                )
            });
        let header = if compact {
            row()
                .justify_between()
                .flex_wrap()
                .child(author)
                .children(actions.take().map(|bar| bar.self_center()))
        } else {
            author
        };
        let mut result = div()
            .group(conversation_actions::REPLY_HOVER)
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            // The header controls and the first line already include vertical padding.
            .gap(px(if compact { 0. } else { 8. }))
            .child(header)
            .children(reference);
        let status = match &message.state {
            MessageState::Received => Some("已收件 · 等待处理"),
            MessageState::Pending if answering || activity.is_some() => None,
            MessageState::Pending => Some("处理中"),
            MessageState::Unavailable => Some("当前无法读取回复"),
            MessageState::Failed { notice } => Some(notice.as_deref().unwrap_or("处理失败")),
            MessageState::NoReply => Some("已处理 · 无正文回复"),
            MessageState::Withdrawn => Some("已撤回"),
            MessageState::Reply { .. } | MessageState::Stopped { .. } => None,
        };
        if let Some(status) = status {
            result = result.child(
                div()
                    .text_size(px(12.))
                    .line_height(px(18.))
                    .text_color(rgb(match message.state {
                        MessageState::Failed { .. } | MessageState::Unavailable => p.negative,
                        MessageState::Pending | MessageState::Received => p.accent,
                        _ => p.muted,
                    }))
                    .child(status.to_owned()),
            );
        }
        if matches!(message.state, MessageState::Stopped { .. }) {
            result = result.child(self.render_stopped_text(index, message, desktop, p));
        }
        result = result.children(activity);
        let active_observations = if message.has_hidden_reply() {
            self.sessions[index]
                .watch
                .active_observation_count(id.event_ref, id.seq)
        } else {
            0
        };
        if active_observations > 0 {
            result = result.child(div().text_size(px(14.)).text_color(rgb(p.muted))
                .child(format!("这条消息关联的观察有 {active_observations} 项仍在跟进。原回复已隐藏，最新状态见「跟进」。")));
        } else {
            if let Some(document) = message.reply_document() {
                result = result.child(MarkdownText {
                    id: format!("reply-{}", id.event_ref).into(),
                    document,
                    scroll: self.sessions[index].conversation.scroll.clone(),
                    find: self.sessions[index].find.marks(
                        message.id(),
                        find::Part::Reply,
                        row_index,
                    ),
                    reply: true,
                    origin: (desktop.downgrade(), message.id()),
                    watch: false,
                });
            }
            result = result
                .children(proposal)
                .children(sources)
                .children(research);
        }
        Some((
            result
                .children(watch_links)
                .children(drawing_links)
                .children(study_links)
                .children(actions),
            compact,
        ))
    }
}
