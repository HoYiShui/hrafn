use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

/// D and R retain the host's wire formats for discussions and reply references.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Draft<D, R> {
    pub text: String,
    pub discussion: Option<D>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<R>,
    pub revision: u64,
}

impl<D, R> Default for Draft<D, R> {
    fn default() -> Self {
        Self {
            text: String::new(),
            discussion: None,
            reply_to: None,
            revision: 0,
        }
    }
}

impl<D: PartialEq, R: PartialEq> Draft<D, R> {
    /// Keep the user's text, but never restore withdrawn material on reauthorization.
    pub fn clear_references_on_revocation(&mut self) -> bool {
        if self.discussion.is_none() && self.reply_to.is_none() {
            return false;
        }
        self.discussion = None;
        self.reply_to = None;
        self.revision += 1;
        true
    }

    pub fn set_reply_to(&mut self, target: Option<R>) {
        if self.reply_to != target {
            self.reply_to = target;
            self.revision += 1;
        }
    }

    pub fn replace(&mut self, text: String, discussion: Option<D>) -> bool {
        if self.text == text && self.discussion == discussion {
            return false;
        }
        self.revision += 1;
        self.text = text;
        self.discussion = discussion;
        true
    }

    pub fn clear_if_accepted(&mut self, accepted: &Submission, composing: bool) -> bool {
        if composing || accepted.draft_revision != Some(self.revision) {
            return false;
        }
        self.set_reply_to(None);
        self.replace(String::new(), None);
        true
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Submission {
    pub request_id: Uuid,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_revision: Option<u64>,
}

impl Submission {
    pub fn new(request_id: Uuid, body: String, draft_revision: Option<u64>) -> Self {
        Self {
            request_id,
            body,
            draft_revision,
            rejection: None,
        }
    }
}

impl AsRef<Submission> for Submission {
    fn as_ref(&self) -> &Self {
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReceiptQuery {
    pub session: Uuid,
    pub request: Uuid,
}

/// Recovery only schedules reads. Explicit retries use the persisted request and body.
pub fn list_receipt_queries(
    session: Uuid,
    pending: &[impl AsRef<Submission>],
    sending: &HashSet<Uuid>,
    cursor: &mut usize,
) -> Vec<ReceiptQuery> {
    let len = pending.len();
    if len == 0 {
        return vec![];
    }
    let start = *cursor % len;
    pending
        .iter()
        .cycle()
        .skip(start)
        .take(len)
        .enumerate()
        .map(|(offset, p)| (offset, p.as_ref()))
        .filter(|(_, p)| p.rejection.is_none() && !sending.contains(&p.request_id))
        .take(8)
        .map(|(offset, p)| {
            *cursor = (start + offset + 1) % len;
            ReceiptQuery {
                session,
                request: p.request_id,
            }
        })
        .collect()
}

pub fn reconcile_receipt<D: PartialEq, R: PartialEq, P: AsRef<Submission>>(
    draft: &mut Draft<D, R>,
    pending: &mut Vec<P>,
    request: Uuid,
    composing: bool,
) -> Option<(P, bool)> {
    let index = pending
        .iter()
        .position(|p| p.as_ref().request_id == request)?;
    let accepted = pending.remove(index);
    let clear = draft.clear_if_accepted(accepted.as_ref(), composing);
    Some((accepted, clear))
}
