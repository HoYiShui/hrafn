use super::progress::MessageProgress;
use crate::api::{
    DialogueMessage, Discussion, MessageResult, MessageState, ProgressStage, Receipt,
    ResultProtocol, ResultRead,
};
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
    pub progress: MessageProgress,
    pub result_checked: bool,
    observation: u64,
    history_observation: u64,
}

impl Message {
    pub fn local(text: String, discussion: Option<Discussion>) -> Self {
        Self {
            identity: None,
            text: Some(text),
            discussion,
            attachment_unavailable: false,
            state: MessageState::Received,
            progress: MessageProgress::default(),
            result_checked: false,
            observation: 0,
            history_observation: 0,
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
            progress: MessageProgress::default(),
            result_checked: false,
            observation: 0,
            history_observation: observation,
        }
    }

    fn apply_history_state(&mut self, state: MessageState, observation: u64) -> bool {
        if observation < self.observation
            || self.state == state
            || (state == MessageState::NoReply && self.state == MessageState::Withdrawn)
            || (!self.state.is_pending()
                && self.state != MessageState::Unavailable
                && state.is_pending())
            || (self.state == MessageState::Pending && state == MessageState::Received)
        {
            return false;
        }
        // A history terminal can arrive while the progress lookup is still in flight.
        // Drop its preview immediately, and keep asking for the authoritative result and tools.
        self.state = state;
        self.result_checked = false;
        self.observation = observation;
        if !self.state.is_pending() {
            self.progress.clear_preview();
            if self.state == MessageState::Unavailable {
                self.progress.apply_snapshot(None, false);
            }
        }
        true
    }

    fn apply_result(&mut self, result: MessageResult, observation: u64) -> bool {
        if observation <= self.observation
            || (!self.state.is_pending() && result.state.is_pending())
        {
            return false;
        }
        let mut state = result.state;
        let mut snapshot = result.progress;
        match snapshot.as_ref().map(|progress| progress.stage) {
            Some(ProgressStage::Received) if state.is_pending() => state = MessageState::Received,
            Some(ProgressStage::Withdrawn) => {
                state = MessageState::Withdrawn;
                snapshot = None;
            }
            _ => {}
        }
        self.observation = observation;
        self.result_checked = !state.is_pending();
        let changed = self.state != state;
        self.state = state;
        let progress_changed = self
            .progress
            .apply_snapshot(snapshot, self.state.is_pending());
        changed || progress_changed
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
    pub fn contains_submission(&self, pending: &super::state::PendingSend) -> bool {
        let request = pending.request_id.to_string();
        let Some(row) = self.messages.iter().rev().find(|row| {
            row.history_observation > 0
                && row
                    .identity
                    .as_ref()
                    .is_some_and(|id| id.request_id == request)
        }) else {
            return false;
        };
        let sent = pending.message();
        !row.attachment_unavailable
            && row.text.as_ref() == Some(&sent.text)
            && row.discussion == sent.discussion
    }

    pub fn begin_read(&mut self) -> u64 {
        self.observation += 1;
        self.observation
    }

    pub fn clear(&mut self) {
        self.scroll.reset(0);
        self.scroll.set_follow_mode(FollowMode::Tail);
        self.messages.clear();
        self.newest_history_seq = None;
        self.next_before = None;
    }

    pub fn insert_local(&mut self, message: Message) {
        let row = self.messages.len();
        self.messages.push(message);
        self.scroll.splice(row..row, 1);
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
            if message.identity.as_ref() != Some(identity)
                || incoming.history_observation == 0
                || incoming.history_observation < message.history_observation
            {
                return;
            }
            message.history_observation = incoming.history_observation;
            let content_changed = message.text != incoming.text
                || message.discussion != incoming.discussion
                || message.attachment_unavailable != incoming.attachment_unavailable;
            if content_changed {
                message.text = incoming.text;
                message.discussion = incoming.discussion;
                message.attachment_unavailable = incoming.attachment_unavailable;
            }
            if message.apply_history_state(incoming.state, incoming.history_observation)
                || content_changed
            {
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
        read: ResultRead,
        protocol: ResultProtocol,
        observation: u64,
    ) -> bool {
        let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message
                .identity
                .as_ref()
                .is_some_and(|id| id.request_id == request_id && id.event_ref == event_ref)
        }) else {
            return false;
        };
        if observation <= message.observation {
            return false;
        }
        let changed = match read {
            ResultRead::Found(result) if result.event_ref == event_ref => {
                message.apply_result(result, observation)
            }
            read if matches!(read, ResultRead::Inaccessible)
                || (matches!(read, ResultRead::Missing)
                    && (protocol == ResultProtocol::Progress || !message.state.is_pending())) =>
            {
                message.observation = observation;
                message.result_checked = true;
                let changed = message.state != MessageState::Unavailable;
                message.state = MessageState::Unavailable;
                message.progress.apply_snapshot(None, false) || changed
            }
            ResultRead::Missing if protocol == ResultProtocol::Legacy => {
                message.observation = observation;
                message.progress.apply_snapshot(None, false)
            }
            _ => false,
        };
        if changed {
            self.scroll.remeasure_items(row..row + 1);
        }
        changed
    }

