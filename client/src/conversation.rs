//! Per-session decisions. Callers supply identities, observation order and authorized snapshots.
pub mod control;
pub mod follow;
pub mod operation;
pub mod progress;
pub mod resource;
pub mod submission;

#[cfg(test)]
mod tests;

use progress::{ProgressStage, SessionProgress};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessageIdentity<O> {
    pub origin: O,
    pub event_ref: Uuid,
    pub request_id: String,
    pub seq: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum HistoryMerge {
    Insert(usize),
    Update(usize),
    Ignore,
}

/// Rows without server identities are local and follow the ordered server rows.
pub fn merge_history<'a, O: PartialEq + 'a>(
    rows: impl Iterator<Item = (Option<&'a MessageIdentity<O>>, u64)>,
    incoming: &MessageIdentity<O>,
    observation: u64,
) -> HistoryMerge {
    let mut insert = 0;
    for (row, (identity, previous)) in rows.enumerate() {
        let Some(known) = identity else { continue };
        if known.event_ref == incoming.event_ref
            || (known.origin == incoming.origin && known.request_id == incoming.request_id)
            || known.seq == incoming.seq
        {
            return if known == incoming && observation != 0 && observation >= previous {
                HistoryMerge::Update(row)
            } else {
                HistoryMerge::Ignore
            };
        }
        if known.seq < incoming.seq {
            insert = row + 1;
        }
    }
    HistoryMerge::Insert(insert)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplyState {
    Received,
    Pending,
    Reply,
    NoReply,
    Failed,
    Stopped,
    Withdrawn,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Observation {
    History(u64),
    Result(u64),
}

impl ReplyState {
    pub fn is_pending(self) -> bool {
        matches!(self, Self::Received | Self::Pending)
    }

    pub fn can_apply(self, previous: u64, incoming: Self, source: Observation) -> bool {
        if matches!(self, Self::Stopped | Self::Withdrawn)
            && matches!(incoming, Self::Reply | Self::NoReply)
        {
            return false;
        }
        match source {
            Observation::History(n) => {
                n >= previous
                    && (self.is_pending() || self == Self::Unavailable || !incoming.is_pending())
                    && !(self == Self::Pending && incoming == Self::Received)
            }
            Observation::Result(n) => n > previous && (self.is_pending() || !incoming.is_pending()),
        }
    }

    pub fn should_follow(self, events_pending: bool) -> bool {
        self.is_pending() || events_pending
    }
}

/// Poll the workspace target first, then live replies and finally terminal log tails.
pub fn list_result_queries<'a, M>(
    rows: &'a [M],
    cursor: &mut usize,
    workspace: Option<&(String, Uuid)>,
    project: impl Fn(&'a M) -> Option<(&'a str, Uuid, bool, bool)>,
) -> Vec<(String, Uuid)> {
    let mut queries: Vec<_> = workspace.into_iter().cloned().collect();
    for pending in [true, false] {
        for offset in 0..rows.len() {
            let row = (*cursor + offset) % rows.len();
            let Some((request, event, is_pending, checked)) = project(&rows[row]) else {
                continue;
            };
            if is_pending == pending
                && (pending || !checked)
                && !workspace.is_some_and(|w| w.0 == request && w.1 == event)
            {
                queries.push((request.to_owned(), event));
                if queries.len() == 8 {
                    *cursor = row + 1;
                    return queries;
                }
            }
        }
    }
    queries
}

pub fn is_current_result(
    event: Uuid,
    turn: Option<Uuid>,
    returned: Uuid,
    progress: Option<&SessionProgress>,
) -> bool {
    returned == event
        && progress.is_none_or(|p| {
            p.reply_ref.is_none_or(|reply| reply == event)
                && p.turn_ref
                    .zip(turn)
                    .is_none_or(|(next, previous)| next == previous)
        })
}

pub fn get_result_state(state: ReplyState, stage: Option<ProgressStage>) -> ReplyState {
    match stage {
        Some(ProgressStage::Received) if state.is_pending() => ReplyState::Received,
        Some(ProgressStage::Withdrawn) => ReplyState::Withdrawn,
        _ => state,
    }
}
