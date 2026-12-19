use std::{env, time::Duration};

use ely_finance::Candle;
use jiff::Timestamp;
use serde::{Deserialize, de::DeserializeOwned};
use ureq::http::{HeaderValue, Response, StatusCode, header};
use uuid::Uuid;

const MAX_RESPONSE_BYTES: u64 = 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 32 * 1024;
const CANDLE_COUNT: usize = 100;
const CANDLE_INTERVAL_MS: i64 = 3_600_000;
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

#[derive(Clone)]
pub struct Client {
    agent: ureq::Agent,
    base: String,
    authorization: HeaderValue,
}

impl Client {
    pub fn from_env() -> Result<Option<(Self, Vec<Uuid>)>, String> {
        let Some(sessions) = read_env("HRAFN_DESKTOP_SESSIONS")? else {
            return Ok(None);
        };
        let sessions = parse_session_refs(&sessions)?;
        let token = read_env("API_AUTH_TOKEN")?.ok_or("API_AUTH_TOKEN is required")?;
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
                .timeout_connect(Some(Duration::from_secs(1)))
                .timeout_global(Some(Duration::from_millis(4500)))
                .build(),
        );
        Ok(Some((
            Self {
                agent,
                base: format!("http://127.0.0.1:{port}"),
                authorization,
            },
            sessions,
        )))
    }

    pub fn name(&self, session: Uuid) -> Result<String, String> {
        let page: SessionPage = read_json(
            self.get(&format!("/v1/sessions/{session}?limit=1"))?,
            StatusCode::OK,
        )?;
        if page.schema_version != 1
            || page.kind != "session_history_page"
            || page.session_ref != session
            || page.name.trim().is_empty()
        {
            return Err("Invalid Hrafn Session response".into());
        }
        Ok(page.name)
    }

    pub fn candles(&self, as_of_ms: Option<i64>) -> Result<(Vec<Candle>, i64), String> {
        let mut path =
            format!("/v1/market/candles?instrument=BTC&interval=1h&limit={CANDLE_COUNT}");
        if let Some(cutoff) = as_of_ms {
            if !is_timestamp_ms(cutoff) {
                return Err("Invalid candle cutoff".into());
            }
            path.push_str(&format!("&as_of_ms={cutoff}"));
        }
        let result: CandlesResult = read_json(self.get(&path)?, StatusCode::OK)?;
        result.into_closed_candles(as_of_ms)
    }

    /// Use a fresh request UUID for each new message. A reused UUID must keep the same JSON body.
    pub fn send(&self, session: Uuid, request: Uuid, body: &str) -> Result<(), String> {
        if body.len() > MAX_MESSAGE_BYTES {
            return Err("Session message exceeds the request limit".into());
        }
        let scope = format!("scope=session:{session}");
        let response = self
            .agent
            .post(format!("{}/v1/messages?{scope}", self.base))
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", request.to_string())
            .send(body.as_bytes());
        let initial_error = match response {
            Ok(response) if response.status() == StatusCode::CREATED => {
                match read_receipt(response, StatusCode::CREATED) {
                    Ok(()) => return Ok(()),
                    Err(error) => error,
                }
            }
            Ok(response) => {
                let status = response.status();
                let error = status_error(status);
                if !status.is_server_error() && status != StatusCode::REQUEST_TIMEOUT {
                    return Err(error);
                }
                error
            }
            Err(error) => request_error(error),
        };

        // Core may have accepted the message before the response was lost.
        self.get(&format!("/v1/receipts/{request}?{scope}"))
            .and_then(|response| read_receipt(response, StatusCode::OK))
            .map_err(|error| format!("Session message outcome unknown ({initial_error}). Receipt lookup failed ({error})."))
    }

    pub fn result(&self, session: Uuid, request: Uuid) -> Result<Option<String>, String> {
        let response = self.get(&format!("/v1/results/{request}?scope=session:{session}"))?;
        // A durable receipt can exist before Core has a result for it.
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let result: MessageResult = read_json(response, StatusCode::OK)?;
        result
            .into_reply()
            .map_err(|error| format!("{error}\n请求 {request}"))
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
    format!("Hrafn API returned HTTP {}", status.as_u16())
}

fn request_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Timeout(_) => "Hrafn API request timed out",
        ureq::Error::BodyExceedsLimit(_) => "Hrafn API response exceeds the size limit",
        ureq::Error::TooManyRedirects => "Hrafn API redirected the request",
        _ => "Hrafn API request failed",
    }
    .into()
}

#[derive(Deserialize)]
struct SessionPage {
    schema_version: u64,
    kind: String,
    session_ref: Uuid,
    name: String,
}

#[derive(Deserialize)]
struct Receipt {
    schema_version: u64,
    kind: String,
    #[serde(rename = "event_ref")]
    _event_ref: Uuid,
    scope_ref: String,
    seq: i64,
}

