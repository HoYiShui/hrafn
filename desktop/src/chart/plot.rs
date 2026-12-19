use super::*;
use ely_charts::{Rect, nice, place};

const UP: u32 = 0x177fa9;
const DOWN: u32 = 0xb76542;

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

impl Chart {
    pub(super) fn plot(&self) -> Div {
        let a = self.view.axes(self.bounds);
        let (left, right) = a.time.range;
        let (bottom, top) = a.price.range;
        let mut root = div().size_full().relative().overflow_hidden();
        let (_, ticks) = nice(
            a.price.domain.0,
            a.price.domain.1,
            ((bottom - top) / 68.).max(2.) as usize,
        );
        for p in ticks {
            let y = a.price.at(p);
            if y >= top && y <= bottom {
                root = root
                    .child(rect(left, y, right - left, 1.).bg(rgb(0xeeeeee)))
                    .child(label(right + 12., y, format!("{p:.0}")));
            }
        }
        let count = ((right - left) / 136.).floor().max(1.) as i64;
        for i in 0..count {
            let x = left + (right - left) * (i as f32 + 0.5) / count as f32;
            let ms = a.time.value(x) as i64 / HOUR * HOUR;
            root = root.child(label(
                a.time.at(ms as f64) - 40.,
                bottom + 16.,
                clock(ms, "%m/%d %H:%M"),
            ));
        }
        let mut layer = rect(0., 0., right, bottom).overflow_hidden();
        let width = (right - left) / self.view.hours as f32;
        let body = (width * 0.68).clamp(1., 36.);
        let bars: Vec<_> = self
            .bars
            .iter()
            .filter_map(|b| {
                let x = a.time.at(b.time.as_millisecond() as f64);
                (x >= 0. && x <= right).then_some((x, *b))
            })
            .collect();
        layer = layer.child(
            canvas(
                |_, _, _| {},
                move |bounds, _, window, _| {
                    for (x, b) in &bars {
                        let ink = rgb(if b.rose() { UP } else { DOWN });
                        let y = a.price.at(b.open.max(b.close));
                        let height = (a.price.at(b.open.min(b.close)) - y).max(1.5);
                        let high = a.price.at(b.high);
                        let low = a.price.at(b.low);
                        let paint = |r| fill(place(bounds.origin, r), ink);
                        window.paint_quad(paint(Rect {
                            x: x - 0.5,
                            y: high,
                            w: 1.,
                            h: (low - high).max(1.),
                        }));
                        window.paint_quad(paint(Rect {
                            x: x - body / 2.,
                            y,
                            w: body,
                            h: height,
                        }));
                        if b.rose() && body > 4. && height > 4. {
                            window.paint_quad(fill(
                                place(
                                    bounds.origin,
                                    Rect {
                                        x: x - body / 2. + 1.5,
                                        y: y + 1.5,
                                        w: body - 3.,
                                        h: height - 3.,
                                    },
                                ),
                                rgb(0xffffff),
                            ));
                        }
                    }
                },
            )
            .absolute()
            .size_full(),
        );
        if let Some(mark) = self.history {
            layer = plot_mark(layer, a, mark, true, false);
        } else {
            for (i, &m) in self.drawings.marks.iter().enumerate() {
                if Some(i) != self.drawings.selected {
                    layer = plot_mark(layer, a, m, false, false);
                }
            }
            if let Some(i) = self.drawings.selected {
                layer = plot_mark(layer, a, self.drawings.marks[i], true, true);
            }
            if let Some(m) = self.hover.and_then(|p| self.preview(p)) {
                layer = plot_mark(layer, a, m, true, false);
            }
        }
        if let Some((x, y)) = self
            .hover
            .filter(|(x, y)| *x < right && *y < bottom && *y >= top)
        {
            layer = layer
                .child(rect(x, top, 1., bottom - top).bg(rgba(0x18181842)))
                .child(rect(left, y, right - left, 1.).bg(rgba(0x18181842)));
            root = root.child(
                label(right + 4., y, format!("{:.0}", a.price.value(y)))
                    .px(px(8.))
                    .rounded(px(8.))
                    .bg(rgb(0x181818))
                    .text_color(rgb(0xffffff)),
            );
            if let Some(b) = self
                .bars
                .iter()
                .find(|b| (a.time.at(b.time.as_millisecond() as f64) - x).abs() <= width / 2.)
            {
                let text = format!(
                    "{}   O {:.0}   H {:.0}   L {:.0}   C {:.0}",
                    clock(b.time.as_millisecond(), "%m/%d %H:%M"),
                    b.open,
                    b.high,
                    b.low,
                    b.close
                );
                layer = layer.child(
                    label(12., if y < 48. { bottom - 16. } else { 16. }, text)
                        .bg(rgba(0xfffffff0))
                        .text_color(rgb(0x181818)),
                );
            }
        }
        root.child(layer)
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
    let mut previous = -20.;
    for (name, p, ink) in levels {
        let y = a.price.at(p as f64);
        if p != m.entry {
            layer = layer.child(
                rect(left, y.min(entry), width, (y - entry).abs())
                    .bg(rgba(ink << 8 | if active { 42 } else { 24 })),
            );
        }
        layer = layer.child(rect(left, y - 1., width, if active { 2. } else { 1. }).bg(rgb(ink)));
        if active && y >= 0. && y <= a.price.range.0 {
            let pos = if right + 116. <= edge {
                right + 8.
            } else {
                (left - 112.).max(4.)
            };
            let at = y
                .max(previous + 24.)
                .clamp(12., (a.price.range.0 - 12.).max(12.));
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