    pub fn recheck_visible_results(&mut self) {
        let start = self.scroll.logical_scroll_top().item_ix;
        let start = start.min(self.messages.len().saturating_sub(8));
        for message in self.messages.iter_mut().skip(start).take(8) {
            message.result_checked = false;
        }
    }

    pub fn toggle_activity(&mut self, event_ref: Uuid) -> bool {
        if let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message
                .identity
                .as_ref()
                .is_some_and(|id| id.event_ref == event_ref)
                && !message.progress.tools.is_empty()
        }) {
            message.progress.expanded = !message.progress.expanded;
            self.scroll.remeasure_items(row..row + 1);
            return true;
        }
        false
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
    fn history_confirms_only_an_exact_submission_before_the_receipt() {
        use crate::desktop::state::SessionState;
        let mut state = SessionState::default();
        state.draft.replace("同一句话".into(), None);
        let pending = state
            .queue_submission(json!({"text":"同一句话"}).to_string())
            .unwrap();
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        assert!(!c.contains_submission(&pending));
        let mut matching = message_for_tests(2, json!({"state":"received"}), 2);
        matching.identity.as_mut().unwrap().request_id = pending.request_id.to_string();
        c.merge(matching);
        c.messages[1].attachment_unavailable = true;
        assert!(!c.contains_submission(&pending));
        c.messages[1].attachment_unavailable = false;
        c.messages[1].text = Some("另一条".into());
        assert!(!c.contains_submission(&pending));
        c.messages[1].text = Some("同一句话".into());
        assert!(c.contains_submission(&pending));
        assert!(
            state
                .reconcile_receipt(pending.request_id, false)
                .unwrap()
                .1
        );
        assert!(state.draft.text.is_empty());
        assert!(state.reconcile_receipt(pending.request_id, false).is_none());
        assert_eq!(c.messages.len(), 2);
    }

    fn result_for_tests(event: u128, state: serde_json::Value) -> ResultRead {
        let mut response = state;
        response["schema_version"] = json!(1);
        response["kind"] = json!("result");
        response["event_ref"] = json!(Uuid::from_u128(event));
        ResultRead::Found(serde_json::from_value(response).unwrap())
    }

    fn update_progress_for_tests(
        conversation: &mut Conversation,
        input: u128,
        observation: u64,
        state: serde_json::Value,
        stage: &str,
        tools: serde_json::Value,
        preview: serde_json::Value,
    ) -> bool {
        let mut state = state;
        state["progress"] = json!({"stage":stage,"tools":tools,"preview":preview});
        conversation.update_result(
            &format!("request-{input}"),
            Uuid::from_u128(input),
            result_for_tests(input, state),
            ResultProtocol::Progress,
            observation,
        )
    }

    #[test]
    fn merges_actual_calls_per_input_and_drops_private_fields() {
        use crate::api::ToolStatus;
        let mut c = Conversation::default();
        for id in [1, 2] {
            c.merge(message_for_tests(id, json!({"state":"received"}), 1));
        }
        let pending = json!({"state":"pending"});
        let mut tool = json!({"tool_call_ref":Uuid::from_u128(100),"tool_name":"get_candles",
            "label":"查询 K 线","status":"running","started_at_ms":100,"finished_at_ms":null,
            "arguments":{"token":"synthetic-secret"},"result":{"raw":"ignored"}});
        assert!(update_progress_for_tests(
            &mut c,
            1,
            2,
            pending.clone(),
            "processing",
            json!([tool, tool]),
            json!(null)
        ));
        assert_eq!(c.messages[0].progress.tools.len(), 1);
        assert_eq!(c.messages[0].progress.tools[0].label(), Some("查询 K 线"));
        assert!(c.messages[1].progress.tools.is_empty());
        assert!(c.toggle_activity(Uuid::from_u128(1)));
        let running = tool.clone();
        tool["status"] = json!("failed");
        tool["finished_at_ms"] = json!(180);
        assert!(update_progress_for_tests(
            &mut c,
            1,
            4,
            pending.clone(),
            "processing",
            json!([tool]),
            json!(null)
        ));
        assert!(!update_progress_for_tests(
            &mut c,
            1,
            3,
            pending.clone(),
            "processing",
            json!([running]),
            json!(null)
        ));
        assert!(!update_progress_for_tests(
            &mut c,
            1,
            5,
            pending,
            "processing",
            json!([running]),
            json!(null)
        ));
        assert_eq!(c.messages[0].progress.tools[0].status, ToolStatus::Failed);
        assert_eq!(c.messages[0].progress.tools[0].finished_at_ms, Some(180));
        assert!(c.messages[0].progress.expanded);
        let mut internal = tool.clone();
        internal["tool_name"] = json!("record_input_processing");
        internal["tool_call_ref"] = json!(Uuid::from_u128(101));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            6,
            json!({"state":"reply","text":"最终正文"}),
            "completed",
            json!([tool, internal]),
            json!(null)
        ));
        assert_eq!(c.messages[0].progress.tools.len(), 1);
        assert!(c.messages[0].progress.expanded);
    }

    #[test]
    fn revises_withdraws_and_reconciles_full_authorized_previews() {
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        let pending = json!({"state":"pending"});
        let mut snapshot = |observation, attempt, revision, text| {
            let preview =
                json!({"attempt":Uuid::from_u128(attempt),"revision":revision,"text":text});
            update_progress_for_tests(
                &mut c,
                1,
                observation,
                pending.clone(),
                "processing",
                json!([]),
                preview,
            )
        };
        assert!(snapshot(2, 100, 1, "增"));
        assert!(snapshot(3, 100, 3, "增长后的完整临时正文"));
        assert!(!snapshot(4, 100, 2, "较早部分"));
        assert!(!snapshot(5, 100, 3, "冲突的重复版本"));
        assert!(snapshot(6, 101, 1, "新尝试"));
        assert!(!snapshot(7, 100, 4, "旧尝试迟到"));
        assert_eq!(c.messages[0].progress.preview().unwrap().as_ref(), "新尝试");
        assert!(update_progress_for_tests(
            &mut c,
            1,
            8,
            pending.clone(),
            "processing",
            json!([]),
            json!(null)
        ));
        assert!(c.messages[0].progress.preview().is_none());
        assert!(!update_progress_for_tests(
            &mut c,
            1,
            9,
            pending.clone(),
            "processing",
            json!([]),
            json!({"attempt":Uuid::from_u128(101),"revision":2,"text":"迟到的撤回内容"})
        ));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            10,
            pending,
            "processing",
            json!([]),
            json!({"attempt":Uuid::from_u128(102),"revision":3,"text":"上游已公开的安全片段", "reasoning":"ignored"})
        ));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            11,
            json!({"state":"reply","text":"断线后查回的完整正式正文"}),
            "completed",
            json!([]),
            json!(null)
        ));
        assert_eq!(
            c.messages[0].state,
            MessageState::Reply {
                text: "断线后查回的完整正式正文".into()
            }
        );
        assert!(c.messages[0].progress.preview().is_none());
        assert_eq!(c.messages.len(), 1);
    }

    #[test]
    fn keeps_legacy_receipt_but_removes_revoked_preview_and_terminal() {
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        let event = Uuid::from_u128(1);
        assert!(!c.update_result(
            "request-1",
            event,
            ResultRead::Missing,
            ResultProtocol::Legacy,
            2
        ));
        assert_eq!(c.messages[0].state, MessageState::Received);
        assert!(update_progress_for_tests(
            &mut c,
            1,
            3,
            json!({"state":"pending"}),
            "processing",
            json!([]),
            json!({"attempt":Uuid::from_u128(100),"revision":1,"text":"等待撤回"})
        ));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            4,
            json!({"state":"no_reply"}),
            "withdrawn",
            json!([]),
            json!(null)
        ));
        assert_eq!(c.messages[0].state, MessageState::Withdrawn);
        assert!(c.messages[0].progress.preview().is_none());
        assert!(c.update_result(
            "request-1",
            event,
            ResultRead::Inaccessible,
            ResultProtocol::Progress,
            5
        ));
        assert!(!c.update_result(
            "request-1",
            event,
            result_for_tests(1, json!({"state":"reply","text":"权限收回前的旧回包"})),
            ResultProtocol::Progress,
            4
        ));
        assert_eq!(c.messages[0].state, MessageState::Unavailable);
        assert!(c.messages[0].progress.tools.is_empty());
    }

    #[test]
    fn authorized_history_resumes_a_missing_result_without_rolling_back_a_reply() {
        let mut c = Conversation::default();
        let event = Uuid::from_u128(1);
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        assert!(c.update_result(
            "request-1",
            event,
            ResultRead::Missing,
            ResultProtocol::Progress,
            3
        ));
        assert_eq!(c.messages[0].state, MessageState::Unavailable);
        c.merge(message_for_tests(1, json!({"state":"pending"}), 2));
        assert_eq!(c.messages[0].state, MessageState::Unavailable);
        c.merge(message_for_tests(1, json!({"state":"pending"}), 4));
        assert_eq!(c.messages[0].state, MessageState::Pending);
        assert!(!c.messages[0].result_checked);
        let reply = json!({"state":"reply", "text":"已恢复"});
        assert!(c.update_result(
            "request-1",
            event,
            result_for_tests(1, reply),
            ResultProtocol::Progress,
            5
        ));
        c.merge(message_for_tests(1, json!({"state":"pending"}), 6));
        assert!(matches!(c.messages[0].state, MessageState::Reply { .. }));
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
            result_for_tests(4, json!({"state":"reply", "text":"first"})),
            ResultProtocol::Legacy,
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
            result_for_tests(4, json!({"state":"reply", "text":"rechecked"})),
            ResultProtocol::Legacy,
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
        a.update_result(
            "request-3",
            Uuid::from_u128(1),
            result_for_tests(1, json!({"state":"no_reply"})),
            ResultProtocol::Legacy,
            3,
        );
        assert_eq!(a.messages[1].state, MessageState::Received);
        a.update_result(
            "request-3",
            Uuid::from_u128(3),
            result_for_tests(3, json!({"state":"no_reply"})),
            ResultProtocol::Legacy,
            4,
        );
        assert_eq!(a.messages[0].state, MessageState::Received);
        assert_eq!(a.messages[1].state, MessageState::NoReply);
        assert_eq!(b.messages[0].state, MessageState::Received);
    }
}
