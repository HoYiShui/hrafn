use super::{
    dialogue_reference::get_quote_text,
    find::Part,
    layout::{button, glyph, row},
    *,
};
use crate::api::{DialoguePart, DialogueReference, MessageState};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use gpui::prelude::FluentBuilder;
use std::time::{Duration, Instant};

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
    copied: Option<(Uuid, Part, Instant)>,
}

enum DiscussionPanel {
    Confirm {
        source: (Uuid, Part),
        previous: Option<DiscussionDraft>,
        cancel_focus: FocusHandle,
    },
    Draft(DiscussionDraft),
}

impl DiscussionPanel {
    fn source(&self) -> (Uuid, Part) {
        match self {
            Self::Confirm { source, .. } => *source,
            Self::Draft(draft) => draft.source,
        }
    }
}

struct DiscussionDraft {
    source: (Uuid, Part),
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

impl From<Part> for DialoguePart {
    fn from(part: Part) -> Self {
        match part {
            Part::Question => Self::Question,
            Part::Reply => Self::Reply,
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
    pub(super) fn render_message_actions(
        &self,
        index: usize,
        message: &Message,
        part: Part,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Stateful<Div>> {
        let group = match part {
            Part::Question => QUESTION_HOVER,
            Part::Reply => REPLY_HOVER,
        };
        let id = message.id();
        let session = &self.sessions[index];
        let has_text = get_message_action_document(message, part).is_some();
        let telegram = message.is_telegram();
        let can_quote = has_text
            && session.continuity.can_edit()
            && self.workspace.is_composer_visible()
            && (!telegram
                || (session.ready
                    && !self.is_shared_personal_archive(index)
                    && get_quote_text(message, part.into()).is_some()));
        let can_regenerate =
            session.can_prepare_discussion_draft(message) && self.workspace.is_composer_visible();
        if !has_text && !can_regenerate {
            return None;
        }
        let copied = session
            .message_actions
            .copied
            .is_some_and(|(source, side, until)| {
                source == id && side == part && Instant::now() < until
            });
        let selected = session
            .message_actions
            .panel
            .as_ref()
            .is_some_and(|panel| panel.source() == (id, part));
        let mut actions = row()
            .id((ElementId::from(group), SharedString::from(id.to_string())))
            .focusable()
            .tab_stop(false)
            .when(part == Part::Reply, |bar| bar.self_start())
            .gap(px(3.))
            .mx(px(4.))
            .opacity(if copied || selected { 1. } else { 0. })
            .group_hover(group, |s| s.opacity(1.))
            .in_focus(|s| s.opacity(1.));
        if part == Part::Question
            && let Some(time) = message.received_at
        {
            actions = actions.child(
                div()
                    .id("question-received-at")
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .child(format!("{} UTC", time.strftime("%H:%M")))
                    .desktop_tip(Tooltip::text(format!(
                        "接收时间 {} UTC",
                        time.strftime("%Y-%m-%d %H:%M:%S")
                    ))),
            );
        }
        let (retry_key, retry_label, retry_icon) = match part {
            Part::Question => (
                "edit",
                "编辑后重答",
                include_bytes!("../../assets/message-edit.svg").as_slice(),
            ),
            Part::Reply => (
                "regenerate",
                "再生成",
                include_bytes!("../../assets/message-retry.svg").as_slice(),
            ),
        };
        let copy_icon = if copied {
            include_bytes!("../../assets/message-copied.svg").as_slice()
        } else {
            include_bytes!("../../assets/message-copy.svg").as_slice()
        };
        for (action, key, label, icon, enabled) in [
            (MessageAction::Copy, "copy", "复制原文", copy_icon, has_text),
            (
                MessageAction::Quote,
                "quote",
                if telegram { "私下追问" } else { "引用" },
                include_bytes!("../../assets/message-quote.svg").as_slice(),
                can_quote,
            ),
            (
                MessageAction::Regenerate,
                retry_key,
                retry_label,
                retry_icon,
                can_regenerate,
            ),
        ] {
            if !enabled {
                continue;
            }
            let desktop = desktop.clone();
            let is_copied = copied && matches!(action, MessageAction::Copy);
            let is_selected = selected && matches!(action, MessageAction::Regenerate);
            let tooltip = match action {
                MessageAction::Copy if is_copied => "已复制原文",
                MessageAction::Quote if telegram => "私下追问此 Telegram 原文",
                MessageAction::Quote => "引用到当前草稿",
                MessageAction::Regenerate => "生成仅讨论草稿",
                _ => label,
            };
            let control = button(p, format!("{group}-{key}-{id}"), is_selected)
                .relative()
                .size(px(24.))
                .px_0()
                .aria_label(if is_copied { tooltip } else { label })
                .when(matches!(action, MessageAction::Regenerate), |button| {
                    button.aria_expanded(is_selected)
                })
                .desktop_tip(Tooltip::text(tooltip))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .child(glyph(
                    icon,
                    13.,
                    if is_copied {
                        p.positive
                    } else if is_selected {
                        p.accent
                    } else {
                        p.muted
                    },
                ))
                .on_click(move |_, window, cx| {
                    desktop.update(cx, |app, cx| {
                        app.apply_message_action(index, id, part, action, window, cx)
                    });
                });
            progress_replay!({
                let control = control
                    .child(super::replay::paint_probe(
                        super::replay::PaintedKind::ChatControl,
                        if is_copied { tooltip } else { label },
                    ))
                    .child(super::replay::paint_probe(
                        super::replay::PaintedKind::ChatControl,
                        format!("{group}-{key}-{id}"),
                    ));
            });
            actions = actions.child(control);
        }
        Some(actions)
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
        let shared_archive = self.is_shared_personal_archive(index);
        let session = &mut self.sessions[index];
        let Some(message) = session
            .conversation
            .messages
            .iter()
            .find(|message| message.id() == id)
        else {
            return;
        };
        if matches!(action, MessageAction::Quote) && message.is_telegram() {
            let part = part.into();
            if self.workspace.is_composer_visible()
                && session.continuity.can_edit()
                && !session.field.read(cx).edits().1
                && session.ready
                && !shared_archive
                && get_quote_text(message, part).is_some()
            {
                self.set_draft_reference(
                    index,
                    Some(DialogueReference {
                        event_ref: id,
                        part,
                    }),
                    cx,
                );
                self.focus_composer(window, cx);
            }
            return;
        }
        if matches!(action, MessageAction::Regenerate) {
            if !session.can_prepare_discussion_draft(message)
                || !self.workspace.is_composer_visible()
            {
                return;
            }
            let previous = match session.message_actions.panel.take() {
                Some(DiscussionPanel::Draft(draft)) => Some(draft),
                Some(DiscussionPanel::Confirm { previous, .. }) => previous,
                None => None,
            };
            let cancel_focus = cx.focus_handle().tab_stop(true);
            window.focus(&cancel_focus, cx);
            session.message_actions.panel = Some(DiscussionPanel::Confirm {
                source: (id, part),
                previous,
                cancel_focus,
            });
            self.invalidate_timeline(index, cx);
            cx.notify();
            return;
        }
        let Some(document) = get_message_action_document(message, part) else {
            return;
        };
        if matches!(action, MessageAction::Copy) {
            copy_text(cx, document.source.to_string());
            let duration = Duration::from_millis(1500);
            let copied = (id, part, Instant::now() + duration);
            session.message_actions.copied = Some(copied);
            self.invalidate_timeline(index, cx);
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(duration).await;
                let _ = this.update(cx, |app, cx| {
                    let Some(session) = app.sessions.get_mut(index) else {
                        return;
                    };
                    if session.message_actions.copied == Some(copied) {
                        session.message_actions.copied = None;
                        app.invalidate_timeline(index, cx);
                    }
                });
            })
            .detach();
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
            Part::Question => "你的历史问题",
            Part::Reply => "Hrafn 的历史回答",
        };
        if session.remote.is_some() {
            if !session.ready || shared_archive || message.http_identity().is_none() {
                return;
            }
            let mut quotes = session.http_quotes().to_vec();
            let target = DialogueReference {
                event_ref: id,
                part: part.into(),
            };
            if !quotes.contains(&target) {
                quotes.push(target);
                self.update_http_quotes(index, quotes, cx);
            }
            self.focus_composer(window, cx);
            return;
        }
        let quote = build_quote(&document.text, author, !draft.is_empty(), remaining);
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
        let index = self.current;
        let session = &mut self.sessions[index];
        let Some(DiscussionPanel::Confirm { source, .. }) = &session.message_actions.panel else {
            return;
        };
        let source = *source;
        let Some(message) = session.conversation.messages.iter().find(|message| {
            message.id() == source.0 && session.can_prepare_discussion_draft(message)
        }) else {
            self.cancel_discussion_draft(window, cx);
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
            source,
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
            let mut attachment = draft.attachment.clone();
            if let Some(attachment) = &mut attachment {
                session
                    .conversation
                    .remove_unavailable_adjustments(attachment);
            }
            build_request(text, attachment.as_ref(), None, None).map(|mut body| {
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

    fn cancel_discussion_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let index = self.current;
        let actions = &mut self.sessions[index].message_actions;
        let Some(DiscussionPanel::Confirm { previous, .. }) = actions.panel.take() else {
            return;
        };
        actions.panel = previous.map(DiscussionPanel::Draft);
        if let Some(field) = actions.draft_field() {
            let focus = field.read(cx).focus().clone();
            window.focus(&focus, cx);
        } else {
            self.focus_composer(window, cx);
        }
        self.invalidate_timeline(index, cx);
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
            .py(px(8.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .text_size(px(14.))
            .text_color(rgb(p.muted));
        Some(match panel {
            DiscussionPanel::Confirm {
                previous,
                cancel_focus,
                ..
            } => section
                .on_key_down(cx.listener(|app, event: &KeyDownEvent, window, cx| {
                    if event.keystroke.key == "escape" && !event.keystroke.modifiers.modified() {
                        app.cancel_discussion_draft(window, cx);
                        cx.stop_propagation();
                    }
                }))
                .child(
                    div()
                        .text_size(px(14.))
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
                        .gap(px(4.))
                        .justify_end()
                        .child(
                            compact_button(p, "cancel-regenerate", "取消")
                                .track_focus(cancel_focus)
                                .on_click(cx.listener(|app, _, window, cx| {
                                    app.cancel_discussion_draft(window, cx)
                                })),
                        )
                        .child(
                            compact_button(p, "confirm-regenerate", "生成讨论草稿")
                                .text_color(rgb(p.accent))
                                .on_click(cx.listener(|app, _, window, cx| {
                                    app.confirm_discussion_draft(window, cx)
                                })),
                        ),
                ),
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
                            .text_size(px(14.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(p.text))
                            .child("仅讨论草稿"),
                    )
                    .child(notice.to_owned())
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .rounded(px(8.))
                            .bg(rgb(p.surface))
                            .px(px(8.))
                            .child(field.clone()),
                    )
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(4.))
                            .justify_end()
                            .child(
                                compact_button(p, "close-discussion-draft", "关闭").on_click(
                                    cx.listener(|app, _, window, cx| {
                                        app.sessions[app.current].message_actions.panel = None;
                                        app.focus_composer(window, cx);
                                        app.invalidate_timeline(app.current, cx);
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
                                    .aria_label("重新回答（当前不可发送）")
                                    .desktop_tip(Tooltip::text(notice.to_owned()))
                                    .tab_stop(false)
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
    fn can_prepare_discussion_draft(&self, message: &Message) -> bool {
        !self.is_personal()
            && !message.is_telegram()
            && !message.state.is_pending()
            && (message.question_document().is_some() || message.discussion.is_some())
    }

    fn can_send_discussion(&self) -> bool {
        !self.is_personal()
            && self.remote.is_some()
            && self.ready
            && self.continuity.online().is_some()
    }
}

impl Session {
    pub(super) fn http_quotes(&self) -> &[DialogueReference] {
        self.continuity
            .online()
            .map_or(&[], |s| &s.data.http_quotes)
    }

    fn get_http_quote(
        &self,
        target: DialogueReference,
    ) -> Option<(&Message, std::rc::Rc<super::markdown::Document>)> {
        if !self.ready || !self.history_recheck.can_send(self.ready) {
            return None;
        }
        let message = self.conversation.messages.iter().find(|m| {
            m.http_identity()
                .is_some_and(|identity| identity.event_ref == target.event_ref)
        })?;
        let part = match target.part {
            DialoguePart::Question => Part::Question,
            DialoguePart::Reply => Part::Reply,
        };
        Some((message, get_message_action_document(message, part)?))
    }

    pub(super) fn append_http_quotes(&self, text: &mut String) -> Result<(), &'static str> {
        for &target in self.http_quotes() {
            let (message, document) = self
                .get_http_quote(target)
                .ok_or("引用原文不可用，请重新加载或移除引用")?;
            let author = match target.part {
                DialoguePart::Question => "你的历史问题",
                DialoguePart::Reply => "Hrafn 的历史回答",
            };
            let citation = if message.discussion.is_some() && !self.is_personal() {
                format!("> 原图引用 {}\n", target.event_ref)
            } else {
                String::new()
            };
            let remaining = 4096usize
                .saturating_sub(text.encode_utf16().count() + citation.encode_utf16().count());
            let mut quote = build_quote(&document.text, author, !text.is_empty(), remaining)
                .ok_or("当前草稿接近长度上限，无法加入引用")?;
            quote.insert_str(quote.len() - 1, &citation);
            text.push_str(&quote);
        }
        Ok(())
    }
}

impl Desktop {
    pub(super) fn render_http_quote(
        &self,
        target: DialogueReference,
        i: usize,
        p: &'static Palette,
        cx: &Context<Self>,
    ) -> Div {
        let index = self.current;
        let session = &self.sessions[index];
        let preview = session
            .get_http_quote(target)
            .map(|(_, doc)| doc.text.chars().take(100).collect::<String>())
            .unwrap_or_else(|| "原文未加载或当前不可查看".to_owned());
        let label = match target.part {
            DialoguePart::Question => "引用问题",
            DialoguePart::Reply => "引用回答",
        };
        row()
            .gap(px(8.))
            .text_size(px(12.))
            .child(div().text_color(rgb(p.accent)).child(label))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(rgb(p.muted))
                    .child(preview),
            )
            .child(
                button(p, ("remove-http-quote", i), false)
                    .aria_label("取消引用")
                    .child("取消引用")
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if app.current != index {
                            return;
                        }
                        let mut quotes = app.sessions[index].http_quotes().to_vec();
                        if quotes.get(i) != Some(&target) {
                            return;
                        }
                        quotes.remove(i);
                        app.update_http_quotes(index, quotes, cx);
                        app.focus_composer(window, cx);
                    })),
            )
    }
}

fn get_message_action_document(
    message: &Message,
    part: Part,
) -> Option<std::rc::Rc<super::markdown::Document>> {
    match part {
        Part::Question => message.question_document(),
        Part::Reply if message.has_hidden_reply() => None,
        Part::Reply => message.reply_document(),
    }
    .filter(|document| !document.text.trim().is_empty())
}

pub(super) fn compact_button(
    p: &'static Palette,
    id: impl Into<ElementId>,
    label: &'static str,
) -> Stateful<Div> {
    let control = button(p, id, false)
        .relative()
        .h(px(28.))
        .px(px(8.))
        .text_size(px(12.5))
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

pub(super) fn build_quote(
    text: &str,
    author: &str,
    append: bool,
    available: usize,
) -> Option<String> {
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
    fn telegram_quotes_only_update_the_current_draft_reference() {
        use super::{
            Client, Continuity, Desktop, DialogueReference, MessageAction, Part, SessionOrigin,
            Uuid,
        };
        use gpui::{NoopTextSystem, TestApp};
        use serde_json::json;
        use std::{net::TcpListener, sync::Arc};

        let root = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let client = Client::loopback_client_for_tests(port);
        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| {
            ely_core::theme::Theme::init(cx);
            ely_core::forms::bind_keys(cx);
        });
        let delivered = Uuid::new_v4();
        let undelivered = Uuid::new_v4();
        let private = Uuid::new_v4();
        let mut view = app.open_window(|window, cx| {
            let mut desktop = Desktop::empty(window, cx);
            for draft in ["原草稿", "另一会话草稿"] {
                let id = Uuid::new_v4();
                desktop.insert_session("BTC".into(), SessionOrigin::Online(client.clone(), id), window, cx);
                let session = desktop.sessions.last_mut().unwrap();
                session.continuity = Continuity::open_online_for_tests(root.path(), port, id);
                session.ready = true;
                session.field.update(cx, |field, cx| {
                    field.set_disabled(false, cx);
                    field.set_text(draft, cx);
                });
                for (seq, event, origin, request, delivery) in [
                    (1, delivered, "telegram", format!("tg-{delivered}"), "sent"),
                    (2, undelivered, "telegram", format!("tg-{undelivered}"), "pending"),
                    (3, private, "http", "private-http".into(), "sent"),
                ] {
                    let wire = serde_json::from_value(json!({
                        "session_ref":id, "event_ref":event, "seq":seq, "origin":origin,
                        "request_id":request, "text":"支撑在哪？",
                        "result":{"state":"reply", "text":"看前低。", "delivery":{"status":delivery}}
                    })).unwrap();
                    session.conversation.merge(Message::from_history(wire, 1));
                }
            }
            desktop
        });
        view.update(|desktop, window, cx| {
            desktop.apply_message_action(
                1,
                delivered,
                Part::Question,
                MessageAction::Quote,
                window,
                cx,
            );
            desktop.apply_message_action(
                0,
                undelivered,
                Part::Question,
                MessageAction::Quote,
                window,
                cx,
            );
            assert!(desktop.sessions[0].draft_reference().is_none());
            assert!(desktop.sessions[1].draft_reference().is_none());

            for part in [Part::Question, Part::Reply] {
                desktop.apply_message_action(0, delivered, part, MessageAction::Quote, window, cx);
                assert_eq!(
                    desktop.sessions[0].draft_reference(),
                    Some(DialogueReference {
                        event_ref: delivered,
                        part: part.into(),
                    })
                );
                assert_eq!(desktop.sessions[0].field.read(cx).committed(), "原草稿");
            }
            desktop.apply_message_action(
                0,
                delivered,
                Part::Reply,
                MessageAction::Regenerate,
                window,
                cx,
            );
            assert!(desktop.sessions[0].message_actions.panel.is_none());

            desktop.set_draft_reference(0, None, cx);
            desktop.apply_message_action(0, private, Part::Reply, MessageAction::Quote, window, cx);
            let s = &desktop.sessions[0];
            assert_eq!(s.field.read(cx).committed(), "原草稿");
            assert_eq!(
                s.http_quotes(),
                &[DialogueReference {
                    event_ref: private,
                    part: Part::Reply.into()
                }]
            );
            let mut outbound = s.field.read(cx).committed().to_owned();
            s.append_http_quotes(&mut outbound).unwrap();
            assert!(outbound.contains("> 看前低。"));
            assert_eq!(s.continuity.online().unwrap().data.draft.text, "原草稿");
            assert!(desktop.sessions[0].draft_reference().is_none());
            assert_eq!(
                desktop.sessions[1].field.read(cx).committed(),
                "另一会话草稿"
            );
            for session in &desktop.sessions {
                assert_eq!(session.conversation.messages.len(), 3);
                assert!(session.continuity.online().unwrap().data.pending.is_empty());
            }
        });
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
        );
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
