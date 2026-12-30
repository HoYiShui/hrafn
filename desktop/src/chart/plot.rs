use super::{viewport::PRICE_GUTTER, *};
use crate::annotation::{DrawingStyle, Price, StrokePattern};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use crate::palette::{ChartPalette, Palette};
use ely_charts::{Rect, nice_step, place};
use ely_core::typography::tabular;
#[path = "agent_layer.rs"]
mod agent_layer;
#[path = "studies.rs"]
mod studies;
use studies::Studies;
#[path = "indicator_plot.rs"]
mod indicator_plot;
use indicator_plot::IndicatorPlot;

const LABEL_HEIGHT: f32 = 20.;
const PRICE_INSET: f32 = 8.;

fn rect(x: f32, y: f32, w: f32, h: f32) -> Div {
    div()
        .absolute()
        .left(px(x))
        .top(px(y))
        .w(px(w.max(0.)))
        .h(px(h.max(0.)))
}
fn label(p: &Palette, x: f32, y: f32, text: String) -> Div {
    tabular(
        div()
            .absolute()
            .left(px(x))
            .top(px(y - LABEL_HEIGHT / 2.))
            .text_size(px(12.))
            .line_height(px(LABEL_HEIGHT))
            .text_color(rgb(p.muted))
            .whitespace_nowrap(),
    )
    .child(text)
}

fn price_label(p: &Palette, x: f32, y: f32, text: String) -> Div {
    label(p, x + 4., y, text)
        .w(px(PRICE_GUTTER - 8.))
        .pr(px(PRICE_INSET - 4.))
        .text_right()
}

fn clock(ms: i64, format: &str) -> String {
    Timestamp::from_millisecond(ms)
        .map(|t| t.strftime(format).to_string())
        .unwrap_or_default()
}

fn direction_ink(p: &Palette, rose: bool) -> u32 {
    if rose { p.positive } else { p.negative }
}

fn candle_ink(rose: bool) -> u32 {
    if rose {
        ChartPalette::UP
    } else {
        ChartPalette::DOWN
    }
}

fn price(instrument: Instrument, value: f64) -> String {
    group_price(&instrument.format_price(value))
}

fn group_price(value: &str) -> String {
    let (sign, digits) = value.split_at(usize::from(value.starts_with(['-', '+'])));
    let integer_len = digits.find('.').unwrap_or(digits.len());
    let mut text = String::from(sign);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && i < integer_len && (integer_len - i).is_multiple_of(3) {
            text.push(',');
        }
        text.push(c);
    }
    text
}

fn cursor_tag(p: &Palette, label: Div) -> Div {
    label
        .rounded(px(4.))
        .bg(rgb(p.chart.tag))
        .text_color(rgb(p.chart.tag_text))
        .font_weight(FontWeight::MEDIUM)
}

fn candle_widths(spacing: f32, scale: f32, mono: bool) -> (f32, f32) {
    let slot = (spacing * scale).floor().max(1.);
    let wick = if mono {
        1.
    } else {
        scale.floor().max(1.).min(slot)
    };
    let gutter = (slot * if spacing < 5. { 0.14 } else { 0.21 })
        .round()
        .max(1.);
    let mut body = (slot - gutter).max(wick);
    // Keep the centre of the body and the wick on the same physical pixel.
    if (body - wick) % 2. != 0. {
        body -= 1.;
    }
    (body / scale, wick / scale)
}

fn time_ticks(time: Linear, interval: i64) -> Vec<(f32, String, bool)> {
    let min_step = (time.domain.1 - time.domain.0) * 72. / f64::from(time.range.1);
    if interval >= 24 * HOUR && time.domain.1 - time.domain.0 >= (60 * 24 * HOUR) as f64 {
        let step = [1, 2, 3, 6, 12, 24, 60]
            .into_iter()
            .find(|&months| (months * 28 * 24 * HOUR) as f64 >= min_step)
            .unwrap_or(60);
        if let Some(mut month) = Timestamp::from_millisecond(time.domain.0 as i64)
            .ok()
            .and_then(|start| {
                start
                    .to_zoned(jiff::tz::TimeZone::UTC)
                    .first_of_month()
                    .ok()
            })
            .and_then(|start| start.start_of_day().ok())
        {
            let mut ticks = Vec::new();
            while month.timestamp().as_millisecond() as f64 <= time.domain.1 {
                let x = time.at(month.timestamp().as_millisecond() as f64);
                let index = i64::from(month.year()) * 12 + i64::from(month.month()) - 1;
                if (24. ..=time.range.1 - 24.).contains(&x) && index.rem_euclid(step) == 0 {
                    let year = month.month() == 1;
                    let text = month.strftime(if step >= 12 || year { "%Y" } else { "%b" });
                    ticks.push((x, text.to_string(), year));
                }
                let Ok(next) = month.checked_add(jiff::Span::new().months(1)) else {
                    break;
                };
                month = next;
            }
            return ticks;
        }
    }
    let step = [
        1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 72, 96, 144, 192, 288, 480, 672, 960, 1344, 2016,
        2688, 4032, 5376, 8064, 12096, 16128, 24192, 32256, 48384, 64512, 96768, 129024, 193536,
    ]
    .into_iter()
    .map(|n: i64| n * (HOUR / 4))
    .find(|&n| n as f64 >= min_step && n % interval == 0)
    .unwrap_or_else(|| ((min_step / interval as f64).ceil() as i64).max(1) * interval);
    let first = (time.domain.0 as i64).div_euclid(step) * step;
    (first..=time.domain.1 as i64)
        .step_by(step as usize)
        .filter_map(|ms| {
            let x = time.at(ms as f64);
            let day = ms.rem_euclid(24 * HOUR) == 0;
            let text = clock(ms, if day { "%m/%d" } else { "%H:%M" });
            (x >= 24. && x <= time.range.1 - 24.).then_some((x, text, day))
        })
        .collect()
}

#[derive(Clone, Copy)]
struct Reading {
    x: f32,
    ms: i64,
    price: Option<(f32, f64)>,
    bar: Option<Candle>,
}

fn instrument_header(p: &Palette, instrument: Instrument, interval: i64, right: f32) -> Div {
    let name = match instrument {
        Instrument::Btc => "Bitcoin",
        Instrument::Eth => "Ethereum",
        Instrument::Sol => "Solana",
    };
    let interval = crate::api::Interval::from_ms(interval).map_or("", |iv| iv.chart_label());
    let title = if right < 300. {
        instrument.label()
    } else {
        name
    };
    label(p, 8., 13., format!("{title} · {interval}"))
        .text_color(rgb(p.text))
        .text_size(px(15.))
        .font_weight(FontWeight::MEDIUM)
}

