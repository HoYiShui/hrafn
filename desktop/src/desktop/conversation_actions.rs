use super::{
    find::Part,
    layout::{button, row},
    *,
};
use crate::api::MessageState;

pub(super) const QUESTION_HOVER: &str = "question-actions";
pub(super) const REPLY_HOVER: &str = "reply-actions";

pub(super) fn copy_text(cx: &mut App, text: String) {
    progress_replay!({
        super::replay::copy_text(cx, text);
    } else { cx.write_to_clipboard(ClipboardItem::new_string(text)); });
}

#[derive(Default)]
pub(super) struct ConversationActions {
    pub resume_draft_focus: bool,
    panel: Option<DiscussionPanel>,
    notice: Option<&'static str>,
}

enum DiscussionPanel {
    Confirm {
        source: Uuid,
        previous: Option<DiscussionDraft>,
    },
    Draft(DiscussionDraft),
}

struct DiscussionDraft {
    field: Entity<TextInput>,
    attachment: Option<Discussion>,
    request: Option<Uuid>,
    error: Option<String>,
}

impl DiscussionDraft {
    fn reply<'a>(&self, session: &'a Session) -> Option<&'a Message> {
        let request = self.request?.to_string();
        session.conversation.messages.iter().rev().find(|message| {
            message
                .identity
                .as_ref()
                .is_some_and(|identity| identity.request_id == request)
        })
    }

    fn has_answering_request(&self, session: &Session, text: &str) -> bool {
        self.reply(session).is_some_and(|message| {
            message.text.as_deref() == Some(text)
                && (message.state.is_pending()
                    || matches!(message.state, MessageState::Reply { .. }))
        })
    }
}

impl ConversationActions {
    pub fn draft_field(&self) -> Option<&Entity<TextInput>> {
        match self.panel.as_ref()? {
            DiscussionPanel::Draft(draft) => Some(&draft.field),
            DiscussionPanel::Confirm { .. } => None,
        }
    }
}

#[derive(Clone, Copy)]
enum MessageAction {
    Copy,
    Quote,
    Regenerate,
}

