use super::*;
use serde::Serialize;

const PATH: &str = "/v1/personal/today";

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Settings {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updates: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proactive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quiet_important: Option<bool>,
    pub morning: String,
    pub evening: String,
    pub weekly_day: u8,
    pub quiet_start: String,
    pub quiet_end: String,
    pub utc_offset: i32,
}

impl Settings {
    pub fn is_active(&self) -> bool {
        self.enabled || self.proactive == Some(true)
    }

    pub fn valid(&self) -> bool {
        (1..=7).contains(&self.weekly_day)
            && [
                &self.morning,
                &self.evening,
                &self.quiet_start,
                &self.quiet_end,
            ]
            .iter()
            .all(|s| {
                matches!(
                    s.as_bytes(),
                    [b'0'..=b'1', b'0'..=b'9', b':', b'0'..=b'5', b'0'..=b'9']
                        | [b'2', b'0'..=b'3', b':', b'0'..=b'5', b'0'..=b'9']
                )
            })
    }
}

#[derive(Deserialize)]
pub(crate) struct Brief {
    schema_version: u64,
    pub revision: u64,
    pub settings: Settings,
    #[serde(default)]
    pub proactive_supported: bool,
    pub checked_at_ms: Option<i64>,
    pub now_ms: i64,
    pub through: u64,
    pub notices: Vec<Notice>,
    pub items: Vec<Item>,
    pub more: bool,
}

impl Brief {
    pub fn latest(&self) -> u64 {
        self.notices.first().map_or(self.through, |n| n.id)
    }
    pub fn unread(&self) -> u64 {
        self.latest().saturating_sub(self.through)
    }
}

#[derive(Deserialize)]
pub(crate) struct Notice {
    pub id: u64,
    pub kind: Option<String>,
    pub title: String,
    pub created_at_ms: i64,
    pub summary: Option<String>,
    pub source_index: Option<usize>,
    #[serde(default)]
    pub source_indices: Vec<usize>,
    pub feedback: Option<String>,
    pub feedback_available: Option<bool>,
    pub feedback_revision: Option<u64>,
}

#[derive(Clone, Deserialize, PartialEq)]
pub(crate) struct Item {
    pub title: String,
    pub detail: String,
    pub kind: String,
    pub session_ref: Uuid,
    pub watch_ref: Option<Uuid>,
    pub watch_revision: Option<u64>,
    pub watch_purpose: Option<String>,
    pub watch_sample: Option<WatchSample>,
    pub task_ref: Option<Uuid>,
    pub revision: Option<u64>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub(crate) struct WatchSample {
    pub as_of_ms: i64,
    pub price: String,
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub(crate) enum Change {
    Read { through: u64 },
    Feedback { id: u64, feedback: &'static str },
    UndoFeedback { id: u64, feedback_revision: u64 },
    Configure { revision: u64, settings: Settings },
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Failure {
    Unsupported,
    Denied,
    Conflict,
    Invalid,
    Unavailable,
}

impl Client {
    pub(crate) fn get_today(&self) -> Result<Brief, Failure> {
        read_brief(self.get(PATH).map_err(|_| Failure::Unavailable)?)
    }

    pub(crate) fn update_today(&self, change: Change) -> Result<Brief, Failure> {
        let response = self
            .agent
            .post(format!("{}{PATH}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .send(serde_json::to_vec(&change).map_err(|_| Failure::Invalid)?)
            .map_err(|_| Failure::Unavailable)?;
        read_brief(response)
    }
}

fn read_brief(response: Response<ureq::Body>) -> Result<Brief, Failure> {
    use Failure::*;
    match response.status() {
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => return Err(Unsupported),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(Denied),
        StatusCode::CONFLICT => return Err(Conflict),
        StatusCode::OK => (),
        status if status.is_client_error() => return Err(Invalid),
        _ => return Err(Unavailable),
    }
    let brief: Brief = read_json(response, StatusCode::OK).map_err(|_| Invalid)?;
    if brief.schema_version != 1 || !brief.settings.valid() {
        return Err(Invalid);
    }
    Ok(brief)
}

#[cfg(test)]
mod tests {
    use super::{Brief, Change, Notice};
    use serde_json::json;

    #[test]
    fn today_feedback_revision_is_optional_and_undo_uses_it() {
        let mut response = json!({
            "id": 42, "title": "进展记录", "created_at_ms": 1800000000000_i64,
            "feedback": "irrelevant", "feedback_available": false
        });
        let legacy: Notice = serde_json::from_value(response.clone()).unwrap();
        assert_eq!(legacy.feedback.as_deref(), Some("irrelevant"));
        assert_eq!(legacy.feedback_revision, None);

        response["feedback_revision"] = json!(3);
        let current: Notice = serde_json::from_value(response).unwrap();
        let change = Change::UndoFeedback {
            id: current.id,
            feedback_revision: current.feedback_revision.unwrap(),
        };
        assert_eq!(
            serde_json::to_value(change).unwrap(),
            json!({ "action": "undo_feedback", "id": 42, "feedback_revision": 3 })
        );
    }

    #[test]
    fn today_unread_uses_sequence_numbers_even_after_retention() {
        let notices: Vec<_> = (37..=100).rev().map(|id| {
            json!({"id":id,"kind":"update","title":"新进展","created_at_ms":1800000000000_i64})
        }).collect();
        let mut brief: Brief = serde_json::from_value(json!({
            "schema_version":1, "revision":2, "now_ms":1800000000000_i64,
            "settings":{"enabled":false,"morning":"08:30","evening":"20:30","weekly_day":7,
                "quiet_start":"23:00","quiet_end":"07:00","utc_offset":480},
            "through":30,"notices":notices,"items":[],"more":true,"checked_at_ms":null
        }))
        .unwrap();
        assert_eq!(brief.latest(), 100);
        assert_eq!(brief.unread(), 70);
        brief.through = 99;
        assert_eq!(brief.unread(), 1);
        brief.through = 100;
        assert_eq!(brief.unread(), 0);
    }
}