fn quote(
    p: &Palette,
    b: Candle,
    previous: Option<Candle>,
    right: f32,
    instrument: Instrument,
) -> Div {
    let compact = right < 420.;
    let narrow = right < 355.;
    let ink = direction_ink(p, b.rose());
    let mut info = tabular(
        rect(8., 23., right - 12., 18.)
            .flex()
            .items_center()
            .overflow_hidden()
            .gap(px(if narrow { 4. } else { 7. }))
            .text_size(px(if narrow { 11. } else { 13. }))
            .line_height(px(18.))
            .whitespace_nowrap()
            .text_color(rgb(p.text)),
    );
    for (name, value) in [("O", b.open), ("H", b.high), ("L", b.low), ("C", b.close)] {
        info = info.child(
            div()
                .flex()
                .flex_none()
                .items_baseline()
                .gap(px(2.))
                .child(name)
                .child(div().text_color(rgb(ink)).child(price(instrument, value))),
        );
    }
    if let Some(previous) = previous.filter(|previous| previous.close > 0.) {
        let change = b.close - previous.close;
        let percent = change / previous.close * 100.;
        let sign = if change < 0. { '−' } else { '+' };
        let delta = if compact {
            format!("{percent:+.2}%")
        } else {
            format!("{sign}{} ({percent:+.2}%)", price(instrument, change.abs()))
        };
        info = info.child(
            div()
                .flex_none()
                .text_color(rgb(direction_ink(p, change >= 0.)))
                .child(delta),
        );
    }
    info
}

impl Chart {
    pub(crate) fn agent_reason_bounds(&self, mark: Annotation) -> Option<Bounds<Pixels>> {
        let axes = self.axes();
        let right = axes.time.range.1;
        let (bottom, top) = axes.price.range;
        let width = (right - 16.).min(240.);
        let height = (bottom - top - 42.).clamp(0., 214.);
        if width < 100. || height < 72. {
            return None;
        }
        let (start, end) = axes.time.domain;
        let mut candles = Vec::new();
        for at in [
            mark.start_ms(),
            mark.start_ms().midpoint(mark.end_ms()),
            mark.end_ms(),
        ] {
            let at = (at as f64).clamp(start, end) as i64;
            let index = self.bars.partition_point(|b| b.time.as_millisecond() < at);
            if let Some(bar) = [index.checked_sub(1), Some(index)]
                .into_iter()
                .flatten()
                .filter_map(|i| self.bars.get(i))
                .chain(self.forming.iter())
                .min_by_key(|bar| bar.time.as_millisecond().abs_diff(at))
            {
                let x = axes.time.at(bar.time.as_millisecond() as f64);
                let radius = (axes.spacing() / 2.).max(6.) + 6.;
                candles.push((
                    x - radius,
                    x + radius,
                    axes.price.at(bar.high) - 8.,
                    axes.price.at(bar.low) + 8.,
                ));
            }
        }
        let score = |(x, y): (f32, f32)| {
            candles
                .iter()
                .map(|&(left, right, top, bottom)| {
                    ((x + width).min(right) - x.max(left)).max(0.)
                        * ((y + height).min(bottom) - y.max(top)).max(0.)
                })
                .sum::<f32>()
        };
        let high = top + 36.;
        let low = bottom - height - 6.;
        let left = 8.;
        let far = right - width - 8.;
        let (x, y) = [(far, high), (left, high), (far, low), (left, low)]
            .into_iter()
            .min_by(|a, b| score(*a).total_cmp(&score(*b)))?;
        Some(Bounds::new(
            self.bounds.origin + point(px(x), px(y)),
            size(px(width), px(height)),
        ))
    }

    fn price_ticks(&self, a: Axes) -> impl Iterator<Item = f64> + use<> {
        let (low, high) = a.price.domain;
        let count = ((a.price.range.0 - a.price.range.1) / 44.).max(2.) as usize;
        let span = high - low;
        // Roundoff in the price endpoints can push an exact span over a step threshold.
        let roundoff = low.abs().max(high.abs()) * f64::EPSILON;
        let span = if span > roundoff {
            span - roundoff
        } else {
            span
        };
        let step = nice_step(span, count).max(self.price_resolution((low, high)));
        let start = (low / step).ceil();
        (0..=count)
            .map(move |i| (start + i as f64) * step)
            .take_while(move |&p| p <= high)
    }

    window_replay_fixture!(
        inspect,
        #[cfg(feature = "replay-gpu")]
        pub(crate) fn candle_points_for_tests(&self) -> Vec<(i64, f32, f32)> {
            let axes = self.axes();
            let y = (axes.price.range.0 + axes.price.range.1) / 2.;
            self.bars
                .iter()
                .rev()
                .take(100)
                .filter_map(|bar| {
                    let time = bar.time.as_millisecond();
                    let x = axes.time.at(time as f64);
                    (x > 0. && x < axes.time.range.1).then(|| {
                        (
                            time,
                            x + f32::from(self.bounds.left()),
                            y + f32::from(self.bounds.top()),
                        )
                    })
                })
                .collect()
        }
    );

    pub(super) fn pointer_time(&self) -> Option<i64> {
        self.local_reading(self.axes(), self.hover?)
            .map(|reading| reading.ms)
    }

    pub(crate) fn get_locate_time_at(&self, position: Point<Pixels>) -> Option<i64> {
        if self.tool.is_some() {
            return None;
        }
        self.local_reading(self.axes(), self.local(position))
            .map(|reading| reading.ms)
    }

    fn linked_time(&self) -> Option<i64> {
        self.located_close_ms.or(self.located_time_ms).or_else(|| {
            if self.hover.is_some() {
                return None;
            }
            self.linked_cursor.map(|(_, ms)| ms)
        })
    }

    fn linked_slot(&self, time: i64) -> i64 {
        time.div_euclid(self.interval_ms) * self.interval_ms
    }

    fn get_linked_candle(&self, time: i64) -> Option<Candle> {
        if self.located_close_ms == Some(time) {
            let open = time - self.interval_ms;
            return self
                .visible_bars((open as f64, open as f64))
                .first()
                .copied();
        }
        let open = self.linked_slot(time);
        if self.replaying && open + self.interval_ms > self.as_of_ms {
            return None;
        }
        self.visible_bars((open as f64, open as f64))
            .first()
            .or_else(|| {
                self.forming
                    .as_ref()
                    .filter(|bar| bar.time.as_millisecond() == open)
            })
            .copied()
    }

