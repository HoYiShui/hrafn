use super::*;
use ely_charts::{Rect, nice, place};
use ely_core::typography::tabular;

const PAPER: u32 = 0xffffff;
const INK: u32 = 0x202432;
const MUTED: u32 = 0x656e80;
const GRID: u32 = 0xedf0f4;
const AXIS: u32 = 0xe1e6ee;
const UP: u32 = 0x279c87;
const DOWN: u32 = 0xe06970;
const UP_INK: u32 = 0x087964;
const DOWN_INK: u32 = 0xbd414b;
const LABEL_HEIGHT: f32 = 20.;
const PRICE_GUTTER: f32 = 80.;
const PRICE_INSET: f32 = 10.;

fn rect(x: f32, y: f32, w: f32, h: f32) -> Div {
    div()
        .absolute()
        .left(px(x))
        .top(px(y))
        .w(px(w.max(0.)))
        .h(px(h.max(0.)))
}
fn label(x: f32, y: f32, text: String) -> Div {
    tabular(
        div()
            .absolute()
            .left(px(x))
            .top(px(y - LABEL_HEIGHT / 2.))
            .text_size(px(12.))
            .line_height(px(LABEL_HEIGHT))
            .text_color(rgb(MUTED))
            .whitespace_nowrap(),
    )
    .child(text)
}

fn price_label(x: f32, y: f32, text: String) -> Div {
    label(x + 4., y, text)
        .w(px(PRICE_GUTTER - 8.))
        .pr(px(PRICE_INSET - 4.))
        .text_right()
}

fn clock(ms: i64, format: &str) -> String {
    Timestamp::from_millisecond(ms)
        .map(|t| t.strftime(format).to_string())
        .unwrap_or_default()
}

fn direction_ink(rose: bool) -> u32 {
    if rose { UP_INK } else { DOWN_INK }
}

fn price(value: f64) -> String {
    let digits = format!("{:.0}", value.abs());
    let mut text = String::new();
    if value < -0.5 {
        text.push('-');
    }
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            text.push(',');
        }
        text.push(c);
    }
    text
}

fn cursor_tag(label: Div) -> Div {
    label
        .rounded(px(4.))
        .bg(rgb(0x34405a))
        .text_color(rgb(PAPER))
        .font_weight(FontWeight::MEDIUM)
}

fn time_ticks(time: Linear) -> Vec<(f32, String, bool)> {
    let hours = (time.domain.1 - time.domain.0) / HOUR as f64;
    let min_step = hours * 72. / f64::from(time.range.1);
    let step = [1, 2, 3, 4, 6, 8, 12, 24, 48, 72, 120, 168, 240]
        .into_iter()
        .find(|&n| n as f64 >= min_step)
        .unwrap_or(240)
        * HOUR;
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
    y: f32,
    ms: i64,
    value: f64,
    bar: Option<Candle>,
}

fn quote(b: Candle, right: f32) -> Div {
    let change = b.close - b.open;
    let compact = right < 420.;
    let mut info = tabular(
        div()
            .absolute()
            .left_0()
            .right(px(PRICE_INSET))
            .top_0()
            .h(px(24.))
            .flex()
            .items_center()
            .gap(px(if compact { 8. } else { 12. }))
            .text_size(px(if compact { 12. } else { 13. }))
            .line_height(px(18.))
            .whitespace_nowrap()
            .text_color(rgb(INK)),
    );
    if right > 624. {
        info = info.child(
            div()
                .flex_none()
                .text_color(rgb(MUTED))
                .child(clock(b.time.as_millisecond(), "%m/%d %H:%M")),
        );
    }
    for (name, value) in [
        ("开", b.open),
        ("高", b.high),
        ("低", b.low),
        ("收", b.close),
    ] {
        info = info.child(
            div()
                .flex()
                .flex_none()
                .items_baseline()
                .gap(px(3.))
                .child(div().text_color(rgb(MUTED)).child(name))
                .child(div().font_weight(FontWeight::MEDIUM).child(price(value))),
        );
    }
    info.child(
        div()
            .flex_none()
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgb(direction_ink(b.rose())))
            .child(format!("{change:+.0} ({:+.2}%)", change / b.open * 100.)),
    )
}

