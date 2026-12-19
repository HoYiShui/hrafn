use crate::annotation::{Annotation, Direction, Drawings, Grip, HOUR};
use ely_charts::Linear;
use ely_finance::Candle;
use gpui::*;
use jiff::Timestamp;

mod plot;

#[derive(Clone, Copy)]
struct View {
    center: f64,
    hours: f64,
    mid: f64,
    span: f64,
}

#[derive(Clone, Copy)]
struct Axes {
    time: Linear,
    price: Linear,
}

impl View {
    fn latest(bars: &[Candle]) -> Self {
        let end = bars.last().unwrap().time.as_millisecond();
        let recent = bars.iter().rev().take(64);
        let top = recent.clone().map(|b| b.high).fold(0., f64::max);
        let bottom = recent.map(|b| b.low).fold(top, f64::min);
        Self {
            center: (end - 26 * HOUR) as f64,
            hours: 72.,
            mid: (top + bottom) / 2.,
            span: ((top - bottom) * 1.4).max(100.),
        }
    }
    fn axes(self, b: Bounds<Pixels>) -> Axes {
        let half = self.hours * HOUR as f64 / 2.;
        Axes {
            time: Linear::new(
                (self.center - half, self.center + half),
                (12., (f32::from(b.size.width) - 80.).max(16.)),
            ),
            price: Linear::new(
                (self.mid - self.span / 2., self.mid + self.span / 2.),
                ((f32::from(b.size.height) - 32.).max(20.), 16.),
            ),
        }
    }
}

impl Axes {
    fn hit(self, mark: Annotation, (x, y): (f32, f32)) -> Option<Grip> {
        let left = self.time.at(mark.start_ms as f64);
        let right = self.time.at(mark.end_ms as f64);
        let entry = self.price.at(mark.entry as f64);
        let tp = self.price.at(mark.take_profit as f64);
        let sl = self.price.at(mark.stop_loss as f64);
        if x < left - 8. || x > right + 8. || y < tp.min(sl) - 8. || y > tp.max(sl) + 8. {
            return None;
        }
        if (y - entry).abs() <= 8. {
            if (x - left).abs() < 8. {
                return Some(Grip::Start);
            }
            if (x - right).abs() < 8. {
                return Some(Grip::End);
            }
        }
        [(entry, Grip::Entry), (tp, Grip::Profit), (sl, Grip::Stop)]
            .into_iter()
            .min_by(|a, b| (a.0 - y).abs().total_cmp(&(b.0 - y).abs()))
            .filter(|(level, _)| (*level - y).abs() <= 6.)
            .map(|(_, g)| g)
            .or(Some(Grip::Body))
    }
}

#[derive(Clone, Copy)]
enum Drag {
    Pan(View),
    Draw(Direction),
    Edit(usize, Annotation, Grip),
}

pub struct Chart {
    pub bars: Vec<Candle>,
    pub as_of_ms: i64,
    pub drawings: Drawings,
    pub tool: Option<Direction>,
    pub history: Option<Annotation>,
    view: View,
    original: Option<View>,
    bounds: Bounds<Pixels>,
    hover: Option<(f32, f32)>,
    drag: Option<(Drag, (f32, f32))>,
}

