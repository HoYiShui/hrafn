use super::{MessageProgress, SessionProgress, ToolActivityStatus};
use crate::conversation::{Observation, ReplyState, get_result_state, is_current_result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

/// One store per authorized client. Observations are assigned at read start.
#[derive(Default)]
pub struct ProgressStore {
    replies: HashMap<(Uuid, Uuid), Reply>,
}

#[derive(Deserialize)]
pub struct ProgressEventInput {
    pub session_ref: Uuid,
    pub request_id: String,
    pub event_ref: Uuid,
    pub observation: u64,
    pub state: ReplyState,
    pub text: Option<String>,
    pub progress: Option<SessionProgress>,
}

struct Reply {
    request: String,
    observation: u64,
    state: ReplyState,
    text: Option<String>,
    progress: MessageProgress,
}

impl ProgressStore {
    /// Supply complete result snapshots only. A transport failure produces no snapshot.
    pub fn event(&mut self, bytes: &[u8]) -> Result<Value, &'static str> {
        let input = serde_json::from_slice(bytes).map_err(|_| "invalid_event")?;
        self.apply_result(input)
    }

    pub fn apply_result(&mut self, input: ProgressEventInput) -> Result<Value, &'static str> {
        let key = (input.session_ref, input.event_ref);
        let previous = self.replies.get(&key);
        let state = get_result_state(input.state, input.progress.as_ref().map(|p| p.stage));
        if input.request_id.is_empty() || (state == ReplyState::Reply && input.text.is_none()) {
            return Err("invalid_event");
        }
        if previous.is_some_and(|r| r.request != input.request_id)
            || !is_current_result(
                input.event_ref,
                previous.and_then(|r| r.progress.turn_ref),
                input.event_ref,
                input.progress.as_ref(),
            )
        {
            return Err("wrong_reply");
        }
        let applied = previous.is_none_or(|r| {
            r.state
                .can_apply(r.observation, state, Observation::Result(input.observation))
        });
        let reply = self.replies.entry(key).or_insert_with(|| Reply {
            request: input.request_id,
            observation: input.observation,
            state,
            text: None,
            progress: MessageProgress::default(),
        });
        if applied {
            reply.observation = input.observation;
            reply.state = state;
            reply.text = input.text.filter(|_| state == ReplyState::Reply);
            let snapshot = input
                .progress
                .filter(|_| !matches!(state, ReplyState::Unavailable | ReplyState::Withdrawn));
            reply.progress.apply_snapshot(snapshot, state.is_pending());
        }
        let p = &reply.progress;
        let events: Vec<_> = p
            .events
            .iter()
            .map(|e| {
                json!({
                    "seq":e.seq, "at_ms":e.at_ms, "kind":e.kind, "tool_call_ref":e.tool_call_ref,
                    "next_reply_ref":e.next_reply_ref, "label":e.skipped_tool_label(),
                })
            })
            .collect();
        let tools: Vec<_> = p.tools.iter().map(|t| json!({
            "tool_call_ref":t.tool_call_ref, "label":t.label(), "started_at_ms":t.started_at_ms,
            "finished_at_ms":t.finished_at_ms, "status":ToolActivityStatus::from_tool_progress(t,&p.events,reply.state.is_pending()),
        })).collect();
        Ok(json!({
            "session_ref":key.0, "event_ref":key.1, "request_id":reply.request,
            "applied":applied, "observation":reply.observation, "state":reply.state, "text":reply.text,
            "preview":p.preview, "turn_ref":p.turn_ref, "events_pending":p.events_pending,
            "events":events, "tools":tools, "can_stop":p.can_stop, "should_follow":reply.state.should_follow(p.events_pending),
        }))
    }
}
