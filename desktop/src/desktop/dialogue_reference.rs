use super::{layout::button, *};
use crate::api::{DialogueAudience, DialoguePart, DialogueReference, MessageState, SessionPage};
use gpui::prelude::FluentBuilder;

pub(super) const REFERENCE_ACCESS_LOST: &str = "引用所在会话不存在或当前无权访问";
pub(super) const REFERENCE_READ_FAILED: &str = "暂时无法读取引用，请重试";

#[derive(Clone, Copy, Default)]
pub(super) enum ReferenceNavigation {
    #[default]
    Idle,
    Loading {
        from: Uuid,
        target: DialogueReference,
    },
    Revealed {
        target: DialogueReference,
        offset_pending: bool,
    },
    Notice(&'static str),
}

impl ReferenceNavigation {
    pub fn notice(self) -> Option<&'static str> {
        match self {
            Self::Loading { .. } => Some("正在查找引用的原文…"),
            Self::Notice(text) => Some(text),
            _ => None,
        }
    }

    pub fn is_loading(self) -> bool {
        matches!(self, Self::Loading { .. })
    }

    pub fn get_target_in_history(self, pages: &[SessionPage]) -> Result<bool, &'static str> {
        let Self::Loading { from, target } = self else {
            return Ok(false);
        };
        use hrafn_client::conversation::resource::{ReferenceRead, get_reference_in_history};
        match get_reference_in_history(
            pages.iter().flat_map(|page| &page.messages),
            |m| m.event_ref == from && m.reply_to == Some(target),
            |m| m.event_ref == target.event_ref,
            |m| has_original_part(target.part, m.text.as_deref(), &m.result.state),
        ) {
            ReferenceRead::MissingSource => Err("这条引用已不存在或当前无权查看"),
            ReferenceRead::LoadEarlier => Ok(false),
            ReferenceRead::Located => Ok(true),
            ReferenceRead::Inaccessible => Err(match target.part {
                DialoguePart::Question => "原问题正文当前不可查看",
                DialoguePart::Reply => "原回答正文当前不可查看",
            }),
        }
    }
}

fn has_original_part(part: DialoguePart, text: Option<&str>, state: &MessageState) -> bool {
    match part {
        DialoguePart::Question => text.is_some_and(|text| !text.is_empty()),
        DialoguePart::Reply => {
            matches!(state, MessageState::Reply { text, .. } if !text.is_empty())
                && !state.is_hidden_reply()
        }
    }
}

pub(super) fn render_forum_audience(
    message: &Message,
    personal: bool,
    p: &'static Palette,
) -> Option<Div> {
    (message.http_identity().is_some()
        && message.audience == Some(DialogueAudience::Forum)
        && has_original_part(
            DialoguePart::Question,
            message.text.as_deref(),
            &message.state,
        ))
    .then(|| {
        let label = if personal {
            "问题正文曾授权 Telegram General 引用"
        } else {
            "问题正文曾授权绑定的 Telegram Topic 引用"
        };
        window_button_probe!(div(), format!("forum-audience-{}", message.id()))
            .text_size(px(14.))
            .line_height(px(20.))
            .text_color(rgb(p.muted))
            .child(label)
    })
}

pub(super) fn get_quote_text(message: &Message, part: DialoguePart) -> Option<&str> {
    if !message.is_telegram()
        || !matches!(message.state, MessageState::Reply { sent: true, .. })
        || !has_original_part(part, message.text.as_deref(), &message.state)
    {
        return None;
    }
    match (part, &message.state) {
        (DialoguePart::Question, _) => message.text.as_deref(),
        (DialoguePart::Reply, MessageState::Reply { text, .. }) => Some(text),
        _ => None,
    }
}

impl Session {
    pub(super) fn draft_reference(&self) -> Option<DialogueReference> {
        self.continuity.online()?.data.draft.reply_to
    }

    fn get_reference_message(&self, target: DialogueReference) -> Option<&Message> {
        self.conversation
            .messages
            .iter()
            .find(|m| m.id() == target.event_ref)
    }

    pub(super) fn get_quoted_discussion_block(
        &self,
        target: DialogueReference,
    ) -> Option<&'static str> {
        if self.remote.is_none() || self.is_personal() {
            return Some("只有私有交易会话支持引用和图表标注一起发送");
        }
        self.get_unavailable_reference_block(target)
    }

    pub(super) fn get_unavailable_reference_block(
        &self,
        target: DialogueReference,
    ) -> Option<&'static str> {
        // Core still verifies a parent on an unloaded page, including after restart.
        self.get_reference_message(target)
            .is_some_and(|message| get_quote_text(message, target.part).is_none())
            .then_some("请选择当前会话已送达的配对 Telegram Topic 原文")
    }
}

