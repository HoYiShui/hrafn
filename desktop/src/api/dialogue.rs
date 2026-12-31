use super::{
    workspace_action::{WorkspaceAction, read_workspace_action, read_workspace_epoch},
    *,
};
use crate::annotation::Annotation;
use serde::Serialize;

const PAGE_SIZE: usize = 50;
pub(crate) const MAX_MESSAGE_BYTES: usize = 32 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Discussion {
    pub venue: String,
    pub network: String,
    pub instrument: String,
    pub instrument_type: String,
    pub interval: String,
    pub as_of_ms: i64,
    pub annotations: Vec<Annotation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adjustments: Vec<Adjustment>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Adjustment {
    pub annotation_index: usize,
    pub drawing_ref: Uuid,
    pub revision: u64,
}

impl Discussion {
    #[allow(dead_code, reason = "Used by the window replay example")]
    pub fn btc(as_of_ms: i64, annotations: Vec<Annotation>) -> Self {
        Self::new(ChartKey::default(), as_of_ms, annotations)
    }

    pub(crate) fn new(key: ChartKey, as_of_ms: i64, annotations: Vec<Annotation>) -> Self {
        Self {
            venue: "hyperliquid".into(),
            network: "MAINNET".into(),
            instrument: key.instrument.label().into(),
            instrument_type: "perpetual".into(),
            interval: key.interval.label().into(),
            as_of_ms,
            annotations,
            adjustments: Vec::new(),
        }
    }

    pub(crate) fn record_adjustments(&mut self, drawings: &crate::annotation::Drawings) {
        self.adjustments = drawings
            .attached
            .iter()
            .enumerate()
            .filter_map(|(annotation_index, &index)| {
                let source = drawings.agent_source(index)?;
                (self.annotations[annotation_index] != source.original).then_some(Adjustment {
                    annotation_index,
                    drawing_ref: source.drawing_ref,
                    revision: source.revision,
                })
            })
            .collect();
    }

    pub(crate) fn remove_annotation(&mut self, index: usize) {
        self.annotations.remove(index);
        self.adjustments.retain_mut(|item| {
            if item.annotation_index == index {
                return false;
            }
            if item.annotation_index > index {
                item.annotation_index -= 1;
            }
            true
        });
    }

    pub(crate) fn supported_key(&self) -> Option<ChartKey> {
        if self.venue != "hyperliquid"
            || self.network != "MAINNET"
            || self.instrument_type != "perpetual"
            || self.as_of_ms <= 0
            || !is_timestamp_ms(self.as_of_ms)
        {
            return None;
        }
        let instrument = Instrument::parse(&self.instrument)?;
        let interval = Interval::from_label(&self.interval)?;
        (instrument.label() == self.instrument).then_some(ChartKey::new(instrument, interval))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ChartContext {
    instrument: String,
    interval: String,
    as_of_ms: i64,
    visible_from_ms: i64,
    visible_to_ms: i64,
}

impl ChartContext {
    pub(crate) fn new(key: ChartKey, as_of_ms: i64, visible: (i64, i64)) -> Option<Self> {
        (is_timestamp_ms(as_of_ms)
            && is_timestamp_ms(visible.0)
            && is_timestamp_ms(visible.1)
            && visible.0 < visible.1)
            .then(|| Self {
                instrument: key.instrument.label().into(),
                interval: key.interval.label().into(),
                as_of_ms,
                visible_from_ms: visible.0,
                visible_to_ms: visible.1,
            })
    }

    pub(crate) fn can_include_drawing(&self, drawing: &ChartDrawing) -> bool {
        self.instrument == drawing.instrument.label()
            && self.interval == drawing.interval.label()
            && drawing.as_of_ms <= self.as_of_ms
    }

    pub(crate) fn get_viewport_for_discussion(
        &self,
        discussion: &Discussion,
    ) -> Option<(i64, i64)> {
        (self.instrument == discussion.instrument
            && self.interval == discussion.interval
            && self.as_of_ms == discussion.as_of_ms
            && self.visible_from_ms > 0
            && self.visible_from_ms < self.visible_to_ms
            && is_timestamp_ms(self.visible_to_ms))
        .then_some((self.visible_from_ms, self.visible_to_ms))
    }
}

pub(crate) fn read_chart_context<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<ChartContext>, D::Error> {
    let value = serde_json::Value::deserialize(input)?;
    // Optional history metadata must not make the message unreadable.
    Ok(ChartContext::deserialize(value).ok())
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub(crate) struct ChartDrawing {
    pub drawing_ref: Uuid,
    pub revision: u64,
    #[serde(deserialize_with = "read_drawing_interval")]
    pub interval: Interval,
    pub instrument: Instrument,
    pub as_of_ms: i64,
    pub annotation: Annotation,
    pub label: String,
    pub removed: bool,
}

impl ChartDrawing {
    pub fn chart_key(&self) -> ChartKey {
        ChartKey::new(self.instrument, self.interval)
    }
}

fn read_drawing_interval<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Interval, D::Error> {
    let label = String::deserialize(input)?;
    Interval::from_label(&label).ok_or_else(|| serde::de::Error::custom("Unknown chart interval"))
}

pub(super) fn read_chart_drawings<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Vec<ChartDrawing>, D::Error> {
    let value = serde_json::Value::deserialize(input)?;
    // A malformed or unsupported optional drawing does not make the reply unreadable.
    Ok(value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| ChartDrawing::deserialize(value).ok())
        .filter(|draw| {
            !draw.drawing_ref.is_nil()
                && (1..=MAX_SAFE_INTEGER as u64).contains(&draw.revision)
                && is_timestamp_ms(draw.as_of_ms)
                && draw.annotation.is_valid_for(draw.instrument)
        })
        .collect())
}

#[derive(Deserialize)]
pub struct SessionListing {
    pub session_ref: Uuid,
    pub name: String,
    #[serde(default)]
    pub activity: SessionActivity,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct SessionActivity {
    pub latest_activity_ms: Option<i64>,
    pub running: bool,
    pub awaiting_confirmation: bool,
    #[serde(default)]
    pub dialogue_only: bool,
    #[serde(default)]
    pub latest_message_seq: Option<i64>,
}

#[derive(Deserialize)]
pub struct SessionList {
    schema_version: u64,
    #[serde(default)]
    pub watch_layer: bool,
    #[serde(default)]
    pub market_studies: bool,
    pub personal: Option<SessionListing>,
    pub personal_archives: Option<Vec<SessionListing>>,
    pub sessions: Vec<SessionListing>,
}

#[derive(Debug)]
pub struct SessionReadError {
    pub message: String,
    pub inaccessible: bool,
}

impl From<String> for SessionReadError {
    fn from(message: String) -> Self {
        Self {
            message,
            inaccessible: false,
        }
    }
}

#[derive(Deserialize)]
pub struct SessionPage {
    schema_version: u64,
    session_ref: Uuid,
    pub name: String,
    pub messages: Vec<DialogueMessage>,
    pub(crate) binding_epoch: Option<Uuid>,
    pub next_before: Option<i64>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct DialogueSource {
    pub event_ref: Uuid,
    pub seq: i64,
}

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
pub(crate) struct DialogueEvidence {
    pub reply_ref: Option<Uuid>,
    #[serde(default)]
    pub memories: Vec<DialogueMemory>,
    #[serde(default, deserialize_with = "super::web_sources::read_web_sources")]
    pub web_sources: Vec<super::web_sources::WebSourceCall>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct DialogueMemory {
    pub record_ref: Uuid,
    pub revision: u64,
    pub state: String,
    pub content: String,
    pub quote: Option<String>,
    #[serde(default)]
    pub sources: Vec<DialogueSource>,
    pub previous: Option<DialogueSource>,
    pub successor: Option<DialogueSource>,
}

fn read_dialogue_evidence<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<DialogueEvidence, D::Error> {
    let value = serde_json::Value::deserialize(input)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MessageOrigin {
    #[default]
    Http,
    Telegram,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DialoguePart {
    Question,
    Reply,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct DialogueReference {
    pub event_ref: Uuid,
    pub part: DialoguePart,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DialogueAudience {
    Forum,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub(crate) struct AttachmentInfo {
    pub name: String,
    pub line_count: usize,
}

#[derive(Deserialize)]
pub struct DialogueMessage {
    pub(crate) attachment: Option<AttachmentInfo>,
    #[serde(default)]
    pub(crate) origin: MessageOrigin,
    pub(crate) reply_to: Option<DialogueReference>,
    pub(crate) audience: Option<DialogueAudience>,
    session_ref: Uuid,
    pub event_ref: Uuid,
    pub seq: i64,
    #[serde(default)]
    pub received_at_ms: Option<i64>,
    pub request_id: String,
    pub text: Option<String>,
    pub discussion: Option<serde_json::Value>,
    #[serde(default, deserialize_with = "read_chart_context")]
    pub(crate) chart_context: Option<ChartContext>,
    #[serde(default)]
    pub discussion_only: bool,
    #[serde(default, deserialize_with = "read_dialogue_evidence")]
    pub(crate) evidence: DialogueEvidence,
    #[serde(default)]
    pub(crate) study_links: Vec<studies::StudyLink>,
    pub result: HistoryResult,
}

#[derive(Deserialize)]
pub struct HistoryResult {
    #[serde(flatten)]
    pub state: MessageState,
    #[serde(default, deserialize_with = "read_chart_drawings")]
    pub(crate) chart_drawings: Vec<ChartDrawing>,
}

#[derive(Deserialize)]
pub struct Receipt {
    schema_version: u64,
    kind: String,
    pub event_ref: Uuid,
    scope_ref: String,
    pub seq: i64,
    #[serde(default, deserialize_with = "read_workspace_epoch")]
    pub(crate) workspace_epoch: Option<String>,
}

pub enum SendOutcome {
    Accepted(Receipt),
    Rejected(String),
    Unconfirmed(String),
}

#[derive(Deserialize)]
pub struct MessageResult {
    schema_version: u64,
    kind: String,
    pub event_ref: Uuid,
    #[serde(flatten)]
    pub state: MessageState,
    pub progress: Option<SessionProgress>,
    #[serde(default, deserialize_with = "read_chart_drawings")]
    pub(crate) chart_drawings: Vec<ChartDrawing>,
    #[serde(default, deserialize_with = "read_workspace_epoch")]
    pub(crate) workspace_epoch: Option<String>,
    #[serde(default, deserialize_with = "read_workspace_action")]
    pub(crate) workspace_action: Option<WorkspaceAction>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum MessageState {
    Received,
    Pending,
    Reply {
        text: String,
        #[serde(default, rename = "delivery", deserialize_with = "read_sent_delivery")]
        sent: bool,
        #[serde(
            default,
            deserialize_with = "super::order_proposals::read_order_view_ref"
        )]
        order_view_ref: Option<Uuid>,
    },
    Failed {
        notice: Option<String>,
    },
    NoReply,
    Withdrawn,
    Stopped {
        notice: Option<String>,
        text_recovery: Option<super::TextRecoveryOffer>,
    },
    Unavailable,
}

fn read_sent_delivery<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    let delivery = serde_json::Value::deserialize(d)?;
    Ok(delivery.get("status").and_then(|s| s.as_str()) == Some("sent"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PrivateSubmission {
    Standard,
    QuotedDiscussion,
    Steer,
}

fn get_private_submission(body: &str, personal: bool) -> Option<PrivateSubmission> {
    let serde_json::Value::Object(fields) = serde_json::from_str(body).ok()? else {
        return None;
    };
    let text = fields.get("text")?.as_str()?;
    if fields.contains_key("audience") {
        return None;
    }
    if let Some(event) = fields.get("steer_event_ref") {
        let target = event.as_str()?.parse::<Uuid>().ok()?;
        return (!personal && fields.len() == 2 && !target.is_nil() && !text.trim().is_empty())
            .then_some(PrivateSubmission::Steer);
    }
    let Some(parent) = fields.get("reply_to") else {
        return (!personal || fields.len() == 1).then_some(PrivateSubmission::Standard);
    };
    let target = DialogueReference::deserialize(parent).ok()?;
    if !parent.as_object().is_some_and(|p| p.len() == 2) {
        return None;
    }
    let attachment = fields.contains_key("attachment");
    let discussion = fields.get("discussion");
    if !fields.keys().all(|key| match key.as_str() {
        "text" | "reply_to" => true,
        "attachment" => !personal && discussion.is_none(),
        "discussion" | "chart_context" | "watch_layer" => !personal && !attachment,
        _ => false,
    }) {
        return None;
    }
    let Some(discussion) = discussion else {
        return Some(PrivateSubmission::Standard);
    };
    let discussion = Discussion::deserialize(discussion).ok()?;
    let key = discussion.supported_key()?;
    if target.event_ref.is_nil()
        || !(1..=8).contains(&discussion.annotations.len())
        || !discussion
            .annotations
            .iter()
            .all(|mark| mark.is_valid_for(key.instrument))
    {
        return None;
    }
    let mut adjusted = [false; 8];
    for item in &discussion.adjustments {
        if item.annotation_index >= discussion.annotations.len()
            || item.drawing_ref.is_nil()
            || !(1..=MAX_SAFE_INTEGER as u64).contains(&item.revision)
            || std::mem::replace(&mut adjusted[item.annotation_index], true)
        {
            return None;
        }
    }
    if let Some(viewport) = fields.get("chart_context") {
        let viewport = ChartContext::deserialize(viewport).ok()?;
        if viewport.instrument != discussion.instrument
            || viewport.interval != discussion.interval
            || !is_timestamp_ms(viewport.as_of_ms)
            || !is_timestamp_ms(viewport.visible_from_ms)
            || !is_timestamp_ms(viewport.visible_to_ms)
            || viewport.visible_from_ms >= viewport.visible_to_ms
        {
            return None;
        }
    } else if fields.contains_key("watch_layer") {
        return None;
    }
    Some(PrivateSubmission::QuotedDiscussion)
}

impl MessageState {
    pub(crate) fn is_hidden_reply(&self) -> bool {
        // Older Core versions return the redacted body without a reason code.
        matches!(self, Self::Reply { text, .. } if text == "当前无法查看这条回复。请重新查询。")
    }

    pub fn is_pending(&self) -> bool {
        matches!(self, Self::Received | Self::Pending)
    }
}

impl Client {
    pub fn personal_client(&self, personal_conversations: bool) -> Self {
        Self {
            personal: true,
            personal_conversations,
            ..self.clone()
        }
    }

    pub(crate) fn scope(&self, session: Uuid) -> String {
        if self.personal_conversations {
            format!("personal:{session}")
        } else if self.personal {
            "general".into()
        } else {
            format!("session:{session}")
        }
    }

    pub fn list_sessions(&self) -> Result<SessionList, SessionReadError> {
        let mut response = self.get("/v1/sessions?navigation=1")?;
        if response.status() == StatusCode::BAD_REQUEST {
            response = self.get("/v1/sessions")?;
        }
        if matches!(
            response.status(),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        ) {
            return Err(SessionReadError {
                message: status_error(response.status()),
                inaccessible: true,
            });
        }
        let list: SessionList = read_json(response, StatusCode::OK)?;
        if list.schema_version != 1 {
            return Err(SessionReadError::from(
                "Invalid Hrafn Session list".to_owned(),
            ));
        }
        Ok(list)
    }

    pub fn get_session_messages(
        &self,
        session: Uuid,
        before: Option<i64>,
    ) -> Result<SessionPage, SessionReadError> {
        let mut path = if self.personal {
            format!("/v1/personal/messages?limit={PAGE_SIZE}")
        } else {
            format!("/v1/sessions/{session}/messages?limit={PAGE_SIZE}")
        };
        if self.personal_conversations {
            path.push_str(&format!("&conversation={session}"));
        }
        if let Some(before) = before {
            path.push_str(&format!("&before={before}"));
        }
        let response = if self.personal {
            self.get(&path)?
        } else {
            self.agent
                .get(format!("{}{path}", self.base))
                .header(header::AUTHORIZATION, self.authorization.clone())
                .header("Hrafn-Order-Cards", "1")
                .call()
                .map_err(request_error)?
        };
        if matches!(
            response.status(),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
        ) {
            return Err(SessionReadError {
                message: status_error(response.status()),
                inaccessible: true,
            });
        }
        let mut page: SessionPage = read_json(response, StatusCode::OK)?;
        for message in &mut page.messages {
            if !self.personal
                || !matches!(&message.result.state, MessageState::Reply { .. })
                || message.result.state.is_hidden_reply()
            {
                message.study_links.clear();
            }
        }
        if page.schema_version != 1
            || page.session_ref != session
            || page.messages.len() > PAGE_SIZE
            || page.messages.iter().any(|m| {
                m.session_ref != session
                    || !is_seq(m.seq)
                    || before.is_some_and(|before| m.seq >= before)
                    || !is_request_id(&m.request_id)
                    || (m.origin == MessageOrigin::Telegram
                        && m.request_id != format!("tg-{}", m.event_ref))
            })
            || page
                .messages
                .windows(2)
                .any(|pair| pair[0].seq >= pair[1].seq)
            || page
                .next_before
                .is_some_and(|cursor| page.messages.first().map(|m| m.seq) != Some(cursor))
        {
            return Err(String::from("Invalid Hrafn dialogue page").into());
        }
        Ok(page)
    }

    pub(crate) fn change_personal_main(
        &self,
        archive: Uuid,
        restore: Option<Uuid>,
    ) -> Result<(), String> {
        let body = restore.map_or_else(
            || serde_json::json!({ "archive": archive }),
            |restore| serde_json::json!({ "archive": archive, "restore": restore }),
        );
        let response = self
            .agent
            .post(format!("{}/v1/personal/main", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .send(body.to_string().as_bytes())
            .map_err(request_error)?;
        match response.status() {
            StatusCode::OK => Ok(()),
            StatusCode::CONFLICT => Err("个人主会话已在另一端更换，请重试".into()),
            status => Err(status_error(status)),
        }
    }

    pub fn get_discussion_candles(
        &self,
        discussion: &Discussion,
        mark: Annotation,
    ) -> Result<CandleHistory, String> {
        let key = discussion
            .supported_key()
            .filter(|key| mark.is_valid_for(key.instrument))
            .ok_or_else(|| "无法读取该市场或周期的历史行情".to_owned())?;
        let focus = mark.start_ms().midpoint(mark.end_ms());
        self.candle_history_near(key, discussion.as_of_ms, focus)
    }

    pub(crate) fn get_snapshot_candles(
        &self,
        discussion: &Discussion,
        mark: Annotation,
        viewport: Option<(i64, i64)>,
    ) -> Result<(CandleHistory, Option<(i64, i64)>), String> {
        let mut history = self.get_discussion_candles(discussion, mark)?;
        let (Some(viewport), Some(key)) = (viewport, discussion.supported_key()) else {
            return Ok((history, None));
        };
        // Horizontal lines span the whole chart. Other annotations must intersect the time axis.
        if !matches!(mark, Annotation::Horizontal { .. })
            && (mark.end_ms() < viewport.0 || mark.start_ms() > viewport.1)
        {
            return Ok((history, None));
        }
        let restored =
            self.restore_snapshot_viewport(key, &mut history, viewport, discussion.as_of_ms);
        Ok((history, restored))
    }

    /// Every new message has its own key. Reusing the key requires the same body.
    pub fn send(&self, session: Uuid, request: Uuid, body: &str) -> SendOutcome {
        // Retries also pass through here, including requests restored from disk.
        let Some(submission) = get_private_submission(body, self.personal) else {
            return SendOutcome::Rejected("当前会话或请求内容不支持此发送组合".into());
        };
        if body.len() > MAX_MESSAGE_BYTES {
            return SendOutcome::Rejected("Session message exceeds the request limit".into());
        }
        let response = self
            .agent
            .post(format!(
                "{}/v1/messages?scope={}",
                self.base,
                self.scope(session)
            ))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(body.as_bytes());
        let initial_error = match response {
            Ok(response) if response.status() == StatusCode::CREATED => {
                match read_receipt(response, StatusCode::CREATED) {
                    Ok(receipt) => return SendOutcome::Accepted(receipt),
                    Err(error) => error,
                }
            }
            Ok(response) => {
                let status = response.status();
                let error = match (submission, status) {
                    (PrivateSubmission::QuotedDiscussion, StatusCode::BAD_REQUEST) => {
                        "Core 拒绝了带图标注的私下追问（HTTP 400）。此版本可能尚不支持该组合。"
                            .into()
                    }
                    (PrivateSubmission::QuotedDiscussion, StatusCode::NOT_FOUND) => {
                        "找不到已送达的配对 Topic 原文，或当前无权引用。".into()
                    }
                    (PrivateSubmission::Steer, StatusCode::BAD_REQUEST) => {
                        "插话请求格式被拒绝（HTTP 400）".into()
                    }
                    (PrivateSubmission::Steer, StatusCode::UNAUTHORIZED) => {
                        "插话鉴权失败（HTTP 401）".into()
                    }
                    (PrivateSubmission::Steer, StatusCode::NOT_FOUND) => {
                        "插话目标不匹配或当前无权访问（HTTP 404）".into()
                    }
                    (PrivateSubmission::Steer, StatusCode::CONFLICT) => {
                        "目标回复已结束或已不可插话（HTTP 409）".into()
                    }
                    (_, StatusCode::CONFLICT) if self.personal_conversations => {
                        "个人主会话状态已变化，请刷新会话后重试".into()
                    }
                    _ => status_error(status),
                };
                if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT {
                    return SendOutcome::Rejected(error);
                }
                error
            }
            Err(error) => request_error(error),
        };
        match self.get_receipt(session, request) {
            Ok(Some(receipt)) => SendOutcome::Accepted(receipt),
            Ok(None) => SendOutcome::Unconfirmed(initial_error),
            Err(error) if error == initial_error => SendOutcome::Unconfirmed(error),
            Err(error) => SendOutcome::Unconfirmed(format!("{initial_error} · 查询回执时 {error}")),
        }
    }

    pub fn retry_submission(&self, session: Uuid, request: Uuid, body: &str) -> SendOutcome {
        match self.get_receipt(session, request) {
            Ok(Some(receipt)) => SendOutcome::Accepted(receipt),
            Ok(None) => self.send(session, request, body),
            Err(error) => SendOutcome::Unconfirmed(format!("原回执暂不可查 · {error}")),
        }
    }

    pub fn get_receipt(&self, session: Uuid, request: Uuid) -> Result<Option<Receipt>, String> {
        let response = self.get(&format!(
            "/v1/receipts/{request}?scope={}",
            self.scope(session)
        ))?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        read_receipt(response, StatusCode::OK).map(Some)
    }

    #[cfg(test)]
    fn get_result_for_tests(
        &self,
        session: Uuid,
        request: &str,
    ) -> Result<Option<MessageResult>, String> {
        let response = self.get(&result_path(&self.scope(session), request)?)?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        read_message_result(response).map(Some)
    }
}

pub(super) fn result_path(scope: &str, request: &str) -> Result<String, String> {
    if !is_request_id(request) {
        return Err("Invalid Hrafn request ID".into());
    }
    Ok(format!("/v1/results/{request}?scope={scope}"))
}

pub(super) fn read_message_result(response: Response<ureq::Body>) -> Result<MessageResult, String> {
    let result: MessageResult = read_json(response, StatusCode::OK)?;
    if result.schema_version != 1 || result.kind != "result" {
        return Err("Invalid Hrafn message result".into());
    }
    Ok(result)
}

fn read_receipt(response: Response<ureq::Body>, expected: StatusCode) -> Result<Receipt, String> {
    let mut receipt: Receipt = read_json(response, expected)?;
    if expected != StatusCode::CREATED {
        receipt.workspace_epoch = None;
    }
    if receipt.schema_version != 1
        || receipt.kind != "accepted"
        || receipt.scope_ref.is_empty()
        || receipt.scope_ref.encode_utf16().count() > 256
        || !is_seq(receipt.seq)
    {
        return Err("Invalid Hrafn message receipt".into());
    }
    Ok(receipt)
}

fn is_seq(seq: i64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&seq)
}

pub(super) fn is_request_id(request: &str) -> bool {
    (1..=128).contains(&request.len())
        && request
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    struct Exchange {
        path: String,
        submission: Option<(Option<Uuid>, String)>,
        response: Option<(&'static str, serde_json::Value)>,
    }

    #[test]
    fn telegram_origin_requires_the_matching_event_but_http_keys_are_opaque() {
        let session = Uuid::new_v4();
        let event = Uuid::new_v4();
        let path = format!("/v1/sessions/{session}/messages?limit=50");
        let mut row = json!({"event_ref":event, "session_ref":session, "seq":1,
            "request_id":format!("tg-{event}"), "text":"同一个问题", "result":{"state":"pending"}});
        let page = |row| {
            (
                path.clone(),
                "200 OK",
                json!({"schema_version":1,
            "session_ref":session,"name":"BTC","messages":[row]}),
            )
        };
        let http = page(row.clone());
        row["origin"] = json!("telegram");
        let topic = page(row.clone());
        row["event_ref"] = json!(Uuid::new_v4());
        let mismatch = page(row.clone());
        row["origin"] = json!("unknown");
        let (client, worker) = api_for_tests(vec![http, topic, mismatch, page(row)]);
        for expected in [MessageOrigin::Http, MessageOrigin::Telegram] {
            let page = client.get_session_messages(session, None).unwrap();
            assert_eq!(page.messages[0].origin, expected);
        }
        assert!(client.get_session_messages(session, None).is_err());
        assert!(client.get_session_messages(session, None).is_err());
        worker.join().unwrap();
    }

    fn api_for_tests(
        responses: Vec<(String, &'static str, serde_json::Value)>,
    ) -> (Client, thread::JoinHandle<()>) {
        serve_for_tests(
            responses
                .into_iter()
                .map(|(path, status, body)| Exchange {
                    path,
                    submission: None,
                    response: Some((status, body)),
                })
                .collect(),
        )
    }

    #[test]
    fn study_reads_require_valid_pages_and_distinguish_lost_access() {
        use crate::api::studies::Failure;
        let session = Uuid::new_v4();
        let path = format!("/v1/sessions/{session}/studies");
        let page = json!({"schema_version":1,"studies":[],"next_before":17});
        let (client, worker) = api_for_tests(vec![
            (path.clone(), "200 OK", page.clone()),
            (format!("{path}?before=17"), "200 OK", page),
            (
                path.clone(),
                "200 OK",
                json!({"schema_version":2,"studies":[]}),
            ),
            (path.clone(), "503 Service Unavailable", json!({})),
            (path, "403 Forbidden", json!({})),
        ]);
        for _ in 0..3 {
            assert!(matches!(
                client.list_studies(session),
                Err(Failure::Unavailable)
            ));
        }
        assert!(matches!(client.list_studies(session), Err(Failure::Denied)));
        worker.join().unwrap();
    }

    #[test]
    fn stopped_text_posts_only_the_requested_action_and_checks_the_receipt() {
        use crate::api::{TextRecovery, TextRecoveryKind};
        let session = Uuid::new_v4();
        let input = Uuid::new_v4();
        let actions = [
            (
                TextRecoveryKind::WithdrawText,
                "withdraw_text",
                json!({
                    "state": "withdrawn", "withdrawn_input_ref": input,
                }),
                Ok(true),
            ),
            (
                TextRecoveryKind::FinishText,
                "finish_text",
                json!({
                    "state": "finished", "finished_input_ref": input,
                }),
                Ok(true),
            ),
            (
                TextRecoveryKind::FinishText,
                "finish_text",
                json!({
                    "state": "finished", "finished_input_ref": Uuid::new_v4(),
                }),
                Err("Invalid Hrafn text recovery receipt".to_owned()),
            ),
        ];
        for (kind, wire_kind, response, expected) in actions {
            let request = Uuid::new_v4();
            let (client, worker) = serve_for_tests(vec![Exchange {
                path: format!("/v1/sessions/{session}"),
                submission: Some((
                    Some(request),
                    format!(r#"{{"kind":"{wire_kind}","input_ref":"{input}"}}"#),
                )),
                response: Some(("200 OK", response)),
            }]);
            assert_eq!(
                client.resolve_stopped_text(
                    session,
                    request,
                    TextRecovery {
                        kind,
                        input_ref: input
                    }
                ),
                expected
            );
            worker.join().unwrap();
        }
    }

    fn serve_for_tests(exchanges: Vec<Exchange>) -> (Client, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let base = format!("http://{address}");
        let worker = thread::spawn(move || {
            for exchange in exchanges {
                let (mut connection, _) = listener.accept().unwrap();
                connection
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(&mut connection);
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                let method = if exchange.submission.is_some() {
                    "POST"
                } else {
                    "GET"
                };
                assert_eq!(
                    request_line.trim_end(),
                    format!("{method} {} HTTP/1.1", exchange.path)
                );
                let headers = reader
                    .by_ref()
                    .lines()
                    .map(Result::unwrap)
                    .take_while(|line| !line.is_empty())
                    .collect::<Vec<_>>();
                assert!(
                    headers
                        .iter()
                        .any(|line| line.eq_ignore_ascii_case("authorization: Bearer synthetic"))
                );
                if let Some((request, body)) = exchange.submission {
                    let key = headers.iter().find_map(|line| {
                        let (header, value) = line.split_once(':')?;
                        header
                            .eq_ignore_ascii_case("Idempotency-Key")
                            .then(|| value.trim())
                    });
                    assert_eq!(key, request.map(|request| request.to_string()).as_deref());
                    let len = headers
                        .iter()
                        .find_map(|line| {
                            let (header, value) = line.split_once(':')?;
                            header
                                .eq_ignore_ascii_case("Content-Length")
                                .then(|| value.trim().parse::<usize>().unwrap())
                        })
                        .unwrap();
                    let mut actual = vec![0; len];
                    reader.read_exact(&mut actual).unwrap();
                    assert_eq!(actual, body.as_bytes());
                }
                let Some((status, body)) = exchange.response else {
                    continue;
                };
                let body = body.to_string();
                write!(
                    connection,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let agent = ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .proxy(None)
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(3)))
                .build(),
        );
        let client = Client {
            personal: false,
            personal_conversations: false,
            agent,
            base,
            port: address.port(),
            authorization: HeaderValue::from_static("Bearer synthetic"),
        };
        (client, worker)
    }

    #[test]
    fn progress_404_rechecks_archived_result_and_legacy_uses_nested_error() {
        let session = Uuid::from_u128(1);
        let event = Uuid::from_u128(2);
        let path = format!("/v1/results/request-1?scope=session:{session}");
        let probe = format!("{path}&progress=1");
        let reply = json!({"schema_version":1,"kind":"result","event_ref":event,"state":"reply","text":"已归档的正式正文"});
        let (client, server) = api_for_tests(vec![
            (
                probe.clone(),
                "404 Not Found",
                json!({"schema_version":1,"error":{"code":"NOT_FOUND"}}),
            ),
            (path.clone(), "200 OK", reply.clone()),
            (
                probe,
                "400 Bad Request",
                json!({"schema_version":1,"error":{"code":"INVALID_SCOPE"}}),
            ),
            (path, "200 OK", reply),
        ]);
        let mut protocol = ResultProtocol::Progress;
        for expected in [ResultProtocol::Progress, ResultProtocol::Legacy] {
            let ResultRead::Found(result) = client
                .get_session_result(session, "request-1", &mut protocol)
                .unwrap()
            else {
                panic!("authorized ordinary result must remain readable");
            };
            assert_eq!(
                result.state,
                MessageState::Reply {
                    text: "已归档的正式正文".into(),
                    sent: false,
                    order_view_ref: None,
                }
            );
            assert_eq!(protocol, expected);
        }
        server.join().unwrap();
    }

    #[test]
    fn reads_d01_pages_and_late_results_by_the_original_request_id() {
        let session = Uuid::new_v4();
        let event = Uuid::new_v4();
        let cutoff = 1_798_192_800_000_i64;
        let message = json!({
            "session_ref": session, "event_ref": event, "seq": 42, "request_id":"demo-discussion-a",
            "received_at_ms": cutoff + 1500, "text":"回踩入场价的风险是什么？",
            "discussion": {"venue":"hyperliquid", "network":"MAINNET", "instrument":"BTC",
                "instrument_type":"perpetual", "interval":"1h", "as_of_ms":cutoff, "annotations":[{
                    "direction":"long", "start_ms":cutoff - 7_200_000, "end_ms":cutoff - 3_600_000,
                    "entry":"90000", "take_profit":"93000", "stop_loss":"89000"
                }]},
            "result":{"state":"received"}
        });
        let result_path = format!("/v1/results/demo-discussion-a?scope=session:{session}");
        let (client, worker) = api_for_tests(vec![
            (
                "/v1/sessions?navigation=1".into(),
                "200 OK",
                json!({"schema_version":1,"sessions":[{"session_ref":session,"name":"BTC 回撤"}]}),
            ),
            (
                format!("/v1/sessions/{session}/messages?limit=50"),
                "200 OK",
                json!({
                    "schema_version":1,"session_ref":session,"name":"BTC 回撤","messages":[message],"next_before":42
                }),
            ),
            (
                format!("/v1/sessions/{session}/messages?limit=50&before=42"),
                "200 OK",
                json!({
                    "schema_version":1,"session_ref":session,"name":"BTC 回撤","messages":[],"next_before":null
                }),
            ),
            (
                result_path.clone(),
                "404 Not Found",
                json!({"schema_version":1,"error":"NOT_FOUND"}),
            ),
            (
                result_path,
                "200 OK",
                json!({"schema_version":1,"kind":"result","event_ref":event,
                "state":"reply","text":"先核对成交量。","delivery":{"status":"available","attempts":0}}),
            ),
            (
                format!(
                    "/v1/market/candles?instrument=BTC&interval=1h&limit=100&as_of_ms={cutoff}"
                ),
                "200 OK",
                json!({
                    "kind":"candles","venue":"hyperliquid","network":"MAINNET","instrument":"BTC",
                    "instrument_type":"perpetual","basis":"perpetual_trade_ohlcv","interval":"1h",
                    "as_of_ms":cutoff,"observed_at_ms":cutoff + 3_600_000,"requested_count":100,"status":"missing"
                }),
            ),
        ]);
        assert_eq!(
            client.list_sessions().unwrap().sessions[0].session_ref,
            session
        );
        let page = client.get_session_messages(session, None).unwrap();
        let message = &page.messages[0];
        assert_eq!(message.result.state, MessageState::Received);
        assert!(
            client
                .get_session_messages(session, page.next_before)
                .unwrap()
                .messages
                .is_empty()
        );
        assert!(
            client
                .get_result_for_tests(session, &message.request_id)
                .unwrap()
                .is_none()
        );
        let result = client
            .get_result_for_tests(session, &message.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(result.event_ref, event);
        assert_eq!(
            result.state,
            MessageState::Reply {
                text: "先核对成交量。".into(),
                sent: false,
                order_view_ref: None,
            }
        );
        let discussion: Discussion =
            serde_json::from_value(message.discussion.clone().unwrap()).unwrap();
        assert_eq!(discussion.as_of_ms, cutoff);
        let Annotation::Position(position) = discussion.annotations[0] else {
            panic!("legacy position attachment must remain readable");
        };
        assert_eq!(
            position.stop_loss,
            crate::annotation::Price::from_dollars(89000)
        );
        assert_eq!(
            client
                .get_discussion_candles(&discussion, discussion.annotations[0])
                .unwrap_err(),
            "No closed BTC candles at this cutoff"
        );
        worker.join().unwrap();
    }

    fn candle_page_for_tests(
        interval: Interval,
        cutoff: i64,
        limit: usize,
        live: bool,
    ) -> (String, &'static str, serde_json::Value) {
        market_candle_page_for_tests(
            ChartKey::new(Instrument::Btc, interval),
            cutoff,
            limit,
            live,
        )
    }

    fn market_candle_page_for_tests(
        key: ChartKey,
        cutoff: i64,
        limit: usize,
        live: bool,
    ) -> (String, &'static str, serde_json::Value) {
        let instrument = key.instrument.label();
        let interval = key.interval;
        let duration = interval.ms();
        let end = cutoff - cutoff % duration;
        let mut path = format!(
            "/v1/market/candles?instrument={instrument}&interval={}&limit={limit}",
            interval.label()
        );
        if !live {
            path.push_str(&format!("&as_of_ms={cutoff}"));
        }
        let start = end - duration * limit as i64;
        let candles: Vec<_> = (0..limit)
            .map(|i| {
                let open = start + i as i64 * duration;
                json!({"open_time_ms":open,"close_time_ms":open + duration,
                    "open":"10.5","high":"12","low":"10","close":"11.25","volume":"0"})
            })
            .collect();
        (
            path,
            "200 OK",
            json!({
                "kind":"candles","venue":"hyperliquid","network":"MAINNET","instrument":instrument,
                "instrument_type":"perpetual","basis":"perpetual_trade_ohlcv","interval":interval.label(),
                "as_of_ms":cutoff,"observed_at_ms":cutoff,"requested_count":limit,"status":"current",
                "source_time_ms":end,"forming_excluded":cutoff != end,"missing_count":0,"candles":candles,
            }),
        )
    }

    #[test]
    fn reopens_each_discussion_interval_at_its_cutoff_with_ema104_history() {
        let cutoff = 1_798_192_812_345;
        for interval in [Interval::M15, Interval::H1, Interval::H4, Interval::D1] {
            let duration = interval.ms();
            let end = cutoff - cutoff % duration;
            let (client, worker) = api_for_tests(vec![
                candle_page_for_tests(interval, cutoff, 100, false),
                candle_page_for_tests(interval, end - 100 * duration, 100, false),
                candle_page_for_tests(interval, end - 200 * duration, 100, false),
                candle_page_for_tests(interval, end - 300 * duration, 100, false),
            ]);
            let payload = json!({
                "venue":"hyperliquid","network":"MAINNET","instrument":"BTC","instrument_type":"perpetual",
                "interval":interval.label(),"as_of_ms":cutoff,"annotations":[
                    {"kind":"horizontal_line","start_ms":end - duration,"price":"91000"},
                    {"kind":"trend_line","start_ms":end - 3 * duration,"end_ms":end - duration,
                        "start_price":"90000","end_price":"92000"},
                    {"kind":"rectangle","start_ms":end - 6 * duration,"end_ms":end - 4 * duration,
                        "start_price":"93000","end_price":"95000"}
                ]
            });
            let discussion: Discussion = serde_json::from_value(payload.clone()).unwrap();
            assert_eq!(
                discussion.supported_key(),
                Some(ChartKey::new(Instrument::Btc, interval))
            );
            assert_eq!(Interval::from_ms(duration), Some(interval));
            assert!(
                discussion
                    .annotations
                    .iter()
                    .all(|mark| mark.is_valid_for(Instrument::Btc))
            );
            assert_eq!(serde_json::to_value(&discussion).unwrap(), payload);

            let history = client
                .get_discussion_candles(&discussion, discussion.annotations[0])
                .unwrap();
            assert_eq!(history.as_of_ms, cutoff);
            assert_eq!(history.warmup, None);
            assert_eq!(history.bars.len(), 400);
            assert_eq!(
                history.bars[160].time.as_millisecond(),
                end - 240 * duration
            );
            for (i, bar) in history.bars.iter().enumerate() {
                assert_eq!(bar.time.as_millisecond(), end - (400 - i as i64) * duration);
            }
            worker.join().unwrap();
        }
        let mut unsupported = Discussion::btc(cutoff, vec![]);
        unsupported.interval = "5m".into();
        assert_eq!(unsupported.supported_key(), None);
        assert_eq!(Interval::from_ms(300_000), None);
    }

    fn empty_candle_page_for_tests(
        interval: Interval,
        cutoff: i64,
    ) -> (String, &'static str, serde_json::Value) {
        let mut response = candle_page_for_tests(interval, cutoff, 100, false);
        response.2["status"] = json!("missing");
        response.2["source_time_ms"] = json!(null);
        response.2["candles"] = json!([]);
        response.2["missing_count"] = json!(100);
        response
    }

    #[test]
    fn restores_the_submitted_axis_and_keeps_the_marker_fallback() {
        use crate::{
            annotation::{Annotation, Price},
            api::{ChartKey, Discussion, Interval},
            chart::Chart,
        };
        use serde_json::json;

        let interval = Interval::H1;
        let hour = interval.ms();
        let cutoff = 1_798_491_600_000_i64;
        let start = 1_798_297_200_000_i64;
        let discussion: Discussion = serde_json::from_value(json!({
            "venue":"hyperliquid", "network":"MAINNET", "instrument_type":"perpetual",
            "instrument":"BTC", "interval":"1h", "as_of_ms":cutoff,
            "annotations":[{"kind":"rectangle", "start_ms":start, "end_ms":start + 6 * hour,
                "start_price":"47000", "end_price":"51000"}]
        }))
        .unwrap();
        let mark = discussion.annotations[0];
        let submitted = (start - 2 * hour, start + 9 * hour);
        let legacy = (start - 9 * hour, start + 15 * hour);
        let older = (cutoff - 600 * hour, cutoff - 589 * hour);
        let older_cutoff = older.1 + hour;
        let horizontal = Annotation::Horizontal {
            start_ms: start,
            price: Price::from_dollars(47_000),
        };
        for (mark, requested, visible, read_cutoff) in [
            (mark, Some(submitted), submitted, cutoff),
            (mark, None, legacy, cutoff),
            (mark, Some(older), legacy, cutoff),
            (horizontal, Some(older), older, older_cutoff),
            (
                horizontal,
                Some((cutoff + hour, cutoff + 2 * hour)),
                (start - 12 * hour, start + 12 * hour),
                cutoff,
            ),
        ] {
            let pages_at = |end| {
                (0..4).map(move |page| {
                    candle_page_for_tests(interval, end - page * 100 * hour, 100, false)
                })
            };
            let mut pages: Vec<_> = pages_at(cutoff).collect();
            if read_cutoff != cutoff {
                pages.extend(pages_at(read_cutoff));
            }
            let (client, worker) = api_for_tests(pages);
            let mut discussion = discussion.clone();
            discussion.annotations[0] = mark;
            let (history, viewport) = client
                .get_snapshot_candles(&discussion, mark, requested)
                .unwrap();
            assert_eq!(history.as_of_ms, read_cutoff);
            let mut chart = Chart::from_candle_history(ChartKey::default(), history);
            chart.as_of_ms = discussion.as_of_ms;
            chart.locate_snapshot(mark, viewport);
            assert_eq!(chart.visible_range_ms(), visible);
            assert_eq!(chart.history, Some(mark));
            assert_eq!(chart.as_of_ms, cutoff);
            assert_eq!(chart.last_closed_ms(), read_cutoff);
            worker.join().unwrap();
        }

        let denied = candle_page_for_tests(interval, cutoff, 100, false).0;
        let (client, worker) = api_for_tests(vec![(denied, "403 Forbidden", json!({}))]);
        let invalid = Annotation::Horizontal {
            start_ms: -1,
            price: Price::from_dollars(47_000),
        };
        assert_eq!(
            client
                .get_snapshot_candles(&discussion, invalid, Some(older))
                .unwrap_err(),
            "无法读取该市场或周期的历史行情"
        );
        assert_eq!(
            client
                .get_snapshot_candles(&discussion, horizontal, Some(older))
                .unwrap_err(),
            status_error(StatusCode::FORBIDDEN)
        );
        worker.join().unwrap();
    }

    #[test]
    fn reopens_wide_and_panned_snapshot_axes_without_repeating_pages() {
        let hour = Interval::H1.ms();
        let cutoff = 1_798_614_000_000;
        let mark = Annotation::Horizontal {
            start_ms: cutoff - hour,
            price: crate::annotation::Price::from_dollars(12),
        };
        let discussion = Discussion::btc(cutoff, vec![mark]);
        for (axis, count, warmup) in [
            ((1_797_172_200_000, 1_798_439_123_077), 600, 200),
            (
                (cutoff - 340 * hour - hour / 2, cutoff - 300 * hour),
                500,
                160,
            ),
            (
                (cutoff - 401 * hour - hour / 2, cutoff - 350 * hour),
                600,
                199,
            ),
            (
                (cutoff - 1024 * hour - hour / 2, cutoff + 15 * hour),
                1024,
                0,
            ),
        ] {
            let first = cutoff - count * hour;
            let mut pages: Vec<_> = (0..count)
                .step_by(100)
                .map(|offset| {
                    candle_page_for_tests(Interval::H1, cutoff - offset * hour, 100, false)
                })
                .collect();
            if count == 1024 {
                pages[10].2["candles"].as_array_mut().unwrap().drain(..76);
                pages[10].2["missing_count"] = json!(76);
                pages.push(empty_candle_page_for_tests(
                    Interval::H1,
                    cutoff - 1100 * hour,
                ));
            }
            let (client, worker) = api_for_tests(pages);
            let (history, viewport) = client
                .get_snapshot_candles(&discussion, mark, Some(axis))
                .unwrap();
            assert_eq!(viewport, Some(axis));
            assert!(
                history
                    .bars
                    .iter()
                    .map(|bar| bar.time.as_millisecond())
                    .eq((0..count).map(|i| first + i * hour))
            );
            let mut chart = crate::chart::Chart::from_candle_history(ChartKey::default(), history);
            chart.locate_snapshot(mark, viewport);
            assert_eq!(chart.visible_range_ms(), axis);
            assert_eq!(chart.visible_warmup_count(), warmup);
            worker.join().unwrap();
        }
    }

    #[test]
    fn snapshot_fills_both_sides_of_an_off_grid_marker_window() {
        let hour = Interval::H1.ms();
        let cutoff = 1_798_614_000_000;
        let mark = Annotation::Horizontal {
            start_ms: 1_797_548_400_000,
            price: crate::annotation::Price::from_dollars(12),
        };
        let discussion = Discussion::btc(cutoff, vec![mark]);
        let axis = (1_797_172_200_000, 1_798_439_123_077);
        let pages = [
            (175, 100),
            (275, 100),
            (375, 100),
            (475, 100),
            (575, 25),
            (100, 75),
            (48, 52),
        ]
        .into_iter()
        .map(|(offset, limit)| {
            candle_page_for_tests(Interval::H1, cutoff - offset * hour, limit, false)
        })
        .collect();
        let (client, worker) = api_for_tests(pages);
        let (history, viewport) = client
            .get_snapshot_candles(&discussion, mark, Some(axis))
            .unwrap();
        assert_eq!(viewport, Some(axis));
        assert!(
            history
                .bars
                .iter()
                .map(|bar| bar.time.as_millisecond())
                .eq((49..=600).rev().map(|offset| cutoff - offset * hour))
        );
        let mut chart = crate::chart::Chart::from_candle_history(ChartKey::default(), history);
        chart.locate_snapshot(mark, viewport);
        assert_eq!(chart.visible_range_ms(), axis);
        assert_eq!(chart.visible_warmup_count(), 200);
        worker.join().unwrap();
    }

    #[test]
    fn snapshot_trims_an_older_marker_window_to_the_live_ema_seed() {
        let interval = Interval::H1;
        let hour = interval.ms();
        let cutoff = 1_798_614_000_000;
        let mark = Annotation::Horizontal {
            start_ms: cutoff - 450 * hour,
            price: crate::annotation::Price::from_dollars(12),
        };
        let discussion = Discussion::btc(cutoff, vec![mark]);
        let axis = (cutoff - 450 * hour - hour / 2, cutoff - 300 * hour);
        let mut pages: Vec<_> = (0..4)
            .map(|i| candle_page_for_tests(interval, cutoff - (329 + i * 100) * hour, 100, false))
            .collect();
        pages.push(candle_page_for_tests(
            interval,
            cutoff - 300 * hour,
            29,
            false,
        ));
        pages.push(candle_page_for_tests(
            interval,
            cutoff - 299 * hour,
            1,
            false,
        ));
        let (client, worker) = api_for_tests(pages);
        let (history, viewport) = client
            .get_snapshot_candles(&discussion, mark, Some(axis))
            .unwrap();
        assert_eq!(viewport, Some(axis));
        assert_eq!(history.bars[0].time.as_millisecond(), cutoff - 700 * hour);
        assert_eq!(history.bars.len(), 401);
        worker.join().unwrap();
    }

    #[test]
    fn snapshot_pages_keep_gaps_and_fall_back_on_failure_or_no_visible_candles() {
        let interval = Interval::H1;
        let hour = interval.ms();
        let cutoff = 1_798_491_600_000;
        let mark = Annotation::Horizontal {
            start_ms: cutoff - hour,
            price: crate::annotation::Price::from_dollars(12),
        };
        let discussion = Discussion::btc(cutoff, vec![mark]);
        let axis = (cutoff - 600 * hour, cutoff - 380 * hour);
        for (status, expected) in [("current", Some(axis)), ("missing", None), ("denied", None)] {
            let mut pages: Vec<_> = (0..6)
                .map(|page| candle_page_for_tests(interval, cutoff - page * 100 * hour, 100, false))
                .collect();
            pages[3] = empty_candle_page_for_tests(interval, cutoff - 300 * hour);
            pages[4].2["candles"].as_array_mut().unwrap().drain(..76);
            pages[4].2["missing_count"] = json!(76);
            match status {
                "current" => {
                    pages.push((
                        candle_page_for_tests(interval, cutoff - 600 * hour, 100, false).0,
                        "403 Forbidden",
                        json!({}),
                    ));
                }
                "missing" => {
                    pages.truncate(4);
                    pages.push(empty_candle_page_for_tests(interval, cutoff - 400 * hour));
                }
                _ => pages[5].1 = "403 Forbidden",
            }
            let (client, worker) = api_for_tests(pages);
            let (history, viewport) = client
                .get_snapshot_candles(&discussion, mark, Some(axis))
                .unwrap();
            assert_eq!(viewport, expected);
            assert_eq!(
                history.bars.len(),
                if expected.is_some() { 424 } else { 300 }
            );
            assert_eq!(
                history.bars[history.bars.len() - 300].time.as_millisecond(),
                cutoff - 300 * hour
            );
            if expected.is_some() {
                assert_eq!(history.bars[0].time.as_millisecond(), cutoff - 600 * hour);
                assert_eq!(history.bars[100].time.as_millisecond(), cutoff - 424 * hour);
            }
            worker.join().unwrap();
        }
    }

    #[test]
    fn reopens_the_selected_older_annotation_with_candles_on_both_sides() {
        let interval = Interval::H1;
        let hour = interval.ms();
        let end = 1_798_192_812_345 / hour * hour;
        let cutoff = end + 12_345;
        let older = end - 450 * hour;
        let mark = Annotation::Horizontal {
            start_ms: older,
            price: crate::annotation::Price::from_dollars(11),
        };
        let discussion = Discussion::btc(
            cutoff,
            vec![
                Annotation::Horizontal {
                    start_ms: end - hour,
                    price: crate::annotation::Price::from_dollars(12),
                },
                mark,
            ],
        );
        let focused_end = end - 329 * hour;
        for short in [false, true] {
            let mut pages: Vec<_> = (0..4)
                .map(|page| {
                    let page_end = focused_end - page * 100 * hour;
                    if short {
                        empty_candle_page_for_tests(interval, page_end)
                    } else {
                        candle_page_for_tests(interval, page_end, 100, false)
                    }
                })
                .collect();
            if short {
                pages[1] = candle_page_for_tests(interval, focused_end - 100 * hour, 100, false);
                let candles = pages[1].2["candles"].as_array_mut().unwrap();
                candles.drain(..78);
                candles.truncate(3);
                pages[1].2["status"] = json!("stale");
                pages[1].2["source_time_ms"] = json!(older + 2 * hour);
                pages[1].2["missing_count"] = json!(97);
            }
            let (client, worker) = api_for_tests(pages);
            let history = client.get_discussion_candles(&discussion, mark).unwrap();
            assert_eq!(history.as_of_ms, focused_end);
            assert_eq!(history.bars.len(), if short { 3 } else { 400 });
            assert!(history.bars.first().unwrap().time.as_millisecond() < older);
            assert!(
                history
                    .bars
                    .iter()
                    .any(|bar| bar.time.as_millisecond() == older)
            );
            assert_eq!(
                history.bars.last().unwrap().time.as_millisecond() + hour,
                if short { older + 2 * hour } else { focused_end }
            );
            assert!(focused_end < discussion.as_of_ms);
            worker.join().unwrap();
        }
    }

    #[test]
    fn requests_sol_far_history_and_rejects_an_eth_page_for_sol() {
        let key = ChartKey::new(Instrument::Sol, Interval::M15);
        let interval = key.interval.ms();
        let boundary = 1_798_192_812_345_i64.div_euclid(interval) * interval;
        let cutoff = boundary + 123;
        let focus = boundary - 450 * interval;
        let window_end = focus + 121 * interval;
        let mark = Annotation::Horizontal {
            start_ms: focus,
            price: "9.1234".parse().unwrap(),
        };
        let discussion = Discussion::new(key, cutoff, vec![mark]);
        let mut pages: Vec<_> = (0..4)
            .map(|i| market_candle_page_for_tests(key, window_end - 100 * i * interval, 100, false))
            .collect();
        let mut mismatched = market_candle_page_for_tests(key, window_end, 100, false);
        mismatched.2["instrument"] = json!("ETH");
        pages.push(mismatched);
        let (client, worker) = api_for_tests(pages);

        let history = client.get_discussion_candles(&discussion, mark).unwrap();
        assert_eq!(history.as_of_ms, window_end);
        assert!(history.as_of_ms < discussion.as_of_ms);
        assert_eq!(
            history.bars.first().unwrap().time.as_millisecond(),
            window_end - 400 * interval
        );
        assert!(
            history
                .bars
                .iter()
                .any(|bar| bar.time.as_millisecond() == focus)
        );
        assert_eq!(
            history.bars.last().unwrap().time.as_millisecond() + interval,
            window_end
        );
        assert_eq!(
            serde_json::to_value(&discussion).unwrap()["annotations"][0]["price"],
            "9.1234"
        );
        assert_eq!(
            client
                .get_discussion_candles(&discussion, mark)
                .unwrap_err(),
            "Mismatched Hrafn candle response"
        );
        worker.join().unwrap();
    }

    #[test]
    fn requests_eth_live_and_declines_a_btc_live_response() {
        let key = ChartKey::new(Instrument::Eth, Interval::M15);
        let path = "/v1/market/live?instrument=ETH&interval=15m";
        let value = json!({
            "kind":"live_candle", "instrument":"ETH", "interval":"15m",
            "status":"live", "observed_at_ms":1_800_123,
            "candle":{"open_time_ms":1_800_000,"close_time_ms":2_700_000,
                "open":"224.25","high":"224.5","low":"224.1","close":"224.3","volume":"1"}
        });
        let mut wrong = value.clone();
        wrong["instrument"] = json!("BTC");
        let (client, worker) = api_for_tests(vec![
            (path.into(), "200 OK", value),
            (path.into(), "200 OK", wrong),
        ]);
        assert_eq!(
            client
                .get_live_candle(key)
                .unwrap()
                .unwrap()
                .candle
                .unwrap()
                .close,
            224.3
        );
        assert!(client.get_live_candle(key).is_err());
        worker.join().unwrap();
    }

    #[test]
    fn reopens_a_future_annotation_at_the_original_cutoff_with_short_history() {
        let interval = Interval::H1;
        let hour = interval.ms();
        let end = 1_798_192_812_345 / hour * hour;
        let cutoff = end + 12_345;
        let mark = Annotation::Horizontal {
            start_ms: end + 4 * hour,
            price: crate::annotation::Price::from_dollars(11),
        };
        let discussion = Discussion::btc(cutoff, vec![mark]);
        let mut newest = candle_page_for_tests(interval, cutoff, 100, false);
        newest.2["candles"].as_array_mut().unwrap().drain(..97);
        newest.2["missing_count"] = json!(97);
        let pages = std::iter::once(newest).chain(
            (1..4).map(|page| empty_candle_page_for_tests(interval, end - page * 100 * hour)),
        );
        let (client, worker) = api_for_tests(pages.collect());
        let history = client.get_discussion_candles(&discussion, mark).unwrap();
        assert_eq!(history.as_of_ms, cutoff);
        assert_eq!(history.bars.len(), 3);
        assert_eq!(
            history.bars.last().unwrap().time.as_millisecond() + hour,
            end
        );
        assert!(history.warmup.is_some());
        worker.join().unwrap();
    }

    #[test]
    fn keeps_the_latest_page_when_an_older_page_is_unavailable() {
        let interval = Interval::M15;
        let cutoff = 1_798_192_812_345;
        let end = cutoff - cutoff % interval.ms();
        let earlier = end - 100 * interval.ms();
        let second = earlier - 100 * interval.ms();
        let third = second - 100 * interval.ms();
        let key = ChartKey::new(Instrument::Btc, interval);
        let unavailable = |cutoff| {
            (
                candle_page_for_tests(interval, cutoff, 100, false).0,
                "503 Service Unavailable",
                json!({"error":"UNAVAILABLE"}),
            )
        };
        let (client, worker) = api_for_tests(vec![
            candle_page_for_tests(interval, cutoff, 100, true),
            unavailable(earlier),
            candle_page_for_tests(interval, earlier, 100, false),
            unavailable(second),
            candle_page_for_tests(interval, second, 100, false),
            candle_page_for_tests(interval, third, 100, false),
            candle_page_for_tests(Interval::H1, cutoff, 100, false),
        ]);
        let history = client.candle_history(key, None).unwrap();
        assert_eq!(history.as_of_ms, cutoff);
        assert_eq!(history.bars.len(), 100);
        assert_eq!(history.bars[0].time.as_millisecond(), earlier);
        assert_eq!(history.bars[99].time.as_millisecond(), end - interval.ms());
        let warmup = history.warmup.unwrap();
        assert_eq!(
            warmup.label(),
            "预热历史不足（图表窗口前 0/104 根连续 K 线） · 历史行情读取失败"
        );
        let mut chart = crate::chart::Chart::from_candle_history(key, history);
        let recovered = client.get_candle_warmup(key, warmup.retry.unwrap());
        assert_eq!(recovered.older_before_ms, second);
        chart.apply_candle_warmup(recovered);
        assert_eq!(chart.bars.len(), 200);
        let recovered = client.get_candle_warmup(key, chart.warmup.unwrap().retry.unwrap());
        assert_eq!(recovered.older_before_ms, end - 400 * interval.ms());
        chart.apply_candle_warmup(recovered);
        assert_eq!(chart.warmup, None);
        assert_eq!(chart.bars.len(), 400);
        assert_eq!(chart.as_of_ms, cutoff);
        assert_eq!(
            chart.bars.last().unwrap().time.as_millisecond(),
            end - interval.ms()
        );
        assert_eq!(
            client
                .candle_page(ChartKey::default(), Some(cutoff), CANDLE_COUNT)
                .unwrap()
                .0
                .len(),
            100
        );
        worker.join().unwrap();
    }

    #[test]
    fn distinguishes_a_warmup_gap_from_a_mismatched_initial_page() {
        let interval = Interval::H4;
        let duration = interval.ms();
        let cutoff = 1_798_192_812_345;
        let end = cutoff - cutoff % duration;
        let mut gapped = candle_page_for_tests(interval, end - 200 * duration, 100, false);
        gapped.2["candles"].as_array_mut().unwrap().remove(59);
        gapped.2["missing_count"] = json!(1);
        let mut mismatched = candle_page_for_tests(interval, cutoff, 100, false);
        mismatched.2["interval"] = json!("1h");
        let (client, worker) = api_for_tests(vec![
            candle_page_for_tests(interval, cutoff, 100, false),
            candle_page_for_tests(interval, end - 100 * duration, 100, false),
            gapped,
            candle_page_for_tests(interval, end - 300 * duration, 100, false),
            mismatched,
        ]);
        let history = client
            .candle_history(ChartKey::new(Instrument::Btc, interval), Some(cutoff))
            .unwrap();
        assert_eq!(history.bars.len(), 399);
        assert_eq!(
            history.bars[159].time.as_millisecond(),
            end - 240 * duration
        );
        let warmup = history.warmup.unwrap();
        assert!(warmup.label().contains("0/104"));
        assert!(warmup.retry.is_none());
        assert_eq!(
            client
                .candle_history(ChartKey::new(Instrument::Btc, interval), Some(cutoff))
                .unwrap_err(),
            "Mismatched Hrafn candle response"
        );
        worker.join().unwrap();
    }

    #[test]
    fn private_follow_up_only_accepts_supported_combinations() {
        let mut body =
            json!({"text":"继续", "reply_to":{"event_ref": Uuid::new_v4(),"part":"reply"}});
        for personal in [true, false] {
            assert_eq!(
                get_private_submission(&body.to_string(), personal),
                Some(PrivateSubmission::Standard)
            );
            for field in ["audience", "discussion", "discussion_only"] {
                let mut invalid = body.clone();
                invalid[field] = json!("telegram");
                assert_eq!(get_private_submission(&invalid.to_string(), personal), None);
            }
        }
        body["attachment"] = json!({"name":"brief.csv","body":"1"});
        assert_eq!(
            get_private_submission(&body.to_string(), false),
            Some(PrivateSubmission::Standard)
        );
        assert_eq!(get_private_submission(&body.to_string(), true), None);
        body["reply_to"]["text"] = json!("fake");
        assert_eq!(get_private_submission(&body.to_string(), false), None);
    }

    fn quoted_discussion_for_tests(part: &str, revised: bool) -> serde_json::Value {
        // Match the ETH line and viewport in Backend's session-discussion-reply scenario.
        let as_of_ms = 1_770_003_600_000_i64;
        let parent = Uuid::new_v4();
        let drawing = Uuid::new_v4();
        let mut body = json!({
            "text": "复核本次标注",
            "reply_to": {"event_ref": parent, "part": part},
            "discussion": {
                "venue": "hyperliquid", "network": "MAINNET", "instrument_type": "perpetual",
                "instrument": "ETH", "interval": "1h", "as_of_ms": as_of_ms,
                "annotations": [{"kind": "horizontal_line", "start_ms": as_of_ms - 1_800_000, "price": "3450.5"}]
            },
            "chart_context": {
                "instrument": "ETH", "interval": "1h", "as_of_ms": as_of_ms,
                "visible_from_ms": as_of_ms - 3_600_000, "visible_to_ms": as_of_ms
            }
        });
        if revised {
            body["discussion"]["adjustments"] =
                json!([{"annotation_index": 0, "drawing_ref": drawing, "revision": 1}]);
            body["watch_layer"] = json!({"message_ref": Uuid::new_v4(), "drawing_refs": [drawing]});
        }
        body
    }

    #[test]
    fn quoted_discussion_accepts_both_parts_and_rejects_disallowed_combinations() {
        for part in ["question", "reply"] {
            for revised in [false, true] {
                let body = quoted_discussion_for_tests(part, revised).to_string();
                assert_eq!(
                    get_private_submission(&body, false),
                    Some(PrivateSubmission::QuotedDiscussion)
                );
                assert_eq!(get_private_submission(&body, true), None);
            }
        }
        let body = quoted_discussion_for_tests("reply", true);
        for (key, value) in [
            ("audience", json!("telegram")),
            (
                "attachment",
                json!({"name": "sample.txt", "body": "sample"}),
            ),
            ("discussion_only", json!(true)),
        ] {
            let mut invalid = body.clone();
            invalid[key] = value;
            assert_eq!(get_private_submission(&invalid.to_string(), false), None);
        }
        let mut no_viewport = body.clone();
        no_viewport.as_object_mut().unwrap().remove("chart_context");
        assert_eq!(
            get_private_submission(&no_viewport.to_string(), false),
            None
        );
        no_viewport.as_object_mut().unwrap().remove("watch_layer");
        assert_eq!(
            get_private_submission(&no_viewport.to_string(), false),
            Some(PrivateSubmission::QuotedDiscussion)
        );
        let mut other_market = body.clone();
        other_market["chart_context"]["instrument"] = json!("BTC");
        assert_eq!(
            get_private_submission(&other_market.to_string(), false),
            None
        );
        let mut wrong_index = body;
        wrong_index["discussion"]["adjustments"][0]["annotation_index"] = json!(1);
        assert_eq!(
            get_private_submission(&wrong_index.to_string(), false),
            None
        );
    }

    #[test]
    fn quoted_discussion_posts_one_intact_body_and_retries_only_on_request() {
        let session = Uuid::from_u128(104);
        let event = Uuid::from_u128(105);
        let request = Uuid::from_u128(106);
        let body = quoted_discussion_for_tests("reply", true).to_string();
        let scope = format!("session:{session}");
        let receipt = json!({"schema_version":1, "kind":"accepted", "seq":2,
            "scope_ref":Uuid::new_v4(), "event_ref":event});
        let exchange = |status, reply| Exchange {
            path: format!("/v1/messages?scope={scope}"),
            submission: Some((Some(request), body.clone())),
            response: Some((status, reply)),
        };
        let (client, worker) = serve_for_tests(vec![
            exchange(
                "400 Bad Request",
                json!({"schema_version":1, "error":{"code":"INVALID_MESSAGE"}}),
            ),
            Exchange {
                path: format!("/v1/receipts/{request}?scope={scope}"),
                submission: None,
                response: Some(("404 Not Found", json!({}))),
            },
            exchange("201 Created", receipt),
        ]);
        assert!(
            matches!(client.send(session, request, &body), SendOutcome::Rejected(error)
            if error.contains("HTTP 400") && error.contains("可能尚不支持该组合"))
        );
        assert!(
            matches!(client.retry_submission(session, request, &body), SendOutcome::Accepted(r)
            if r.event_ref == event)
        );
        worker.join().unwrap();
    }

    #[test]
    fn personal_history_checks_the_advertised_scope_and_uses_general_for_results() {
        let id = Uuid::new_v4();
        let request = Uuid::new_v4();
        let page = json!({"schema_version":1,"name":"个人助手","session_ref":id,"messages":[]});
        let (client, worker) = api_for_tests(vec![
            (
                "/v1/sessions?navigation=1".into(),
                "200 OK",
                json!({"schema_version":1,"sessions":[],"personal":{"session_ref":id,"name":"个人助手"}}),
            ),
            (
                "/v1/personal/messages?limit=50".into(),
                "200 OK",
                page.clone(),
            ),
            (
                "/v1/personal/messages?limit=50&before=3".into(),
                "200 OK",
                page,
            ),
            (
                format!("/v1/results/{request}?scope=general&progress=1"),
                "400 Bad Request",
                json!({"schema_version":1,"error":{"code":"INVALID_SCOPE"}}),
            ),
            (
                format!("/v1/results/{request}?scope=general"),
                "404 Not Found",
                json!({}),
            ),
            (
                "/v1/sessions?navigation=1".into(),
                "200 OK",
                json!({"schema_version":1,"sessions":[]}),
            ),
        ]);
        assert_eq!(
            client
                .list_sessions()
                .unwrap()
                .personal
                .unwrap()
                .session_ref,
            id
        );
        let personal = client.personal_client(false);
        assert!(personal.get_session_messages(Uuid::new_v4(), None).is_err());
        assert!(personal.get_session_messages(id, Some(3)).is_ok());
        assert!(matches!(
            personal.get_session_result(id, &request.to_string(), &mut ResultProtocol::Unknown),
            Ok(ResultRead::Missing)
        ));
        for field in ["chart_context", "discussion"] {
            let body = json!({"text":"继续", (field): {}}).to_string();
            assert!(matches!(
                personal.send(id, request, &body),
                SendOutcome::Rejected(_)
            ));
        }
        assert!(client.list_sessions().unwrap().personal.is_none());
        worker.join().unwrap();
    }

    #[test]
    fn lost_send_response_is_reconciled_by_receipt_without_another_post() {
        let session = Uuid::new_v4();
        let request = Uuid::new_v4();
        let event = Uuid::new_v4();
        let body = r#"{"text":"原问题"}"#;
        let accepted = json!({"schema_version":1,"kind":"accepted","event_ref":event,"scope_ref":"original","seq":42});
        let receipt = |status, response| Exchange {
            path: format!("/v1/receipts/{request}?scope=session:{session}"),
            submission: None,
            response: Some((status, response)),
        };
        let (client, worker) = serve_for_tests(vec![
            Exchange {
                path: format!("/v1/messages?scope=session:{session}"),
                submission: Some((Some(request), body.into())),
                response: None,
            },
            Exchange {
                response: None,
                ..receipt("200 OK", accepted.clone())
            },
            receipt("200 OK", accepted.clone()),
            receipt("200 OK", accepted.clone()),
            receipt("200 OK", accepted),
        ]);
        assert!(matches!(
            client.send(session, request, body),
            SendOutcome::Unconfirmed(error) if error == "暂时无法连接到 Hrafn"
        ));
        for _ in 0..2 {
            let receipt = client.get_receipt(session, request).unwrap().unwrap();
            assert_eq!((receipt.event_ref, receipt.seq), (event, 42));
        }
        assert!(
            matches!(client.retry_submission(session, request, body), SendOutcome::Accepted(receipt) if receipt.event_ref == event)
        );
        worker.join().unwrap();
    }

    #[test]
    fn steer_rejects_personal_and_non_text_submissions() {
        let body = json!({"text":"请先确认成交量", "steer_event_ref":Uuid::new_v4()});
        assert_eq!(
            get_private_submission(&body.to_string(), false),
            Some(PrivateSubmission::Steer)
        );
        assert_eq!(get_private_submission(&body.to_string(), true), None);
        for field in [
            "audience",
            "reply_to",
            "attachment",
            "discussion",
            "chart_context",
            "watch_layer",
            "discussion_only",
        ] {
            let mut combined = body.clone();
            combined[field] = json!(null);
            assert_eq!(get_private_submission(&combined.to_string(), false), None);
        }
        for invalid in [json!(null), json!("not-an-event"), json!(Uuid::nil())] {
            let mut invalid_target = body.clone();
            invalid_target["steer_event_ref"] = invalid;
            assert_eq!(
                get_private_submission(&invalid_target.to_string(), false),
                None
            );
        }
        let mut blank = body;
        blank["text"] = json!(" ");
        assert_eq!(get_private_submission(&blank.to_string(), false), None);
    }

    #[test]
    fn steer_posts_a_new_request_without_changing_queue_or_stop() {
        let session = Uuid::new_v4();
        let active_event = Uuid::new_v4();
        let active_request = Uuid::new_v4().to_string();
        let steer_event = Uuid::new_v4();
        let queued_event = Uuid::new_v4();
        let steer_request = Uuid::new_v4();
        let expired_request = Uuid::new_v4();
        let queued_request = Uuid::new_v4();
        let body = json!({"text":"请先确认成交量", "steer_event_ref":active_event}).to_string();
        let queued_body = r#"{"text":"请先确认成交量"}"#;
        let message_path = format!("/v1/messages?scope=session:{session}");
        let post_steer = |request, status, response| Exchange {
            path: message_path.clone(),
            submission: Some((Some(request), body.clone())),
            response: Some((status, response)),
        };
        let accepted = |event_ref, seq| {
            json!({
                "schema_version":1,"kind":"accepted","scope_ref":"test-scope","event_ref":event_ref,"seq":seq,
            })
        };
        let (client, worker) = serve_for_tests(vec![
            post_steer(steer_request, "201 Created", accepted(steer_event, 2)),
            post_steer(expired_request, "409 Conflict", json!({})),
            Exchange {
                path: format!("/v1/receipts/{expired_request}?scope=session:{session}"),
                submission: None,
                response: Some(("404 Not Found", json!({}))),
            },
            post_steer(expired_request, "409 Conflict", json!({})),
            Exchange {
                path: message_path,
                submission: Some((Some(queued_request), queued_body.into())),
                response: Some(("201 Created", accepted(queued_event, 3))),
            },
            Exchange {
                path: format!("/v1/sessions/{session}/messages/stop"),
                submission: Some((
                    None,
                    json!({"request_id":active_request, "event_ref":active_event}).to_string(),
                )),
                response: Some((
                    "200 OK",
                    json!({
                        "schema_version":1,"kind":"stop_generation","session_ref":session,
                        "request_id":active_request,"event_ref":active_event,"state":"inactive",
                    }),
                )),
            },
        ]);
        assert!(matches!(
            client.send(session, steer_request, &body),
            SendOutcome::Accepted(receipt) if receipt.event_ref == steer_event
        ));
        assert!(matches!(
            client.send(session, expired_request, &body),
            SendOutcome::Rejected(error) if error.contains("HTTP 409")
        ));
        assert!(matches!(
            client.retry_submission(session, expired_request, &body),
            SendOutcome::Rejected(error) if error.contains("HTTP 409")
        ));
        assert!(matches!(
            client.send(session, queued_request, queued_body),
            SendOutcome::Accepted(receipt) if receipt.event_ref == queued_event
        ));
        client
            .stop_generation(session, &active_request, active_event)
            .unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn steer_rejections_never_resend_as_queued_messages() {
        let session = Uuid::new_v4();
        let body = json!({"text":"请先确认成交量", "steer_event_ref":Uuid::new_v4()}).to_string();
        for (status, expected) in [
            ("400 Bad Request", "插话请求格式被拒绝（HTTP 400）"),
            ("401 Unauthorized", "插话鉴权失败（HTTP 401）"),
            ("404 Not Found", "插话目标不匹配或当前无权访问（HTTP 404）"),
            ("409 Conflict", "目标回复已结束或已不可插话（HTTP 409）"),
        ] {
            let request = Uuid::new_v4();
            let (client, worker) = serve_for_tests(vec![Exchange {
                path: format!("/v1/messages?scope=session:{session}"),
                submission: Some((Some(request), body.clone())),
                response: Some((status, json!({}))),
            }]);
            assert!(matches!(client.send(session, request, &body),
                SendOutcome::Rejected(error) if error == expected));
            worker.join().unwrap();
        }
    }

    #[test]
    fn explicit_http_rejection_has_a_distinct_outcome() {
        let session = Uuid::new_v4();
        let request = Uuid::new_v4();
        let body = r#"{"text":"原问题 A"}"#;
        let (client, worker) = serve_for_tests(vec![Exchange {
            path: format!("/v1/messages?scope=session:{session}"),
            submission: Some((Some(request), body.into())),
            response: Some(("400 Bad Request", json!({"error":"INVALID_MESSAGE"}))),
        }]);
        assert!(
            matches!(client.send(session, request, body), SendOutcome::Rejected(error) if error == "服务返回 HTTP 400")
        );
        worker.join().unwrap();
    }

    #[test]
    fn explicit_retry_checks_receipt_first_and_reuses_exact_key_and_body() {
        let session = Uuid::new_v4();
        let request = Uuid::new_v4();
        let event = Uuid::new_v4();
        let body = r#"{
            "text": "复核原问题",
            "reply_to": {"event_ref": "00000000-0000-4000-8000-000000000001", "part": "question"},
            "chart_context": {"instrument": "ETH", "interval": "15m", "as_of_ms": 1770003600000,
                "visible_from_ms": 1770000000000, "visible_to_ms": 1770003600000},
            "watch_layer": {"message_ref": "00000000-0000-4000-8000-000000000002",
                "drawing_refs": ["00000000-0000-4000-8000-000000000003"]}
        }"#;
        let receipt = |status, response| Exchange {
            path: format!("/v1/receipts/{request}?scope=session:{session}"),
            submission: None,
            response: Some((status, response)),
        };
        let (client, worker) = serve_for_tests(vec![
            receipt("503 Service Unavailable", json!({"error":"UNAVAILABLE"})),
            receipt("404 Not Found", json!({"error":"NOT_FOUND"})),
            Exchange {
                path: format!("/v1/messages?scope=session:{session}"),
                submission: Some((Some(request), body.into())),
                response: Some((
                    "201 Created",
                    json!({"schema_version":1,"kind":"accepted",
                    "event_ref":event,"scope_ref":"original","seq":43}),
                )),
            },
        ]);
        assert!(matches!(
            client.retry_submission(session, request, body),
            SendOutcome::Unconfirmed(_)
        ));
        assert!(
            matches!(client.retry_submission(session, request, body), SendOutcome::Accepted(receipt) if receipt.event_ref == event)
        );
        worker.join().unwrap();
    }
}