impl Chart {
    pub fn new(bars: Vec<Candle>, as_of_ms: i64) -> Self {
        Self {
            view: View::latest(&bars),
            bars,
            as_of_ms,
            drawings: Drawings::default(),
            tool: None,
            history: None,
            original: None,
            bounds: Bounds::default(),
            hover: None,
            drag: None,
        }
    }
    pub fn example() -> Self {
        let end = 1_735_689_600_000;
        let mut seed = 17239_u64;
        let mut sample = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            ((seed >> 33) % 400) as f64
        };
        let mut close = 94120.;
        let bars = (0..120)
            .map(|i| {
                let open = close;
                close = open + sample() - 192.;
                let time = Timestamp::from_millisecond(end - (120 - i) * HOUR).unwrap();
                Candle::new(
                    time,
                    (
                        open,
                        open.max(close) + sample() * 0.5,
                        open.min(close) - sample() * 0.5,
                        close,
                    ),
                    0.,
                )
            })
            .collect();
        Self::new(bars, end)
    }
    pub fn locate(&mut self, mark: Annotation) {
        self.original.get_or_insert(self.view);
        self.history = Some(mark);
        self.cancel();
        self.view = View {
            center: (mark.start_ms + mark.end_ms) as f64 / 2.,
            hours: ((mark.end_ms - mark.start_ms) as f64 / HOUR as f64 * 2.25).max(24.),
            mid: (mark.take_profit + mark.stop_loss) as f64 / 2.,
            span: ((mark.take_profit - mark.stop_loss).abs() as f64 * 1.8).max(24.),
        };
    }
    pub fn restore(&mut self) {
        self.history = None;
        if let Some(v) = self.original.take() {
            self.view = v;
        }
        self.cancel();
    }
    pub fn cancel(&mut self) {
        self.drag = None;
        self.tool = None;
        self.hover = None;
    }
    pub fn reset(&mut self) {
        self.cancel();
        if let Some(mark) = self.history {
            self.locate(mark);
        } else {
            self.view = View::latest(&self.bars);
        }
    }
    fn local(&self, p: Point<Pixels>) -> (f32, f32) {
        (
            (p.x - self.bounds.origin.x).into(),
            (p.y - self.bounds.origin.y).into(),
        )
    }
    fn begin(&mut self, pos: (f32, f32)) {
        let axes = self.view.axes(self.bounds);
        if pos.0 > axes.time.range.1 || pos.1 > axes.price.range.0 {
            return;
        }
        if self.history.is_some() {
            self.drag = Some((Drag::Pan(self.view), pos));
            return;
        }
        if let Some(direction) = self.tool {
            self.drag = Some((Drag::Draw(direction), pos));
            return;
        }
        let d = &mut self.drawings;
        let hit = d
            .selected
            .into_iter()
            .chain((0..d.marks.len()).rev())
            .find_map(|i| axes.hit(d.marks[i], pos).map(|grip| (i, grip)));
        d.selected = hit.map(|(i, _)| i);
        let action = match hit {
            Some((i, g)) => Drag::Edit(i, d.marks[i], g),
            None => Drag::Pan(self.view),
        };
        self.drag = Some((action, pos));
    }
    fn preview(&self, pos: (f32, f32)) -> Option<Annotation> {
        let (Drag::Draw(direction), (x, y)) = self.drag? else {
            return None;
        };
        let a = self.view.axes(self.bounds);
        let entry = a.price.value(y).round() as i64;
        let start = a.time.value(x).round() as i64;
        let end = if (x - pos.0).abs() < 12. {
            start + (self.view.hours * HOUR as f64 * 0.28) as i64
        } else {
            a.time.value(pos.0).round() as i64
        };
        let gain = if (y - pos.1).abs() < 12. {
            self.view.span * 0.20
        } else {
            (a.price.value(pos.1) - entry as f64).abs()
        };
        let gain = gain.round().max(2.) as i64;
        let s = direction.sign();
        let mark = Annotation {
            direction,
            start_ms: start.min(end),
            end_ms: start.max(end),
            entry,
            take_profit: entry + s * gain,
            stop_loss: entry - s * (gain / 2),
        };
        mark.is_valid().then_some(mark)
    }
    fn update_drag(&mut self, (x, y): (f32, f32)) {
        let Some((drag, (x0, y0))) = self.drag else {
            return;
        };
        let axes = self.view.axes(self.bounds);
        let dt = (axes.time.value(x) - axes.time.value(x0)).round() as i64;
        let dp = (axes.price.value(y) - axes.price.value(y0)).round() as i64;
        match drag {
            Drag::Pan(view) => {
                self.view.center = view.center - dt as f64;
                self.view.mid = view.mid - dp as f64;
            }
            Drag::Edit(i, base, g) => {
                if let Some(mark) = base.shifted(g, dt, dp) {
                    self.drawings.marks[i] = mark;
                }
            }
            Drag::Draw(_) => {}
        }
    }
    fn finish(&mut self, pos: (f32, f32)) {
        self.update_drag(pos);
        if let Some(mark) = self.preview(pos) {
            self.drawings.add(mark);
            self.tool = None;
        }
        self.drag = None;
    }
    fn zoom(&mut self, (x, y): (f32, f32), factor: f64) {
        if self.drag.is_some() {
            return;
        }
        let before = self.view.axes(self.bounds);
        self.view.hours = (self.view.hours * factor).clamp(8., 240.);
        self.view.span = (self.view.span * factor).clamp(12., 100_000.);
        let after = self.view.axes(self.bounds);
        self.view.center += before.time.value(x) - after.time.value(x);
        self.view.mid += before.price.value(y) - after.price.value(y);
    }
}