    pub(crate) fn linked_time_notice(&self) -> Option<&'static str> {
        let time = self.linked_time()?;
        if self.replaying && self.linked_slot(time) + self.interval_ms > self.as_of_ms {
            Some("截止时该周期未收盘")
        } else if time < self.visible_range_ms().0 || time > self.visible_range_ms().1 {
            Some("对应时刻在视口外")
        } else if self.get_linked_candle(time).is_none() {
            Some("对应时段无 K 线")
        } else {
            None
        }
    }

    fn reading(&self, a: Axes) -> Option<Reading> {
        let Some(ms) = self.linked_time() else {
            return self.local_reading(a, self.hover?);
        };
        let x = a.time.at(ms as f64);
        if !(0. ..=a.time.range.1).contains(&x) {
            return None;
        }
        let bar = self.get_linked_candle(ms);
        Some(Reading {
            x,
            ms,
            price: bar.map(|bar| (a.price.at(bar.close), bar.close)),
            bar,
        })
    }

    window_replay_fixture!(
        inspect,
        #[cfg(feature = "replay-gpu")]
        pub(crate) fn cursor_reading_for_tests(&self) -> serde_json::Value {
            self.reading(self.axes())
                .map_or(serde_json::Value::Null, |reading| {
                    serde_json::json!({
                        "time_ms": reading.ms,
                        "candle_ms": reading.bar.map(|bar| bar.time.as_millisecond()),
                        "price": reading.price.map(|(_, value)| value),
                        "ohlc": reading.bar.map(|bar| [bar.open, bar.high, bar.low, bar.close]),
                    })
                })
        }
    );

    fn local_reading(&self, a: Axes, (x, y): (f32, f32)) -> Option<Reading> {
        let in_pane = y > a.price.range.0 && y < self.time_axis_y();
        if !a.contains((x, y)) && !(in_pane && (0. ..=a.time.range.1).contains(&x)) {
            return None;
        }
        if self.drag.is_some() || self.controls.has_properties() {
            return None;
        }
        let time = a.time.value(x);
        let ms = (time / self.interval_ms as f64).round() as i64 * self.interval_ms;
        let center = a.time.at(ms as f64);
        let at_slot = (self.tool.is_none() || in_pane) && (0. ..=a.time.range.1).contains(&center);
        let mut reading = Reading {
            x: if at_slot { center } else { x },
            ms: if at_slot { ms } else { time.round() as i64 },
            price: (!in_pane).then(|| (y, a.price.value(y))),
            bar: None,
        };
        if at_slot
            && let Some(b) = self
                .forming
                .as_ref()
                .filter(|b| b.time.as_millisecond() == ms)
                .or_else(|| self.visible_bars((ms as f64, ms as f64)).first())
        {
            reading.x = center;
            reading.ms = ms;
            reading.bar = Some(*b);
            let close_y = a.price.at(b.close);
            if in_pane || (self.settings.magnet && a.contains((center, close_y))) {
                reading.price = Some((close_y, b.close));
            }
        }
        Some(reading)
    }

    fn candles(
        &self,
        p: &'static Palette,
        a: Axes,
        reading: Option<Reading>,
        last_y: Option<f32>,
        volume_axis: Option<Linear>,
    ) -> impl IntoElement + use<> {
        let right = a.time.range.1;
        let (bottom, top) = a.price.range;
        let up = self.displayed_last_candle().rose();
        let forming = self.forming.map(|b| b.time);
        let padding = self.interval_ms as f64 * 0.5;
        let bars: Vec<_> = self
            .visible_bars((a.time.domain.0 - padding, a.time.domain.1 + padding))
            .iter()
            .chain(self.forming.iter())
            .filter_map(|b| {
                let x = a.time.at(b.time.as_millisecond() as f64);
                (x >= -a.spacing() * 0.5 && x <= right + a.spacing() * 0.5).then_some((x, *b))
            })
            .collect();
        let hollow = self.settings.hollow_up;
        let mono = self.settings.monochrome;
        let sample_window = self.sample_window;
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let scale = window.scale_factor();
                let snap = |v: f32| (v * scale).round() / scale;
                let (body, wick) = candle_widths(a.spacing(), scale, mono);
                let mut paint = |x, y, w, h, color| {
                    window.paint_quad(fill(place(bounds.origin, Rect { x, y, w, h }), color));
                };
                if let Some((start, end)) = sample_window {
                    let edge = |ms: i64| (a.time.at(ms as f64) - a.spacing() / 2.).clamp(0., right);
                    let (left, end) = (edge(start), edge(end));
                    if left < end {
                        paint(
                            left,
                            top,
                            end - left,
                            bottom - top,
                            rgba(p.accent << 8 | 24),
                        );
                        paint(end - 1., top, 1., bottom - top, rgba(p.accent << 8 | 160));
                    }
                }
                for (x, b) in &bars {
                    let x = snap(*x);
                    let y = snap(a.price.at(b.open.max(b.close)));
                    let height = (snap(a.price.at(b.open.min(b.close))) - y).max(1. / scale);
                    let high = snap(a.price.at(b.high));
                    let low = snap(a.price.at(b.low));
                    let ink = if forming == Some(b.time) {
                        p.chart.forming
                    } else if mono {
                        p.chart.mono_outline
                    } else {
                        candle_ink(b.rose())
                    };
                    let left = snap(x - body / 2.);
                    if let Some(axis) = volume_axis {
                        let h = snap(bottom - axis.at(b.volume));
                        paint(
                            left,
                            bottom - h,
                            body,
                            h,
                            rgba(ink << 8 | if b.rose() { 38 } else { 68 }),
                        );
                    }
                    paint(
                        snap(x - wick / 2.),
                        high,
                        wick,
                        (low - high).max(1. / scale),
                        rgba(ink << 8 | 255),
                    );
                    paint(left, y, body, height, rgba(ink << 8 | 255));
                    if body > wick * 2. && height > wick * 2. && (mono || (hollow && b.rose())) {
                        let fill = if hollow && b.rose() {
                            p.chart.background
                        } else if b.rose() {
                            p.chart.mono_up
                        } else {
                            p.chart.mono_down
                        };
                        paint(
                            left + wick,
                            y + wick,
                            body - 2. * wick,
                            height - 2. * wick,
                            rgba(fill << 8 | 255),
                        );
                    }
                }
                let mut dash = |vertical: bool, at: f32, step: f32, ink| {
                    let (mut p, end) = if vertical { (top, bottom) } else { (0., right) };
                    while p < end {
                        let length = (step * 0.5).min(end - p);
                        if vertical {
                            paint(snap(at), p, 1. / scale, length, ink);
                        } else {
                            paint(p, snap(at), length, 1. / scale, ink);
                        }
                        p += step;
                    }
                };
                if let Some(last_y) = last_y {
                    let thin = if mono {
                        p.chart.mono_outline
                    } else {
                        candle_ink(up)
                    };
                    dash(false, last_y, 4., rgba(thin << 8 | 180));
                }
                if let Some(r) = reading {
                    let ink = rgba(p.muted << 8 | 0xaa);
                    dash(true, r.x, 8., ink);
                    if let Some((y, _)) = r.price.filter(|(y, _)| a.contains((r.x, *y))) {
                        dash(false, y, 8., ink);
                    }
                }
            },
        )
        .absolute()
        .size_full()
    }

    pub(super) fn plot(&self, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let a = self.axes();
        let (left, right) = a.time.range;
        let (bottom, top) = a.price.range;
        let mut root = div()
            .size_full()
            .relative()
            .overflow_hidden()
            .bg(rgb(p.chart.background));
        if right < 128. || bottom < top + 32. {
            return root;
        }
        let reading = self.reading(a);
        let last = self.displayed_last_candle();
        let last_closed = self.bars.last().unwrap();
        let last_y = a.price.at(last.close);
        let show_last = self.settings.last_price
            && (top..=bottom).contains(&last_y)
            && (self.located_close_ms.is_none() || reading.is_none());
        let bounded_y = |y: f32| y.clamp(top + 10., bottom - 10.);
        let cursor_price = reading.and_then(|r| r.price.filter(|(y, _)| a.contains((r.x, *y))));
        let cursor_y = cursor_price.map(|(y, _)| bounded_y(y));
        let last_tag_y = cursor_y
            .filter(|y| (*y - bounded_y(last_y)).abs() < 22.)
            .map_or_else(
                || bounded_y(last_y),
                |y| {
                    let candidates = [y - 22., y + 22.];
                    candidates
                        .into_iter()
                        .filter(|p| (top + 10. ..=bottom - 10.).contains(p))
                        .min_by(|a, b| (*a - last_y).abs().total_cmp(&(*b - last_y).abs()))
                        .unwrap_or(y)
                },
            );
        // A snapped crosshair can have the same displayed price as the last trade.
        // Keep the live line in place, but don't draw a second, displaced copy of its label.
        let cursor_text = cursor_price.map(|(_, value)| price(self.instrument, value));
        let last_text = price(self.instrument, last.close);
        let show_tag =
            show_last && cursor_y != Some(last_tag_y) && cursor_text.as_ref() != Some(&last_text);
        let studies = Studies::new(self);
        let ema_tags =
            if (left..=right).contains(&a.time.at(last_closed.time.as_millisecond() as f64)) {
                let mut reserved = Vec::new();
                if let Some((y, text)) = cursor_y.zip(cursor_text.as_ref()) {
                    reserved.push((y, text.clone()));
                }
                if show_tag {
                    reserved.push((last_tag_y, last_text.clone()));
                }
                studies.price_tags(a, self.instrument, reserved)
            } else {
                Vec::new()
            };
        let time_label_x = |x: f32| x.clamp(64., right - 64.);
        let mut layer = rect(0., top, right, bottom - top).overflow_hidden();
        // Keep the price and time axes out of the clipping region used by candles and drawings.
        let mut content = rect(0., -top, right, bottom);
        for value in self.price_ticks(a) {
            let y = a.price.at(value);
            if !(top..=bottom).contains(&y) {
                continue;
            }
            if self.settings.grid {
                content = content.child(rect(left, y, right - left, 1.).bg(rgb(p.chart.grid)));
            }
            if y >= top + 10.
                && y <= bottom - 10.
                && cursor_y.is_none_or(|c| (c - y).abs() >= 22.)
                && (!show_tag || (last_tag_y - y).abs() >= 22.)
                && ema_tags.iter().all(|(tag, _, _)| (tag - y).abs() >= 20.)
            {
                root = root.child(
                    price_label(p, right, y, price(self.instrument, value)).text_color(rgb(p.text)),
                );
            }
        }
        for (x, text, day) in time_ticks(a.time, self.interval_ms) {
            if self.settings.grid {
                content = content.child(rect(x, top, 1., bottom - top).bg(rgb(p.chart.grid)));
            }
            if reading.is_none_or(|r| (time_label_x(r.x) - x).abs() >= 92.) {
                let mut tick = label(p, x - 28., self.time_axis_y() + 16., text)
                    .w(px(56.))
                    .text_center();
                if day {
                    tick = tick
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(p.text));
                }
                root = root.child(tick);
            }
        }
        root = root
            .child(rect(right, 0., 1., self.time_axis_y()).bg(rgb(p.chart.axis)))
            .child(rect(left, self.time_axis_y(), right + PRICE_GUTTER, 1.).bg(rgb(p.chart.axis)))
            .child(instrument_header(
                p,
                self.instrument,
                self.interval_ms,
                right,
            ));
        let bar = if reading.is_some() || self.linked_time().is_some() {
            reading.and_then(|r| r.bar)
        } else {
            Some(last)
        };
        let mut volume_axis = None;
        if self.indicators.active() || self.show_volume {
            let studies = IndicatorPlot::new(self, a, bar);
            volume_axis = studies.volume_axis(self, a);
            if let Some(axis) = volume_axis {
                content = studies.volume_average(p, axis, content);
            }
            if self.indicators.has_overlays() {
                content = studies.overlays(p, self, a, content);
            }
            root = studies.legends(p, self, right + PRICE_GUTTER, bar, root);
            root = studies.panes(p, self, a, root, reading.map(|r| r.x));
        }
        if let Some(b) = bar {
            if self.settings.ohlc {
                let previous_ms = (b.time.as_millisecond() - self.interval_ms) as f64;
                let previous = self
                    .visible_bars((previous_ms, previous_ms))
                    .first()
                    .copied();
                root = root.child(quote(p, b, previous, right, self.instrument));
            }
            if self.show_ema {
                let i = self
                    .bars
                    .partition_point(|c| c.time < b.time)
                    .min(self.bars.len() - 1);
                root = root.child(studies.legend(
                    p,
                    self.instrument,
                    i,
                    if self.settings.ohlc { 42. } else { 24. },
                    right + PRICE_GUTTER,
                ));
            }
        }
        if self.show_ema {
            content = content.child(studies.lines(p, self, a));
            for (y, text, tone) in ema_tags {
                root =
                    root.child(price_label(p, right, y, text).text_color(rgb(p.chart.ema[tone])));
            }
        }
        content =
            content.child(self.candles(p, a, reading, show_last.then_some(last_y), volume_axis));
        if show_tag {
            root = root.child(
                price_label(p, right, last_tag_y, last_text)
                    .rounded(px(2.))
                    .bg(rgb(if self.settings.monochrome {
                        p.chart.tag
                    } else {
                        direction_ink(p, last.rose())
                    }))
                    .text_color(rgb(p.chart.tag_text))
                    .font_weight(FontWeight::SEMIBOLD),
            );
        }
        if let Some(r) = reading {
            if let Some((y, text)) = cursor_y.zip(cursor_text) {
                root = root.child(cursor_tag(p, price_label(p, right, y, text)));
            }
            root = root.child(cursor_tag(
                p,
                label(
                    p,
                    time_label_x(r.x) - 56.,
                    self.time_axis_y() + 16.,
                    clock(
                        r.ms,
                        if self.interval_ms >= 24 * HOUR {
                            "%a %d %b '%y"
                        } else {
                            "%m/%d %H:%M"
                        },
                    ),
                )
                .w(px(112.))
                .text_center(),
            ));
        }
        let preview = self
            .hover
            .and_then(|pos| self.preview(pos))
            .or(self.channel_baseline);
        let adjustment = match (self.drag, preview) {
            (Some((Drag::Adjust(source), ..)), Some(mark)) => Some((source, mark)),
            _ => None,
        };
        if let Some(mark) = self.history {
            if let Some(original) = self.history_original.filter(|_| !self.hide_original) {
                content = plot_mark_with_tone(
                    p,
                    content,
                    a,
                    original,
                    self.hide_adjusted,
                    false,
                    Some(p.chart.agent),
                );
            }
            if !self.hide_adjusted {
                content = plot_mark(p, content, a, mark, true, false);
            }
        } else {
            let moving = adjustment.and_then(|(source, _)| self.drawings.agent_copy(source));
            let visible = |i| !self.hide_adjusted || self.drawings.agent_source(i).is_none();
            for i in 0..self.drawings.marks.len() {
                if visible(i) && self.drawings.selected != Some(i) && moving != Some(i) {
                    content = plot_mark_with_style(
                        p,
                        content,
                        a,
                        self.displayed_mark(i),
                        false,
                        false,
                        MarkAppearance::Drawing(self.drawings.style(i)),
                    );
                }
            }
            content = agent_layer::plot_geometry(p, content, a, &self.agent_marks, false);
            content = agent_layer::plot_geometry(p, content, a, &self.agent_marks, true);
            // Keep the selected position's price labels above same-price support lines.
            if let Some(i) = self
                .drawings
                .selected
                .filter(|&i| visible(i) && moving != Some(i))
            {
                let selected = self.selected_preview(cx);
                content = plot_mark_with_style(
                    p,
                    content,
                    a,
                    selected.unwrap_or(self.drawings.marks[i]),
                    selected.is_some(),
                    !self.drawings.is_locked(i),
                    MarkAppearance::Drawing(self.drawings.style(i)),
                );
            }
            if let Some(m) = preview {
                content = plot_mark(p, content, a, m, true, false);
            }
            if let Some(start) = self.fibonacci_start {
                let (x, y) = start.pixel(a);
                if a.contains((x, y)) {
                    content = content.child(
                        rect(x - 4., y - 4., 8., 8.)
                            .rounded_full()
                            .bg(rgb(p.chart.background))
                            .border_1()
                            .border_color(rgb(p.chart.drawing)),
                    );
                }
            }
            if let Some(measurement) = self.displayed_measurement() {
                content = plot_measurement(p, content, a, measurement, self.interval_ms);
            }
        }
        let comparison = adjustment
            .map(|(source, mark)| (source.original, mark))
            .or(self.history_original.zip(self.history))
            .or_else(|| {
                let index = self.drawings.selected?;
                let source = self.drawings.agent_source(index)?;
                self.agent_marks
                    .iter()
                    .any(|m| {
                        m.dialogue
                            && m.drawing_ref == source.drawing_ref
                            && m.revision == source.revision
                            && m.annotation == source.original
                    })
                    .then(|| (source.original, self.displayed_mark(index)))
            });
        if let Some((original, adjusted)) = comparison
            && original != adjusted
            && !self.hide_original
            && !self.hide_adjusted
        {
            let changes = adjustment_changes(original, adjusted);
            let mut summary = div()
                .absolute()
                .left(px(6.))
                .bottom(px(40.))
                .max_w(px((a.time.range.1 - 12.).max(1.)))
                .px(px(6.))
                .py(px(3.))
                .rounded(px(4.))
                .bg(rgb(p.surface))
                .text_size(px(11.))
                .text_color(rgb(p.accent))
                .child("Agent 虚线 → 我的调整");
            for change in changes {
                summary = summary.child(div().child(change));
            }
            content = content.child(summary);
        }
        layer = layer.child(content);
        if self.history.is_none()
            && self.tool.is_none()
            && self.drag.is_none()
            && !self.agent_marks.is_empty()
        {
            let selected = self.drawings.selected.map(|id| self.displayed_mark(id));
            layer = agent_layer::plot_badges(layer, a, &self.agent_marks, selected, cx);
        }
        if self.tool.is_none() && self.drag.is_none() {
            layer = self.plot_fills(layer, a, cx);
        }
        root = root.child(layer);
        if self.tool.is_none() && self.drag.is_none() && !self.controls.has_properties() {
            if right >= 260. && bottom - top >= 110. && self.drawings.selected.is_none() {
                root = root.child(
                    rect(right / 2. - 54., bottom - 38., 108., 24.)
                        .flex()
                        .gap(px(4.))
                        .child(view_button(
                            p,
                            cx,
                            "chart-zoom-out",
                            "−",
                            "缩小时间轴",
                            false,
                            |c| c.zoom_time(1.25),
                        ))
                        .child(view_button(
                            p,
                            cx,
                            "chart-zoom-in",
                            "+",
                            "放大时间轴",
                            false,
                            |c| c.zoom_time(0.8),
                        ))
                        .child(view_button(
                            p,
                            cx,
                            "chart-pan-left",
                            "‹",
                            "查看更早时段",
                            false,
                            |c| c.pan_time(-0.15),
                        ))
                        .child(view_button(
                            p,
                            cx,
                            "chart-pan-right",
                            "›",
                            "查看更晚时段",
                            false,
                            |c| c.pan_time(0.15),
                        )),
                );
            }
            if self.history.is_none() {
                root = root.child(
                    rect(
                        right + PRICE_GUTTER / 2. - 12.,
                        self.time_axis_y() + 2.,
                        24.,
                        24.,
                    )
                    .child(view_button(
                        p,
                        cx,
                        "chart-auto-scale",
                        "A",
                        "价格轴自动缩放",
                        self.settings.auto_scale,
                        |chart| {
                            let mut settings = chart.settings;
                            settings.auto_scale = !settings.auto_scale;
                            chart.apply_settings(settings);
                        },
                    )),
                );
            }
        }
        window_plot_probe!(
            root,
            self.bounds,
            self.history,
            self.history.is_none_or(|mark| {
                let (low, high) = mark.price_range();
                a.contains((a.time.at(mark.start_ms() as f64), a.price.at(low.as_f64())))
                    && a.contains((a.time.at(mark.end_ms() as f64), a.price.at(high.as_f64())))
            })
        )
    }
}

