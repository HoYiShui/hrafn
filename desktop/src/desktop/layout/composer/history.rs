use super::*;

pub(in crate::desktop) const INPUT_HISTORY_LIMIT: usize = 100;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desktop) enum InputHistoryItem {
    Offline(usize),
    Visible(Uuid),
}

// Online history remains bounded by the visible, authorized message projection.
impl Desktop {
    pub(super) fn browse_input_history(
        &mut self,
        older: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let index = self.current;
        if self.is_shared_personal_archive(index) || self.is_navigation_revoked(index) {
            return;
        }
        let s = &mut self.sessions[index];
        let field = s.field.read(cx);
        if !s.continuity.can_edit()
            || !field.focus().is_focused(window)
            || field.edits().1
            || !field.selection().is_empty()
            || !matches!(s.attachment, attachment::Attachment::Empty)
            || s.draft_discussion(cx).is_some()
            || s.draft_reference().is_some()
            || s.history_error.is_some()
        {
            return;
        }
        let text = field.committed();
        let caret = field.cursor();
        if (older && text[..caret].contains('\n')) || (!older && text[caret..].contains('\n')) {
            return;
        }
        if text.is_empty() && !older {
            return;
        }
        if !text.is_empty() && s.input_history.is_none() {
            return;
        }
        let items = s.input_history_items();
        if items.is_empty() {
            return;
        }
        let next = if text.is_empty() {
            Some(0)
        } else {
            let Some(current) = items
                .iter()
                .position(|&(id, t)| s.input_history == Some((id, field.edits().0)) && t == text)
            else {
                s.input_history = None;
                return;
            };
            if older {
                Some((current + 1).min(items.len() - 1))
            } else {
                current.checked_sub(1)
            }
        };
        let recalled = next.map(|i| items[i]);
        let prompt = recalled.map(|(_, text)| text).unwrap_or_default();
        s.field.update(cx, |field, cx| field.set_text(prompt, cx));
        s.input_history = recalled.map(|(id, _)| (id, s.field.read(cx).edits().0));
        cx.stop_propagation();
        cx.notify();
    }
}

impl Session {
    fn input_history_items(&self) -> Vec<(InputHistoryItem, &str)> {
        if self.remote.is_none()
            && let Some(state) = self.continuity.draft()
        {
            return state
                .data
                .offline_input_history
                .iter()
                .enumerate()
                .rev()
                .take(INPUT_HISTORY_LIMIT)
                .map(|(i, text)| (InputHistoryItem::Offline(i), text.as_str()))
                .collect();
        }
        let mut items = Vec::new();
        for message in self.conversation.messages.iter().rev() {
            if message.is_telegram()
                || message.discussion_only
                || message.attachment.is_some()
                || message.discussion.is_some()
                || message.reply_to.is_some()
                || message.attachment_unavailable
            {
                continue;
            }
            let Some(prompt) = message
                .text
                .as_deref()
                .filter(|t| !t.is_empty() && !t.contains("【附件引用"))
            else {
                continue;
            };
            if items
                .last()
                .is_some_and(|(_, previous)| *previous == prompt)
            {
                continue;
            }
            items.push((InputHistoryItem::Visible(message.id()), prompt));
            if items.len() == INPUT_HISTORY_LIMIT {
                break;
            }
        }
        items
    }
}
