use super::*;
use ely_charts::{Rect, nice, place};

const UP: u32 = 0x26a69a;
const DOWN: u32 = 0xef5350;

fn rect(x: f32, y: f32, w: f32, h: f32) -> Div {
    div()
        .absolute()
        .left(px(x))
        .top(px(y))
        .w(px(w.max(0.)))
        .h(px(h.max(0.)))
}
fn label(x: f32, y: f32, text: String) -> Div {
    div()
        .absolute()
        .left(px(x))
        .top(px(y - 10.))
        .text_size(px(14.))
        .line_height(px(20.))
        .text_color(rgb(0x6a6a6a))
        .whitespace_nowrap()
        .child(text)
}
fn clock(ms: i64, format: &str) -> String {
    Timestamp::from_millisecond(ms)
        .map(|t| t.strftime(format).to_string())
        .unwrap_or_default()
}

const GRID: u32 = 0xebedf1;
const AXIS: u32 = 0xdfe2e7;
const CURSOR: u32 = 0x131722;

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

fn tag(x: f32, y: f32, width: f32, text: String, color: u32) -> Div {
    label(x, y, text)
        .w(px(width))
        .text_center()
        .bg(rgb(color))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgb(0xffffff))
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
    let mut info = div()
        .absolute()
        .left_0()
        .top_0()
        .h(px(24.))
        .flex()
        .items_center()
        .gap(px(if compact { 4. } else { 12. }))
        .text_size(px(if compact { 12. } else { 14. }))
        .whitespace_nowrap();
    if right > 624. {
        info = info.child(
            div()
                .text_color(rgb(0x6a6a6a))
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
                .gap(px(4.))
                .child(div().text_color(rgb(0x6a6a6a)).child(name))
                .child(div().font_weight(FontWeight::MEDIUM).child(price(value))),
        );
    }
    info.child(
        div()
            .text_color(rgb(if b.rose() { 0x00796b } else { 0xbc3739 }))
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
                    window.paint_quad(fill(place(bounds.origin, Rect { x, y, w, h }), rgb(color)));
                };
                for (x, b) in &bars {
                    let x = snap(*x);
                    let y = snap(a.price.at(b.open.max(b.close)));
                    let height = (snap(a.price.at(b.open.min(b.close))) - y).max(1. / scale);
                    let high = snap(a.price.at(b.high));
                    let low = snap(a.price.at(b.low));
                    let ink = if b.rose() { UP } else { DOWN };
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
                        paint(left + 1., y + 1., body - 2., height - 2., 0xffffff);
                    }
                }
                let mut dash = |vertical: bool, at: f32, step: f32, ink| {
                    let (mut p, end) = if vertical { (top, bottom) } else { (0., right) };
                    while p < end {
                        let length = (step * 0.5).min(end - p);
                        if vertical {
                            paint(snap(at), p, 1., length, ink);
                        } else {
                            paint(p, snap(at), length, 1., ink);
                        }
                        p += step;
                    }
                };
                if let Some(last_y) = last_y {
                    dash(false, last_y, 6., if up { UP } else { DOWN });
                }
                if let Some(r) = reading {
                    dash(true, r.x, 12., 0x9598a1);
                    dash(false, r.y, 12., 0x9598a1);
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
        let mut root = div().size_full().relative().overflow_hidden();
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
                root = root.child(label(right + 12., y, price(p)));
            }
        }
        for (x, text, day) in time_ticks(a.time) {
            if self.settings.grid {
                content = content.child(rect(x, top, 1., bottom - top).bg(rgb(GRID)));
            }
            if reading.is_none_or(|r| (time_label_x(r.x) - x).abs() >= 92.) {
                let mut tick = label(x - 28., bottom + 16., text).w(px(56.)).text_center();
                if day {
                    tick = tick
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(0x282c35));
                }
                root = root.child(tick);
            }
        }
        root = root
            .child(rect(right, top, 1., bottom - top).bg(rgb(AXIS)))
            .child(rect(left, bottom, right - left, 1.).bg(rgb(AXIS)))
            .child(label(right + 12., bottom + 16., "UTC".into()));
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
            root = root.child(tag(
                right,
                bounded_y(last_y),
                80.,
                price(last.close),
                if last.rose() { 0x00796b } else { 0xbc3739 },
            ));
        }
        if let Some(r) = reading {
            root = root
                .child(tag(right, bounded_y(r.y), 80., price(r.value), CURSOR))
                .child(tag(
                    time_label_x(r.x) - 64.,
                    bottom + 16.,
                    128.,
                    clock(r.ms, "%m/%d %H:%M"),
                    CURSOR,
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
        ("TP", m.take_profit, UP),
        (m.direction.label(), m.entry, 0x181818),
        ("SL", m.stop_loss, DOWN),
    ];
    levels.sort_by_key(|(_, price, _)| -price);
    let mut previous = a.price.range.1 - 20.;
    for (name, p, ink) in levels {
        let y = a.price.at(p as f64);
        if p != m.entry {
            layer = layer.child(
                rect(left, y.min(entry), width, (y - entry).abs())
                    .bg(rgba(ink << 8 | if active { 42 } else { 24 })),
            );
        }
        layer = layer.child(rect(left, y - 1., width, if active { 2. } else { 1. }).bg(rgb(ink)));
        if active && y >= a.price.range.1 && y <= a.price.range.0 {
            let pos = if right + 116. <= edge {
                right + 8.
            } else {
                (left - 112.).max(4.)
            };
            let at = y
                .max(previous + 24.)
                .clamp(a.price.range.1 + 12., a.price.range.0 - 12.);
            if at >= previous + 20. {
                layer = layer.child(
                    label(pos, at, format!("{name}  {p}"))
                        .bg(rgba(0xfffffff0))
                        .px(px(4.))
                        .text_color(rgb(0x181818))
                        .font_weight(FontWeight::MEDIUM),
                );
                previous = at;
            }
        }
        if editable {
            for x in if p == m.entry {
                vec![left, right, (left + right) / 2.]
            } else {
                vec![(left + right) / 2.]
            } {
                layer = layer.child(
                    rect(x - 5., y - 5., 10., 10.)
                        .rounded_full()
                        .bg(rgb(0xffffff))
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
    use super::{Chart, HOUR, time_ticks};
    use gpui::{Bounds, point, px, size};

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
        c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(632.), px(300.)));
        for factor in [1., 0.01, 100.] {
            c.zoom((260., 125.), factor);
            let time = c.axes().time;
            let ticks = time_ticks(time);
            assert!(ticks.len() >= 3);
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
