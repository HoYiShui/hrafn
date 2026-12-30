use super::{CANDLE_COUNT, Client, Instrument, MarketCandle, is_timestamp_ms, read_json};
use ely_finance::Candle;
use jiff::Timestamp;
use serde::Deserialize;
use ureq::http::StatusCode;

const VISIBLE_BAR_COUNT: usize = 240;
pub(crate) const EMA_WARMUP_BAR_COUNT: usize = 160;
const EMA_PERIOD: usize = 104;
const HISTORY_BAR_COUNT: usize = VISIBLE_BAR_COUNT + EMA_WARMUP_BAR_COUNT;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Interval {
    M15,
    #[default]
    H1,
    H4,
    D1,
}

impl Interval {
    pub(crate) const ALL: [Self; 4] = [Self::M15, Self::H1, Self::H4, Self::D1];

    pub(crate) const fn chart_label(self) -> &'static str {
        match self {
            Self::D1 => "1D",
            _ => self.label(),
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::M15 => "15m",
            Self::H1 => "1h",
            Self::H4 => "4h",
            Self::D1 => "1d",
        }
    }

    pub const fn ms(self) -> i64 {
        match self {
            Self::M15 => 900_000,
            Self::H1 => 3_600_000,
            Self::H4 => 14_400_000,
            Self::D1 => 86_400_000,
        }
    }

    pub fn from_ms(ms: i64) -> Option<Self> {
        Self::ALL.into_iter().find(|interval| interval.ms() == ms)
    }

    pub(crate) fn from_label(label: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|interval| interval.label() == label)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct ChartKey {
    pub instrument: Instrument,
    pub interval: Interval,
}

impl ChartKey {
    pub const fn new(instrument: Instrument, interval: Interval) -> Self {
        Self {
            instrument,
            interval,
        }
    }
}

#[derive(Debug)]
pub struct CandleHistory {
    pub bars: Vec<Candle>,
    pub as_of_ms: i64,
    pub(crate) warmup: Option<CandleWarmup>,
}

