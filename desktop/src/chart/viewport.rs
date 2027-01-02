use super::*;

pub(super) const PRICE_GUTTER: f32 = 76.;

#[derive(Clone, Copy)]
pub(crate) enum TimeRange {
    Days(i32),
    Months(i32),
    YearToDate,
    All,
}

impl TimeRange {
    pub(crate) const CHOICES: [(&'static str, Self); 9] = [
        ("1D", Self::Days(1)),
        ("5D", Self::Days(5)),
        ("1M", Self::Months(1)),
        ("3M", Self::Months(3)),
        ("6M", Self::Months(6)),
        ("YTD", Self::YearToDate),
        ("1Y", Self::Months(12)),
        ("5Y", Self::Months(60)),
        ("All", Self::All),
    ];
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(default)]
pub struct Settings {
    pub grid: bool,
    pub last_price: bool,
    pub ohlc: bool,
    pub magnet: bool,
    pub hollow_up: bool,
    pub monochrome: bool,
    pub auto_scale: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            grid: true,
            last_price: true,
            ohlc: true,
            magnet: true,
            hollow_up: false,
            monochrome: false,
            auto_scale: true,
        }
    }
}

// None follows the latest bars on the time axis and fits visible prices on the right axis.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(default)]
pub(super) struct View {
    pub time: Option<(f64, f64)>,
    pub price: Option<(f64, f64)>,
}

#[derive(Clone, Copy)]
pub(super) struct Axes {
    pub time: Linear,
    pub price: Linear,
    interval_ms: f64,
}

impl Axes {
    pub fn spacing(self) -> f32 {
        (self.time.range.1 - self.time.range.0)
            / ((self.time.domain.1 - self.time.domain.0) / self.interval_ms) as f32
    }
    pub fn clamp_point(self, (x, y): (f32, f32)) -> (f32, f32) {
        (
            x.clamp(self.time.range.0, self.time.range.1),
            y.clamp(self.price.range.1, self.price.range.0),
        )
    }
    pub fn contains(self, (x, y): (f32, f32)) -> bool {
        (self.time.range.0..=self.time.range.1).contains(&x)
            && (self.price.range.1..=self.price.range.0).contains(&y)
    }
}

fn scaled(axis: Linear, pixel: f32, factor: f64, min: f64, max: f64) -> (f64, f64) {
    let (lo, hi) = axis.domain;
    let width = ((hi - lo) * factor).clamp(min, max.max(hi - lo));
    let anchor = axis.value(pixel);
    let start = anchor + (lo - anchor) * (width / (hi - lo));
    (start, start + width)
}

impl Chart {
    pub(crate) fn visible_range_ms(&self) -> (i64, i64) {
        let (start, end) = self.axes().time.domain;
        (start.floor() as i64, end.ceil() as i64)
    }

    window_replay_fixture!(
        inspect,
        #[cfg(feature = "replay-gpu")]
        pub(crate) fn replay_axes(&self) -> serde_json::Value {
            let axes = self.axes();
            let x = f32::from(self.bounds.origin.x);
            let y = f32::from(self.bounds.origin.y);
            serde_json::json!({
                "time": [axes.time.domain.0, axes.time.domain.1],
                "price": [axes.price.domain.0, axes.price.domain.1],
                "x": [x + axes.time.range.0, x + axes.time.range.1],
                "y": [y + axes.price.range.0, y + axes.price.range.1],
                "time_y": y + self.time_axis_y(),
            })
        }
    );

    pub(super) fn is_near_history_edge(&self) -> bool {
        self.history.is_none()
            && self.view.time.is_some()
            && self.visible_range_ms().0
                <= self.bars[0].time.as_millisecond() + 12 * self.interval_ms
    }

    pub fn apply_settings(&mut self, settings: Settings) {
        if settings.auto_scale != self.settings.auto_scale {
            self.view.price = (!settings.auto_scale).then(|| self.axes().price.domain);
        }
        self.settings = settings;
    }

    pub(super) fn axes(&self) -> Axes {
        // Auto-ranging a moving grip would move its scale under the pointer.
        if let Some((Drag::Edit(_) | Drag::Draw(_) | Drag::Adjust(_), _, axes)) = self.drag {
            return axes;
        }
        let width = (f32::from(self.bounds.size.width) - PRICE_GUTTER).max(16.);
        let (bottom, top) = self.price_panel();
        let interval_ms = self.interval_ms.max(1) as f64;
        let domain = self.view.time.unwrap_or_else(|| {
            let last = self.displayed_last_candle().time.as_millisecond() as f64;
            let visible_bars = (f64::from(width) / 6.5).max(8.);
            if let Some((start, _)) = self.sample_window {
                let end = self.as_of_ms as f64;
                let width = (end - start as f64 + 20. * interval_ms)
                    .max(visible_bars.min(96.) * interval_ms);
                return (end - width, end);
            }
            // Adding older warmup candles must keep the current time axis under the crosshair.
            let count =
                self.bars.len() - self.warmup_backfill_count + usize::from(self.forming.is_some());
            let right_bars = (visible_bars.min(count as f64) * 0.15).max(0.5);
            let end = if self.replaying {
                self.as_of_ms as f64
            } else {
                last + right_bars * interval_ms
            };
            (end - visible_bars * interval_ms, end)
        });
        let domain = if self.replaying && domain.1 > self.as_of_ms as f64 {
            let end = self.as_of_ms as f64;
            (end - (domain.1 - domain.0), end)
        } else {
            domain
        };
        let time = Linear::new(domain, (0., width));
        let price = self
            .view
            .price
            .unwrap_or_else(|| self.visible_prices(domain));
        Axes {
            time,
            price: Linear::new(price, (bottom, top)),
            interval_ms,
        }
    }

