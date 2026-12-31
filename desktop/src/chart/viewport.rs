use super::{
    price_axis::{PriceAxis, PriceScale},
    *,
};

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
    pub price: PriceAxis,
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
        let Some((start, _)) = self.view.time else {
            return false;
        };
        // Fetch by time, not by contiguous count. Older pages cannot repair a
        // gap inside the loaded window and must not be requested indefinitely.
        let reserve = if self.show_ema || self.indicators.ema {
            crate::api::EMA_WARMUP_BAR_COUNT as i64
        } else {
            12
        };
        let first = self.bars[0].time.as_millisecond();
        self.history.is_none()
            && start < (first + reserve * self.interval_ms) as f64 - self.interval_ms as f64 / 2.
    }

    pub fn apply_settings(&mut self, settings: Settings) {
        if settings.auto_scale != self.settings.auto_scale {
            self.set_auto_scale(settings.auto_scale);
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
        let scale = self.price_scale_for_time(domain);
        let price = self
            .view
            .price
            .filter(|&(low, _)| scale != PriceScale::Log || low > 0.)
            .unwrap_or_else(|| self.visible_prices(domain, scale));
        Axes {
            time,
            price: PriceAxis {
                domain: price,
                range: (bottom, top),
                scale,
            },
            interval_ms,
        }
    }

    pub(super) fn visible_candle_prices(&self, (start, end): (f64, f64)) -> Option<(f64, f64)> {
        let mut low = f64::INFINITY;
        let mut high = f64::NEG_INFINITY;
        let half_bar = self.interval_ms.max(1) as f64 * 0.5;
        // A slot touching the viewport with zero overlap cannot affect the scale.
        let (start, end) = ((start - half_bar).next_up(), (end + half_bar).next_down());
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

    fn visible_prices(&self, (start, end): (f64, f64), scale: PriceScale) -> (f64, f64) {
        // Percent is affine, so the same raw extent fits candles in both modes.
        let fit_scale = if scale == PriceScale::Log {
            scale
        } else {
            PriceScale::Linear
        };
        let (low, high) = self.visible_candle_prices((start, end)).unwrap_or_else(|| {
            // Keep a usable price scale when panning through a gap.
            let center = (start + end) / 2.;
            self.bars
                .iter()
                .min_by_key(|b| b.time.as_millisecond().abs_diff(center as i64))
                .map_or((0., 20.), |bar| (bar.low, bar.high))
        });
        let (low, high) = if fit_scale == PriceScale::Log && low <= 0. {
            let high = if high > 0. { high } else { 20. };
            (self.instrument.price_step(0.).min(high / 2.), high)
        } else {
            (low, high)
        };
        let resolution = fit_scale.step_at(high, self.price_resolution((low, high)));
        let (low, high) = (fit_scale.coordinate(low), fit_scale.coordinate(high));
        let width = (high - low).max(20. * resolution) / 0.7;
        let mut range = (low - width * 0.1, high + width * 0.2);
        let mut fit = |lo: f64, hi: f64| {
            if fit_scale != PriceScale::Log || lo > 0. {
                range.0 = range.0.min(fit_scale.coordinate(lo) - width * 0.04);
            }
            if fit_scale != PriceScale::Log || hi > 0. {
                range.1 = range.1.max(fit_scale.coordinate(hi) + width * 0.04);
            }
        };
        if self.indicators.has_overlays() {
            for (bar, reading) in self.bars.iter().zip(self.indicator_series()) {
                if !(start..=end).contains(&(bar.time.as_millisecond() as f64)) {
                    continue;
                }
                for value in [reading.ema, reading.vwap].into_iter().flatten() {
                    fit(value, value);
                }
                if let Some(mean) = reading.sma {
                    let [lower, upper] = reading.bands.unwrap_or([mean; 2]);
                    fit(lower, upper);
                }
            }
        }
        let mut fit_mark = |mark| {
            if let Some((lo, hi)) = annotation_price_extent(mark, (start, end), fit_scale) {
                fit(lo, hi);
            }
        };
        if let Some(mark) = self.history {
            if !self.hide_adjusted {
                fit_mark(mark);
            }
            if let Some(original) = self.history_original.filter(|_| !self.hide_original) {
                fit_mark(original);
            }
        } else {
            for (index, &mark) in self.drawings.marks.iter().enumerate() {
                if !self.hide_adjusted || self.drawings.agent_source(index).is_none() {
                    fit_mark(mark);
                }
            }
            for mark in self.agent_marks.iter().filter(|mark| mark.selected) {
                fit_mark(mark.annotation);
            }
        }
        (fit_scale.price(range.0), fit_scale.price(range.1))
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
        // A review can reopen at the first candle's left edge, but not before it.
        let mut min = first - self.interval_ms as f64 / 2.;
        let mut max = last - inset;
        let marks = match &self.history {
            Some(m) => std::slice::from_ref(m),
            None => self.drawings.marks.as_slice(),
        };
        let edge_pad = (self.interval_ms.max(1) as f64 * 0.5).min(width * 0.25);
        for m in marks {
            min = min.min(m.start_ms() as f64 - edge_pad);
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

    pub(crate) fn visible_warmup_count(&self) -> usize {
        let (start, end) = self.axes().time.domain;
        let half = self.interval_ms as f64 / 2.;
        let index = self
            .bars
            .partition_point(|b| b.time.as_millisecond() as f64 + half <= start);
        let Some(bar) = self.bars.get(index).or(self.forming.as_ref()) else {
            return 0;
        };
        let open = bar.time.as_millisecond();
        if open as f64 - half >= end || open as f64 + half <= start {
            return 0;
        }
        self.bars[..index]
            .iter()
            .rev()
            .zip(1..)
            .take_while(|(b, n)| {
                self.is_closed(b) && b.time.as_millisecond() == open - n * self.interval_ms
            })
            .count()
    }

    pub(super) fn scale_time(&mut self, a: Axes, x: f32, factor: f64) {
        let (lo, hi) = a.time.domain;
        let left = self.bars[0].time.as_millisecond() as f64 - a.interval_ms / 2.;
        let right = if self.replaying {
            self.as_of_ms as f64
        } else {
            self.displayed_last_candle().time.as_millisecond() as f64 + a.interval_ms / 2.
        };
        let extent = right - left;
        let (start, end) = scaled(a.time, x, factor, (8. * a.interval_ms).min(hi - lo), extent);
        // A reciprocal zoom can land one floating-point step before an exact
        // millisecond, exposing a phantom sliver of the previous candle.
        let snap_ms = |ms: f64| {
            if (ms - ms.round()).abs() <= ms.abs() * f64::EPSILON {
                ms.round()
            } else {
                ms
            }
        };
        let (start, end) = (snap_ms(start), snap_ms(end));
        let width = end - start;
        if factor > 1. && width == extent {
            self.view.time = Some((left, right));
        } else if width == hi - lo {
            self.view.time = Some(a.time.domain);
        } else if width > hi - lo {
            // Future space is a valid part of a live viewport. Constraining it
            // before reaching the loaded span moves the anchor during paging.
            let start = if self.replaying {
                start.min(right - width)
            } else {
                start
            }
            .max(left);
            self.view.time = Some((start, start + width));
        } else if start >= left && start <= self.bars.last().unwrap().time.as_millisecond() as f64 {
            self.view.time = Some((start, end));
        } else {
            self.shift_time((start, end));
        }
    }

    pub(super) fn scale_price(&mut self, a: Axes, y: f32, factor: f64) {
        let (low, high) = a.price.domain;
        let scale = a.price.scale;
        let min = 12. * scale.step_at(high, self.price_resolution((low, high)));
        let last = self.displayed_last_candle().close.abs();
        let max = match scale {
            PriceScale::Log => scale.step_at(self.instrument.price_step(0.), 2. * last),
            _ => scale.step_at(high, 2. * last),
        }
        .max(min);
        let (low, high) = scaled(a.price.coordinates(), y, factor, min, max);
        self.view.price = Some((scale.price(low), scale.price(high)));
        self.settings.auto_scale = false;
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

pub(super) fn annotation_price_extent(
    mark: Annotation,
    (start, end): (f64, f64),
    scale: PriceScale,
) -> Option<(f64, f64)> {
    let left = mark.start_ms() as f64;
    let right = mark.end_ms() as f64;
    if let Annotation::Horizontal { price, .. } = mark {
        return Some((price.as_f64(), price.as_f64()));
    }
    // Fibonacci's horizontal levels extend from the left anchor to the plot edge.
    if left > end || (right < start && !matches!(mark, Annotation::Fibonacci(_))) {
        return None;
    }
    match mark {
        Annotation::Trend {
            start_price,
            end_price,
            ..
        } if right > left => {
            // Fit the same projected segment that the plot clips to this window.
            let at = |ms: f64| {
                let fraction = (ms.clamp(left, right) - left) / (right - left);
                scale.interpolate(start_price.as_f64(), end_price.as_f64(), fraction)
            };
            let (a, b) = (at(start), at(end));
            Some((a.min(b), a.max(b)))
        }
        Annotation::Channel(channel) => {
            let [lower, upper] = channel.rails();
            let (low, _) = annotation_price_extent(lower, (start, end), scale)?;
            let (_, high) = annotation_price_extent(upper, (start, end), scale)?;
            Some((low, high))
        }
        _ => {
            let (lo, hi) = mark.price_range();
            Some((lo.as_f64(), hi.as_f64()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Candle, Chart, HOUR, TimeRange, Timestamp};
    use gpui::{Bounds, point, px, size};

    fn build_hourly_chart_for_tests() -> Chart {
        let mut chart = Chart::example();
        chart.bars.drain(..20);
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(1542.), px(780.)));
        let first = chart.bars[0].time.as_millisecond();
        chart.restore_review_viewport(first + 148 * HOUR - HOUR / 2, first + 373 * HOUR - HOUR / 4);
        chart
    }

    #[test]
    fn log_auto_scale_fits_only_the_projected_segment_inside_the_time_window() {
        use super::{Annotation, PriceScaleMode};
        use crate::annotation::{ParallelChannel, Price};

        let start = 100 * HOUR;
        let center = start + 50 * HOUR;
        let candle = Candle::new(
            Timestamp::from_millisecond(center).unwrap(),
            (250., 255., 245., 250.),
            1.,
        );
        let mut chart = Chart::new(vec![candle], center + HOUR);
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        chart.set_price_scale_mode(PriceScaleMode::Log);
        chart.view.time = Some(((start + 46 * HOUR) as f64, (start + 54 * HOUR) as f64));
        let trend = Annotation::Trend {
            start_ms: start,
            end_ms: start + 100 * HOUR,
            start_price: Price::from_dollars(100),
            end_price: Price::from_dollars(400),
        };
        let left = 100. * 4_f64.powf(0.46);
        let right = 100. * 4_f64.powf(0.54);
        assert!(chart.axes().price.domain.0 > right);
        chart.drawings.add(trend);
        let (low, high) = chart.axes().price.domain;
        assert!(100. < low && low < left);
        assert!(255. < high && high < 400.);

        let width = Price::from_dollars(200).difference_units(Price::from_dollars(100));
        let channel = ParallelChannel::from_trend(trend, width, chart.instrument).unwrap();
        chart.drawings.marks[0] = Annotation::Channel(channel);
        let (low, high) = chart.axes().price.domain;
        let upper_right = 200. * 2.5_f64.powf(0.54);
        assert!(100. < low && low < left);
        assert!(upper_right < high && high < 400.);
    }

    #[test]
    fn off_center_zoom_preserves_time_until_the_loaded_boundary() {
        let mut chart = build_hourly_chart_for_tests();
        let first = chart.bars[0].time.as_millisecond();
        let original = chart.axes();
        assert_eq!(chart.visible_bars(original.time.domain).len(), 225);
        for x in [737., 291., 1127.] {
            let anchor = original.time.value(x);
            for factor in [1.05, 1.05, 1. / 1.05, 1. / 1.05] {
                chart.zoom((x, 200.), factor);
                assert!((chart.axes().time.value(x) - anchor).abs() < 1.);
            }
            assert!((chart.axes().time.domain.0 - original.time.domain.0).abs() < 1.);
            assert_eq!(chart.visible_warmup_count(), 148);
        }
        chart.zoom((1127., 200.), 10.);
        let limit = chart.visible_range_ms();
        assert_eq!(limit, (first - HOUR / 2, chart.as_of_ms - HOUR / 2));
        assert_eq!(chart.visible_bars(chart.axes().time.domain).len(), 400);
        assert_eq!(chart.visible_warmup_count(), 0);
        chart.zoom((291., 200.), 1.1);
        assert_eq!(chart.visible_range_ms(), limit);
        let anchor = chart.axes().time.value(291.);
        chart.zoom((291., 200.), 0.9);
        assert!((chart.axes().time.value(291.) - anchor).abs() < 1.);
        assert!(chart.visible_range_ms().0 > limit.0);
        chart.zoom((291., 200.), 0.001);
        let (start, end) = chart.visible_range_ms();
        let domain = chart.axes().time.domain;
        assert_eq!(domain.1 - domain.0, (8 * HOUR) as f64);
        assert_eq!(
            (start, end),
            (domain.0.floor() as i64, domain.1.ceil() as i64)
        );
        chart.zoom((291., 200.), 1.1);
        assert!(chart.visible_range_ms().0 < start);
    }

    #[test]
    fn scrolling_across_a_history_page_keeps_the_hour_under_the_pointer() {
        let mut chart = build_hourly_chart_for_tests();
        chart.view.time = None;
        let pos = (737., 270.);
        let original = chart.axes().time;
        let delta = 0.94_f64.powf(-49. / 60.);
        for step in 0..16 {
            chart.zoom(pos, if step < 8 { delta } else { delta.recip() });
            if chart.should_load_older_market() && chart.bars.len() == 400 {
                let first = chart.bars[0];
                let page = (1..=100)
                    .rev()
                    .map(|n| {
                        let mut bar = first;
                        bar.time =
                            Timestamp::from_millisecond(first.time.as_millisecond() - n * HOUR)
                                .unwrap();
                        bar
                    })
                    .collect();
                chart.merge_closed_candles(page, None);
            }
            assert!((chart.axes().time.value(pos.0) - original.value(pos.0)).abs() < 1.);
        }
        assert_eq!(chart.bars.len(), 500);
        assert!((chart.axes().time.domain.0 - original.domain.0).abs() < 1.);
    }

    #[test]
    fn zoom_buttons_restore_the_default_axis_and_preserve_loaded_gaps() {
        let mut chart = build_hourly_chart_for_tests();
        chart.view.time = None;
        let initial = chart.visible_range_ms();
        chart.zoom_time(1.25);
        let wider = chart.visible_range_ms();
        assert!(wider.1 - wider.0 > 240 * HOUR);
        chart.zoom_time(0.8);
        assert_eq!(chart.visible_range_ms(), initial);
        chart.zoom_time(1.25);
        chart.zoom_time(1.25);
        assert!(chart.visible_range_ms().0 < wider.0);
        assert!(chart.should_load_older_market());
        let first = chart.bars[0].time.as_millisecond();
        chart.restore_review_viewport(first + 160 * HOUR - HOUR / 2, initial.1);
        chart.bars.remove(130);
        assert_eq!(chart.visible_warmup_count(), 29);
        assert!(!chart.should_load_older_market());
    }

    #[test]
    fn pan_reaches_the_reopen_boundary_and_new_history_extends_zoom() {
        let mut chart = build_hourly_chart_for_tests();
        let first = chart.bars[0].time.as_millisecond();
        let mark = super::Annotation::Horizontal {
            start_ms: first + HOUR,
            price: crate::annotation::Price::from_dollars(94_000),
        };
        chart.drawings.marks.push(mark);
        chart.pan_time(-10.);
        let saved = chart.visible_range_ms();
        assert_eq!(saved.0, first - HOUR / 2);
        assert!(chart.should_load_older_market());
        let mut reopened = build_hourly_chart_for_tests();
        reopened.locate_snapshot(mark, Some(saved));
        assert_eq!(reopened.visible_range_ms(), saved);
        chart.pan_time(10.);
        assert!(!chart.visible_bars(chart.axes().time.domain).is_empty());
        assert!(chart.visible_range_ms().1 > chart.as_of_ms);
        chart.pan_time(-10.);
        chart.zoom_time(10.);
        assert_eq!(chart.visible_bars(chart.axes().time.domain).len(), 400);
        let mut older = chart.bars[0];
        older.time = Timestamp::from_millisecond(first - HOUR).unwrap();
        assert!(chart.merge_closed_candles(vec![older], None));
        chart.zoom_time(1.1);
        assert_eq!(chart.visible_bars(chart.axes().time.domain).len(), 401);
        assert_eq!(chart.visible_range_ms().0, first - HOUR - HOUR / 2);
    }

    #[test]
    fn zoom_respects_gaps_forming_prices_and_replay_cutoff() {
        let mut chart = build_hourly_chart_for_tests();
        let first = chart.bars[0].time.as_millisecond();
        assert_eq!(chart.visible_warmup_count(), 148);
        chart.bars.remove(20);
        assert_eq!(chart.visible_warmup_count(), 127);
        let cutoff = chart.as_of_ms;
        let forming = Candle::new(
            Timestamp::from_millisecond(cutoff).unwrap(),
            (1., 200000., 1., 2.),
            1.,
        );
        assert!(chart.update_forming_candle(Some(forming), false));
        chart.zoom((1400., 200.), 5.);
        let (start, end) = chart.visible_range_ms();
        assert_eq!(start, first - HOUR / 2);
        assert_eq!(chart.visible_warmup_count(), 0);
        assert_eq!(end, cutoff + HOUR / 2);
        assert!(chart.axes().price.domain.1 > forming.high);
        chart.restore_review_viewport(first, cutoff - HOUR / 2);
        assert!(chart.axes().price.domain.1 < forming.high);
        chart.restore_review_viewport(first, cutoff - HOUR / 2 + 1);
        assert!(chart.axes().price.domain.1 > forming.high);
        chart.zoom_time(0.8);
        chart.pan_time(-0.1);
        assert!(chart.axes().price.domain.1 < forming.high);
        assert!(chart.update_forming_candle(None, false));
        chart.zoom_time(0.7);
        chart.replaying = true;
        chart.zoom_time(5.);
        chart.pan_time(10.);
        assert_eq!(chart.visible_range_ms().1, cutoff);
        chart.zoom_time(0.8);
        assert!(chart.visible_range_ms().1 < cutoff);
    }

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