impl Desktop {
    pub(super) fn message_actions(
        &self,
        index: usize,
        message: &Message,
        part: Part,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Stateful<Div> {
        let group = match part {
            Part::Question => QUESTION_HOVER,
            Part::Reply => REPLY_HOVER,
        };
        let id = message.id();
        let has_text = match part {
            Part::Question => message.question_document().is_some(),
            Part::Reply => message.reply_document().is_some(),
        };
        let regenerate = !self.sessions[index].is_personal()
            && !message.is_telegram()
            && part == Part::Reply
            && !message.state.is_pending()
            && (message.question_document().is_some() || message.discussion.is_some());
        let mut actions = row()
            .id((ElementId::from(group), SharedString::from(id.to_string())))
            .gap(px(2.))
            .flex_shrink_0();
        actions.style().visibility = Some(Visibility::Hidden);
        actions = actions.group_hover(group, |mut style| {
            style.visibility = Some(Visibility::Visible);
            style
        });
        for (action, key, label) in [
            (MessageAction::Copy, "copy", "复制原文"),
            (MessageAction::Quote, "quote", "引用"),
            (MessageAction::Regenerate, "regenerate", "再生成"),
        ] {
            let enabled = match action {
                MessageAction::Copy => has_text,
                MessageAction::Quote => has_text && self.sessions[index].continuity.can_edit(),
                MessageAction::Regenerate => regenerate,
            };
            if enabled {
                let desktop = desktop.clone();
                let control = compact_button(p, format!("{group}-{key}-{id}"), label).on_click(
                    move |_, window, cx| {
                        desktop.update(cx, |app, cx| {
                            app.apply_message_action(index, id, part, action, window, cx)
                        });
                    },
                );
                actions = actions.child(control);
            }
        }
        actions
    }

    fn apply_message_action(
        &mut self,
        index: usize,
        id: Uuid,
        part: Part,
        action: MessageAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if index != self.current {
            return;
        }
        let session = &mut self.sessions[index];
        let Some(message) = session
            .conversation
            .messages
            .iter()
            .find(|message| message.id() == id)
        else {
            return;
        };
        if matches!(action, MessageAction::Regenerate) {
            if session.is_personal()
                || message.is_telegram()
                || message.state.is_pending()
                || (message.text.is_none() && message.discussion.is_none())
            {
                return;
            }
            let previous = match session.message_actions.panel.take() {
                Some(DiscussionPanel::Draft(field)) => Some(field),
                Some(DiscussionPanel::Confirm { previous, .. }) => previous,
                None => None,
            };
            session.message_actions.panel = Some(DiscussionPanel::Confirm {
                source: id,
                previous,
            });
            cx.notify();
            return;
        }
        let document = match part {
            Part::Question => message.question_document(),
            Part::Reply => message.reply_document(),
        };
        let Some(document) = document else {
            return;
        };
        if matches!(action, MessageAction::Copy) {
            copy_text(cx, document.source.to_string());
            return;
        }
        if !session.continuity.can_edit() || !self.workspace.is_composer_visible() {
            return;
        }
        let field = session.field.read(cx);
        if field.edits().1 {
            return;
        }
        let draft = field.committed();
        let remaining = 4096usize.saturating_sub(draft.encode_utf16().count());
        let author = match part {
            Part::Question if message.is_telegram() => "你在 Telegram 的问题",
            Part::Reply if message.is_telegram() => "Hrafn 在 Telegram 的回答",
            Part::Question => "你的历史问题",
            Part::Reply => "Hrafn 的历史回答",
        };
        let chart_citation = message
            .identity
            .as_ref()
            .filter(|_| {
                !message.is_telegram() && message.discussion.is_some() && !session.is_personal()
            })
            .map(|identity| format!("> 原图引用 {}\n", identity.event_ref));
        let quote = chart_citation
            .as_ref()
            .and_then(|citation| {
                let available = remaining.checked_sub(citation.encode_utf16().count())?;
                let mut quote = build_quote(&document.text, author, !draft.is_empty(), available)?;
                quote.insert_str(quote.len() - 1, citation);
                Some(quote)
            })
            .or_else(|| build_quote(&document.text, author, !draft.is_empty(), remaining));
        session.message_actions.notice = quote
            .is_none()
            .then_some("当前草稿接近长度上限，无法加入引用");
        if let Some(quote) = quote {
            let end = draft.len();
            session.field.update(cx, |field, cx| {
                field.select(end..end, cx);
                field.insert(&quote, cx);
            });
            self.sync_draft(index, cx);
        }
        self.focus_composer(window, cx);
        cx.notify();
    }

    fn confirm_discussion_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = &mut self.sessions[self.current];
        let Some(DiscussionPanel::Confirm { source, .. }) = &session.message_actions.panel else {
            return;
        };
        let Some(message) = session.conversation.messages.iter().find(|message| {
            message.id() == *source && !message.is_telegram() && !message.state.is_pending()
        }) else {
            self.cancel_discussion_draft(cx);
            return;
        };
        let text = build_discussion_draft(message);
        let field = cx.new(|cx| {
            let mut field = TextInput::new(window, cx)
                .multi_line(3, 6)
                .label("仅讨论草稿");
            field.set_text(text, cx);
            field
        });
        window.focus(&field.read(cx).focus().clone(), cx);
        cx.observe(&field, |_, _, cx| cx.notify()).detach();
        session.message_actions.panel = Some(DiscussionPanel::Draft(DiscussionDraft {
            field,
            attachment: message.discussion.clone(),
            request: None,
            error: None,
        }));
        cx.notify();
    }