    pub(super) fn visible_candle_prices(&self, (start, end): (f64, f64)) -> Option<(f64, f64)> {
        let mut low = f64::INFINITY;
        let mut high = f64::NEG_INFINITY;
        let half_bar = self.interval_ms.max(1) as f64 * 0.5;
        let (start, end) = (start - half_bar, end + half_bar);
        let forming = self
            .forming
            .filter(|b| (start..=end).contains(&(b.time.as_millisecond() as f64)));
        for b in self.visible_bars((start, end)).iter().chain(forming.iter()) {
            low = low.min(b.low);
            high = high.max(b.high);
        }
        (low <= high).then_some((low, high))
    }

    pub(super) fn price_resolution(&self, (low, high): (f64, f64)) -> f64 {
        let magnitude = low.abs().max(high.abs());
        self.instrument
            .price_step(magnitude)
            .max(magnitude * f64::EPSILON)
    }

    fn visible_prices(&self, (start, end): (f64, f64)) -> (f64, f64) {
        let (low, high) = self.visible_candle_prices((start, end)).unwrap_or_else(|| {
            // Keep a usable price scale when panning through a gap.
            let center = (start + end) / 2.;
            self.bars
                .iter()
                .min_by_key(|b| b.time.as_millisecond().abs_diff(center as i64))
                .map_or((0., 20.), |bar| (bar.low, bar.high))
        });
        let width = (high - low).max(20. * self.price_resolution((low, high))) / 0.7;
        let mut range = (low - width * 0.1, high + width * 0.2);
        if self.indicators.has_overlays() {
            for (bar, reading) in self.bars.iter().zip(self.indicator_series()) {
                if !(start..=end).contains(&(bar.time.as_millisecond() as f64)) {
                    continue;
                }
                for value in [reading.ema, reading.vwap].into_iter().flatten() {
                    range.0 = range.0.min(value - width * 0.04);
                    range.1 = range.1.max(value + width * 0.04);
                }
                if let Some(mean) = reading.sma {
                    let [lower, upper] = reading.bands.unwrap_or([mean; 2]);
                    range.0 = range.0.min(lower - width * 0.04);
                    range.1 = range.1.max(upper + width * 0.04);
                }
            }
        }
        for &mark in &self.drawings.marks {
            let left = mark.start_ms() as f64;
            let right = mark.end_ms() as f64;
            let (lo, hi) = match mark {
                Annotation::Horizontal { price, .. } => (price.as_f64(), price.as_f64()),
                _ if left > end || right < start => continue,
                Annotation::Trend {
                    start_price,
                    end_price,
                    ..
                } if right > left => {
                    // Only the visible portion of a long diagonal affects the price scale.
                    let at = |ms: f64| {
                        let fraction = (ms.clamp(left, right) - left) / (right - left);
                        start_price.as_f64() + end_price.difference(start_price).as_f64() * fraction
                    };
                    let (a, b) = (at(start), at(end));
                    (a.min(b), a.max(b))
                }
                _ => {
                    let (lo, hi) = mark.price_range();
                    (lo.as_f64(), hi.as_f64())
                }
            };
            range.0 = range.0.min(lo - width * 0.04);
            range.1 = range.1.max(hi + width * 0.04);
        }
        range
    }

    pub(crate) fn locate_linked_time(&mut self, time_ms: i64) {
        let time_ms = if self.replaying {
            time_ms.min(self.as_of_ms)
        } else {
            time_ms
        };
        let time = time_ms as f64;
        let (start, end) = self.axes().time.domain;
        if !(start..=end).contains(&time) {
            let half = (end - start) / 2.;
            self.view.time = Some((time - half, time + half));
        } else if self.replaying {
            self.view.time = Some((start, end));
        }
        self.located_time_ms = Some(time_ms);
        self.linked_cursor = None;
    }

    pub(crate) fn restore_review_viewport(&mut self, start_ms: i64, end_ms: i64) {
        if start_ms >= 0 && end_ms > start_ms {
            self.view.time = Some((start_ms as f64, end_ms as f64));
        }
    }

    pub(crate) fn follow_replay_cursor(&mut self, cursor_ms: i64) {
        if self.located_time_ms.is_none()
            && let Some((start, end)) = self.view.time
        {
            let cursor = cursor_ms as f64;
            self.view.time = Some((cursor - (end - start), cursor));
        }
        self.as_of_ms = cursor_ms;
    }

