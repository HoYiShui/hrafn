use crate::annotation::{Annotation, Grip, Instrument, Price};
use crate::geometry::{grip_anchor, grips, segment_distance, shift_mark};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(C)]
pub struct Command {
    pub kind: u32,
    pub layer: u32,
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub width: f32,
    pub rgba: u32,
}
impl Command {
    pub fn line(layer: u32, from: (f32, f32), to: (f32, f32), width: f32, rgba: u32) -> Self {
        Self {
            kind: 1,
            layer,
            x1: from.0,
            y1: from.1,
            x2: to.0,
            y2: to.1,
            width,
            rgba,
        }
    }
    pub fn rect(layer: u32, from: (f32, f32), to: (f32, f32), rgba: u32) -> Self {
        Self {
            kind: 2,
            ..Self::line(
                layer,
                (from.0.min(to.0), from.1.min(to.1)),
                (from.0.max(to.0), from.1.max(to.1)),
                0.,
                rgba,
            )
        }
    }
    pub fn hit(&self, p: (f32, f32), tolerance: f32) -> bool {
        if self.kind == 2 {
            p.0 >= self.x1 - tolerance
                && p.0 <= self.x2 + tolerance
                && p.1 >= self.y1 - tolerance
                && p.1 <= self.y2 + tolerance
        } else {
            segment_distance(p, (self.x1, self.y1), (self.x2, self.y2)) <= tolerance
        }
    }
}

