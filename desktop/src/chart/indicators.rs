use super::{Candle, Chart};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct IndicatorSettings {
    pub sma: bool,
    pub boll: bool,
    pub rsi: bool,
    pub macd: bool,
    pub average_period: Preset,
    pub band_width: Preset,
    pub rsi_period: Preset,
    pub macd_periods: Preset,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Preset {
    #[default]
    Standard,
    Short,
    Long,
}

impl Preset {
    pub fn next(&mut self) {
        *self = match *self {
            Self::Standard => Self::Short,
            Self::Short => Self::Long,
            Self::Long => Self::Standard,
        };
    }

    fn pick<T>(self, standard: T, short: T, long: T) -> T {
        match self {
            Self::Standard => standard,
            Self::Short => short,
            Self::Long => long,
        }
    }
}

impl IndicatorSettings {
    pub fn length(self) -> usize {
        self.average_period.pick(20, 10, 50)
    }
    pub fn deviations(self) -> f64 {
        self.band_width.pick(2., 1.5, 2.5)
    }
    pub fn rsi_length(self) -> usize {
        self.rsi_period.pick(14, 7, 21)
    }
    pub fn macd_lengths(self) -> [usize; 3] {
        self.macd_periods.pick([12, 26, 9], [6, 13, 5], [19, 39, 9])
    }

    pub fn active(self) -> bool {
        self.sma || self.boll || self.rsi || self.macd
    }

    pub(super) fn pane_count(self) -> usize {
        self.rsi as usize + self.macd as usize
    }
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct Readings {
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
        self.push(sample, period, 2. / (period + 1) as f64)
    }
}

#[derive(Default)]
struct Segment {
    gain: Average,
    loss: Average,
    fast: Average,
    slow: Average,
    signal: Average,
}

impl Segment {
    fn next(&mut self, bars: &[Candle], enabled: IndicatorSettings) -> Readings {
        let mut value = Readings::default();
        let n = bars.len();
        let close = bars[n - 1].close;
        let length = enabled.length();
        if (enabled.sma || enabled.boll) && n >= length {
            let window = &bars[n - length..];
            let mean = window.iter().map(|c| c.close).sum::<f64>() / length as f64;
            value.sma = Some(mean);
            if enabled.boll {
                let variance =
                    window.iter().map(|c| (c.close - mean).powi(2)).sum::<f64>() / length as f64;
                let range = enabled.deviations() * variance.sqrt();
                value.bands = Some([mean - range, mean + range]);
            }
        }
        if enabled.rsi && n > 1 {
            let delta = close - bars[n - 2].close;
            let period = enabled.rsi_length();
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
        if enabled.macd {
            let [short, long, signal] = enabled.macd_lengths();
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

impl Chart {
    pub(super) fn time_axis_y(&self) -> f32 {
        (f32::from(self.bounds.size.height) - 32.).max(0.)
    }

    pub(super) fn overlay_top(&self) -> f32 {
        match (self.settings.ohlc, self.show_ema) {
            (true, true) => 48.,
            (true, false) => 26.,
            (false, true) => 26.,
            (false, false) => 4.,
        }
    }

    pub(super) fn price_panel(&self) -> (f32, f32) {
        let top = if self.indicators.sma || self.indicators.boll {
            self.overlay_top() + 21.
        } else if self.settings.ohlc {
            48.
        } else {
            self.overlay_top()
        };
        let height = (self.time_axis_y() - top).max(4.);
        let panes = self.indicators.pane_count() as f32;
        let each = (height * 0.22).clamp(68., 150.).min(height * 0.31);
        (top + height - panes * each, top)
    }

    pub(crate) fn indicator_series(&self) -> Vec<Readings> {
        if !self.indicators.active() {
            return Vec::new();
        }
        let mut segment = Segment::default();
        let mut start = 0;
        let mut values = Vec::with_capacity(self.bars.len());
        for (i, bar) in self.bars.iter().enumerate() {
            if i > 0
                && bar.time.as_millisecond() - self.bars[i - 1].time.as_millisecond()
                    != self.interval_ms
            {
                segment = Segment::default();
                start = i;
            }
            values.push(segment.next(&self.bars[start..=i], self.indicators));
        }
        values
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ramp_for_tests() -> Chart {
        let mut c = Chart::example();
        c.indicators = IndicatorSettings {
            sma: true,
            boll: true,
            rsi: true,
            macd: true,
            ..Default::default()
        };
        for (i, b) in c.bars.iter_mut().enumerate() {
            b.close = (i + 1) as f64;
        }
        c
    }

    #[test]
    fn moving_averages_and_oscillators_start_after_their_own_warmup() {
        let c = ramp_for_tests();
        let readings = c.indicator_series();
        assert_eq!(readings[13], Readings::default());
        assert_eq!(readings[14].rsi, Some(100.));
        assert_eq!(readings[18].sma, None);
        assert_eq!(readings[19].sma, Some(10.5));
        assert_eq!(
            readings[19].bands,
            Some([10.5 - 133_f64.sqrt(), 10.5 + 133_f64.sqrt()])
        );
        assert_eq!(readings[24].macd, None);
        assert_eq!(readings[25].macd, Some(7.));
        assert_eq!(readings[32].signal, None);
        assert_eq!(readings[33].signal, Some(7.));
        assert_eq!(readings[33].histogram, Some(0.));
    }

    #[test]
    fn presets_change_both_values_and_warmup_and_survive_restoration() {
        let mut c = ramp_for_tests();
        c.indicators.average_period.next();
        c.indicators.band_width.next();
        c.indicators.rsi_period.next();
        c.indicators.macd_periods.next();
        let mut fresh = Chart::example();
        fresh.restore_preferences(
            serde_json::from_value(serde_json::to_value(c.preferences()).unwrap()).unwrap(),
        );
        assert_eq!(fresh.indicators, c.indicators);
        let r = c.indicator_series();
        assert_eq!(r[6].rsi, None);
        assert_eq!(r[7].rsi, Some(100.));
        assert_eq!(r[9].sma, Some(5.5));
        let radius = 1.5 * 8.25_f64.sqrt();
        assert_eq!(r[9].bands, Some([5.5 - radius, 5.5 + radius]));
        assert_eq!(r[12].macd, Some(3.5));
        assert_eq!(r[15].signal, None);
        assert_eq!(r[16].signal, Some(3.5));
    }

    #[test]
    fn gaps_restart_every_average_without_peeking_at_later_candles() {
        let mut c = ramp_for_tests();
        let before = c.indicator_series();
        c.bars.remove(80);
        for b in &mut c.bars[80..] {
            b.close = 42.125;
        }
        let after = c.indicator_series();
        assert_eq!(before[..80], after[..80]);
        assert_eq!(after[93], Readings::default());
        assert_eq!(after[94].rsi, Some(50.));
        assert_eq!(after[99].bands, Some([42.125, 42.125]));
        assert_eq!(after[112].histogram, None);
        assert_eq!(after[113].macd, Some(0.));
        assert_eq!(after[113].histogram, Some(0.));
        let restored =
            serde_json::from_value(serde_json::to_value(c.preferences()).unwrap()).unwrap();
        let mut fresh = Chart::example();
        assert!(fresh.indicator_series().is_empty());
        fresh.restore_preferences(restored);
        assert_eq!(fresh.indicators, c.indicators);
    }
}