impl Desktop {
    pub(super) fn render_draft_reference(
        &self,
        target: DialogueReference,
        p: &'static Palette,
        cx: &Context<Self>,
    ) -> Div {
        let index = self.current;
        let part = match target.part {
            DialoguePart::Question => "原问题",
            DialoguePart::Reply => "原回答",
        };
        let session = &self.sessions[index];
        let preview = session
            .get_reference_message(target)
            .and_then(|message| get_quote_text(message, target.part))
            .unwrap_or("原文未加载或当前不可查看，发送时将核验权限");
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .text_size(px(12.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .text_color(rgb(p.accent))
                            .child(format!("仅在本机追问 · 不发送到 Telegram · {part}")),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_color(rgb(p.muted))
                            .child(preview.chars().take(100).collect::<String>()),
                    )
                    .when(
                        session.watch.chart_drawings().next().is_some(),
                        |reference| {
                            reference.child(
                                div()
                                    .text_color(rgb(p.muted))
                                    .child("本次追问不附带 Watch 图层"),
                            )
                        },
                    ),
            )
            .child(
                button(p, "cancel-quote", false)
                    .aria_label("取消引用")
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .child("取消引用")
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if app.current == index
                            && app.sessions[index].draft_reference() == Some(target)
                        {
                            app.set_draft_reference(index, None, cx);
                            app.focus_composer(window, cx);
                        }
                    })),
            )
    }

    pub(super) fn render_dialogue_reference(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Stateful<Div>> {
        let target = message.reply_to?;
        let from = message.identity.as_ref()?.event_ref;
        let label = match target.part {
            DialoguePart::Question => "↪ 查看引用的原问题",
            DialoguePart::Reply => "↪ 查看引用的原回答",
        };
        let id = format!("dialogue-reference-{from}");
        let desktop = desktop.clone();
        Some(
            button(p, id, false)
                .h(px(28.))
                .text_size(px(14.))
                .text_color(rgb(p.accent))
                .bg(rgb(p.surface))
                .child(label)
                .on_click(move |_, _, cx| {
                    desktop.update(cx, |app, cx| {
                        app.open_dialogue_reference(index, from, target, cx)
                    });
                }),
        )
    }

    fn open_dialogue_reference(
        &mut self,
        index: usize,
        from: Uuid,
        target: DialogueReference,
        cx: &mut Context<Self>,
    ) {
        if self.current != index
            || !self.sessions[index].ready
            || !self.sessions[index]
                .conversation
                .messages
                .iter()
                .any(|message| message.id() == from && message.reply_to == Some(target))
        {
            return;
        }
        let conversation = &mut self.sessions[index].conversation;
        conversation.source_jump = None;
        conversation.reference = ReferenceNavigation::Loading { from, target };
        // Refresh the grant and the reference even when the target is already in the list.
        self.load_history(index, None, cx);
        cx.notify();
    }

    pub(super) fn reveal_dialogue_reference(
        &mut self,
        index: usize,
        read: Result<bool, &'static str>,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        let ReferenceNavigation::Loading { target, .. } = session.conversation.reference else {
            return;
        };
        if self.current != index {
            session.conversation.reference = ReferenceNavigation::Idle;
            return;
        }
        let conversation = &mut session.conversation;
        match read {
            Ok(true) => {
                let Some(row) = conversation.messages.iter().position(|m| {
                    m.id() == target.event_ref
                        && has_original_part(target.part, m.text.as_deref(), &m.state)
                }) else {
                    conversation.reference = ReferenceNavigation::Notice(REFERENCE_READ_FAILED);
                    return;
                };
                conversation.reference = ReferenceNavigation::Revealed {
                    target,
                    offset_pending: true,
                };
                conversation.scroll.set_follow_mode(FollowMode::Normal);
                conversation.scroll.scroll_to(ListOffset {
                    item_ix: row,
                    offset_in_item: px(0.),
                });
            }
            Ok(false) => {
                if let Some(before) = conversation.next_before {
                    self.load_history(index, Some(before), cx);
                } else {
                    conversation.reference = ReferenceNavigation::Notice(match target.part {
                        DialoguePart::Question => "找不到原问题，可能已移除或当前无权查看",
                        DialoguePart::Reply => "找不到原回答，可能已移除或当前无权查看",
                    });
                }
            }
            Err(notice) => conversation.reference = ReferenceNavigation::Notice(notice),
        }
    }

    pub(super) fn render_reference_target(
        &self,
        index: usize,
        row: usize,
        message: &Message,
        part: DialoguePart,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        let ReferenceNavigation::Revealed {
            target,
            offset_pending,
        } = self.sessions[index].conversation.reference
        else {
            return None;
        };
        if target.part != part
            || target.event_ref != message.id()
            || !has_original_part(part, message.text.as_deref(), &message.state)
        {
            return None;
        }
        let desktop = desktop.downgrade();
        let (label, kind) = match part {
            DialoguePart::Question => ("引用定位 · 原问题", "question"),
            DialoguePart::Reply => ("引用定位 · 原回答", "reply"),
        };
        let marker = div()
            .relative()
            .text_size(px(14.))
            .line_height(px(20.))
            .text_color(rgb(p.accent));
        let marker =
            window_button_probe!(marker, format!("reference-target-{kind}-{}", message.id()));
        let _ = kind;
        Some(marker.child(label).children(offset_pending.then(|| {
            // Each list item contains both parts. Measure the actual marker after layout.
            canvas(|_, _, _| (), move |bounds, _, _, cx| {
                cx.defer(move |cx| {
                    let _ = desktop.update(cx, |app, cx| {
                        if app.current != index {
                            return;
                        }
                        let conversation = &mut app.sessions[index].conversation;
                        if !matches!(conversation.reference, ReferenceNavigation::Revealed { target: active, offset_pending: true } if active == target)
                            || conversation.messages.get(row).is_none_or(|m| m.id() != target.event_ref)
                        {
                            return;
                        }
                        if let Some(item) = conversation.scroll.bounds_for_item(row) {
                            conversation.reference = ReferenceNavigation::Revealed { target, offset_pending: false };
                            conversation.scroll.scroll_to(ListOffset {
                                item_ix: row,
                                offset_in_item: (bounds.top() - item.top() - px(44.)).max(px(0.)),
                            });
                            app.invalidate_timeline(index, cx);
                        }
                    });
                });
            }).absolute().size_full()
        })))
    }
}