    fn send_discussion_draft(&mut self, cx: &mut Context<Self>) {
        let index = self.current;
        let session = &self.sessions[index];
        let Some(DiscussionPanel::Draft(draft)) = &session.message_actions.panel else {
            return;
        };
        let field = draft.field.read(cx);
        let text = field.committed().trim();
        if !session.can_send_discussion()
            || field.edits().1
            || draft.has_answering_request(session, text)
        {
            return;
        }
        let body = if text.is_empty() {
            Err("请先填写要重新回答的问题".into())
        } else {
            build_request(text, draft.attachment.as_ref(), None).map(|mut body| {
                body["discussion_only"] = json!(true);
                body.to_string()
            })
        };
        let (request, error) = match body {
            Ok(body) => (self.queue_discussion_submission(index, body, cx), None),
            Err(error) => (None, Some(error)),
        };
        if let Some(DiscussionPanel::Draft(draft)) = &mut self.sessions[index].message_actions.panel
        {
            if request.is_some() {
                draft.request = request;
            }
            draft.error = error;
        }
        cx.notify();
    }

    fn cancel_discussion_draft(&mut self, cx: &mut Context<Self>) {
        let panel = &mut self.sessions[self.current].message_actions.panel;
        if let Some(DiscussionPanel::Confirm { previous, .. }) = panel.take() {
            *panel = previous.map(DiscussionPanel::Draft);
        }
        cx.notify();
    }

    pub(super) fn discussion_draft_panel(&self, cx: &Context<Self>) -> Option<Div> {
        let p = Palette::get(cx);
        let session = &self.sessions[self.current];
        let panel = session.message_actions.panel.as_ref()?;
        let section = div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .rounded(px(12.))
            .bg(rgb(p.subtle))
            .border_1()
            .border_color(rgb(p.border))
            .px(px(12.))
            .py(px(9.))
            .flex()
            .flex_col()
            .gap(px(5.))
            .text_size(px(12.))
            .text_color(rgb(p.muted));
        Some(match panel {
            DiscussionPanel::Confirm { previous, .. } => {
                section
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(p.text))
                            .child("从原问题生成仅讨论草稿？"),
                    )
                    .child(div().child(if previous.is_some() {
                        "确认后替换当前仅讨论草稿。普通输入框中的草稿保留。"
                    } else {
                        "草稿保留可读取的原始语境，供编辑和复制。此操作不会发送消息。"
                    }))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(5.))
                            .justify_end()
                            .child(compact_button(p, "cancel-regenerate", "取消").on_click(
                                cx.listener(|app, _, _, cx| app.cancel_discussion_draft(cx)),
                            ))
                            .child(
                                compact_button(p, "confirm-regenerate", "生成讨论草稿")
                                    .text_color(rgb(p.accent))
                                    .on_click(cx.listener(|app, _, window, cx| {
                                        app.confirm_discussion_draft(window, cx)
                                    })),
                            ),
                    )
            }
            DiscussionPanel::Draft(draft) => {
                let field = &draft.field;
                let copy = field.clone();
                let editor = field.read(cx);
                let can_send = session.can_send_discussion()
                    && !editor.edits().1
                    && !draft.has_answering_request(session, editor.committed().trim());
                let notice = draft.error.as_deref().unwrap_or_else(|| {
                    if session.remote.is_none() {
                        "连接 Hrafn 后可以重新回答。"
                    } else if !session.can_send_discussion() {
                        "等待连接会话，可继续编辑草稿。"
                    } else if let Some(message) = draft.reply(session) {
                        match message.state {
                            MessageState::Reply { .. } => "新回答已加入对话。",
                            MessageState::Received | MessageState::Pending => {
                                "已收到重答请求，等待新回答。"
                            }
                            _ => "本次重答未取得回答，可编辑后再试。",
                        }
                    } else if draft.request.is_some() {
                        "重答收件状态见下方发送记录。"
                    } else {
                        "可编辑后发送。重答仅用于讨论。"
                    }
                });
                section
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(p.text))
                            .child("仅讨论草稿"),
                    )
                    .child(notice.to_owned())
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .rounded(px(6.))
                            .bg(rgb(p.surface))
                            .px(px(6.))
                            .child(field.clone()),
                    )
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(5.))
                            .justify_end()
                            .child(
                                compact_button(p, "close-discussion-draft", "关闭").on_click(
                                    cx.listener(|app, _, window, cx| {
                                        app.sessions[app.current].message_actions.panel = None;
                                        app.focus_composer(window, cx);
                                        cx.notify();
                                    }),
                                ),
                            )
                            .child(
                                compact_button(p, "copy-discussion-draft", "复制草稿")
                                    .text_color(rgb(p.accent))
                                    .on_click(move |_, _, cx| {
                                        copy_text(cx, copy.read(cx).committed().to_owned());
                                    }),
                            )
                            .child(if can_send {
                                compact_button(p, "send-discussion-draft", "重新回答")
                                    .text_color(rgb(p.accent))
                                    .on_click(
                                        cx.listener(|app, _, _, cx| app.send_discussion_draft(cx)),
                                    )
                            } else {
                                compact_button(p, "send-discussion-draft", "重新回答")
                                    .opacity(0.5)
                                    .cursor_default()
                            }),
                    )
            }
        })
    }

    pub(super) fn message_action_notice(&self) -> Option<&'static str> {
        self.sessions[self.current].message_actions.notice
    }
}

