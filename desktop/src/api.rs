use std::{env, time::Duration};

use crate::annotation::Instrument;
use ely_finance::Candle;
use jiff::Timestamp;
use serde::{Deserialize, de::DeserializeOwned};
use ureq::http::{HeaderValue, Response, StatusCode, header};
use uuid::Uuid;

mod candles;
pub(crate) mod companions;
pub(crate) mod decision_review;
mod dialogue;
pub(crate) mod fills;
mod generation_stop;
pub(crate) mod memory;
pub(crate) mod order_proposals;
pub(crate) mod overview;
pub(crate) mod plans;
mod progress;
pub(crate) mod research_skills;
mod session_creation;
pub(crate) mod studies;
mod text_recovery;
pub(crate) mod today;
pub(crate) mod watch;
pub(crate) mod web_sources;
pub(crate) mod workspace_action;
pub use candles::{CandleHistory, Interval};
pub(crate) use candles::{
    CandlePage, CandleWarmup, ChartKey, EMA_WARMUP_BAR_COUNT, LiveCandle, LiveCandleStatus,
    WarmupPages, WarmupRead,
};
pub(crate) use dialogue::{
    AttachmentInfo, ChartContext, ChartDrawing, DialogueAudience, DialogueEvidence, DialoguePart,
    DialogueReference, DialogueSource, MAX_MESSAGE_BYTES, MessageOrigin, read_chart_context,
};
pub use dialogue::{
    DialogueMessage, Discussion, MessageResult, MessageState, Receipt, SendOutcome,
    SessionActivity, SessionListing, SessionPage, SessionReadError,
};
pub use progress::{
    ProgressEvent, ProgressEventKind, ProgressStage, ResultProtocol, ResultRead, SessionProgress,
    ToolProgress, ToolStatus,
};
pub(crate) use session_creation::SessionCreationError;
pub(crate) use text_recovery::{TextRecovery, TextRecoveryKind, TextRecoveryOffer};

const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const CANDLE_COUNT: usize = 100;
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

#[derive(Clone)]
pub struct Client {
    pub(crate) personal: bool,
    pub(crate) personal_conversations: bool,
    agent: ureq::Agent,
    base: String,
    pub port: u16,
    authorization: HeaderValue,
}

pub enum SessionSource {
    Configured(Vec<Uuid>),
    Discover,
}

impl Client {
    #[cfg(all(test, feature = "replay-gpu"))]
    pub(crate) fn loopback_client_for_tests(port: u16) -> Self {
        Self {
            personal: false,
            personal_conversations: false,
            agent: ureq::Agent::new_with_config(ureq::Agent::config_builder().proxy(None).build()),
            base: format!("http://127.0.0.1:{port}"),
            port,
            authorization: HeaderValue::from_static("Bearer synthetic"),
        }
    }

    pub fn from_env() -> Result<Option<(Self, SessionSource)>, String> {
        let sessions = read_env("HRAFN_DESKTOP_SESSIONS")?
            .map(|refs| parse_session_refs(&refs))
            .transpose()?;
        let Some(token) = read_env("API_AUTH_TOKEN")? else {
            return if sessions.is_some() {
                Err("API_AUTH_TOKEN is required".into())
            } else {
                Ok(None)
            };
        };
        if token.is_empty() || token.len() > 4096 || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("Invalid API_AUTH_TOKEN".into());
        }
        let mut authorization = HeaderValue::from_bytes(format!("Bearer {token}").as_bytes())
            .map_err(|_| "Invalid API_AUTH_TOKEN")?;
        authorization.set_sensitive(true);
        let port = match read_env("API_PORT")? {
            None => 8000,
            Some(port) => parse_port(&port)?,
        };

