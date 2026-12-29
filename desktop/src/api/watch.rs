use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use ureq::http::{StatusCode, header};
use uuid::Uuid;

use super::{
    ChartDrawing, Client, DialogueSource, dialogue::read_chart_drawings, read_json, status_error,
};

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct Watch {
    pub watch_ref: Uuid,
    pub revision: u64,
    pub kind: String,
    pub trigger: Option<String>,
    pub stage: Option<String>,
    pub record_ref: Option<Uuid>,
    pub touch_ref: Option<Uuid>,
    pub close_ref: Option<Uuid>,
    pub status: String,
    pub purpose: Option<String>,
    pub detail: Option<String>,
    pub due_at_ms: Option<i64>,
    pub capability_status: Option<String>,
    pub exchange: Option<String>,
    pub network: Option<String>,
    pub condition: Option<String>,
    pub checked_slot_ms: Option<i64>,
    pub control: Option<WatchAction>,
    pub origin: Option<DialogueSource>,
    pub chart_line: Option<WatchLine>,
    pub trend_line: Option<TrendLine>,
    pub trigger_details: Option<serde_json::Value>,
    pub episode_ref: Option<Uuid>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct TrendLine {
    pub event_ref: Uuid,
    pub annotation_index: usize,
    pub instrument: String,
    pub interval: String,
    pub as_of_ms: i64,
    pub annotation: crate::annotation::Annotation,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SubmittedLine {
    Horizontal(WatchLine),
    Trend(TrendLine),
}

impl Watch {
    pub fn submitted_line(&self) -> Option<SubmittedLine> {
        let source = self.origin?;
        match (&self.chart_line, &self.trend_line, self.trigger.as_deref()) {
            (Some(line), None, Some("price_cross" | "chart_retest")) => {
                Some(SubmittedLine::Horizontal(line.clone()))
            }
            (None, Some(line), Some("chart_retest")) => {
                let trigger = self.trigger_details.as_ref()?;
                let target = trigger.get("line")?;
                (line.event_ref == source.event_ref
                    && trigger.get("kind")? == "chart_retest"
                    && trigger.get("instrument")? == &line.instrument
                    && target.get("event_ref")?.as_str()?.parse::<Uuid>().ok()? == line.event_ref
                    && target.get("annotation_index")?.as_u64()? == line.annotation_index as u64
                    && matches!(line.annotation, crate::annotation::Annotation::Trend { start_ms, end_ms, .. } if start_ms < end_ms))
                .then(|| SubmittedLine::Trend(line.clone()))
            }
            _ => None,
        }
    }
}

impl SubmittedLine {
    pub fn annotation_index(&self) -> usize {
        match self {
            Self::Horizontal(line) => line.annotation_index,
            Self::Trend(line) => line.annotation_index,
        }
    }

    pub fn matches(&self, discussion: &super::Discussion) -> bool {
        match self {
            Self::Horizontal(line) => line.matches(discussion),
            Self::Trend(line) => {
                line.instrument == discussion.instrument
                    && line.interval == discussion.interval
                    && line.as_of_ms == discussion.as_of_ms
                    && discussion.annotations.get(line.annotation_index) == Some(&line.annotation)
            }
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct WatchLine {
    pub annotation_index: usize,
    pub instrument: String,
    pub interval: String,
    pub as_of_ms: i64,
    pub start_ms: i64,
    pub price: String,
    pub direction: String,
}

impl WatchLine {
    pub fn matches(&self, discussion: &super::Discussion) -> bool {
        self.instrument == discussion.instrument
            && self.interval == discussion.interval
            && self.as_of_ms == discussion.as_of_ms
            && matches!(discussion.annotations.get(self.annotation_index),
                Some(crate::annotation::Annotation::Horizontal { start_ms, price })
                if self.start_ms == *start_ms && self.price == price.to_string())
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct EpisodeRecap {
    pub episode_ref: Uuid,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub recap: Recap,
    pub replay: Option<ReplayFill>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct Recap {
    pub state: String,
    pub text: String,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct ReplayFill {
    pub fill_ref: Uuid,
    pub executed_at_ms: i64,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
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
    #[serde(default, deserialize_with = "read_chart_drawings")]
    pub chart_drawings: Vec<ChartDrawing>,
}

impl FollowUp {
    pub fn is_published_market_reply(&self) -> bool {
        self.event.kind == "market_observation" && self.delivery == "sent"
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct WatchEvent {
    pub kind: String,
    pub watch_ref: Option<Uuid>,
    pub observed_at_ms: Option<i64>,
    pub acquired_at_ms: Option<i64>,
    pub slot_ms: Option<i64>,
    pub due_at_ms: Option<i64>,
    #[serde(default)]
    pub checks: Vec<MarketCheck>,
    #[serde(default)]
    pub sources: Vec<DialogueSource>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct MarketCheck {
    pub watch_ref: Uuid,
    pub sample: MarketSample,
    pub observation_mode: Option<String>,
    pub disposition: Option<String>,
    pub stage: Option<String>,
    pub record_ref: Option<Uuid>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct CloseLeg {
    pub interval: Option<String>,
    pub instrument: String,
    pub close_time_ms: i64,
    pub close: String,
    pub venue: Option<String>,
    pub network: Option<String>,
    pub basis: Option<String>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct MarketSample {
    pub kind: Option<String>,
    #[serde(default)]
    pub legs: Vec<CloseLeg>,
    pub count: Option<u64>,
    pub status: String,
    pub observed_at_ms: Option<i64>,
    pub source_time_ms: Option<i64>,
    pub instrument: Option<String>,
    pub interval: Option<String>,
    pub close: Option<String>,
    pub price: Option<String>,
    pub reason: Option<String>,
}

impl MarketSample {
    pub(crate) fn cross_interval_closes(
        &self,
        slot_ms: Option<i64>,
    ) -> Option<(&CloseLeg, &CloseLeg)> {
        let [first, second] = self.legs.as_slice() else {
            return None;
        };
        let end = self.source_time_ms?;
        if slot_ms.is_some_and(|slot| slot != end) {
            return None;
        }
        let instrument = self.instrument.as_deref()?;
        if self.status != "current" || first.interval == second.interval || instrument.is_empty() {
            return None;
        }
        for leg in [first, second] {
            let interval = super::Interval::from_label(leg.interval.as_deref()?)?;
            if leg.instrument != instrument
                || leg.close.is_empty()
                || leg.close_time_ms != end
                || end % interval.ms() != 0
            {
                return None;
            }
        }
        Some((first, second))
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct ExecutionNotification {
    pub message_ref: Uuid,
    pub item_ref: Uuid,
    pub created_at_ms: i64,
    pub kind: String,
    pub network: Option<String>,
    pub acceptance: String,
    pub order_status: Option<String>,
    pub filled_quantity: Option<String>,
    pub remaining_quantity: Option<String>,
    pub protection: Option<String>,
    pub text: String,
}

#[derive(Deserialize)]
struct WatchPage {
    schema_version: u64,
    kind: String,
    session_ref: Uuid,
    watches: Vec<Watch>,
    follow_up: Vec<FollowUp>,
    next_cursor: Option<String>,
    #[serde(default)]
    execution_notifications: Vec<serde_json::Value>,
    #[serde(default)]
    episodes: Vec<serde_json::Value>,
    #[serde(default)]
    orders: Vec<serde::de::IgnoredAny>,
    #[serde(default)]
    fills: Vec<serde::de::IgnoredAny>,
}

impl WatchPage {
    fn is_past_watch_collections(&self, include_execution: bool) -> bool {
        // Execution notices immediately follow Watch rows in Session history.
        (!include_execution && !self.execution_notifications.is_empty())
            || (!self.episodes.is_empty()
                && (!include_execution
                    || self.episodes.iter().all(|row| row.get("recap").is_none())))
            || !self.orders.is_empty()
            || !self.fills.is_empty()
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct WatchSnapshot {
    pub watches: Vec<Watch>,
    pub follow_ups: Vec<FollowUp>,
    pub execution_notifications: Vec<ExecutionNotification>,
    pub episodes: Vec<EpisodeRecap>,
    pub paginated: bool,
}

#[derive(Debug)]
pub(crate) enum WatchReadError {
    Inaccessible(String),
    Unavailable(String),
    Failed(String),
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WatchAction {
    Pause,
    Resume,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WatchControl {
    pub watch_ref: Uuid,
    pub expected_revision: u64,
    pub action: WatchAction,
}

#[derive(Debug)]
pub(crate) enum WatchControlError {
    Stale,
    Unavailable,
    Failed(String),
    Uncertain(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ControlState {
    Paused,
    Resumed,
    Refused,
}

#[derive(Deserialize)]
struct ControlReceipt {
    state: ControlState,
    watch_ref: Option<Uuid>,
    revision: Option<u64>,
}

impl Client {
    pub(crate) fn submit_watch_control(
        &self,
        session: Uuid,
        request: Uuid,
        control: WatchControl,
    ) -> Result<(), WatchControlError> {
        let (kind, reason) = match control.action {
            WatchAction::Pause => ("pause_watch", "用户从桌面暂停观察"),
            WatchAction::Resume => ("resume_watch", "用户从桌面恢复观察"),
        };
        let body = serde_json::json!({
            "kind": kind,
            "args": {
                "kind": "observation",
                "watch_ref": control.watch_ref,
                "expected_revision": control.expected_revision,
                "reason": reason,
            }
        });
        let response = self
            .agent
            .post(format!("{}/v1/sessions/{session}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(body.to_string().as_bytes())
            .map_err(|error| WatchControlError::Uncertain(super::request_error(error)))?;
        let status = response.status();
        match status {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => {
                return Err(WatchControlError::Unavailable);
            }
            StatusCode::CONFLICT => return Err(WatchControlError::Stale),
            _ if status.is_client_error() => {
                return Err(WatchControlError::Failed(status_error(status)));
            }
            _ => {}
        }
        let receipt: ControlReceipt =
            read_json(response, StatusCode::OK).map_err(WatchControlError::Uncertain)?;
        if matches!(receipt.state, ControlState::Refused) {
            return Err(WatchControlError::Stale);
        }
        if matches!(
            (control.action, receipt.state),
            (WatchAction::Pause, ControlState::Paused)
                | (WatchAction::Resume, ControlState::Resumed)
        ) && receipt.watch_ref == Some(control.watch_ref)
            && receipt.revision == control.expected_revision.checked_add(1)
        {
            Ok(())
        } else {
            Err(WatchControlError::Uncertain("观察回执不匹配".into()))
        }
    }

    pub(crate) fn get_watch_snapshot(
        &self,
        session: Uuid,
        include_execution: bool,
    ) -> Result<WatchSnapshot, WatchReadError> {
        read_watch_snapshot(session, include_execution, |path| {
            let response = self
                .get(&format!("{path}&desktop=1"))
                .map_err(WatchReadError::Failed)?;
            let status = response.status();
            if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                return Err(WatchReadError::Inaccessible(status_error(status)));
            }
            if status == StatusCode::NOT_FOUND {
                return Err(WatchReadError::Unavailable(status_error(status)));
            }
            read_json(response, StatusCode::OK).map_err(WatchReadError::Failed)
        })
    }
}

fn read_watch_snapshot(
    session: Uuid,
    include_execution: bool,
    mut get_page: impl FnMut(&str) -> Result<WatchPage, WatchReadError>,
) -> Result<WatchSnapshot, WatchReadError> {
    let base = format!("/v1/sessions/{session}?limit=100");
    let mut path = base.clone();
    let mut cursors = HashSet::new();
    let mut watches = HashMap::<Uuid, Watch>::new();
    let mut follow_ups = HashMap::new();
    let mut execution_notifications = HashMap::new();
    let mut episodes = HashMap::new();
    let mut paginated = false;
    loop {
        let page = get_page(&path)?;
        if page.schema_version != 1
            || page.kind != "session_history_page"
            || page.session_ref != session
        {
            return Err(WatchReadError::Failed("会话历史响应不匹配".into()));
        }
        let past_watch = page.is_past_watch_collections(include_execution);
        for watch in page.watches {
            if watches
                .get(&watch.watch_ref)
                .is_none_or(|old| old.revision <= watch.revision)
            {
                watches.insert(watch.watch_ref, watch);
            }
        }
        for mut follow_up in page.follow_up {
            if !follow_up.is_published_market_reply() {
                follow_up.chart_drawings.clear();
            }
            if !follow_up.text.trim().is_empty() {
                follow_ups.insert(follow_up.message_ref, follow_up);
            }
        }
        if include_execution {
            // An unrecognized notice must not prevent existing Watch rows from loading.
            for notice in page.execution_notifications {
                if let Ok(notice) = serde_json::from_value::<ExecutionNotification>(notice) {
                    execution_notifications.insert(notice.message_ref, notice);
                }
            }
        }
        if include_execution {
            for episode in page.episodes {
                if let Ok(episode) = serde_json::from_value::<EpisodeRecap>(episode) {
                    episodes.insert(episode.episode_ref, episode);
                }
            }
        }
        if past_watch {
            paginated |= page.next_cursor.is_some();
            break;
        }
        let Some(cursor) = page.next_cursor else {
            break;
        };
        if !is_cursor(&cursor) || !cursors.insert(cursor.clone()) {
            return Err(WatchReadError::Failed("会话历史分页游标无效".into()));
        }
        paginated = true;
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
    let mut execution_notifications: Vec<_> = execution_notifications.into_values().collect();
    execution_notifications.sort_unstable_by_key(|notice| {
        std::cmp::Reverse((notice.created_at_ms, notice.message_ref))
    });
    let mut episodes: Vec<_> = episodes.into_values().collect();
    episodes.sort_unstable_by_key(|episode| {
        std::cmp::Reverse((episode.started_at_ms, episode.episode_ref))
    });
    Ok(WatchSnapshot {
        watches,
        follow_ups,
        execution_notifications,
        episodes,
        paginated,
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
