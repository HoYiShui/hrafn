use crate::api::{DialogueMessage, Discussion, MessageState, Receipt};
use gpui::{FollowMode, ListAlignment, ListState, px};
use uuid::Uuid;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct MessageIdentity {
    pub event_ref: Uuid,
    pub request_id: String,
    pub seq: i64,
}

pub(super) struct Message {
    pub identity: Option<MessageIdentity>,
    pub text: Option<String>,
    pub discussion: Option<Discussion>,
    pub attachment_unavailable: bool,
    pub state: MessageState,
    observation: u64,
}

impl Message {
    pub fn local(text: String, discussion: Option<Discussion>) -> Self {
        Self {
            identity: None,
            text: Some(text),
            discussion,
            attachment_unavailable: false,
            state: MessageState::Received,
            observation: 0,
        }
    }

    pub fn from_receipt(
        request_id: Uuid,
        receipt: Receipt,
        text: String,
        discussion: Option<Discussion>,
    ) -> Self {
        Self {
            identity: Some(MessageIdentity {
                event_ref: receipt.event_ref,
                request_id: request_id.to_string(),
                seq: receipt.seq,
            }),
            ..Self::local(text, discussion)
        }
    }

    pub fn from_history(message: DialogueMessage, observation: u64) -> Self {
        let has_discussion = message.discussion.is_some();
        let discussion = message
            .discussion
            .and_then(|value| serde_json::from_value::<Discussion>(value).ok())
            .filter(|d| {
                !d.annotations.is_empty()
                    && d.annotations
                        .iter()
                        .all(|m| m.start_ms > 0 && m.end_ms > m.start_ms)
            });
        Self {
            identity: Some(MessageIdentity {
                event_ref: message.event_ref,
                seq: message.seq,
                request_id: message.request_id,
            }),
            text: message.text,
            attachment_unavailable: has_discussion && discussion.is_none(),
            discussion,
            state: message.result,
            observation,
        }
    }

    fn apply_state(&mut self, state: MessageState, observation: u64) -> bool {
        // A page fetched before a newer result cannot overwrite that result.
        // Newer terminal observations can replace the body after Core rechecks access.
        if observation < self.observation
            || (!self.state.is_pending() && state.is_pending())
            || (self.state == MessageState::Pending && state == MessageState::Received)
        {
            return false;
        }
        self.observation = observation;
        if self.state == state {
            return false;
        }
        self.state = state;
        true
    }
}

pub(super) struct Conversation {
    pub messages: Vec<Message>,
    pub scroll: ListState,
    pub newest_history_seq: Option<i64>,
    pub next_before: Option<i64>,
    observation: u64,
}

impl Default for Conversation {
    fn default() -> Self {
        let scroll = ListState::new(0, ListAlignment::Top, px(240.));
        scroll.set_follow_mode(FollowMode::Tail);
        Self {
            messages: Vec::new(),
            scroll,
            newest_history_seq: None,
            next_before: None,
            observation: 0,
        }
    }
}

impl Conversation {
    pub fn begin_read(&mut self) -> u64 {
        self.observation += 1;
        self.observation
    }

    pub fn clear(&mut self) {
        self.scroll.splice(0..self.messages.len(), 0);
        self.messages.clear();
        self.newest_history_seq = None;
        self.next_before = None;
    }

    pub fn insert_local(&mut self, message: Message) {
        let row = self.messages.len();
        self.messages.push(message);
        self.scroll.splice(row..row, 1);
        self.scroll.set_follow_mode(FollowMode::Tail);
    }