        // Do not enable ureq_proto wire tracing, which logs raw HTTP headers.
        let agent = ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .proxy(None)
                .max_redirects(0)
                .http_status_as_error(false)
                // Core advertises a one-second keep-alive. A forwarded socket can
                // still look open locally while its upstream is closing.
                .max_idle_age(Duration::from_millis(800))
                .timeout_connect(Some(Duration::from_secs(1)))
                .timeout_global(Some(Duration::from_millis(4500)))
                .build(),
        );
        Ok(Some((
            Self {
                personal: false,
                personal_conversations: false,
                agent,
                base: format!("http://127.0.0.1:{port}"),
                port,
                authorization,
            },
            sessions.map_or(SessionSource::Discover, SessionSource::Configured),
        )))
    }

    fn candle_page(
        &self,
        key: ChartKey,
        as_of_ms: Option<i64>,
        limit: usize,
    ) -> Result<(Vec<Candle>, i64), String> {
        debug_assert!((1..=CANDLE_COUNT).contains(&limit));
        let mut path = format!(
            "/v1/market/candles?instrument={}&interval={}&limit={limit}",
            key.instrument.label(),
            key.interval.label()
        );
        if let Some(cutoff) = as_of_ms {
            if !is_timestamp_ms(cutoff) {
                return Err("Invalid candle cutoff".into());
            }
            path.push_str(&format!("&as_of_ms={cutoff}"));
        }
        let result: CandlesResult = read_json(self.get(&path)?, StatusCode::OK)?;
        result.into_closed_candles(key, as_of_ms, limit)
    }

    pub(crate) fn workspace_subject(&self) -> String {
        use sha2::{Digest, Sha256};
        // Loopback has no subject endpoint. Never store the bearer itself.
        format!(
            "{}:{:x}",
            self.port,
            Sha256::digest(self.authorization.as_bytes())
        )
    }

    pub(crate) fn execute_workspace_effect(
        &self,
        effect: hrafn_client::workspace::Effect,
    ) -> hrafn_client::workspace::Event {
        let response = match (effect.method.as_str(), effect.body.as_deref()) {
            ("GET", None) => {
                let request = self
                    .agent
                    .get(format!("{}{}", self.base, effect.path))
                    .header(header::AUTHORIZATION, self.authorization.clone());
                #[cfg(feature = "local-preview")]
                let request = request.header("X-Client-Id", "desktop-16");
                request.call().map_err(request_error)
            }
            ("POST", Some(body)) => {
                let mut request = self
                    .agent
                    .post(format!("{}{}", self.base, effect.path))
                    .header(header::AUTHORIZATION, self.authorization.clone())
                    .header(header::CONTENT_TYPE, "application/json");
                #[cfg(feature = "local-preview")]
                if effect.path.contains("/workspace/") {
                    request = request.header("X-Client-Id", "desktop-16");
                }
                if let Some(key) = effect.idempotency_key {
                    request = request.header("Idempotency-Key", key.to_string());
                }
                request.send(body.as_bytes()).map_err(request_error)
            }
            _ => return effect.failed(),
        };
        let Ok(mut response) = response else {
            return effect.failed();
        };
        let status = response.status().as_u16();
        match response
            .body_mut()
            .with_config()
            .limit(MAX_RESPONSE_BYTES)
            .read_to_vec()
        {
            Ok(bytes) => effect.response(status, &bytes),
            Err(_) if matches!(status, 401 | 403) => effect.response(status, &[]),
            Err(_) => effect.failed(),
        }
    }

    fn get(&self, path: &str) -> Result<Response<ureq::Body>, String> {
        self.agent
            .get(format!("{}{path}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .call()
            .map_err(request_error)
    }
}

fn read_env(key: &str) -> Result<Option<String>, String> {
    match env::var(key) {
        Ok(value) => Ok(Some(value)),
        Err(env::VarError::NotPresent) => Ok(None),
        Err(env::VarError::NotUnicode(_)) => Err(format!("Invalid {key}")),
    }
}

fn parse_session_refs(value: &str) -> Result<Vec<Uuid>, String> {
    let mut sessions = Vec::new();
    for id in value.split(',') {
        let id = Uuid::parse_str(id.trim()).map_err(|_| "Invalid HRAFN_DESKTOP_SESSIONS UUID")?;
        if !sessions.contains(&id) {
            sessions.push(id);
        }
    }
    Ok(sessions)
}

fn parse_port(value: &str) -> Result<u16, String> {
    if !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Invalid API_PORT".into());
    }
    value
        .parse()
        .ok()
        .filter(|&port| port != 0)
        .ok_or_else(|| "Invalid API_PORT".into())
}

fn read_json<T: DeserializeOwned>(
    mut response: Response<ureq::Body>,
    expected: StatusCode,
) -> Result<T, String> {
    if response.status() != expected {
        return Err(status_error(response.status()));
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(MAX_RESPONSE_BYTES)
        .read_to_vec()
        .map_err(request_error)?;
    serde_json::from_slice(&bytes).map_err(|_| "Invalid Hrafn API JSON response".into())
}

fn status_error(status: StatusCode) -> String {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => "当前无权访问".into(),
        StatusCode::NOT_FOUND => "未找到记录".into(),
        _ => format!("服务返回 HTTP {}", status.as_u16()),
    }
}