    pub(super) fn shift_time(&mut self, (start, end): (f64, f64)) {
        let first = self.bars[0].time.as_millisecond() as f64;
        let last = self.displayed_last_candle().time.as_millisecond() as f64;
        let width = end - start;
        let inset = (width * 0.25).min((last - first) / 2.);
        let mut min = first + inset - width;
        let mut max = last - inset;
        let marks = match &self.history {
            Some(m) => std::slice::from_ref(m),
            None => self.drawings.marks.as_slice(),
        };
        let edge_pad = (self.interval_ms.max(1) as f64 * 0.5).min(width * 0.25);
        for m in marks {
            min = min.min(m.start_ms() as f64 - width + edge_pad);
            max = max.max(m.end_ms() as f64 - edge_pad);
        }
        let start = start.clamp(min, max);
        self.view.time = Some((start, start + width));
    }

    pub(crate) fn get_time_range(&self, range: TimeRange) -> Option<(f64, f64)> {
        let first = self.bars.first()?.time;
        let latest = self.displayed_last_candle().time;
        let interval = self.interval_ms as f64;
        let end_ms = (latest.as_millisecond() + self.interval_ms).min(self.as_of_ms);
        let end = Timestamp::from_millisecond(end_ms).ok()?;
        let utc = end.to_zoned(jiff::tz::TimeZone::UTC);
        let start = match range {
            TimeRange::Days(n) => utc.checked_sub(jiff::Span::new().days(n)).ok()?.timestamp(),
            TimeRange::Months(n) => utc
                .checked_sub(jiff::Span::new().months(n))
                .ok()?
                .timestamp(),
            TimeRange::YearToDate => utc.first_of_year().ok()?.start_of_day().ok()?.timestamp(),
            TimeRange::All => first,
        };
        // A preset only claims a span when the loaded history reaches its UTC boundary.
        if start < first || start >= end {
            return None;
        }
        let right = if self.replaying {
            end_ms as f64
        } else {
            latest.as_millisecond() as f64 + 2. * interval
        };
        Some((start.as_millisecond() as f64 - interval / 2., right))
    }

    pub(crate) fn show_time_range(&mut self, range: TimeRange) {
        if let Some(time) = self.get_time_range(range) {
            self.clear_pointer();
            self.view.time = Some(time);
        }
    }

    pub(crate) fn zoom_time(&mut self, factor: f64) {
        let axes = self.axes();
        self.scale_time(axes, axes.time.range.1 / 2., factor);
    }

    pub(crate) fn pan_time(&mut self, fraction: f64) {
        let (start, end) = self.axes().time.domain;
        let shift = (end - start) * fraction;
        self.shift_time((start + shift, end + shift));
    }

    pub(super) fn scale_time(&mut self, a: Axes, x: f32, factor: f64) {
        self.shift_time(scaled(
            a.time,
            x,
            factor,
            (8. * a.interval_ms).min(a.time.domain.1 - a.time.domain.0),
            240. * a.interval_ms,
        ));
    }

    pub(super) fn scale_price(&mut self, a: Axes, y: f32, factor: f64) {
        let min = 12. * self.price_resolution(a.price.domain);
        let max = (2. * self.displayed_last_candle().close.abs()).max(min);
        self.view.price = Some(scaled(a.price, y, factor, min, max));
        if self.history.is_none() {
            self.settings.auto_scale = false;
        }
    }

    pub(super) fn zoom(&mut self, (x, y): (f32, f32), factor: f64) {
        if self.drag.is_some() || !factor.is_finite() || factor == 1. {
            return;
        }
        let a = self.axes();
        if x > a.time.range.1 {
            if (a.price.range.1..=a.price.range.0).contains(&y) {
                self.scale_price(a, y, factor);
            }
        } else {
            self.scale_time(a, x, factor);
            if self.view.price.is_some() && a.contains((x, y)) {
                self.scale_price(a, y, factor);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Chart, HOUR, TimeRange};

    #[test]
    fn historical_ranges_respect_loaded_bounds_and_keep_the_cutoff() {
        let mut chart = Chart::example();
        let cutoff = chart.as_of_ms as f64;
        let first = chart.bars[0].time.as_millisecond() as f64;
        let (start, end) = chart.get_time_range(TimeRange::Days(5)).unwrap();
        assert_eq!(start, cutoff - (5 * 24 * HOUR + HOUR / 2) as f64);
        assert_eq!(end, cutoff + HOUR as f64);
        assert!(chart.get_time_range(TimeRange::Months(1)).is_none());
        assert_eq!(
            chart.get_time_range(TimeRange::All).unwrap().0,
            first - HOUR as f64 / 2.
        );

        chart.replaying = true;
        chart.show_time_range(TimeRange::Days(5));
        assert_eq!(chart.axes().time.domain, (start, cutoff));
    }
}