impl CandleHistory {
    fn initial_window_start(&self, interval: Interval) -> i64 {
        let duration = interval.ms();
        let boundary = self.as_of_ms.div_euclid(duration) * duration;
        (boundary - duration * HISTORY_BAR_COUNT as i64).max(0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WarmupRead {
    pub(crate) as_of_ms: i64,
    pub(crate) before_ms: i64,
}

#[derive(Debug)]
pub(crate) struct WarmupPages {
    pub bars: Vec<Candle>,
    pub older_before_ms: i64,
    pub retry: Option<WarmupRead>,
    failure: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CandleWarmup {
    pub retry: Option<WarmupRead>,
    as_of_ms: i64,
    contiguous: usize,
}

impl CandleWarmup {
    pub(crate) fn from_bars(
        interval: Interval,
        bars: &[Candle],
        as_of_ms: i64,
        retry: Option<WarmupRead>,
    ) -> Option<Self> {
        let duration = interval.ms();
        let close_boundary = as_of_ms.div_euclid(duration) * duration;
        let visible_from_ms = (close_boundary - duration * VISIBLE_BAR_COUNT as i64).max(0);
        let visible_start = bars.partition_point(|bar| bar.time.as_millisecond() < visible_from_ms);
        // Count real consecutive candles leading into the original visible window.
        let contiguous = bars.get(visible_start).map_or(0, |first_visible| {
            let first_visible_open = first_visible.time.as_millisecond();
            if first_visible_open >= close_boundary {
                return 0;
            }
            bars[..visible_start]
                .iter()
                .rev()
                .zip(1..)
                .take_while(|(bar, i)| {
                    bar.time.as_millisecond() == first_visible_open - duration * i
                })
                .count()
        });
        (contiguous < EMA_PERIOD).then_some(Self {
            retry,
            as_of_ms,
            contiguous,
        })
    }

    pub(crate) fn update(
        self,
        interval: Interval,
        bars: &[Candle],
        retry: Option<WarmupRead>,
    ) -> Option<Self> {
        Self::from_bars(interval, bars, self.as_of_ms, retry)
    }

    #[cfg(any(test, feature = "replay-gpu"))]
    pub(crate) fn label(self) -> String {
        let reason = if self.retry.is_some() {
            "历史行情读取失败"
        } else {
            "更早行情不足或有缺口"
        };
        format!(
            "预热历史不足（图表窗口前 {}/{EMA_PERIOD} 根连续 K 线） · {reason}",
            self.contiguous
        )
    }
}

impl Client {
    pub(crate) fn candle_history(
        &self,
        key: ChartKey,
        as_of_ms: Option<i64>,
    ) -> Result<CandleHistory, String> {
        self.candle_history_with_cursor(key, as_of_ms)
            .map(|(history, _)| history)
    }

    pub(super) fn candle_history_near(
        &self,
        key: ChartKey,
        as_of_ms: i64,
        focus_ms: i64,
    ) -> Result<CandleHistory, String> {
        let duration = key.interval.ms();
        let right_bars = VISIBLE_BAR_COUNT as i64 / 2 + 1;
        let focus_end = (focus_ms.div_euclid(duration) + right_bars).saturating_mul(duration);
        if focus_end >= as_of_ms {
            return self.candle_history(key, Some(as_of_ms));
        }
        // A short archive can contain the selected candle but have no data on
        // the page to its right. Continue to the pages that cover the focus.
        let (latest, read_cutoff) = self.candle_page(key, Some(focus_end), CANDLE_COUNT)?;
        self.extend_candle_history(key, latest, read_cutoff)
            .map(|(history, _)| history)
    }

    pub(crate) fn candle_history_with_cursor(
        &self,
        key: ChartKey,
        as_of_ms: Option<i64>,
    ) -> Result<(CandleHistory, i64), String> {
        let (latest, as_of_ms) = self.candle_page(key, as_of_ms, CANDLE_COUNT)?;
        if latest.is_empty() {
            return Err(format!(
                "No closed {} candles at this cutoff",
                key.instrument.label()
            ));
        }
        self.extend_candle_history(key, latest, as_of_ms)
    }

    fn extend_candle_history(
        &self,
        key: ChartKey,
        latest: Vec<Candle>,
        as_of_ms: i64,
    ) -> Result<(CandleHistory, i64), String> {
        let duration = key.interval.ms();
        // Page by the requested window boundary even when the service reports gaps.
        let close_boundary = as_of_ms - as_of_ms % duration;
        let before_ms = (close_boundary - duration * CANDLE_COUNT as i64).max(0);
        let WarmupPages {
            mut bars,
            older_before_ms,
            retry,
            failure,
        } = self.get_candle_warmup(
            key,
            WarmupRead {
                as_of_ms,
                before_ms,
            },
        );
        bars.extend(latest);
        if bars.is_empty() {
            return Err(failure.unwrap_or_else(|| {
                format!(
                    "No closed {} candles at this cutoff",
                    key.instrument.label()
                )
            }));
        }
        let warmup = CandleWarmup::from_bars(key.interval, &bars, as_of_ms, retry);
        Ok((
            CandleHistory {
                bars,
                as_of_ms,
                warmup,
            },
            older_before_ms,
        ))
    }

    pub(crate) fn get_candle_warmup(&self, key: ChartKey, read: WarmupRead) -> WarmupPages {
        let duration = key.interval.ms();
        let close_boundary = read.as_of_ms.div_euclid(duration) * duration;
        let history_from_ms = (close_boundary - duration * HISTORY_BAR_COUNT as i64).max(0);
        let mut page_end = read.before_ms;
        let mut pages = Vec::new();
        let mut failure = None;
        while page_end > history_from_ms {
            let limit = (((page_end - history_from_ms) / duration) as usize).min(CANDLE_COUNT);
            match self.candle_page(key, Some(page_end), limit) {
                Ok((older, _)) => {
                    pages.push(older);
                    page_end -= duration * limit as i64;
                }
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }
        }
        WarmupPages {
            bars: pages.into_iter().rev().flatten().collect(),
            older_before_ms: page_end,
            retry: failure.as_ref().map(|_| WarmupRead {
                before_ms: page_end,
                ..read
            }),
            failure,
        }
    }

    pub(super) fn restore_snapshot_viewport(
        &self,
        key: ChartKey,
        history: &mut CandleHistory,
        viewport: (i64, i64),
        cutoff: i64,
    ) -> Option<(i64, i64)> {
        let (start, end) = viewport;
        let duration = key.interval.ms();
        // A candle is centered on its open. An exact half-slot margin needs no extra bar.
        let from = (start + duration / 2).div_euclid(duration) * duration;
        let last = (end + duration / 2 - 1).div_euclid(duration) * duration;
        let as_of_ms = (last + duration).min(cutoff);
        let to = as_of_ms.div_euclid(duration) * duration;
        if start >= as_of_ms || from >= to {
            return None;
        }
        // EMA is seeded by the first close. Match the live chart's initial window
        // and whole older pages even when the marker read started off that grid.
        let boundary = cutoff.div_euclid(duration) * duration;
        let page_ms = CANDLE_COUNT as i64 * duration;
        let page_floor = |time: i64| time - (time - boundary).rem_euclid(page_ms);
        let initial_span = HISTORY_BAR_COUNT as i64 * duration;
        let target = page_floor(from - EMA_WARMUP_BAR_COUNT as i64 * duration)
            .min(boundary - initial_span)
            .max(0);

        // Jump across a gap only if the new window won't repeat the marker read.
        let window;
        let base = if to <= history.initial_window_start(key.interval)
            || target.min(to - initial_span) >= history.as_of_ms
        {
            window = self.candle_history(key, Some(as_of_ms)).ok()?;
            &window
        } else {
            &*history
        };
        let retry = base.warmup.and_then(|warmup| warmup.retry);
        if retry.is_some_and(|read| from < read.before_ms) {
            return None;
        }

        // Keep the marker fallback intact. Failure in warmup alone need not lose the axis.
        let mut left = base.initial_window_start(key.interval);
        let mut pages = Vec::new();
        while left > target && retry.is_none() {
            let page = CandlePage {
                start_ms: page_floor(left - duration).max(0),
                end_ms: left,
            };
            match self.get_candle_page(key, page) {
                Ok(older) if older.is_empty() => break,
                Ok(older) => pages.push(older),
                Err(_) if left <= from => break,
                Err(_) => return None,
            }
            left = page.start_ms;
        }
        let mut bars: Vec<_> = pages.into_iter().rev().flatten().collect();
        let first = base
            .bars
            .partition_point(|bar| bar.time.as_millisecond() < target);
        bars.extend_from_slice(&base.bars[first..]);
        let mut right = base.as_of_ms.div_euclid(duration) * duration;
        while right < to {
            let page = CandlePage {
                start_ms: right,
                end_ms: (page_floor(right) + page_ms).min(to),
            };
            let newer = self.get_candle_page(key, page).ok()?;
            if newer.is_empty() && page.end_ms < to {
                return None;
            }
            bars.extend(newer);
            right = page.end_ms;
        }
        if !bars
            .iter()
            .any(|bar| (from..to).contains(&bar.time.as_millisecond()))
        {
            return None;
        }
        let as_of_ms = base.as_of_ms.max(as_of_ms);
        *history = CandleHistory {
            warmup: CandleWarmup::from_bars(key.interval, &bars, as_of_ms, retry),
            bars,
            as_of_ms,
        };
        Some(viewport)
    }

    pub(crate) fn get_candle_page(
        &self,
        key: ChartKey,
        page: CandlePage,
    ) -> Result<Vec<Candle>, String> {
        self.candle_page(key, Some(page.end_ms), page.limit(key.interval))
            .map(|(bars, _)| bars)
    }

    pub(crate) fn get_live_candle(&self, key: ChartKey) -> Result<Option<LiveCandle>, String> {
        let response = self.get(&format!(
            "/v1/market/live?instrument={}&interval={}",
            key.instrument.label(),
            key.interval.label()
        ))?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let result: LiveCandleResult = read_json(response, StatusCode::OK)?;
        result.into_live_candle(key).map(Some)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CandlePage {
    pub start_ms: i64,
    pub end_ms: i64,
}

impl CandlePage {
    pub fn before(interval: Interval, end_ms: i64) -> Option<Self> {
        let start_ms = (end_ms - interval.ms() * CANDLE_COUNT as i64).max(0);
        (start_ms < end_ms).then_some(Self { start_ms, end_ms })
    }

    pub fn after(interval: Interval, start_ms: i64, boundary_ms: i64) -> Option<Self> {
        let end_ms = boundary_ms.min(start_ms + interval.ms() * CANDLE_COUNT as i64);
        (start_ms < end_ms).then_some(Self { start_ms, end_ms })
    }

    pub fn limit(self, interval: Interval) -> usize {
        ((self.end_ms - self.start_ms) / interval.ms()) as usize
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LiveCandleStatus {
    Connecting,
    Live,
    Stale,
    Unavailable,
    Disabled,
}

pub(crate) struct LiveCandle {
    pub status: LiveCandleStatus,
    pub observed_at_ms: i64,
    pub candle: Option<Candle>,
}

#[derive(Deserialize)]
struct LiveCandleResult {
    kind: String,
    instrument: String,
    interval: String,
    status: LiveCandleStatus,
    observed_at_ms: i64,
    candle: Option<MarketCandle>,
}

impl LiveCandleResult {
    fn into_live_candle(self, key: ChartKey) -> Result<LiveCandle, String> {
        let invalid = || "Invalid Hrafn live candle response".to_owned();
        if self.kind != "live_candle"
            || self.instrument != key.instrument.label()
            || self.interval != key.interval.label()
            || !is_timestamp_ms(self.observed_at_ms)
            || Timestamp::from_millisecond(self.observed_at_ms).is_err()
        {
            return Err(invalid());
        }
        let duration = key.interval.ms();
        let bucket = self.observed_at_ms.div_euclid(duration) * duration;
        let candle = self
            .candle
            .map(|bar| {
                if !is_timestamp_ms(bar.open_time_ms)
                    || bar.open_time_ms % duration != 0
                    || bar.open_time_ms.checked_add(duration) != Some(bar.close_time_ms)
                    || bar.open_time_ms > bucket
                {
                    return Err(invalid());
                }
                // The server can retain the prior provisional bar while the next bucket connects.
                let is_forming =
                    bar.open_time_ms == bucket && self.status == LiveCandleStatus::Live;
                let bar = bar.into_chart_candle()?;
                Ok(is_forming.then_some(bar))
            })
            .transpose()?
            .flatten();
        Ok(LiveCandle {
            status: self.status,
            observed_at_ms: self.observed_at_ms,
            candle,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn live_response_for_tests() -> Value {
        json!({
            "kind": "live_candle", "instrument": "BTC", "interval": "1h",
            "status": "live", "observed_at_ms": 7_200_100, "candle": {
                "open_time_ms": 7_200_000, "close_time_ms": 10_800_000,
                "open": "10.5", "high": "12", "low": "10", "close": "11.25", "volume": "2.125"
            }
        })
    }

    fn decode_live_for_tests(value: Value) -> Result<LiveCandle, String> {
        serde_json::from_value::<LiveCandleResult>(value)
            .map_err(|error| error.to_string())?
            .into_live_candle(ChartKey::default())
    }

    #[test]
    fn live_response_uses_exclusive_utc_boundary_and_preserves_trade_volume() {
        let value = live_response_for_tests();
        let live = decode_live_for_tests(value.clone()).unwrap();
        assert_eq!(live.status, LiveCandleStatus::Live);
        let bar = live.candle.unwrap();
        assert_eq!(
            (bar.time.as_millisecond(), bar.close, bar.volume),
            (7_200_000, 11.25, 2.125)
        );
        let mut expired = value.clone();
        expired["observed_at_ms"] = json!(10_800_000);
        assert!(decode_live_for_tests(expired).unwrap().candle.is_none());
        let mut stale = value;
        stale["status"] = json!("stale");
        assert!(decode_live_for_tests(stale).unwrap().candle.is_none());
    }

    #[test]
    fn live_response_rejects_wrong_interval_invalid_duration_and_bad_prices() {
        let mut wrong_interval = live_response_for_tests();
        wrong_interval["interval"] = json!("15m");
        assert!(decode_live_for_tests(wrong_interval).is_err());
        let mut inclusive_end = live_response_for_tests();
        inclusive_end["candle"]["close_time_ms"] = json!(10_799_999);
        assert!(decode_live_for_tests(inclusive_end).is_err());
        let mut future = live_response_for_tests();
        future["observed_at_ms"] = json!(7_199_999);
        assert!(decode_live_for_tests(future).is_err());
        let mut invalid_range = live_response_for_tests();
        invalid_range["candle"]["high"] = json!("11.2");
        assert!(decode_live_for_tests(invalid_range).is_err());
        let mut invalid_decimal = live_response_for_tests();
        invalid_decimal["candle"]["volume"] = json!("1e3");
        assert!(decode_live_for_tests(invalid_decimal).is_err());
    }
}