fn view_button(
    p: &'static Palette,
    cx: &Context<Chart>,
    id: &'static str,
    text: &'static str,
    hint: &'static str,
    active: bool,
    change: fn(&mut Chart),
) -> Stateful<Div> {
    window_button_probe!(div(), id)
        .id(id)
        .size(px(24.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(4.))
        .border_1()
        .border_color(rgb(p.border))
        .bg(rgb(if active { p.hover } else { p.chart.background }))
        .text_color(rgb(p.text))
        .text_size(px(14.))
        .role(Role::Button)
        .aria_label(hint)
        .tab_index(0)
        .cursor_pointer()
        .hover(|s| s.bg(rgb(p.hover)))
        .desktop_tip(Tooltip::text(hint))
        .child(text)
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(move |chart, _, _, cx| {
            change(chart);
            cx.emit(ChartPointer(chart.pointer_time()));
            cx.notify();
        }))
}

fn mark_label_centers(levels: [f32; 3], top: f32, bottom: f32) -> [Option<f32>; 3] {
    let gap = LABEL_HEIGHT + 2.;
    let inset = LABEL_HEIGHT / 2. + 2.;
    let min = top + inset;
    let max = bottom - inset;
    let mut remaining = ((max - min) / gap).floor() as usize + 1;
    let mut previous = min - gap;
    let mut centers = levels.map(|y| {
        if remaining == 0 {
            return None;
        }
        remaining -= 1;
        let center = y.max(previous + gap);
        previous = center;
        Some(center)
    });
    // Recover room above the last label when several levels meet the bottom edge.
    let mut next = max + gap;
    for center in centers.iter_mut().rev().flatten() {
        *center = center.min(next - gap);
        next = *center;
    }
    centers
}