#[derive(Debug, Deserialize, Clone, Copy)]
pub struct Layout {
    pub width: f32,
    pub height: f32,
    pub low: Price,
    pub high: Price,
    pub start_ms: i64,
    pub end_ms: i64,
}
impl Layout {
    pub fn is_valid(self) -> bool {
        self.width.is_finite()
            && self.height.is_finite()
            && self.width >= 1.
            && self.height >= 1.
            && self.low.as_f64() < self.high.as_f64()
            && self.start_ms >= 0
            && self.end_ms > self.start_ms
    }
    pub fn x(self, ms: i64) -> f32 {
        ((ms as f64 - self.start_ms as f64) / (self.end_ms - self.start_ms) as f64) as f32
            * self.width
    }
    pub fn y(self, p: f64) -> f32 {
        ((self.high.as_f64() - p) / (self.high.as_f64() - self.low.as_f64())) as f32 * self.height
    }
    fn point(self, ms: i64, p: Price) -> (f32, f32) {
        (self.x(ms), self.y(p.as_f64()))
    }
    fn contains(self, x: f32, y: f32) -> bool {
        (0.0..=self.width).contains(&x) && (0.0..=self.height).contains(&y)
    }
    fn clip(self, cmd: &mut Command) -> bool {
        if ![cmd.x1, cmd.x2, cmd.y1, cmd.y2]
            .iter()
            .all(|v| v.is_finite())
        {
            return false;
        }
        if cmd.kind == 2 {
            cmd.x1 = cmd.x1.max(0.);
            cmd.y1 = cmd.y1.max(0.);
            cmd.x2 = cmd.x2.min(self.width);
            cmd.y2 = cmd.y2.min(self.height);
            return cmd.x1 < cmd.x2 && cmd.y1 < cmd.y2;
        }
        let (dx, dy) = (cmd.x2 - cmd.x1, cmd.y2 - cmd.y1);
        let (mut t0, mut t1) = (0.0_f32, 1.0_f32);
        for (p, q) in [
            (-dx, cmd.x1),
            (dx, self.width - cmd.x1),
            (-dy, cmd.y1),
            (dy, self.height - cmd.y1),
        ] {
            if p == 0. {
                if q < 0. {
                    return false;
                }
            } else if p < 0. {
                t0 = t0.max(q / p)
            } else {
                t1 = t1.min(q / p)
            }
            if t0 > t1 {
                return false;
            }
        }
        cmd.x2 = cmd.x1 + t1 * dx;
        cmd.y2 = cmd.y1 + t1 * dy;
        cmd.x1 += t0 * dx;
        cmd.y1 += t0 * dy;
        true
    }
    pub fn draw(self, mark: Annotation, layer: u32, color: u32, out: &mut Vec<Command>) {
        let mut emit = |mut cmd: Command| {
            if self.clip(&mut cmd) {
                out.push(cmd)
            }
        };
        let a = self.x(mark.start_ms());
        let b = self.x(mark.end_ms());
        let line = |p, q| Command::line(layer, p, q, 1.5, color);
        match mark {
            Annotation::Horizontal { price, .. } => {
                let y = self.y(price.as_f64());
                emit(line((0., y), (self.width, y)))
            }
            Annotation::Trend {
                start_price,
                end_price,
                ..
            } => emit(line(
                (a, self.y(start_price.as_f64())),
                (b, self.y(end_price.as_f64())),
            )),
            Annotation::Rectangle {
                start_price,
                end_price,
                ..
            } => {
                let (t, u) = (self.y(start_price.as_f64()), self.y(end_price.as_f64()));
                emit(Command::rect(
                    layer,
                    (a, t),
                    (b, u),
                    color & 0xffffff00 | 32,
                ));
                for x in [a, b] {
                    emit(line((x, t), (x, u)))
                }
                for y in [t, u] {
                    emit(line((a, y), (b, y)))
                }
            }
            Annotation::Position(p) => {
                let entry = self.y(p.entry.as_f64());
                for (price, ink) in [(p.take_profit, 0x16a38444), (p.stop_loss, 0xdc545444)] {
                    let y = self.y(price.as_f64());
                    emit(Command::rect(layer, (a, entry), (b, y), ink));
                    emit(Command::line(layer, (a, y), (b, y), 1., ink | 255));
                }
                emit(line((a, entry), (b, entry)))
            }
            Annotation::Channel(c) => {
                for r in c.rails() {
                    self.draw(r, layer, color, out)
                }
            }
            Annotation::Fibonacci(f) => {
                for (_, _, p) in f.levels() {
                    let y = self.y(p);
                    emit(line((a, y), (self.width, y)))
                }
                emit(line(
                    self.point(f.start_ms, f.start_price),
                    self.point(f.end_ms, f.end_price),
                ))
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Mark {
    pub id: String,
    pub revision: u64,
    pub annotation: Annotation,
}
#[derive(Clone, Debug, Serialize)]
pub struct Edit {
    pub op_id: String,
    pub before: Mark,
    pub annotation: Annotation,
}
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Input {
    Layout(Layout),
    Line {
        id: String,
        revision: u64,
        price: Price,
        start_ms: i64,
    },
    Marks {
        instrument: Instrument,
        items: Vec<Mark>,
    },
    BeginDrag {
        frame: u64,
        x: f32,
        y: f32,
        tolerance: f32,
    },
    Drag {
        x: f32,
        y: f32,
    },
    EndDrag {
        op_id: String,
    },
    Cancel,
}
#[derive(Debug)]
struct Drag {
    index: usize,
    grip: Grip,
    x: f32,
    y: f32,
    preview: Annotation,
}
#[derive(Default)]
pub struct Chart {
    pub version: u64,
    pub commands: Vec<Command>,
    pub layout: Option<Layout>,
    pub items: Vec<Mark>,
    instrument: Instrument,
    drag: Option<Drag>,
    selected: Option<usize>,
}
impl Chart {
    pub fn selection(&self) -> Option<Annotation> {
        self.drag
            .as_ref()
            .map(|d| d.preview)
            .or_else(|| self.items.get(self.selected?).map(|m| m.annotation))
    }
    pub fn is_dragging(&self) -> bool {
        self.drag.is_some()
    }
    fn hit(&self, l: Layout, x: f32, y: f32, tol: f32) -> Option<(usize, Grip)> {
        if !l.contains(x, y) || !tol.is_finite() || tol < 0. {
            return None;
        }
        let mut shapes = vec![];
        for (i, m) in self.items.iter().enumerate().rev() {
            if self.selected == Some(i) {
                let nearest = grips(m.annotation)
                    .iter()
                    .map(|g| {
                        let a = grip_anchor(m.annotation, *g);
                        let (px, py) = l.point(a.ms, a.price);
                        (
                            *g,
                            if l.contains(px, py) {
                                (px - x).hypot(py - y)
                            } else {
                                f32::INFINITY
                            },
                        )
                    })
                    .min_by(|a, b| a.1.total_cmp(&b.1));
                if let Some((g, d)) = nearest
                    && d <= tol
                {
                    return Some((i, g));
                }
            }
            shapes.clear();
            l.draw(m.annotation, 2, 0, &mut shapes);
            if shapes.iter().any(|c| c.hit((x, y), tol)) {
                return Some((i, Grip::Body));
            }
        }
        None
    }
    fn render(&mut self) {
        self.version += 1;
        self.commands.clear();
        let Some(l) = self.layout else { return };
        for (i, item) in self.items.iter().enumerate() {
            if self.selected != Some(i) {
                l.draw(item.annotation, 2, 0x547fdbff, &mut self.commands)
            }
        }
        if let Some(mark) = self.selection() {
            l.draw(
                mark,
                if self.drag.is_some() { 3 } else { 2 },
                0x397beaff,
                &mut self.commands,
            );
            for g in grips(mark) {
                let a = grip_anchor(mark, *g);
                let (x, y) = l.point(a.ms, a.price);
                let mut c = Command::rect(3, (x - 3., y - 3.), (x + 3., y + 3.), 0x397beaff);
                if l.clip(&mut c) {
                    self.commands.push(c)
                }
            }
        }
    }
    pub fn update(&mut self, input: Input) -> Result<Option<Edit>, &'static str> {
        let mut edit = None;
        match input {
            Input::Layout(l) => {
                if !l.is_valid() {
                    return Err("invalid_layout");
                }
                self.layout = Some(l);
                self.drag = None;
            }
            Input::Line {
                id,
                revision,
                price,
                start_ms,
            } => {
                return self.update(Input::Marks {
                    instrument: Instrument::Eth,
                    items: vec![Mark {
                        id,
                        revision,
                        annotation: Annotation::Horizontal { price, start_ms },
                    }],
                });
            }
            Input::Marks { instrument, items } => {
                let mut ids = std::collections::HashSet::new();
                if items.iter().any(|m| {
                    m.id.is_empty() || !ids.insert(&m.id) || !m.annotation.is_valid_for(instrument)
                }) {
                    return Err("invalid_annotation");
                }
                self.instrument = instrument;
                self.items = items;
                self.drag = None;
                self.selected = (self.items.len() == 1).then_some(0);
            }
            Input::BeginDrag {
                frame,
                x,
                y,
                tolerance,
            } => {
                if frame != self.version {
                    return Err("stale_frame");
                }
                if self.drag.is_some() {
                    return Err("already_dragging");
                }
                let l = self.layout.ok_or("missing_layout")?;
                let (index, grip) = self.hit(l, x, y, tolerance).ok_or("miss")?;
                self.selected = Some(index);
                self.drag = Some(Drag {
                    index,
                    grip,
                    x,
                    y,
                    preview: self.items[index].annotation,
                });
            }
            Input::Drag { x, y } => {
                let l = self.layout.ok_or("missing_layout")?;
                let d = self.drag.as_mut().ok_or("not_dragging")?;
                let original = self.items[d.index].annotation;
                let dt = if matches!(original, Annotation::Horizontal { .. }) {
                    0
                } else {
                    (f64::from((x.clamp(0., l.width) - d.x) / l.width)
                        * (l.end_ms - l.start_ms) as f64)
                        .round() as i64
                };
                let dy = f64::from(d.y - y.clamp(0., l.height)) / f64::from(l.height);
                let dp = (dy * l.high.difference_units(l.low) as f64).round() as i128;
                d.preview =
                    shift_mark(original, d.grip, dt, dp, self.instrument).unwrap_or(original);
            }
            Input::EndDrag { op_id } => {
                if op_id.is_empty() {
                    return Err("missing_operation");
                }
                let d = self.drag.take().ok_or("not_dragging")?;
                let item = &mut self.items[d.index];
                if item.annotation != d.preview {
                    edit = Some(Edit {
                        op_id,
                        before: item.clone(),
                        annotation: d.preview,
                    });
                    item.annotation = d.preview;
                }
            }
            Input::Cancel => self.drag = None,
        }
        self.render();
        Ok(edit)
    }
}