impl Session {
    fn can_send_discussion(&self) -> bool {
        !self.is_personal()
            && self.remote.is_some()
            && self.ready
            && self.continuity.online().is_some()
    }
}

pub(super) fn compact_button(
    p: &'static Palette,
    id: impl Into<ElementId>,
    label: &'static str,
) -> Stateful<Div> {
    let control = button(p, id, false)
        .relative()
        .h(px(25.))
        .px(px(6.))
        .text_size(px(11.))
        .role(Role::Button)
        .aria_label(label)
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .child(label);
    progress_replay!({
        let control = control.child(super::replay::paint_probe(
            super::replay::PaintedKind::ChatControl,
            label,
        ));
    });
    control
}

fn build_quote(text: &str, author: &str, append: bool, available: usize) -> Option<String> {
    let mut quote = format!(
        "{}> 引用{author}（仅作上下文）\n",
        if append { "\n\n" } else { "" }
    );
    let content = text
        .replace('\0', "�")
        .lines()
        .map(|line| format!("> {line}\n"))
        .collect::<String>();
    let marker = "…（引用已截短）\n";
    let available = available.checked_sub(quote.encode_utf16().count() + 1)?;
    if content.encode_utf16().count() <= available {
        quote.push_str(&content);
    } else {
        let mut remaining = available.checked_sub(marker.encode_utf16().count())?;
        if remaining < 3 {
            return None;
        }
        for ch in content.chars() {
            if ch.len_utf16() > remaining {
                break;
            }
            remaining -= ch.len_utf16();
            quote.push(ch);
        }
        quote.push_str(marker);
    }
    quote.push('\n');
    Some(quote)
}

fn build_discussion_draft(message: &Message) -> String {
    let prompt = "请重新回答下面的问题。仅作讨论，请勿提交、修改或撤销任何订单，也不要变更观察。";
    let mut context_text = String::new();
    if let Some(context) = &message.discussion {
        let cutoff = jiff::Timestamp::from_millisecond(context.as_of_ms)
            .map(|time| time.to_string())
            .unwrap_or_else(|_| context.as_of_ms.to_string());
        // The original drawing coordinates travel in the structured attachment.
        // Keep this editable quote short, even with all eight marks attached.
        context_text.push_str(&format!(
            "\n> 原图 {} {} · 行情截止 {}\n",
            context.instrument, context.interval, cutoff
        ));
        for annotation in &context.annotations {
            let label = match annotation {
                Annotation::Horizontal { price, .. } => format!("水平线 {price}"),
                Annotation::Trend {
                    start_price,
                    end_price,
                    ..
                } => format!("趋势线 {start_price} → {end_price}"),
                Annotation::Rectangle {
                    start_price,
                    end_price,
                    ..
                } => format!("矩形 {start_price} 至 {end_price}"),
                Annotation::Fibonacci(fib) => format!(
                    "斐波那契回撤 {} · 100% {} → 0% {}",
                    fib.direction_label(),
                    fib.start_price,
                    fib.end_price
                ),
                Annotation::Channel(c) => format!(
                    "平行通道 · 上沿 {} → {} · 下沿 {} → {}",
                    c.upper_start_price, c.upper_end_price, c.lower_start_price, c.lower_end_price
                ),
                Annotation::Position(pos) => format!(
                    "{} · 入场 {} · 止盈 {} · 止损 {} · 收益/风险 {}",
                    pos.direction.label(),
                    pos.entry,
                    pos.take_profit,
                    pos.stop_loss,
                    pos.reward_risk_label()
                ),
            };
            context_text.push_str(&format!("> {label}\n"));
        }
    }
    if message.attachment_unavailable {
        context_text.push_str("\n原图表语境未随记录完整提供。\n");
    }
    if !matches!(message.state, MessageState::Reply { .. }) {
        context_text.push_str("\n原请求没有可读取的完整回答。");
    }
    let available = 4096usize
        .saturating_sub(prompt.encode_utf16().count() + context_text.encode_utf16().count());
    let quote = message
        .text
        .as_deref()
        .filter(|text| !text.is_empty())
        .and_then(|text| build_quote(text, "原问题", true, available))
        .unwrap_or_default();
    format!("{prompt}{quote}{context_text}")
}