fn label_lane(left: f32, right: f32, edge: f32, width: f32) -> f32 {
    let mid = (left + right) / 2.;
    for x in [
        right + 8.,
        left - width - 8.,
        right - width - 8.,
        left + 8.,
        4.,
        edge - width - 4.,
    ] {
        if x >= 4.
            && x + width <= edge - 4.
            && [left, mid, right]
                .iter()
                .all(|p| *p <= x - 8. || *p >= x + width + 8.)
        {
            return x;
        }
    }
    if mid >= edge / 2. {
        4.
    } else {
        edge - width - 4.
    }
}

type PlotPoint = (f32, f32);

fn clipped_line(a: Axes, from: PlotPoint, to: PlotPoint) -> Option<(PlotPoint, PlotPoint)> {
    let (mut enter, mut exit) = (0_f64, 1_f64);
    for ((lo, hi), p, q) in [
        (a.time.range, from.0, to.0),
        ((a.price.range.1, a.price.range.0), from.1, to.1),
    ] {
        let (p, q) = (f64::from(p), f64::from(q));
        if p == q {
            if !(f64::from(lo)..=f64::from(hi)).contains(&p) {
                return None;
            }
            continue;
        }
        let s = (f64::from(lo) - p) / (q - p);
        let t = (f64::from(hi) - p) / (q - p);
        enter = enter.max(s.min(t));
        exit = exit.min(s.max(t));
    }
    let at = |t: f64| {
        let f = |p: f32, q: f32| ((1. - t) * f64::from(p) + t * f64::from(q)) as f32;
        (
            f(from.0, to.0).clamp(a.time.range.0, a.time.range.1),
            f(from.1, to.1).clamp(a.price.range.1, a.price.range.0),
        )
    };
    (enter < exit && from != to).then(|| (at(enter), at(exit)))
}