fn read_receipt(response: Response<ureq::Body>, expected: StatusCode) -> Result<(), String> {
    let receipt: Receipt = read_json(response, expected)?;
    if receipt.schema_version != 1
        || receipt.kind != "accepted"
        || receipt.scope_ref.is_empty()
        || receipt.scope_ref.encode_utf16().count() > 256
        || !(1..=MAX_SAFE_INTEGER).contains(&receipt.seq)
    {
        return Err("Invalid Hrafn message receipt".into());
    }
    Ok(())
}

#[derive(Deserialize)]
struct MessageResult {
    schema_version: u64,
    kind: String,
    #[serde(rename = "event_ref")]
    _event_ref: Uuid,
    #[serde(flatten)]
    state: MessageState,
}

impl MessageResult {
    fn into_reply(self) -> Result<Option<String>, String> {
        if self.schema_version != 1 || self.kind != "result" {
            return Err("Invalid Hrafn message result".into());
        }
        match self.state {
            MessageState::Pending => Ok(None),
            MessageState::Reply { text } if !text.is_empty() && !text.contains('\0') => {
                Ok(Some(text))
            }
            MessageState::Reply { .. } => Err("Invalid Hrafn reply text".into()),
            MessageState::Failed { notice } => Err(notice
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Session 消息处理失败".into())),
            MessageState::NoReply => Err("Session message was processed without a reply".into()),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum MessageState {
    Pending,
    Reply { text: String },
    Failed { notice: Option<String> },
    NoReply,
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
    fn into_closed_candles(self, cutoff: Option<i64>) -> Result<(Vec<Candle>, i64), String> {
        if self.kind != "candles"
            || self.venue != "hyperliquid"
            || self.network != "MAINNET"
            || self.instrument != "BTC"
            || self.instrument_type != "perpetual"
            || self.basis != "perpetual_trade_ohlcv"
            || self.interval != "1h"
            || self.requested_count != CANDLE_COUNT
            || !is_timestamp_ms(self.as_of_ms)
            || !is_timestamp_ms(self.observed_at_ms)
            || cutoff.is_some_and(|cutoff| cutoff != self.as_of_ms)
        {
            return Err("Mismatched Hrafn candle response".into());
        }
        let (window, current) = match self.status {
            CandleStatus::Current(window) => (window, true),
            CandleStatus::Stale(window) => (window, false),
            CandleStatus::Missing => return Err("No closed BTC candles at this cutoff".into()),
            CandleStatus::Unavailable { reason } => {
                return Err(match reason {
                    CandleUnavailableReason::Disabled => "BTC market data is disabled",
                    CandleUnavailableReason::FutureCutoff => "Candle cutoff is in the future",
                    CandleUnavailableReason::RequestFailed => "BTC market data request failed",
                    CandleUnavailableReason::InvalidResponse => {
                        "BTC market data response is invalid"
                    }
                }
                .into());
            }
        };
        let end = self.as_of_ms - self.as_of_ms % CANDLE_INTERVAL_MS;
        let start = (end - CANDLE_INTERVAL_MS * CANDLE_COUNT as i64).max(0);
        if self.as_of_ms > self.observed_at_ms
            || window.forming_excluded != (self.as_of_ms != end)
            || CANDLE_COUNT.checked_sub(window.candles.len()) != Some(window.missing_count)
            || window.candles.last().map(|bar| bar.close_time_ms) != Some(window.source_time_ms)
            || current != (window.source_time_ms == end)
        {
            return Err("Inconsistent Hrafn candle window".into());
        }
        let mut previous_close = start;
        let mut candles = Vec::with_capacity(window.candles.len());
        for bar in window.candles {
            if bar.open_time_ms < previous_close
                || bar.open_time_ms % CANDLE_INTERVAL_MS != 0
                || bar.open_time_ms.checked_add(CANDLE_INTERVAL_MS) != Some(bar.close_time_ms)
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

    #[test]
    fn only_reply_returns_text() {
        let result_for_tests = |state| {
            serde_json::from_value::<MessageResult>(json!({
                "schema_version": 1, "kind": "result", "event_ref": Uuid::nil(),
                "state": state, "text": "Reply text", "notice": "请先核对，勿重复提交。"
            }))
            .map_err(|_| "Invalid result state".to_owned())
            .and_then(MessageResult::into_reply)
        };
        assert_eq!(result_for_tests("pending"), Ok(None));
        assert_eq!(result_for_tests("reply"), Ok(Some("Reply text".into())));
        assert_eq!(
            result_for_tests("failed"),
            Err("请先核对，勿重复提交。".into())
        );
        for terminal in ["no_reply", "unknown"] {
            assert!(result_for_tests(terminal).is_err());
        }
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
                .into_closed_candles(Some(7_200_123))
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
        assert!(parse_for_tests(missing).is_err());
    }
}
