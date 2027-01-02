use super::Candle;
use serde::Serialize;

#[derive(Clone, Copy, Debug)]
pub enum VwapAnchor {
    Day,
    Week,
    Month,
    Rolling(usize),
}

impl VwapAnchor {
    pub fn bucket(self, time_ms: i64) -> i64 {
        let day = time_ms.div_euclid(86_400_000);
        match self {
            Self::Rolling(_) => 0,
            Self::Day => day,
            // The Unix epoch was a Thursday. UTC weeks start on Monday.
            Self::Week => (day + 3).div_euclid(7),
            Self::Month => {
                let date = jiff::Timestamp::from_millisecond(time_ms)
                    .expect("candle timestamp")
                    .to_zoned(jiff::tz::TimeZone::UTC)
                    .date();
                i64::from(date.year()) * 12 + i64::from(date.month())
            }
        }
    }
}

/// Enabled studies with periods resolved from the user's validated presets.
#[derive(Default, Clone, Copy, Debug)]
pub struct Indicators {
    pub ema: Option<usize>,
    pub atr: Option<usize>,
    pub vwap: Option<VwapAnchor>,
    pub volume: Option<usize>,
    pub average: Option<usize>,
    pub deviations: Option<f64>,
    pub rsi: Option<usize>,
    pub macd: Option<[usize; 3]>,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Readings {
    pub ema: Option<f64>,
    pub atr: Option<f64>,
    pub vwap: Option<f64>,
    pub volume_ma: Option<f64>,
    pub sma: Option<f64>,
    pub bands: Option<[f64; 2]>,
    pub rsi: Option<f64>,
    pub macd: Option<f64>,
    pub signal: Option<f64>,
    pub histogram: Option<f64>,
}

#[derive(Default)]
struct Average {
    count: usize,
    value: f64,
}

impl Average {
    fn push(&mut self, sample: f64, period: usize, weight: f64) -> Option<f64> {
        self.count += 1;
        let alpha = if self.count <= period {
            1. / self.count as f64
        } else {
            weight
        };
        self.value += (sample - self.value) * alpha;
        (self.count >= period).then_some(self.value)
    }

    fn ema(&mut self, sample: f64, period: usize) -> Option<f64> {
        self.push(sample, period, 2. / (period as f64 + 1.))
    }
}

#[derive(Default)]
struct Segment {
    ema: f64,
    atr: Average,
    anchor: Option<i64>,
    turnover: f64,
    volume: f64,
    gain: Average,
    loss: Average,
    fast: Average,
    slow: Average,
    signal: Average,
}

impl Segment {
    fn next<T>(
        &mut self,
        bars: &[T],
        enabled: Indicators,
        candle: impl Fn(&T) -> Candle,
    ) -> Readings {
        let mut value = Readings::default();
        let n = bars.len();
        let bar = candle(&bars[n - 1]);
        let close = bar.close;
        if let Some(period) = enabled.ema {
            // Match the existing four EMA lines, seeded with the first close.
            self.ema = if n == 1 {
                close
            } else {
                self.ema + 2. * (close - self.ema) / (period as f64 + 1.)
            };
            value.ema = (n >= period).then_some(self.ema);
        }
        if let Some(period) = enabled.atr {
            let previous = if n > 1 {
                candle(&bars[n - 2]).close
            } else {
                close
            };
            let tr = bar.high.max(previous) - bar.low.min(previous);
            value.atr = self.atr.push(tr, period, 1. / period as f64);
        }
        if let Some(VwapAnchor::Rolling(period)) = enabled.vwap {
            // Sum only this window so a zero-volume window cannot inherit rounding residue.
            if n >= period {
                let window = &bars[n - period..];
                let volume = window.iter().map(|b| candle(b).volume).sum::<f64>();
                if volume > 0. {
                    let turnover = window
                        .iter()
                        .map(&candle)
                        .map(|b| (b.high + b.low + b.close) * b.volume / 3.)
                        .sum::<f64>();
                    value.vwap = Some(turnover / volume);
                }
            }
        } else if let Some(mode) = enabled.vwap {
            let anchor = mode.bucket(bar.time_ms);
            if self.anchor != Some(anchor) {
                self.anchor = Some(anchor);
                self.turnover = 0.;
                self.volume = 0.;
            }
            self.turnover += (bar.high + bar.low + close) / 3. * bar.volume;
            self.volume += bar.volume;
            if self.volume > 0. {
                value.vwap = Some(self.turnover / self.volume);
            }
        }
        if let Some(period) = enabled.volume
            && n >= period
        {
            value.volume_ma = Some(
                bars[n - period..]
                    .iter()
                    .map(|b| candle(b).volume)
                    .sum::<f64>()
                    / period as f64,
            );
        }
        if let Some(length) = enabled.average
            && n >= length
        {
            let window = &bars[n - length..];
            let mean = window.iter().map(|c| candle(c).close).sum::<f64>() / length as f64;
            value.sma = Some(mean);
            if let Some(deviations) = enabled.deviations {
                let variance = window
                    .iter()
                    .map(|c| (candle(c).close - mean).powi(2))
                    .sum::<f64>()
                    / length as f64;
                let range = deviations * variance.sqrt();
                value.bands = Some([mean - range, mean + range]);
            }
        }
        if let Some(period) = enabled.rsi
            && n > 1
        {
            let delta = close - candle(&bars[n - 2]).close;
            let weight = 1. / period as f64;
            let up = self.gain.push(delta.max(0.), period, weight);
            let down = self.loss.push((-delta).max(0.), period, weight);
            value.rsi = up.zip(down).map(|(up, down)| {
                if up + down == 0. {
                    50.
                } else {
                    100. * up / (up + down)
                }
            });
        }
        if let Some([short, long, signal]) = enabled.macd {
            let fast = self.fast.ema(close, short);
            let slow = self.slow.ema(close, long);
            if let Some((fast, slow)) = fast.zip(slow) {
                let line = fast - slow;
                value.macd = Some(line);
                value.signal = self.signal.ema(line, signal);
                value.histogram = value.signal.map(|signal| line - signal);
            }
        }
        value
    }
}

pub fn indicator_series(
    bars: &[Candle],
    interval_ms: i64,
    cutoff_ms: i64,
    enabled: Indicators,
) -> Vec<Readings> {
    indicator_series_from(bars, interval_ms, cutoff_ms, enabled, |bar| *bar)
}

/// Adapt native chart bars without allocating a second OHLCV buffer per frame.
pub fn indicator_series_from<T>(
    bars: &[T],
    interval_ms: i64,
    cutoff_ms: i64,
    enabled: Indicators,
    candle: impl Fn(&T) -> Candle,
) -> Vec<Readings> {
    let mut segment = Segment::default();
    let mut start = 0;
    let mut values = Vec::with_capacity(bars.len());
    for (i, bar) in bars.iter().enumerate() {
        let time_ms = candle(bar).time_ms;
        if !super::is_closed(time_ms, interval_ms, cutoff_ms) {
            values.resize(bars.len(), Readings::default());
            break;
        }
        if i > 0 && time_ms - candle(&bars[i - 1]).time_ms != interval_ms {
            segment = Segment::default();
            start = i;
        }
        values.push(segment.next(&bars[start..=i], enabled, &candle));
    }
    values
}