fn plot_line(
    layer: Div,
    a: Axes,
    from: PlotPoint,
    to: PlotPoint,
    color: Rgba,
    width: f32,
    pattern: StrokePattern,
) -> Div {
    let Some((from, to)) = clipped_line(a, from, to) else {
        return layer;
    };
    layer.child(
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let point_at = |(x, y)| bounds.origin + point(px(x), px(y));
                let mut path = PathBuilder::stroke(px(width));
                let (dx, dy) = (to.0 - from.0, to.1 - from.1);
                let length = dx.hypot(dy);
                if length == 0. {
                    return;
                }
                let (dash, gap) = match pattern {
                    StrokePattern::Solid => (length, 0.),
                    StrokePattern::Dashed => (width * 4. + 3., width * 2. + 2.),
                    StrokePattern::Dotted => (width, width * 2. + 2.),
                };
                let along =
                    |d: f32| point_at((from.0 + dx * (d / length), from.1 + dy * (d / length)));
                let mut start = 0.;
                while start < length {
                    path.move_to(along(start));
                    path.line_to(along((start + dash).min(length)));
                    start += dash + gap;
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, color);
                }
            },
        )
        .absolute()
        .size_full(),
    )
}

fn plot_area(layer: Div, a: Axes, from: PlotPoint, to: PlotPoint, color: Rgba) -> Div {
    let (left, right) = (
        from.0.min(to.0).max(a.time.range.0),
        from.0.max(to.0).min(a.time.range.1),
    );
    let (top, bottom) = (
        from.1.min(to.1).max(a.price.range.1),
        from.1.max(to.1).min(a.price.range.0),
    );
    if right > left && bottom > top {
        layer.child(rect(left, top, right - left, bottom - top).bg(color))
    } else {
        layer
    }
}

fn plot_mark(
    p: &Palette,
    layer: Div,
    a: Axes,
    mark: Annotation,
    active: bool,
    editable: bool,
) -> Div {
    plot_mark_with_tone(p, layer, a, mark, active, editable, None)
}

fn plot_mark_with_tone(
    p: &Palette,
    layer: Div,
    a: Axes,
    mark: Annotation,
    active: bool,
    editable: bool,
    tone: Option<u32>,
) -> Div {
    plot_mark_with_style(
        p,
        layer,
        a,
        mark,
        active,
        editable,
        MarkAppearance::Overlay(tone),
    )
}

enum MarkAppearance<'a> {
    Drawing(Option<&'a DrawingStyle>),
    Overlay(Option<u32>),
}

fn plot_mark_with_style(
    p: &Palette,
    mut layer: Div,
    a: Axes,
    mark: Annotation,
    active: bool,
    editable: bool,
    appearance: MarkAppearance<'_>,
) -> Div {
    let (tone, style) = match appearance {
        MarkAppearance::Drawing(style) => (None, style),
        MarkAppearance::Overlay(tone) => (tone, None),
    };
    let default = DrawingStyle {
        color: tone,
        pattern: if tone.is_some() {
            StrokePattern::Dashed
        } else {
            StrokePattern::Solid
        },
        ..Default::default()
    };
    let style = style.unwrap_or(&default);
    let color = style.color.or(tone).unwrap_or(p.chart.drawing);
    let width = f32::from(style.width.clamp(1, 4));
    let opacity = |alpha: u32| alpha * u32::from(style.opacity.min(100)) / 100;
    let ink = rgba(color << 8 | opacity(if active { 255 } else { 190 }));
    let stroke = |layer, from, to| plot_line(layer, a, from, to, ink, width, style.pattern);
    if !style.text.is_empty() || style.text_only {
        if let Some(bounds) = drawing::text_hit_box(a, mark, style) {
            layer = layer.child(
                rect(
                    bounds.left().into(),
                    bounds.top().into(),
                    bounds.size.width.into(),
                    bounds.size.height.into(),
                )
                .px(px(5.))
                .rounded(px(4.))
                .border_1()
                .border_color(if active {
                    ink
                } else {
                    rgba(color << 8 | opacity(55))
                })
                .bg(rgba(p.chart.background << 8 | opacity(240)))
                .text_color(ink)
                .text_size(px(12.))
                .line_height(px(20.))
                .whitespace_nowrap()
                .overflow_hidden()
                .child(if style.text.is_empty() {
                    "文字".into()
                } else {
                    style.text.clone()
                }),
            );
        }
        if style.text_only {
            return layer;
        }
    }
    let (left, right) = (
        a.time.at(mark.start_ms() as f64),
        a.time.at(mark.end_ms() as f64),
    );
    match mark {
        Annotation::Horizontal { price: level, .. } => {
            let y = a.price.at(level.as_f64());
            if (a.price.range.1..=a.price.range.0).contains(&y) {
                layer = stroke(layer, (0., y), (a.time.range.1, y));
                if active {
                    let offset = if tone.is_some() { 23. } else { 11. };
                    let center = if y - offset - LABEL_HEIGHT / 2. < a.price.range.1 {
                        y + offset
                    } else {
                        y - offset
                    };
                    layer = layer.child(
                        label(
                            p,
                            a.time.range.1 - 86.,
                            center,
                            group_price(&level.to_string()),
                        )
                        .w(px(78.))
                        .text_right()
                        .text_color(rgb(color)),
                    );
                }
            }
        }
        Annotation::Trend {
            start_price,
            end_price,
            ..
        } => {
            let from = (left, a.price.at(start_price.as_f64()));
            let to = (right, a.price.at(end_price.as_f64()));
            layer = stroke(layer, from, to);
        }
        Annotation::Rectangle {
            start_price,
            end_price,
            ..
        } => {
            let (y0, y1) = (
                a.price.at(start_price.as_f64()),
                a.price.at(end_price.as_f64()),
            );
            layer = plot_area(
                layer,
                a,
                (left, y0),
                (right, y1),
                rgba(color << 8 | opacity(if active { 30 } else { 18 })),
            );
            for (from, to) in [
                ((left, y0), (right, y0)),
                ((left, y1), (right, y1)),
                ((left, y0), (left, y1)),
                ((right, y0), (right, y1)),
            ] {
                layer = stroke(layer, from, to);
            }
        }
        Annotation::Channel(channel) => {
            for (start, end) in [
                (channel.lower_start_price, channel.lower_end_price),
                (channel.upper_start_price, channel.upper_end_price),
            ] {
                layer = stroke(
                    layer,
                    (left, a.price.at(start.as_f64())),
                    (right, a.price.at(end.as_f64())),
                );
            }
        }
        Annotation::Fibonacci(fib) => {
            let anchor = |ms: i64, price: Price| (a.time.at(ms as f64), a.price.at(price.as_f64()));
            let start = anchor(fib.start_ms, fib.start_price);
            let end = anchor(fib.end_ms, fib.end_price);
            layer = plot_line(
                layer,
                a,
                start,
                end,
                rgba(color << 8 | opacity(115)),
                1.,
                StrokePattern::Dashed,
            );
            let edge = a.time.range.1;
            let (bottom, top) = a.price.range;
            let mut last_label = None::<f32>;
            for (ratio, price, value) in fib.levels() {
                let y = a.price.at(value);
                if left < edge && (top..=bottom).contains(&y) {
                    layer = stroke(layer, (left, y), (edge, y));
                    let center = (y - 9.).clamp(top + 8., bottom.max(top + 16.) - 8.);
                    if active
                        && edge >= 100.
                        && last_label.is_none_or(|last| (last - center).abs() >= 15.)
                    {
                        last_label = Some(center);
                        let price = group_price(&price);
                        let label_width =
                            (7. * (ratio.len() + price.len()) as f32 + 12.).min(edge - 8.);
                        layer = layer.child(
                            label(
                                p,
                                edge - label_width - 4.,
                                center,
                                format!("{ratio}  {price}"),
                            )
                            .w(px(label_width))
                            .text_right()
                            .px(px(3.))
                            .bg(rgb(p.chart.background))
                            .text_color(ink),
                        );
                    }
                }
            }
        }
        Annotation::Position(position) => {
            layer = plot_position(p, layer, a, position, active, style)
        }
    }
    if editable {
        for &grip in drawing::grips(mark) {
            let (x, y) = drawing::grip_point(a, mark, grip);
            if a.contains((x, y)) {
                layer = layer.child(
                    rect(x - 3.5, y - 3.5, 7., 7.)
                        .rounded_full()
                        .bg(rgb(p.chart.background))
                        .border_1()
                        .border_color(rgb(color)),
                );
            }
        }
    }
    layer
}