impl Chart {
    fn reading(&self, a: Axes) -> Option<Reading> {
        let (x, y) = self.hover.filter(|&p| a.contains(p))?;
        if self.drag.is_some() {
            return None;
        }
        let time = a.time.value(x);
        let ms = (time / HOUR as f64).round() as i64 * HOUR;
        let mut reading = Reading {
            x,
            y,
            ms: time as i64,
            value: a.price.value(y),
            bar: None,
        };
        let center = a.time.at(ms as f64);
        if self.tool.is_none()
            && a.contains((center, y))
            && let Some(b) = self.bars.iter().find(|b| b.time.as_millisecond() == ms)
        {
            reading.x = center;
            reading.ms = ms;
            reading.bar = Some(*b);
            let close_y = a.price.at(b.close);
            if self.settings.magnet && a.contains((center, close_y)) {
                reading.y = close_y;
                reading.value = b.close;
            }
        }
        Some(reading)
    }

    fn candles(
        &self,
        a: Axes,
        reading: Option<Reading>,
        last_y: Option<f32>,
    ) -> impl IntoElement + use<> {
        let right = a.time.range.1;
        let (bottom, top) = a.price.range;
        let up = self.bars.last().unwrap().rose();
        let bars: Vec<_> = self
            .bars
            .iter()
            .filter_map(|b| {
                let x = a.time.at(b.time.as_millisecond() as f64);
                (x >= -a.spacing() * 0.5 && x <= right + a.spacing() * 0.5).then_some((x, *b))
            })
            .collect();
        let hollow = self.settings.hollow_up;
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let scale = window.scale_factor();
                let snap = |v: f32| (v * scale).round() / scale;
                let wick = scale.floor().max(1.);
                let slot = a.spacing() * scale;
                let mut body = (slot * 0.8).round().min((slot - 1.).floor()).max(wick);
                if body > wick && (body - wick) % 2. != 0. {
                    body -= 1.;
                }
                let (body, wick) = (body / scale, wick / scale);
                let mut paint = |x, y, w, h, color| {
                    window.paint_quad(fill(place(bounds.origin, Rect { x, y, w, h }), color));
                };
                for (x, b) in &bars {
                    let x = snap(*x);
                    let y = snap(a.price.at(b.open.max(b.close)));
                    let height = (snap(a.price.at(b.open.min(b.close))) - y).max(1. / scale);
                    let high = snap(a.price.at(b.high));
                    let low = snap(a.price.at(b.low));
                    let ink = rgb(if b.rose() { UP } else { DOWN });
                    paint(
                        snap(x - wick / 2.),
                        high,
                        wick,
                        (low - high).max(1. / scale),
                        ink,
                    );
                    let left = snap(x - body / 2.);
                    paint(left, y, body, height, ink);
                    if hollow && b.rose() && body > 3. && height > 3. {
                        paint(left + 1., y + 1., body - 2., height - 2., rgb(PAPER));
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
                    dash(false, last_y, 6., rgba(direction_ink(up) << 8 | 153));
                }
                if let Some(r) = reading {
                    let ink = rgba(0x656e80aa);
                    dash(true, r.x, 10., ink);
                    dash(false, r.y, 10., ink);
                }
            },
        )
        .absolute()
        .size_full()
    }

    pub(super) fn plot(&self) -> Div {
        let a = self.axes();
        let (left, right) = a.time.range;
        let (bottom, top) = a.price.range;
        let mut root = div()
            .size_full()
            .relative()
            .overflow_hidden()
            .bg(rgb(PAPER));
        if right < 128. || bottom < top + 32. {
            return root;
        }
        let reading = self.reading(a);
        let last = *self.bars.last().unwrap();
        let last_y = a.price.at(last.close);
        let show_last = self.settings.last_price && (top..=bottom).contains(&last_y);
        let bounded_y = |y: f32| y.clamp(top + 10., bottom - 10.);
        let cursor_y = reading.map(|r| bounded_y(r.y));
        let show_tag = show_last && cursor_y.is_none_or(|y| (y - bounded_y(last_y)).abs() >= 22.);
        let time_label_x = |x: f32| x.clamp(64., right - 64.);
        let mut layer = rect(0., top, right, bottom - top).overflow_hidden();
        // Keep the price and time axes out of the clipping region used by candles and drawings.
        let mut content = rect(0., -top, right, bottom);
        let (_, ticks) = nice(
            a.price.domain.0,
            a.price.domain.1,
            (((bottom - top) / 36.).max(2.) as usize)
                .min((a.price.domain.1 - a.price.domain.0) as usize),
        );
        for p in ticks {
            let y = a.price.at(p);
            if !(top..=bottom).contains(&y) {
                continue;
            }
            if self.settings.grid {
                content = content.child(rect(left, y, right - left, 1.).bg(rgb(GRID)));
            }
            if y >= top + 10.
                && y <= bottom - 10.
                && cursor_y.is_none_or(|c| (c - y).abs() >= 22.)
                && (!show_tag || (bounded_y(last_y) - y).abs() >= 22.)
            {
                root = root.child(price_label(right, y, price(p)));
            }
        }
        for (x, text, day) in time_ticks(a.time) {
            if self.settings.grid {
                content = content.child(rect(x, top, 1., bottom - top).bg(rgb(GRID)));
            }
            if reading.is_none_or(|r| (time_label_x(r.x) - x).abs() >= 92.) {
                let mut tick = label(x - 28., bottom + 16., text).w(px(56.)).text_center();
                if day {
                    tick = tick.font_weight(FontWeight::SEMIBOLD).text_color(rgb(INK));
                }
                root = root.child(tick);
            }
        }
        root = root
            .child(rect(right, top, 1., bottom - top).bg(rgb(AXIS)))
            .child(rect(left, bottom, right - left, 1.).bg(rgb(AXIS)))
            .child(price_label(right, bottom + 16., "UTC".into()));
        if self.settings.ohlc {
            let bar = match reading {
                Some(r) => r.bar,
                None => Some(last),
            };
            if let Some(b) = bar {
                root = root.child(quote(b, right));
            }
        }
        content = content.child(self.candles(a, reading, show_last.then_some(last_y)));
        if show_tag {
            root = root.child(
                price_label(right, bounded_y(last_y), price(last.close))
                    .rounded(px(4.))
                    .bg(rgb(direction_ink(last.rose())))
                    .text_color(rgb(PAPER))
                    .font_weight(FontWeight::SEMIBOLD),
            );
        }
        if let Some(r) = reading {
            root = root
                .child(cursor_tag(price_label(
                    right,
                    bounded_y(r.y),
                    price(r.value),
                )))
                .child(cursor_tag(
                    label(
                        time_label_x(r.x) - 56.,
                        bottom + 16.,
                        clock(r.ms, "%m/%d %H:%M"),
                    )
                    .w(px(112.))
                    .text_center(),
                ));
        }
        if let Some(mark) = self.history {
            content = plot_mark(content, a, mark, true, false);
        } else {
            for (i, &m) in self.drawings.marks.iter().enumerate() {
                if Some(i) != self.drawings.selected {
                    content = plot_mark(content, a, m, false, false);
                }
            }
            if let Some(i) = self.drawings.selected {
                content = plot_mark(content, a, self.drawings.marks[i], true, true);
            }
            if let Some(m) = self.hover.and_then(|p| self.preview(p)) {
                content = plot_mark(content, a, m, true, false);
            }
        }
        layer = layer.child(content);
        window_plot_probe!(
            root.child(layer),
            self.bounds,
            self.history,
            self.history.is_none_or(|mark| {
                a.contains((
                    a.time.at(mark.start_ms as f64),
                    a.price.at(mark.stop_loss as f64),
                )) && a.contains((
                    a.time.at(mark.end_ms as f64),
                    a.price.at(mark.take_profit as f64),
                ))
            })
        )
    }
}

