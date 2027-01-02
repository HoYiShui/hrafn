use super::*;
use serde_json::json;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Request {
    Snapshot,
    Changes(u64),
    Receipt(Uuid),
    Submit(Uuid),
    Watches(Submitted),
    Control(Uuid),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Effect {
    pub request_id: Uuid,
    pub sequence: u64,
    pub method: String,
    pub path: String,
    pub body: Option<String>,
    pub idempotency_key: Option<Uuid>,
    pub(super) request: Request,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Response {
    request_id: Uuid,
    sequence: u64,
    outcome: Outcome,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Outcome {
    Snapshot {
        cursor: u64,
        items: Vec<Item>,
    },
    Changes {
        cursor: u64,
        changes: Vec<Item>,
        has_more: bool,
    },
    Item(Item),
    Conflict(Option<Item>),
    Missing,
    Denied,
    SourceUnavailable,
    Rejected,
    Unknown,
    Gap,
    Watches(Vec<Watch>),
    Controlled,
}

#[derive(Deserialize)]
struct Snapshot {
    cursor: u64,
    items: Vec<Item>,
}
#[derive(Deserialize)]
struct Changes {
    cursor: u64,
    changes: Vec<Item>,
    has_more: bool,
}

impl Effect {
    pub(super) fn build(
        instance: Uuid,
        sequence: u64,
        session: Uuid,
        request: Request,
        state: &Stored,
    ) -> Self {
        let base = format!("/v1/sessions/{session}/workspace");
        let mut key = None;
        let mut body = None;
        let path = match request {
            Request::Snapshot => base,
            Request::Changes(cursor) => format!("{base}/changes?after={cursor}"),
            Request::Receipt(id) => format!("{base}/operations/{id}"),
            Request::Watches(s) => format!(
                "{base}/watches?event_ref={}&annotation_index={}",
                s.event_ref, s.annotation_index
            ),
            Request::Submit(id) => {
                let edit = state.pending.iter().find(|e| e.op_id == id).unwrap();
                let mut payload = json!({"op_id": id, "annotation_ref": edit.annotation_ref,
                    "expected_revision":edit.expected_revision, "kind": if edit.value.is_some() {"put"} else {"delete"}});
                if let Some(value) = &edit.value {
                    payload["value"] = json!(value);
                }
                body = Some(payload.to_string());
                format!("{base}/operations")
            }
            Request::Control(id) => {
                let c = state.control.as_ref().unwrap();
                let (kind, reason) = match c.action {
                    Action::Pause => ("pause_watch", "用户暂停观察"),
                    Action::Resume => ("resume_watch", "用户恢复观察"),
                };
                key = Some(id);
                body = Some(
                    json!({"kind":kind,"args":{"kind":"observation","reason":reason,
                    "watch_ref":c.watch_ref,"expected_revision":c.expected_revision}})
                    .to_string(),
                );
                format!("/v1/sessions/{session}")
            }
        };
        Self {
            request_id: Uuid::from_u128(instance.as_u128() ^ u128::from(sequence)),
            sequence,
            request,
            path,
            idempotency_key: key,
            method: if body.is_some() { "POST" } else { "GET" }.into(),
            body,
        }
    }

    pub fn response(&self, status: u16, bytes: &[u8]) -> Event {
        let outcome = self.decode(status, bytes).unwrap_or(Outcome::Unknown);
        Event::Response(Response {
            request_id: self.request_id,
            sequence: self.sequence,
            outcome,
        })
    }
    pub fn failed(&self) -> Event {
        self.response(0, &[])
    }
    pub fn cancelled(&self) -> Event {
        self.failed()
    }

    fn decode(&self, status: u16, bytes: &[u8]) -> Option<Outcome> {
        let data: serde_json::Value = serde_json::from_slice(bytes).unwrap_or_default();
        let code = data
            .pointer("/error/code")
            .or_else(|| data.get("code"))
            .and_then(|v| v.as_str());
        match status {
            401 | 403 => return Some(Outcome::Denied),
            404 if matches!(self.request, Request::Receipt(_))
                && matches!(
                    code,
                    Some("NOT_FOUND" | "OPERATION_NOT_FOUND" | "UNKNOWN_OPERATION")
                ) =>
            {
                return Some(Outcome::Missing);
            }
            404 if code == Some("WORKSPACE_SOURCE_UNAVAILABLE") => {
                return Some(Outcome::SourceUnavailable);
            }
            404 => return Some(Outcome::Denied),
            409 if code == Some("CURSOR_GAP") && matches!(self.request, Request::Changes(_)) => {
                return Some(Outcome::Gap);
            }
            409 if code == Some("REVISION_CONFLICT") => {
                let current = data
                    .get("current")
                    .or_else(|| data.pointer("/error/current"));
                return Some(Outcome::Conflict(match current {
                    Some(v) if !v.is_null() => serde_json::from_value(v.clone()).ok()?,
                    _ => None,
                }));
            }
            408 | 429 => return None,
            400..=499 => return Some(Outcome::Rejected),
            200..=299 => (),
            _ => return None,
        }
        Some(match self.request {
            Request::Snapshot => {
                let Snapshot { cursor, items } = serde_json::from_value(data).ok()?;
                Outcome::Snapshot { cursor, items }
            }
            Request::Changes(_) => {
                let Changes {
                    cursor,
                    changes,
                    has_more,
                } = serde_json::from_value(data).ok()?;
                Outcome::Changes {
                    cursor,
                    changes,
                    has_more,
                }
            }
            Request::Receipt(_) | Request::Submit(_) => {
                Outcome::Item(serde_json::from_value(data["item"].clone()).ok()?)
            }
            Request::Watches(_) => {
                Outcome::Watches(serde_json::from_value(data["watches"].clone()).ok()?)
            }
            Request::Control(_)
                if matches!(
                    data["state"].as_str(),
                    Some("paused" | "resumed" | "refused")
                ) =>
            {
                Outcome::Controlled
            }
            _ => return None,
        })
    }
}

impl Response {
    pub(super) fn for_effect(self, effect: &Effect) -> Option<Outcome> {
        (self.request_id == effect.request_id && self.sequence == effect.sequence)
            .then_some(self.outcome)
    }
}