fn plot_position(
    p: &Palette,
    mut layer: Div,
    a: Axes,
    m: crate::annotation::Position,
    active: bool,
    style: &DrawingStyle,
) -> Div {
    let left = a.time.at(m.start_ms as f64);
    let right = a.time.at(m.end_ms as f64);
    let edge = a.time.range.1;
    if right < 0. || left > edge {
        return layer;
    }
    let entry = a.price.at(m.entry.as_f64());
    let mut levels = [
        (
            "目标",
            m.take_profit,
            ChartPalette::UP,
            p.positive,
            p.positive_fill,
        ),
        (m.direction.label(), m.entry, p.text, p.text, p.subtle),
        (
            "止损",
            m.stop_loss,
            ChartPalette::DOWN,
            p.negative,
            p.error_fill,
        ),
    ];
    levels.sort_by_key(|level| std::cmp::Reverse(level.1));
    let (bottom, top) = a.price.range;
    let opacity = |alpha: u32| alpha * u32::from(style.opacity.min(100)) / 100;
    let width = f32::from(style.width.clamp(1, 4));
    for (_, p, ink, _, _) in levels {
        let ink = style.color.unwrap_or(ink);
        let y = a.price.at(p.as_f64());
        if p != m.entry {
            layer = plot_area(
                layer,
                a,
                (left, y),
                (right, entry),
                rgba(ink << 8 | opacity(if active { 48 } else { 34 })),
            );
        }
        if (top..=bottom).contains(&y) {
            layer = plot_line(
                layer,
                a,
                (left, y),
                (right, y),
                rgba(ink << 8 | opacity(if active { 255 } else { 175 })),
                width,
                style.pattern,
            );
        }
    }
    if active {
        let centers = mark_label_centers(
            levels.map(|(_, p, _, _, _)| a.price.at(p.as_f64())),
            top,
            bottom,
        );
        for ((name, level, _, ink, tint), center) in levels.into_iter().zip(centers) {
            if let Some(y) = center {
                let level_y = a.price.at(level.as_f64());
                let arrow = if level_y < top {
                    "↑ "
                } else if level_y > bottom {
                    "↓ "
                } else {
                    ""
                };
                let price = group_price(&level.to_string());
                let text = if level == m.entry {
                    format!("{arrow}{name}入场 {price} · {}", m.reward_risk_label())
                } else {
                    let (kind, amount) = if level == m.stop_loss {
                        ("风险", m.risk_per_unit())
                    } else {
                        ("收益", m.reward_per_unit())
                    };
                    let percent = 100. * amount.as_f64() / m.entry.as_f64();
                    format!("{arrow}{name} {price} · {kind} {amount} ({percent:.2}%)")
                };
                // Leave room for full-width labels even when prices have few digits.
                let width = (12.
                    + text
                        .chars()
                        .map(|c| if c.is_ascii() { 8. } else { 12. })
                        .sum::<f32>())
                .min(edge - 8.);
                layer = layer.child(
                    label(p, label_lane(left, right, edge, width), y, text)
                        .max_w(px(width))
                        .overflow_hidden()
                        .rounded(px(3.))
                        .bg(rgb(tint))
                        .px(px(6.))
                        .text_color(rgb(ink)),
                );
            }
        }
    }
    layer
}

fn plot_measurement(
    p: &Palette,
    mut layer: Div,
    a: Axes,
    m: drawing::Measurement,
    interval: i64,
) -> Div {
    let (start, end) = (m.start.pixel(a), m.end.pixel(a));
    let color = if m.end.price >= m.start.price {
        p.chart.drawing
    } else {
        p.negative
    };
    layer = plot_area(layer, a, start, end, rgba(color << 8 | 28));
    layer = plot_line(
        layer,
        a,
        start,
        (end.0, start.1),
        rgba(color << 8 | 220),
        1.,
        StrokePattern::Solid,
    );
    layer = plot_line(
        layer,
        a,
        (end.0, start.1),
        end,
        rgba(color << 8 | 220),
        1.,
        StrokePattern::Solid,
    );
    if a.contains(end) {
        let change = m.end.price.difference(m.start.price);
        let percent = 100. * change.as_f64() / m.start.price.as_f64();
        let bars = m.end.ms.abs_diff(m.start.ms) as f64 / interval.max(1) as f64;
        let text = format!("{change:+} ({percent:+.2}%) · {bars:.1} 根");
        let width = (text.chars().count() as f32 * 8. + 12.).min(a.time.range.1 - 8.);
        let x = (end.0 + 8.).clamp(4., a.time.range.1 - width - 4.);
        let y = (end.1 - 12.).clamp(a.price.range.1 + 11., a.price.range.0 - 11.);
        layer = layer.child(
            label(p, x, y, text)
                .max_w(px(width))
                .overflow_hidden()
                .rounded(px(3.))
                .bg(rgb(p.chart.tag))
                .text_color(rgb(p.chart.tag_text))
                .px(px(6.)),
        );
    }
    layer
}