fn request_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Timeout(_) => "连接超时",
        ureq::Error::BodyExceedsLimit(_) => "服务返回的内容过大",
        ureq::Error::TooManyRedirects => "服务地址发生重定向",
        _ => "暂时无法连接到 Hrafn",
    }
    .into()
}

#[derive(Deserialize)]
struct CandlesResult {
    kind: String,
    venue: String,
    network: String,
    instrument: String,
    instrument_type: String,
    basis: String,
    interval: String,
    as_of_ms: i64,
    observed_at_ms: i64,
    requested_count: usize,
    #[serde(flatten)]
    status: CandleStatus,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum CandleStatus {
    Current(CandleWindow),
    Stale(CandleWindow),
    Missing,
    Unavailable { reason: CandleUnavailableReason },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum CandleUnavailableReason {
    Disabled,
    FutureCutoff,
    RequestFailed,
    InvalidResponse,
}

#[derive(Deserialize)]
struct CandleWindow {
    candles: Vec<MarketCandle>,
    forming_excluded: bool,
    missing_count: usize,
    source_time_ms: i64,
}

#[derive(Deserialize)]
struct MarketCandle {
    open_time_ms: i64,
    close_time_ms: i64,
    open: String,
    high: String,
    low: String,
    close: String,
    volume: String,
}

impl CandlesResult {
    fn into_closed_candles(
        self,
        key: ChartKey,
        cutoff: Option<i64>,
        limit: usize,
    ) -> Result<(Vec<Candle>, i64), String> {
        if self.kind != "candles"
            || self.venue != "hyperliquid"
            || self.network != "MAINNET"
            || self.instrument != key.instrument.label()
            || self.instrument_type != "perpetual"
            || self.basis != "perpetual_trade_ohlcv"
            || self.interval != key.interval.label()
            || self.requested_count != limit
            || !is_timestamp_ms(self.as_of_ms)
            || !is_timestamp_ms(self.observed_at_ms)
            || self.as_of_ms > self.observed_at_ms
            || cutoff.is_some_and(|cutoff| cutoff != self.as_of_ms)
        {
            return Err("Mismatched Hrafn candle response".into());
        }
        let (window, current) = match self.status {
            CandleStatus::Current(window) => (window, true),
            CandleStatus::Stale(window) => (window, false),
            CandleStatus::Missing => return Ok((Vec::new(), self.as_of_ms)),
            CandleStatus::Unavailable { reason } => {
                return Err(match reason {
                    CandleUnavailableReason::Disabled => {
                        format!("{} market data is disabled", key.instrument.label())
                    }
                    CandleUnavailableReason::FutureCutoff => {
                        "Candle cutoff is in the future".into()
                    }
                    CandleUnavailableReason::RequestFailed => {
                        format!("{} market data request failed", key.instrument.label())
                    }
                    CandleUnavailableReason::InvalidResponse => {
                        format!("{} market data response is invalid", key.instrument.label())
                    }
                });
            }
        };
        let duration = key.interval.ms();
        let end = self.as_of_ms - self.as_of_ms % duration;
        let start = (end - duration * limit as i64).max(0);
        if window.forming_excluded != (self.as_of_ms != end)
            || limit.checked_sub(window.candles.len()) != Some(window.missing_count)
            || window.candles.last().map(|bar| bar.close_time_ms) != Some(window.source_time_ms)
            || current != (window.source_time_ms == end)
        {
            return Err("Inconsistent Hrafn candle window".into());
        }
        let mut previous_close = start;
        let mut candles = Vec::with_capacity(window.candles.len());
        for bar in window.candles {
            if bar.open_time_ms < previous_close
                || bar.open_time_ms % duration != 0
                || bar.open_time_ms.checked_add(duration) != Some(bar.close_time_ms)
                || bar.close_time_ms > end
            {
                return Err(
                    "Hrafn returned a candle outside the closed window or out of order".into(),
                );
            }
            previous_close = bar.close_time_ms;
            candles.push(bar.into_chart_candle()?);
        }
        Ok((candles, self.as_of_ms))
    }
}

impl MarketCandle {
    fn into_chart_candle(self) -> Result<Candle, String> {
        let time = Timestamp::from_millisecond(self.open_time_ms)
            .map_err(|_| "Invalid Hrafn candle timestamp")?;
        let open = parse_chart_decimal(&self.open)?;
        let high = parse_chart_decimal(&self.high)?;
        let low = parse_chart_decimal(&self.low)?;
        let close = parse_chart_decimal(&self.close)?;
        let volume = parse_chart_decimal(&self.volume)?;
        if low <= 0.0 || low > open.min(close) || high < open.max(close) {
            return Err("Invalid Hrafn candle price range".into());
        }
        Ok(Candle::new(time, (open, high, low, close), volume))
    }
}

fn is_timestamp_ms(value: i64) -> bool {
    (0..=MAX_SAFE_INTEGER).contains(&value)
}

fn parse_chart_decimal(value: &str) -> Result<f64, String> {
    let is_decimal_part =
        |part: &str| (1..=64).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit());
    let valid = match value.split_once('.') {
        Some((whole, fraction)) => is_decimal_part(whole) && is_decimal_part(fraction),
        None => is_decimal_part(value),
    };
    if !valid {
        return Err("Invalid Hrafn candle decimal".into());
    }
    value
        .parse()
        .map_err(|_| "Invalid Hrafn candle decimal".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_explicit_session_refs_and_port() {
        let id = "00000000-0000-4000-8000-000000000001";
        assert_eq!(
            parse_session_refs(id).unwrap(),
            [Uuid::parse_str(id).unwrap()]
        );
        assert_eq!(parse_session_refs(&format!("{id},{id}")).unwrap().len(), 1);
        assert!(parse_session_refs("").is_err());
        assert!(parse_session_refs(&format!("{id},")).is_err());
        assert_eq!(parse_port("18000"), Ok(18000));
        assert!(parse_port("0").is_err());
        assert!(parse_port("8000/path").is_err());
    }

    fn candle_result_for_tests() -> serde_json::Value {
        json!({
            "kind": "candles", "venue": "hyperliquid", "network": "MAINNET",
            "instrument": "BTC", "instrument_type": "perpetual", "basis": "perpetual_trade_ohlcv",
            "interval": "1h", "as_of_ms": 7_200_123, "observed_at_ms": 10_800_000,
            "requested_count": 100, "status": "current", "source_time_ms": 7_200_000,
            "forming_excluded": true, "missing_count": 99, "candles": [{
                "open_time_ms": 3_600_000, "close_time_ms": 7_200_000,
                "open": "10.5", "high": "12.0", "low": "10", "close": "11.25", "volume": "0"
            }]
        })
    }

    #[test]
    fn preserves_cutoff_and_keeps_only_observed_closed_candles() {
        let value = candle_result_for_tests();
        let parse_for_tests = |value| {
            serde_json::from_value::<CandlesResult>(value)
                .unwrap()
                .into_closed_candles(ChartKey::default(), Some(7_200_123), CANDLE_COUNT)
        };
        let (bars, cutoff) = parse_for_tests(value.clone()).unwrap();
        assert_eq!(cutoff, 7_200_123);
        assert_eq!(bars.len(), 1);
        assert_eq!(bars[0].time.as_millisecond(), 3_600_000);
        assert_eq!(bars[0].close, 11.25);

        let mut stale = value.clone();
        stale["status"] = json!("stale");
        stale["candles"][0]["open_time_ms"] = json!(0);
        stale["candles"][0]["close_time_ms"] = json!(3_600_000);
        stale["source_time_ms"] = json!(3_600_000);
        let (bars, cutoff) = parse_for_tests(stale.clone()).unwrap();
        assert_eq!(cutoff, 7_200_123);
        assert_eq!(bars.len(), 1);
        assert_eq!(bars[0].time.as_millisecond(), 0);

        let mut forming = stale;
        forming["candles"][0]["open_time_ms"] = json!(7_200_000);
        forming["candles"][0]["close_time_ms"] = json!(10_800_000);
        forming["source_time_ms"] = json!(10_800_000);
        assert!(parse_for_tests(forming).is_err());

        let mut wrong_cutoff = value.clone();
        wrong_cutoff["as_of_ms"] = json!(7_200_000);
        assert!(parse_for_tests(wrong_cutoff).is_err());

        let mut invalid_price = value.clone();
        invalid_price["candles"][0]["high"] = json!("10");
        assert!(parse_for_tests(invalid_price).is_err());

        let mut missing = value;
        missing["status"] = json!("missing");
        missing["candles"] = json!([]);
        missing["source_time_ms"] = json!(null);
        missing["missing_count"] = json!(100);
        assert!(parse_for_tests(missing).unwrap().0.is_empty());
    }
}