fn mark_label_centers(levels: [f32; 3], top: f32, bottom: f32) -> [Option<f32>; 3] {
    let gap = LABEL_HEIGHT + 2.;
    let inset = LABEL_HEIGHT / 2. + 2.;
    let min = top + inset;
    let max = bottom - inset;
    let mut remaining = ((max - min) / gap).floor() as usize + 1;
    let mut previous = min - gap;
    let mut centers = levels.map(|y| {
        if !(top..=bottom).contains(&y) || remaining == 0 {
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

fn plot_mark(mut layer: Div, a: Axes, m: Annotation, active: bool, editable: bool) -> Div {
    let left = a.time.at(m.start_ms as f64);
    let right = a.time.at(m.end_ms as f64);
    let edge = a.time.range.1;
    let entry = a.price.at(m.entry as f64);
    if right < 0. || left > edge {
        return layer;
    }
    let width = right - left;
    let mut levels = [
        ("TP", m.take_profit, UP, UP_INK, 0xedf7f4),
        (m.direction.label(), m.entry, INK, INK, 0xeff2f6),
        ("SL", m.stop_loss, DOWN, DOWN_INK, 0xfdf1f2),
    ];
    levels.sort_by(|a, b| b.1.cmp(&a.1));
    for (_, p, ink, _, _) in levels {
        if p != m.entry {
            let y = a.price.at(p as f64);
            layer = layer.child(
                rect(left, y.min(entry), width, (y - entry).abs())
                    .bg(rgba(ink << 8 | if active { 25 } else { 13 })),
            );
        }
    }
    for (_, p, ink, _, _) in levels {
        let y = a.price.at(p as f64);
        let thickness = if active && p == m.entry { 1.5 } else { 1. };
        layer = layer.child(
            rect(left, y - thickness / 2., width, thickness)
                .bg(rgba(ink << 8 | if active { 255 } else { 144 })),
        );
    }
    if active {
        let (bottom, top) = a.price.range;
        let centers = mark_label_centers(
            levels.map(|(_, p, _, _, _)| a.price.at(p as f64)),
            top,
            bottom,
        );
        let digits = levels
            .iter()
            .map(|(_, p, _, _, _)| p.to_string().len())
            .max()
            .unwrap();
        // Reserve space for the two-character direction, sign and widest price.
        let label_width = (36. + 8. * digits as f32).min(edge - 8.);
        let x = label_lane(left, right, edge, label_width);
        for ((name, p, _, ink, tint), center) in levels.into_iter().zip(centers) {
            if let Some(y) = center {
                layer = layer.child(
                    label(x, y, format!("{name}  {p}"))
                        .rounded(px(4.))
                        .bg(rgb(tint))
                        .px(px(6.))
                        .text_color(rgb(ink))
                        .font_weight(if p == m.entry {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::MEDIUM
                        }),
                );
            }
        }
    }
    if editable {
        let grips = [(left + right) / 2., left, right];
        for (_, p, ink, _, _) in levels {
            let y = a.price.at(p as f64);
            let count = if p == m.entry { 3 } else { 1 };
            for &x in &grips[..count] {
                layer = layer.child(
                    rect(x - 5., y - 5., 10., 10.)
                        .rounded_full()
                        .bg(rgb(PAPER))
                        .border_2()
                        .border_color(rgb(ink)),
                );
            }
        }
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
    fn mark_labels_fit_above_the_bottom_edge_without_losing_visible_levels() {
        let centers = mark_label_centers([260., 275., 285.], 28., 288.);
        assert_eq!(centers, [Some(232.), Some(254.), Some(276.)]);
        let centers = mark_label_centers([24., 125., 165.], 28., 288.);
        assert_eq!(centers, [None, Some(125.), Some(165.)]);
    }

    #[test]
    fn crosshair_uses_one_candle_for_both_axes_and_never_bridges_a_gap() {
        let mut c = Chart::example();
        c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        let a = c.axes();
        let bar = c.bars[90];
        let ms = bar.time.as_millisecond();
        let x = a.time.at(ms as f64);
        c.hover = Some((x + 3., 100.));
        let r = c.reading(a).unwrap();
        assert_eq!((r.x, r.ms, r.value), (x, ms, bar.close));
        assert_eq!(r.y, a.price.at(bar.close));
        assert_eq!(r.bar.unwrap().time, bar.time);
        c.settings.magnet = false;
        let free = c.reading(a).unwrap();
        assert_eq!((free.x, free.ms, free.value), (x, ms, a.price.value(100.)));
        c.settings.magnet = true;
        c.bars.remove(90);
        let gap = c.reading(a).unwrap();
        assert!(gap.bar.is_none());
        assert_eq!((gap.x, gap.y), (x + 3., 100.));
        c.hover = Some((a.time.range.1 + 2., 100.));
        assert!(c.reading(a).is_none());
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
                let ticks = time_ticks(time);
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