#[cfg(test)]
mod tests {
    use super::{Chart, HOUR, mark_label_centers, time_ticks};
    use gpui::{Bounds, point, px, size};

    #[test]
    fn wide_mark_uses_space_between_handles_when_neither_side_fits() {
        for (left, right, edge) in [(40., 320., 368.), (30., 274., 304.), (-60., 350., 368.)] {
            let x = super::label_lane(left, right, edge, 76.);
            assert!(x >= 4. && x + 76. <= edge - 4.);
            for grip in [left, (left + right) / 2., right] {
                assert!(grip <= x - 8. || grip >= x + 76. + 8.);
            }
        }
    }

    #[test]
    fn wide_diagonals_clip_to_the_viewport_without_changing_slope() {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        let axes = chart.axes();
        let width = axes.time.range.1;
        let (bottom, top) = axes.price.range;
        let y = (top + bottom) / 2.;
        let (start, end) =
            super::clipped_line(axes, (-width, y - 80.), (2. * width, y + 160.)).unwrap();
        assert_eq!((start, end), ((0., y), (width, y + 80.)));
        assert!(super::clipped_line(axes, (-width, top - 1.), (2. * width, top - 1.)).is_none());
    }

    #[test]
    fn mark_labels_fit_above_the_bottom_edge_without_losing_visible_levels() {
        let centers = mark_label_centers([260., 275., 285.], 28., 288.);
        assert_eq!(centers, [Some(232.), Some(254.), Some(276.)]);
        let centers = mark_label_centers([24., 125., 165.], 28., 288.);
        assert_eq!(centers, [Some(40.), Some(125.), Some(165.)]);
        let centers = mark_label_centers([-200., -100., 310.], 28., 288.);
        assert_eq!(centers, [Some(40.), Some(62.), Some(276.)]);
    }

    #[test]
    fn crosshair_on_oscillator_keeps_time_when_close_is_outside_manual_price_range() {
        let mut c = Chart::example();
        c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        c.indicators.macd = true;
        c.view.price = Some((1., 2.));
        let a = c.axes();
        let bar = c.bars[c.bars.len() - 30];
        let ms = bar.time.as_millisecond();
        c.hover = Some((a.time.at(ms as f64), a.price.range.0 + 38.));
        let reading = c.reading(a).unwrap();
        assert_eq!(reading.ms, ms);
        assert_eq!(reading.bar.unwrap().time, bar.time);
        assert!(!a.contains((reading.x, reading.price.unwrap().0)));
    }

    #[test]
    fn crosshair_uses_one_candle_for_both_axes_and_never_bridges_a_gap() {
        let mut c = Chart::example();
        c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        let a = c.axes();
        let index = c.bars.len() - 30;
        let bar = c.bars[index];
        let ms = bar.time.as_millisecond();
        let x = a.time.at(ms as f64);
        c.hover = Some((x + 3., 100.));
        let r = c.reading(a).unwrap();
        assert_eq!((r.x, r.ms), (x, ms));
        assert_eq!(r.price, Some((a.price.at(bar.close), bar.close)));
        assert_eq!(r.bar.unwrap().time, bar.time);
        c.settings.magnet = false;
        let free = c.reading(a).unwrap();
        assert_eq!((free.x, free.ms), (x, ms));
        assert_eq!(free.price, Some((100., a.price.value(100.))));
        c.settings.magnet = true;
        c.bars.remove(index);
        let gap = c.reading(a).unwrap();
        assert!(gap.bar.is_none());
        assert_eq!((gap.x, gap.ms), (x, ms));
        assert_eq!(gap.price.unwrap().0, 100.);
        c.hover = Some((a.time.range.1 + 2., 100.));
        assert!(c.reading(a).is_none());
    }

    #[test]
    fn price_ticks_keep_the_step_for_roundoff_and_switch_above_the_threshold() {
        let chart = Chart::example();
        let mut axes = chart.axes();
        axes.price.range = (528.5, 0.);
        let mut ticks = |high| {
            axes.price.domain = (49_400., high);
            chart.price_ticks(axes).collect::<Vec<_>>()
        };
        let high = 50_600_f64;
        let expected: Vec<_> = (494..=506).map(|i| f64::from(i) * 100.).collect();
        assert_eq!(ticks(high), expected);
        assert_eq!(ticks(high.next_up()), expected);
        assert_eq!(
            ticks(high + 1.),
            expected.iter().copied().step_by(2).collect::<Vec<_>>()
        );
    }

    #[test]
    fn price_ticks_and_quotes_keep_instrument_precision_at_sub_dollar_zoom() {
        use super::{Instrument, price};

        assert_eq!(price(Instrument::Btc, 98_765.), "98,765");
        assert_eq!(price(Instrument::Btc, 1_234.5), "1,234.5");
        assert_eq!(price(Instrument::Eth, 3_123.4), "3,123.4");
        assert_eq!(price(Instrument::Eth, 123.45), "123.45");
        assert_eq!(price(Instrument::Sol, 8.1234), "8.1234");
        assert_eq!(price(Instrument::Sol, 9.99996), "10.000");

        let mut chart = Chart::example();
        chart.instrument = Instrument::Sol;
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        chart.view.price = Some((8.118, 8.128));
        let axes = chart.axes();
        let target = axes.price.value(195.);
        chart.zoom((870., 195.), 0.01);
        let axes = chart.axes();
        assert!((axes.price.domain.1 - axes.price.domain.0 - 0.0012).abs() < 1e-12);
        assert!((axes.price.value(195.) - target).abs() < 1e-12);
        let labels: Vec<_> = chart
            .price_ticks(axes)
            .map(|p| price(chart.instrument, p))
            .collect();
        assert!(labels.len() >= 4);
        assert!(labels.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(labels.iter().all(|label| label.len() == 6));
    }

    #[test]
    fn ticks_stay_on_utc_hours_and_clear_each_other_at_both_zoom_limits() {
        let mut c = Chart::example();
        for (width, min_ticks) in [(384., 2), (632., 3)] {
            c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(width), px(300.)));
            c.reset();
            for factor in [1., 0.01, 100.] {
                c.zoom((260., 125.), factor);
                let time = c.axes().time;
                let ticks = time_ticks(time, c.interval_ms);
                assert!(ticks.len() >= min_ticks);
                assert!(ticks.windows(2).all(|t| t[1].0 - t[0].0 >= 71.99));
                for (x, text, day) in ticks {
                    let ms = time.value(x);
                    let hour = (ms / HOUR as f64).round() as i64;
                    assert!((ms - (hour * HOUR) as f64).abs() < 100.);
                    assert_eq!(hour % 24 == 0, day);
                    assert_eq!(text.contains('/'), day);
                }
            }
        }
    }
}