impl Render for Chart {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let left = MouseButton::Left;
        self.plot()
            .id("candles")
            .cursor_crosshair()
            .child(ely_charts::measure(cx.entity(), |chart| &mut chart.bounds))
            .on_mouse_down(
                left,
                cx.listener(|chart, e: &MouseDownEvent, _, cx| {
                    if e.click_count == 2 {
                        chart.reset();
                    } else {
                        chart.begin(chart.local(e.position));
                    }
                    cx.notify();
                }),
            )
            .on_mouse_move(cx.listener(|chart, e: &MouseMoveEvent, _, cx| {
                let pos = chart.local(e.position);
                chart.hover = Some(pos);
                if e.pressed_button == Some(MouseButton::Left) {
                    chart.update_drag(pos);
                }
                cx.notify();
            }))
            .on_mouse_up(
                left,
                cx.listener(|chart, e: &MouseUpEvent, _, cx| {
                    chart.finish(chart.local(e.position));
                    cx.notify();
                }),
            )
            .on_mouse_up_out(
                left,
                cx.listener(|chart, _, _, cx| {
                    chart.drag = None;
                    cx.notify();
                }),
            )
            .on_hover(cx.listener(|chart, inside: &bool, _, cx| {
                if !inside {
                    chart.hover = None;
                    cx.notify();
                }
            }))
            .on_scroll(cx.listener(|chart, event: &ScrollEvent, _, cx| {
                let d = event.delta.pixel_delta(px(24.));
                if d.x.abs() > d.y.abs() && chart.drag.is_none() {
                    let axis = chart.view.axes(chart.bounds).time;
                    chart.view.center += axis.value(0.) - axis.value(d.x.into());
                } else {
                    chart.zoom(
                        chart.local(event.position),
                        (-f64::from(f32::from(d.y)) * 0.004).exp(),
                    );
                }
                cx.notify();
            }))
            .on_pinch(cx.listener(|chart, e: &PinchEvent, _, cx| {
                chart.zoom(chart.local(e.position), (-f64::from(e.delta)).exp());
                cx.notify();
            }))
    }
}

#[cfg(test)]
mod tests {
    use super::{Chart, Direction};
    use gpui::{Bounds, point, px, size};
    #[test]
    fn wide_draw_and_invalid_drag_keep_the_last_valid_price() {
        let mut c = Chart::example();
        c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(860.), px(440.)));
        c.zoom((400., 220.), 4.);
        c.tool = Some(Direction::Long);
        c.begin((112., 200.));
        c.finish((680., 130.));
        let mark = c.drawings.snapshot()[0];
        assert!(mark.end_ms - mark.start_ms > 100 * super::HOUR);
        c.begin((400., 130.));
        c.update_drag((400., 160.));
        let edited = c.drawings.snapshot()[0];
        assert!(edited.take_profit < mark.take_profit);
        c.finish((400., 245.));
        assert_eq!(c.drawings.snapshot(), vec![edited]);
    }
    #[test]
    fn draw_edit_zoom_replay_both_directions() {
        for direction in [Direction::Long, Direction::Short] {
            let mut chart = Chart::example();
            chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(860.), px(440.)));
            chart.tool = Some(direction);
            chart.begin((200., 200.));
            chart.finish((490., 120.));
            let mark = chart.drawings.snapshot()[0];
            let axes = chart.view.axes(chart.bounds);
            let y = axes.price.at(mark.take_profit as f64);
            chart.begin((360., y));
            chart.finish((360., y - 24.));
            assert!(chart.drawings.snapshot()[0].take_profit > mark.take_profit);
            chart.zoom((260., 140.), 0.5);
            let after = chart.view.axes(chart.bounds);
            assert!((axes.time.value(260.) - after.time.value(260.)).abs() < 1.);
            chart.locate(mark);
            assert_eq!(chart.history, Some(mark));
            chart.restore();
            assert_eq!(chart.view.axes(chart.bounds).time, after.time);
            assert_ne!(chart.drawings.snapshot()[0], mark);
        }
    }
}