    pub fn merge(&mut self, incoming: Message) {
        let identity = incoming.identity.as_ref().expect("remote message identity");
        if let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message.identity.as_ref().is_some_and(|known| {
                known.event_ref == identity.event_ref
                    || known.request_id == identity.request_id
                    || known.seq == identity.seq
            })
        }) {
            if message.identity.as_ref() != Some(identity) || incoming.observation == 0 {
                return;
            }
            let content_changed = message.text != incoming.text
                || message.discussion != incoming.discussion
                || message.attachment_unavailable != incoming.attachment_unavailable;
            if content_changed {
                message.text = incoming.text;
                message.discussion = incoming.discussion;
                message.attachment_unavailable = incoming.attachment_unavailable;
            }
            if message.apply_state(incoming.state, incoming.observation) || content_changed {
                self.scroll.remeasure_items(row..row + 1);
            }
            return;
        }
        let row = self.messages.partition_point(|message| {
            message
                .identity
                .as_ref()
                .is_some_and(|known| known.seq < identity.seq)
        });
        self.messages.insert(row, incoming);
        self.scroll.splice(row..row, 1);
    }

    pub fn update_result(
        &mut self,
        request_id: &str,
        event_ref: Uuid,
        state: MessageState,
        observation: u64,
    ) {
        if let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message
                .identity
                .as_ref()
                .is_some_and(|id| id.request_id == request_id && id.event_ref == event_ref)
        }) && message.apply_state(state, observation)
        {
            self.scroll.remeasure_items(row..row + 1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message_for_tests(seq: i64, state: serde_json::Value, observation: u64) -> Message {
        let event = Uuid::from_u128(seq as u128);
        let wire = serde_json::from_value(json!({
            "session_ref": Uuid::nil(), "event_ref": event, "seq": seq,
            "request_id": format!("request-{seq}"), "received_at_ms": 1798192805000_i64,
            "text": "同一句话", "discussion": null, "result": state,
        }))
        .unwrap();
        Message::from_history(wire, observation)
    }

    #[test]
    fn duplicate_pages_insert_by_seq_without_merging_equal_text_or_losing_newer_results() {
        let received = json!({"state":"received"});
        let mut c = Conversation::default();
        c.merge(message_for_tests(4, received.clone(), 1));
        c.merge(message_for_tests(9, received.clone(), 1));
        c.merge(message_for_tests(20, received.clone(), 2));
        c.update_result(
            "request-4",
            Uuid::from_u128(4),
            MessageState::Reply {
                text: "first".into(),
            },
            4,
        );
        c.merge(message_for_tests(2, received.clone(), 3));
        c.merge(message_for_tests(4, json!({"state":"no_reply"}), 3));
        c.merge(message_for_tests(9, received, 3));
        assert_eq!(
            c.messages
                .iter()
                .map(|m| m.identity.as_ref().unwrap().seq)
                .collect::<Vec<_>>(),
            [2, 4, 9, 20]
        );
        assert_eq!(c.scroll.item_count(), 4);
        assert_eq!(
            c.messages[1].state,
            MessageState::Reply {
                text: "first".into()
            }
        );
        c.update_result(
            "request-4",
            Uuid::from_u128(4),
            MessageState::Reply {
                text: "rechecked".into(),
            },
            5,
        );
        assert_eq!(
            c.messages[1].state,
            MessageState::Reply {
                text: "rechecked".into()
            }
        );
    }

    #[test]
    fn late_result_updates_the_original_session_and_event_after_prepend() {
        let mut a = Conversation::default();
        let mut b = Conversation::default();
        let received = json!({"state":"received"});
        a.merge(message_for_tests(3, received.clone(), 1));
        a.merge(message_for_tests(1, received.clone(), 2));
        b.merge(message_for_tests(3, received, 1));
        a.update_result("request-3", Uuid::from_u128(1), MessageState::NoReply, 3);
        assert_eq!(a.messages[1].state, MessageState::Received);
        a.update_result("request-3", Uuid::from_u128(3), MessageState::NoReply, 4);
        assert_eq!(a.messages[0].state, MessageState::Received);
        assert_eq!(a.messages[1].state, MessageState::NoReply);
        assert_eq!(b.messages[0].state, MessageState::Received);
    }
}
