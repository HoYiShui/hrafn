use crate::annotation::{Annotation, Direction, Drawings, Grip, HOUR};
use ely_charts::Linear;
use ely_finance::Candle;
use gpui::*;
use jiff::Timestamp;

mod plot;
mod viewport;
pub use viewport::Settings;
use viewport::{Axes, View};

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
    Pan,
    Price,
    Time,
    Draw(Direction),
    Edit(usize, Annotation, Grip),
}

pub struct Chart {
    pub bars: Vec<Candle>,
    pub as_of_ms: i64,
    pub drawings: Drawings,
    pub tool: Option<Direction>,
    pub history: Option<Annotation>,
    pub settings: Settings,
    view: View,
    original: Option<View>,
    bounds: Bounds<Pixels>,
    hover: Option<(f32, f32)>,
    drag: Option<(Drag, (f32, f32), Axes)>,
}

impl Chart {
    pub fn new(bars: Vec<Candle>, as_of_ms: i64) -> Self {
        Self {
            settings: Settings::default(),
            view: View::default(),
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
        let (start, end) = (mark.start_ms as f64, mark.end_ms as f64);
        let center = (start + end) / 2.;
        let half = ((end - start) * 1.125).max(12. * HOUR as f64);
        let mid = (mark.take_profit + mark.stop_loss) as f64 / 2.;
        let pad = ((mark.take_profit - mark.stop_loss).abs() as f64 * 0.9).max(12.);
        self.view = View {
            time: Some((center - half, center + half)),
            price: Some((mid - pad, mid + pad)),
        };
    }
    #[cfg(test)]
    pub fn restore(&mut self) {
        self.history = None;
        if let Some(v) = self.original.take() {
            self.view = v;
        }
        self.cancel();
    }
    pub fn clear_pointer(&mut self) {
        self.drag = None;
        self.hover = None;
    }
    pub fn cancel(&mut self) {
        self.clear_pointer();
        self.tool = None;
    }
    pub fn reset(&mut self) {
        self.cancel();
        if let Some(mark) = self.history {
            self.locate(mark);
        } else {
            self.view = View::default();
            self.settings.auto_scale = true;
        }
    }
    fn local(&self, p: Point<Pixels>) -> (f32, f32) {
        (
            (p.x - self.bounds.origin.x).into(),
            (p.y - self.bounds.origin.y).into(),
        )
    }
    fn hit_drawing(&self, axes: Axes, pos: (f32, f32)) -> Option<(usize, Grip)> {
        let d = &self.drawings;
        d.selected
            .into_iter()
            .chain((0..d.marks.len()).rev())
            .find_map(|i| axes.hit(d.marks[i], pos).map(|grip| (i, grip)))
    }
    fn begin(&mut self, pos: (f32, f32)) {
        let axes = self.axes();
        let drag = if pos.0 > axes.time.range.1 {
            Drag::Price
        } else if pos.1 > axes.price.range.0 {
            Drag::Time
        } else if !axes.contains(pos) {
            return;
        } else if self.history.is_some() {
            Drag::Pan
        } else if let Some(direction) = self.tool {
            Drag::Draw(direction)
        } else {
            let hit = self.hit_drawing(axes, pos);
            let d = &mut self.drawings;
            d.selected = hit.map(|(i, _)| i);
            match hit {
                Some((i, g)) => Drag::Edit(i, d.marks[i], g),
                None => Drag::Pan,
            }
        };
        self.drag = Some((drag, pos, axes));
    }
    fn preview(&self, pos: (f32, f32)) -> Option<Annotation> {
        let (Drag::Draw(direction), (x, y), a) = self.drag? else {
            return None;
        };
        let entry = a.price.value(y).round() as i64;
        let start = a.time.value(x).round() as i64;
        let end = if (x - pos.0).abs() < 12. {
            start + ((a.time.domain.1 - a.time.domain.0) * 0.28) as i64
        } else {
            a.time.value(pos.0).round() as i64
        };
        let gain = if (y - pos.1).abs() < 12. {
            (a.price.domain.1 - a.price.domain.0) * 0.20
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
        let Some((drag, (x0, y0), axes)) = self.drag else {
            return;
        };
        let dt = axes.time.value(x) - axes.time.value(x0);
        let dp = axes.price.value(y) - axes.price.value(y0);
        match drag {
            Drag::Pan => {
                if dt != 0. || self.view.time.is_some() {
                    let (start, end) = axes.time.domain;
                    self.shift_time((start - dt, end - dt));
                }
                if self.view.price.is_some() {
                    let (low, high) = axes.price.domain;
                    self.view.price = Some((low - dp, high - dp));
                }
            }
            Drag::Price if y == y0 && self.view.price.is_none() => (),
            Drag::Time if x == x0 && self.view.time.is_none() => (),
            Drag::Price => self.scale_price(
                axes,
                (axes.price.range.0 + axes.price.range.1) / 2.,
                (f64::from(y - y0) * 0.006).exp(),
            ),
            Drag::Time => {
                self.scale_time(axes, axes.time.range.1, (f64::from(x - x0) * 0.005).exp())
            }
            Drag::Edit(i, base, g) => {
                if let Some(mark) = base.shifted(g, dt.round() as i64, dp.round() as i64) {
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
    fn cursor(&self) -> CursorStyle {
        let Some(pos) = self.hover else {
            return CursorStyle::Crosshair;
        };
        let axes = self.axes();
        if let Some((drag, _, _)) = self.drag {
            return match drag {
                Drag::Pan | Drag::Edit(_, _, Grip::Body) => CursorStyle::ClosedHand,
                Drag::Price | Drag::Edit(_, _, Grip::Profit | Grip::Stop | Grip::Entry) => {
                    CursorStyle::ResizeUpDown
                }
                Drag::Time | Drag::Edit(_, _, Grip::Start | Grip::End) => {
                    CursorStyle::ResizeLeftRight
                }
                Drag::Draw(_) => CursorStyle::Crosshair,
            };
        }
        if pos.0 > axes.time.range.1 {
            return CursorStyle::ResizeUpDown;
        }
        if pos.1 > axes.price.range.0 {
            return CursorStyle::ResizeLeftRight;
        }
        if self.history.is_none()
            && self.tool.is_none()
            && axes.contains(pos)
            && let Some((_, grip)) = self.hit_drawing(axes, pos)
        {
            return match grip {
                Grip::Start | Grip::End => CursorStyle::ResizeLeftRight,
                Grip::Body => CursorStyle::OpenHand,
                _ => CursorStyle::ResizeUpDown,
            };
        }
        CursorStyle::Crosshair
    }
}

impl Render for Chart {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let left = MouseButton::Left;
        self.plot()
            .id("candles")
            .cursor(self.cursor())
            .child(ely_charts::measure(cx.entity(), |chart| &mut chart.bounds))
            .on_mouse_down(
                left,
                cx.listener(|chart, e: &MouseDownEvent, _, cx| {
                    if e.click_count == 2 {
                        let pos = chart.local(e.position);
                        let axes = chart.axes();
                        if chart.history.is_none() && pos.0 > axes.time.range.1 {
                            chart.view.price = None;
                            chart.settings.auto_scale = true;
                        } else {
                            chart.reset();
                        }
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
                    let axis = chart.axes().time;
                    let delta = axis.value(0.) - axis.value(d.x.into());
                    chart.shift_time((axis.domain.0 + delta, axis.domain.1 + delta));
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
    fn chart_for_tests() -> Chart {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        chart
    }

    #[test]
    fn latest_fits_visible_candles_and_leaves_space_after_the_last_bar() {
        let mut c = chart_for_tests();
        c.bars[0].high = 140000.;
        let a = c.axes();
        let end = c.bars.last().unwrap().time.as_millisecond() as f64;
        assert!((a.spacing() - 10.).abs() < 0.01);
        assert!((a.time.range.1 - a.time.at(end)) > 48.);
        assert!(a.price.domain.1 < 140000.);
        c.begin((75., 220.));
        c.finish((620., 220.));
        assert!(c.axes().price.domain.1 > 140000.);
        c.reset();
        assert_eq!(a.time, c.axes().time);
        assert_eq!(a.price, c.axes().price);
    }

    #[test]
    fn zoom_stays_on_a_drawing_in_the_right_margin() {
        let mut c = chart_for_tests();
        c.begin((510., 240.));
        c.finish((210., 240.));
        c.tool = Some(Direction::Long);
        c.begin((600., 200.));
        c.finish((700., 125.));
        let mark = c.drawings.snapshot()[0];
        assert!(mark.start_ms > c.as_of_ms);
        let t = c.axes().time.value(650.);
        c.zoom((650., 180.), 0.2);
        assert!((c.axes().time.value(650.) - t).abs() < 1.);
        // At 5x the right handle is outside the plot, but it remains reachable by panning.
        assert!((c.axes().time.at(mark.start_ms as f64) - 400.).abs() < 0.01);
        assert!((c.axes().time.at(mark.end_ms as f64) - 900.).abs() < 0.01);
        c.begin((320., 320.));
        c.finish((170., 320.));
        assert!((c.axes().time.at(mark.end_ms as f64) - 750.).abs() < 0.01);
    }

    #[test]
    fn horizontal_motion_on_the_price_axis_keeps_auto_scale() {
        let mut c = chart_for_tests();
        c.begin((860., 220.));
        c.finish((870., 220.));
        assert!(c.settings.auto_scale);
        assert!(c.view.price.is_none());
    }

    #[test]
    fn axis_drags_are_not_drawings_and_manual_zoom_keeps_both_anchors() {
        let mut c = chart_for_tests();
        c.tool = Some(Direction::Short);
        let a = c.axes();
        c.begin((860., 220.));
        c.finish((860., 130.));
        assert!(!c.settings.auto_scale);
        assert_eq!(c.axes().time, a.time);
        assert!(c.axes().price.domain.1 < a.price.domain.1);
        let fixed = c.axes().price;
        c.begin((550., 460.));
        c.finish((360., 460.));
        assert_eq!(c.axes().price, fixed);
        assert!(c.axes().spacing() > a.spacing());
        assert!(c.drawings.marks.is_empty());
        let before = c.axes();
        c.zoom((385., 155.), 0.65);
        let after = c.axes();
        assert!((after.time.value(385.) - before.time.value(385.)).abs() < 1.);
        assert!((after.price.value(155.) - before.price.value(155.)).abs() < 0.01);
        c.apply_settings(Default::default());
        assert_eq!(c.axes().time, after.time);
        assert!(c.view.price.is_none());
        assert!(c.settings.auto_scale);
    }

    #[test]
    fn editing_freezes_the_scale_then_fits_the_mark_and_history_restores_the_view() {
        let mut c = chart_for_tests();
        c.tool = Some(Direction::Long);
        c.begin((250., 230.));
        c.finish((530., 110.));
        let sent = c.drawings.snapshot()[0];
        let a = c.axes();
        c.begin((390., a.price.at(sent.take_profit as f64)));
        c.update_drag((390., 29.));
        assert_eq!(a.price, c.axes().price);
        c.finish((390., 29.));
        let edited = c.drawings.snapshot()[0];
        assert!(edited.take_profit > sent.take_profit);
        assert!(c.axes().price.domain.1 > edited.take_profit as f64);
        let live = c.axes();
        c.locate(sent);
        c.begin((420., 220.));
        c.finish((480., 180.));
        c.zoom((470., 210.), 0.75);
        c.reset();
        assert_eq!(c.history, Some(sent));
        c.restore();
        assert_eq!(c.axes().time, live.time);
        assert_eq!(c.axes().price, live.price);
        assert_eq!(c.drawings.snapshot(), vec![edited]);
    }

    #[test]
    fn history_uses_sent_prices_and_restores_manual_domains_after_a_resize() {
        let mut chart = chart_for_tests();
        chart.tool = Some(Direction::Long);
        chart.begin((250., 230.));
        chart.finish((530., 110.));
        let sent = chart.drawings.snapshot()[0];
        let axes = chart.axes();
        let x = axes.time.at((sent.start_ms + sent.end_ms) as f64 / 2.);
        let y = axes.price.at(sent.entry as f64);
        chart.begin((x, y));
        chart.finish((x, y + 18.));
        chart.zoom((320., 180.), 0.6);
        chart.apply_settings(super::Settings {
            auto_scale: false,
            ..chart.settings
        });
        let live = chart.axes();
        let edited = chart.drawings.snapshot()[0];
        assert_ne!(edited.entry, sent.entry);

        chart.locate(sent);
        chart.bounds.size = size(px(384.), px(320.));
        assert_eq!(chart.history, Some(sent));
        let historical = chart.axes();
        assert!(historical.contains((
            historical.time.at(sent.start_ms as f64),
            historical.price.at(sent.take_profit as f64)
        )));
        chart.zoom((140., 170.), 0.7);
        chart.locate(sent);
        chart.restore();
        assert_eq!(chart.axes().time.domain, live.time.domain);
        assert_eq!(chart.axes().price.domain, live.price.domain);
        assert!(!chart.settings.auto_scale);
        assert_eq!(chart.drawings.snapshot(), vec![edited]);
    }

    #[test]
    fn one_draw_gesture_attaches_one_mark_even_if_release_repeats() {
        let mut chart = chart_for_tests();
        chart.tool = Some(Direction::Long);
        chart.begin((240., 220.));
        chart.update_drag((500., 130.));
        chart.finish((500., 130.));
        chart.finish((500., 130.));
        let first = chart.drawings.snapshot()[0];
        assert_eq!(chart.drawings.marks.as_slice(), &[first]);
        assert_eq!(chart.drawings.snapshot(), vec![first]);

        chart.tool = Some(Direction::Short);
        chart.begin((570., 210.));
        chart.finish((700., 300.));
        let marks = chart.drawings.snapshot();
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[0], first);
        assert_eq!(marks[1].direction, Direction::Short);
    }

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
            let axes = chart.axes();
            let y = axes.price.at(mark.take_profit as f64);
            chart.begin((360., y));
            chart.finish((360., y - 24.));
            assert!(chart.drawings.snapshot()[0].take_profit > mark.take_profit);
            chart.zoom((260., 140.), 0.5);
            let after = chart.axes();
            assert!((axes.time.value(260.) - after.time.value(260.)).abs() < 1.);
            chart.locate(mark);
            assert_eq!(chart.history, Some(mark));
            chart.restore();
            assert_eq!(chart.axes().time, after.time);
            assert_ne!(chart.drawings.snapshot()[0], mark);
        }
    }
}