#[cfg(test)]
mod tests {
    use super::{Discussion, Message, build_discussion_draft, build_quote};

    #[cfg(feature = "replay-gpu")]
    #[test]
    fn telegram_quotes_only_append_to_the_current_draft() {
        use super::{Desktop, MessageAction, Part, SessionOrigin, Uuid};
        use gpui::{NoopTextSystem, TestApp};
        use std::sync::Arc;

        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| {
            ely_core::theme::Theme::init(cx);
            ely_core::forms::bind_keys(cx);
        });
        let event = Uuid::new_v4();
        let mut view = app.open_window(|window, cx| {
            let mut desktop = Desktop::empty(window, cx);
            desktop.add_session("BTC".into(), SessionOrigin::Offline("quote"), window, cx);
            let session = &mut desktop.sessions[0];
            session
                .field
                .update(cx, |field, cx| field.set_text("原草稿", cx));
            let wire = serde_json::from_value(serde_json::json!({
                "session_ref":Uuid::nil(), "event_ref":event, "seq":1, "origin":"telegram",
                "request_id":format!("tg-{event}"), "text":"支撑在哪？",
                "result":{"state":"reply", "text":"看前低。"}
            }))
            .unwrap();
            session.conversation.merge(Message::from_history(wire, 1));
            desktop
        });
        view.draw();
        view.update(|desktop, window, cx| {
            for part in [Part::Question, Part::Reply] {
                desktop.apply_message_action(0, event, part, MessageAction::Quote, window, cx);
            }
            desktop.apply_message_action(
                0,
                event,
                Part::Reply,
                MessageAction::Regenerate,
                window,
                cx,
            );
            let session = &desktop.sessions[0];
            assert!(session.message_actions.panel.is_none());
            assert_eq!(session.conversation.messages.len(), 1);
            let draft = session.field.read(cx).committed();
            assert!(
                draft.starts_with(
                    "原草稿\n\n> 引用你在 Telegram 的问题（仅作上下文）\n> 支撑在哪？"
                )
            );
            assert!(draft.contains("> 引用Hrafn 在 Telegram 的回答（仅作上下文）\n> 看前低。"));
        });
        view.draw();
    }

    #[test]
    fn quotes_within_the_remaining_utf16_budget() {
        let quote = build_quote(&"📉 原文\n".repeat(30), "你的历史问题", true, 66).unwrap();
        assert!(quote.encode_utf16().count() <= 66);
        assert!(quote.contains("引用已截短"));
        assert!(build_quote("正文", "历史回答", true, 4).is_none());
    }

    #[test]
    fn discussion_draft_contains_original_context_as_quoted_history() {
        let cutoff = 1_720_000_000_000;
        let message = Message::local(
            "原委托示例\n第二行".into(),
            Some(Discussion::btc(cutoff, Vec::new())),
        );
        let draft = build_discussion_draft(&message);
        assert!(draft.contains("请勿提交、修改或撤销任何订单"));
        assert!(draft.contains("> 原委托示例\n> 第二行"));
        assert!(
            draft.contains(
                &jiff::Timestamp::from_millisecond(cutoff)
                    .unwrap()
                    .to_string()
            )
        );
    }
}
