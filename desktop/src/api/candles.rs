use super::{CANDLE_COUNT, Client};
use ely_finance::Candle;

const VISIBLE_BAR_COUNT: usize = 240;
const EMA_WARMUP_BAR_COUNT: usize = 160;
const EMA_PERIOD: usize = 104;
const HISTORY_BAR_COUNT: usize = VISIBLE_BAR_COUNT + EMA_WARMUP_BAR_COUNT;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Interval {
    M15,
    #[default]
    H1,
    H4,
    D1,
}

impl Interval {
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
        [Self::M15, Self::H1, Self::H4, Self::D1]
            .into_iter()
            .find(|interval| interval.ms() == ms)
    }

    pub(super) fn from_label(label: &str) -> Option<Self> {
        [Self::M15, Self::H1, Self::H4, Self::D1]
            .into_iter()
            .find(|interval| interval.label() == label)
    }
}

#[derive(Debug)]
pub struct CandleHistory {
    pub bars: Vec<Candle>,
    pub as_of_ms: i64,
    pub warmup_warning: Option<String>,
}

impl Client {
    pub fn candle_history(
        &self,
        interval: Interval,
        as_of_ms: Option<i64>,
    ) -> Result<CandleHistory, String> {
        let (latest, as_of_ms) = if interval == Interval::H1 {
            self.candles(as_of_ms)?
        } else {
            self.candle_page(interval, as_of_ms, CANDLE_COUNT)?
        };
        let duration = interval.ms();
        // Page by the requested window boundary even when the service reports gaps.
        let close_boundary = as_of_ms - as_of_ms % duration;
        let mut page_end = (close_boundary - duration * CANDLE_COUNT as i64).max(0);
        let visible_from_ms = (close_boundary - duration * VISIBLE_BAR_COUNT as i64).max(0);
        let history_from_ms = (close_boundary - duration * HISTORY_BAR_COUNT as i64).max(0);
        let mut pages = vec![latest];
        let mut failure = None;
        while page_end > history_from_ms {
            let limit = (((page_end - history_from_ms) / duration) as usize).min(CANDLE_COUNT);
            match self.candle_page(interval, Some(page_end), limit) {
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
        let bars: Vec<_> = pages.into_iter().rev().flatten().collect();
        let visible_start = bars.partition_point(|bar| bar.time.as_millisecond() < visible_from_ms);
        // The EMA calculation restarts at gaps, so only count bars leading into the visible window.
        let contiguous = bars.get(visible_start).map_or(0, |first_visible| {
            let first_visible_open = first_visible.time.as_millisecond();
            bars[..visible_start]
                .iter()
                .rev()
                .zip(1..)
                .take_while(|(bar, i)| {
                    bar.time.as_millisecond() == first_visible_open - duration * i
                })
                .count()
        });
        let warmup_warning = (contiguous < EMA_PERIOD).then(|| {
            let reason = failure.as_deref().unwrap_or("更早行情不足或有缺口");
            format!("EMA104 预热不足（{contiguous}/{EMA_PERIOD} 根连续 K 线） · {reason}")
        });
        Ok(CandleHistory {
            bars,
            as_of_ms,
            warmup_warning,
        })
    }
}
