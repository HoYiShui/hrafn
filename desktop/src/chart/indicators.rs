use super::{Candle, Chart};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct IndicatorSettings {
    pub ema: bool,
    pub ema_period: Preset,
    pub atr: bool,
    pub atr_period: Preset,
    pub vwap: bool,
    pub vwap_anchor: Preset,
    pub volume_period: Preset,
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
    pub fn ema_length(self) -> usize {
        self.ema_period.pick(20, 9, 50)
    }
    pub fn atr_length(self) -> usize {
        self.atr_period.pick(14, 7, 21)
    }
    pub fn volume_length(self) -> usize {
        self.volume_period.pick(20, 5, 10)
    }
    pub fn anchor_label(self) -> &'static str {
        self.vwap_anchor.pick("日", "周", "月")
    }
    pub(super) fn anchor(self, bar: &Candle) -> i64 {
        let day = bar.time.as_millisecond().div_euclid(86_400_000);
        match self.vwap_anchor {
            Preset::Standard => day,
            // The Unix epoch was a Thursday. UTC weeks start on Monday.
            Preset::Short => (day + 3).div_euclid(7),
            Preset::Long => {
                let date = bar.time.to_zoned(jiff::tz::TimeZone::UTC).date();
                i64::from(date.year()) * 12 + i64::from(date.month())
            }
        }
    }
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
        self.has_overlays() || self.rsi || self.macd || self.atr
    }

    pub(super) fn has_overlays(self) -> bool {
        self.sma || self.boll || self.ema || self.vwap
    }

    pub(super) fn pane_count(self) -> usize {
        self.rsi as usize + self.macd as usize + self.atr as usize
    }
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct Readings {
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
        self.push(sample, period, 2. / (period + 1) as f64)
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
    fn next(&mut self, bars: &[Candle], enabled: IndicatorSettings, volume: bool) -> Readings {
        let mut value = Readings::default();
        let n = bars.len();
        let bar = &bars[n - 1];
        let close = bar.close;
        if enabled.ema {
            // Match the existing four EMA lines, seeded with the first close.
            let period = enabled.ema_length();
            self.ema = if n == 1 {
                close
            } else {
                self.ema + 2. * (close - self.ema) / (period + 1) as f64
            };
            value.ema = (n >= period).then_some(self.ema);
        }
        if enabled.atr {
            let previous = if n > 1 { bars[n - 2].close } else { close };
            let tr = bar.high.max(previous) - bar.low.min(previous);
            let period = enabled.atr_length();
            value.atr = self.atr.push(tr, period, 1. / period as f64);
        }
        if enabled.vwap {
            let anchor = enabled.anchor(bar);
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
        let period = enabled.volume_length();
        if volume && n >= period {
            value.volume_ma =
                Some(bars[n - period..].iter().map(|b| b.volume).sum::<f64>() / period as f64);
        }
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
        let rows = usize::from(self.indicators.sma || self.indicators.boll)
            + usize::from(self.indicators.vwap || self.indicators.ema)
            + usize::from(self.show_volume);
        let top = if rows > 0 {
            self.overlay_top() + 21. * rows as f32
        } else if self.settings.ohlc {
            48.
        } else {
            self.overlay_top()
        };
        let height = (self.time_axis_y() - top).max(4.);
        let panes = self.indicators.pane_count() as f32;
        let each = (height * 0.22)
            .clamp(68., 150.)
            .min(height * 0.60 / panes.max(1.));
        (top + height - panes * each, top)
    }

    pub(crate) fn indicator_series(&self) -> Vec<Readings> {
        if !self.indicators.active() && !self.show_volume {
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
            values.push(segment.next(&self.bars[start..=i], self.indicators, self.show_volume));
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
    fn ema_atr_and_volume_use_independent_windows_and_the_previous_close() {
        let mut c = Chart::example();
        c.indicators.ema = true;
        c.indicators.atr = true;
        c.show_volume = true;
        for (i, bar) in c.bars.iter_mut().enumerate() {
            bar.close = if i < 14 { 100. } else { 110. };
            bar.high = bar.close + 1.;
            bar.low = bar.close - 1.;
            bar.volume = (i + 1) as f64;
        }
        let values = c.indicator_series();
        assert_eq!(values[12].atr, None);
        assert_eq!(values[13].atr, Some(2.));
        assert_eq!(values[14].atr, Some(2. + 9. / 14.));
        assert_eq!(values[18].ema, None);
        assert_eq!(values[18].volume_ma, None);
        assert_eq!(values[19].volume_ma, Some(10.5));
        let expected = 110. - 10. * (19_f64 / 21.).powi(6);
        assert!((values[19].ema.unwrap() - expected).abs() < 1e-10);
        c.indicators.ema_period.next();
        c.indicators.atr_period.next();
        c.indicators.volume_period.next();
        let short = c.indicator_series();
        assert_eq!(short[4].volume_ma, Some(3.));
        assert_eq!(short[6].atr, Some(2.));
        assert_eq!(short[8].ema, Some(100.));
        assert_eq!(short[14].ema, Some(102.));
    }

    #[test]
    fn vwap_weights_typical_price_and_restarts_at_utc_boundaries_and_gaps() {
        let mut c = Chart::example();
        c.indicators.vwap = true;
        c.bars.truncate(6);
        // Monday 2024-04-01 is also the first day of the month.
        let midnight = "2024-04-01T00:00:00Z"
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        for (i, bar) in c.bars.iter_mut().enumerate() {
            bar.time = jiff::Timestamp::from_millisecond(midnight + (i as i64 - 3) * c.interval_ms)
                .unwrap();
            bar.volume = [0., 1., 3., 2., 0., 1.][i];
            bar.close = 100. + i as f64;
            bar.high = bar.close + 4.;
            bar.low = bar.close - 1.;
        }
        for _ in 0..3 {
            let series = c.indicator_series();
            assert_eq!(series[0].vwap, None);
            assert_eq!(series[1].vwap, Some(102.));
            assert_eq!(series[2].vwap, Some(102.75));
            assert_eq!(series[3].vwap, Some(104.));
            assert_eq!(series[4].vwap, Some(104.));
            c.indicators.vwap_anchor.next();
        }
        c.bars.remove(4);
        assert_eq!(c.indicator_series()[4].vwap, Some(106.));
    }

    #[test]
    fn closed_readings_match_each_replay_prefix_and_ignore_the_forming_bar() {
        let mut c = ramp_for_tests();
        c.indicators.ema = true;
        c.indicators.atr = true;
        c.indicators.vwap = true;
        c.indicators.vwap_anchor.next();
        c.show_volume = true;
        let values = c.indicator_series();
        let mut replay = Chart::example();
        replay.restore_preferences(
            serde_json::from_value(serde_json::to_value(c.preferences()).unwrap()).unwrap(),
        );
        replay.replaying = true;
        for n in [1, 14, 20, 35, 100] {
            replay.bars = c.bars[..n].to_vec();
            replay.follow_replay_cursor(replay.last_closed_ms());
            assert_eq!(replay.indicator_series(), values[..n]);
            assert!(replay.visible_range_ms().1 <= replay.as_of_ms);
        }
        let mut forming = *c.bars.last().unwrap();
        forming.time = jiff::Timestamp::from_millisecond(c.last_closed_ms()).unwrap();
        forming.close = 999999.;
        forming.volume = 999999.;
        assert!(c.update_forming_candle(Some(forming), false));
        assert_eq!(c.indicator_series(), values);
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
