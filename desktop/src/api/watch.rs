use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use ureq::http::StatusCode;
use uuid::Uuid;

use super::{Client, read_json, status_error};

#[derive(Debug, Deserialize)]
pub(crate) struct Watch {
    pub watch_ref: Uuid,
    pub revision: u64,
    pub kind: String,
    pub trigger: Option<String>,
    pub status: String,
    pub purpose: Option<String>,
    pub detail: Option<String>,
    pub due_at_ms: Option<i64>,
    pub capability_status: Option<String>,
    pub exchange: Option<String>,
    pub network: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct FollowUp {
    pub input_ref: Uuid,
    pub message_ref: Uuid,
    pub seq: u64,
    pub received_at_ms: i64,
    pub queued_at_ms: i64,
    pub semantic_status: String,
    pub delivery: String,
    pub text: String,
    pub event: WatchEvent,
}

#[derive(Debug, Deserialize)]
pub(crate) struct WatchEvent {
    pub kind: String,
    pub watch_ref: Option<Uuid>,
    pub observed_at_ms: Option<i64>,
    pub acquired_at_ms: Option<i64>,
    pub slot_ms: Option<i64>,
    pub due_at_ms: Option<i64>,
    #[serde(default)]
    pub checks: Vec<MarketCheck>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MarketCheck {
    pub watch_ref: Uuid,
    pub sample: MarketSample,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MarketSample {
    pub status: String,
    pub observed_at_ms: Option<i64>,
}

#[derive(Deserialize)]
struct WatchPage {
    schema_version: u64,
    kind: String,
    session_ref: Uuid,
    watches: Vec<Watch>,
    follow_up: Vec<FollowUp>,
    next_cursor: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct WatchSnapshot {
    pub watches: Vec<Watch>,
    pub follow_ups: Vec<FollowUp>,
}

#[derive(Debug)]
pub(crate) enum WatchReadError {
    Inaccessible(String),
    Failed(String),
}

impl Client {
    pub(crate) fn get_watch_snapshot(
        &self,
        session: Uuid,
    ) -> Result<WatchSnapshot, WatchReadError> {
        read_watch_snapshot(session, |path| {
            let response = self.get(path).map_err(WatchReadError::Failed)?;
            let status = response.status();
            if matches!(
                status,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
            ) {
                return Err(WatchReadError::Inaccessible(status_error(status)));
            }
            read_json(response, StatusCode::OK).map_err(WatchReadError::Failed)
        })
    }
}

fn read_watch_snapshot(
    session: Uuid,
    mut get_page: impl FnMut(&str) -> Result<WatchPage, WatchReadError>,
) -> Result<WatchSnapshot, WatchReadError> {
    let base = format!("/v1/sessions/{session}?limit=100");
    let mut path = base.clone();
    let mut cursors = HashSet::new();
    let mut watches = HashMap::<Uuid, Watch>::new();
    let mut follow_ups = HashMap::new();
    loop {
        let page = get_page(&path)?;
        if page.schema_version != 1
            || page.kind != "session_history_page"
            || page.session_ref != session
        {
            return Err(WatchReadError::Failed("会话历史响应不匹配".into()));
        }
        for watch in page.watches {
            if watches
                .get(&watch.watch_ref)
                .is_none_or(|old| old.revision <= watch.revision)
            {
                watches.insert(watch.watch_ref, watch);
            }
        }
        for follow_up in page.follow_up {
            if !follow_up.text.trim().is_empty() {
                follow_ups.insert(follow_up.message_ref, follow_up);
            }
        }
        let Some(cursor) = page.next_cursor else {
            break;
        };
        if !is_cursor(&cursor) || !cursors.insert(cursor.clone()) {
            return Err(WatchReadError::Failed("会话历史分页游标无效".into()));
        }
        path = format!("{base}&cursor={cursor}");
    }
    let mut watches: Vec<_> = watches.into_values().collect();
    watches.sort_unstable_by_key(|watch| {
        (watch.due_at_ms.is_none(), watch.due_at_ms, watch.watch_ref)
    });
    let mut follow_ups: Vec<_> = follow_ups.into_values().collect();
    follow_ups.sort_unstable_by_key(|item| {
        std::cmp::Reverse((item.queued_at_ms, item.seq, item.message_ref))
    });
    Ok(WatchSnapshot {
        watches,
        follow_ups,
    })
}

fn is_cursor(value: &str) -> bool {
    let is_base64url = |part: &str| {
        part.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    };
    value.len() <= 768
        && value.split_once('.').is_some_and(|(payload, signature)| {
            !payload.is_empty()
                && signature.len() == 43
                && is_base64url(payload)
                && is_base64url(signature)
        })
}

#[cfg(test)]
mod tests;
