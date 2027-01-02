use crate::annotation::{Annotation, Drawings, Grip, HOUR, Instrument, Tool};
use ely_charts::Linear;
use ely_finance::Candle;
use gpui::*;
use jiff::{Timestamp, tz::TimeZone};

mod drawing;
mod drawing_controls;
mod fill_layer;
mod indicators;
pub(crate) use indicators::IndicatorSettings;
mod market;
mod persistence;
pub(crate) use persistence::ChartPreferences;
mod plot;
mod price_axis;
pub(crate) use price_axis::PriceScaleMode;
mod time_axis;
mod viewport;
use drawing::{Anchor, Edit, Measurement};

pub(crate) fn adjustment_changes(original: Annotation, adjusted: Annotation) -> Vec<String> {
    let direction_change = match (original, adjusted) {
        (Annotation::Position(before), Annotation::Position(after))
            if before.direction != after.direction =>
        {
            Some(format!(
                "方向 {} → {}",
                before.direction.label(),
                after.direction.label()
            ))
        }
        _ => None,
    };
    direction_change
        .into_iter()
        .chain(
            drawing::coordinate_fields(original)
                .into_iter()
                .zip(drawing::coordinate_fields(adjusted))
                .filter(|((_, before), (_, after))| before != after)
                .map(|((name, before), (_, after))| format!("{name} {before} → {after}")),
        )
        .collect()
}
pub use viewport::Settings;
pub(crate) use viewport::TimeRange;
use viewport::{Axes, View};

#[derive(Clone, Copy)]
enum Drag {
    Pan,
    Price,
    Time,
    Draw(Tool),
    Edit(Edit),
    Adjust(crate::annotation::AgentSource),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AgentMark {
    pub dialogue: bool,
    pub can_adjust: bool,
    pub drawing_ref: uuid::Uuid,
    pub revision: u64,
    pub annotation: Annotation,
    pub selected: bool,
}

impl AgentMark {
    fn get_adjustment_source(&self) -> Option<crate::annotation::AgentSource> {
        (self.dialogue && self.can_adjust).then_some(crate::annotation::AgentSource {
            drawing_ref: self.drawing_ref,
            revision: self.revision,
            original: self.annotation,
        })
    }
}

pub(crate) struct AgentMarkClicked(pub uuid::Uuid, pub u64);

impl EventEmitter<AgentMarkClicked> for Chart {}

pub(crate) struct ChartActivated;
pub(crate) struct ChartPointer(pub Option<i64>);
impl EventEmitter<ChartActivated> for Chart {}
impl EventEmitter<ChartPointer> for Chart {}

pub struct Chart {
    pub bars: Vec<Candle>,
    forming: Option<Candle>,
    pub as_of_ms: i64,
    pub interval_ms: i64,
    pub instrument: Instrument,
    pub drawings: Drawings,
    // Distinguish explicit undo from dragging back to the same geometry.
    pub(crate) drawing_undo_generation: u64,
    pub tool: Option<Tool>,
    pub history: Option<Annotation>,
    pub(crate) history_original: Option<Annotation>,
    pub(crate) hide_original: bool,
    pub(crate) hide_adjusted: bool,
    pub(crate) agent_marks: Vec<AgentMark>,
    pub(crate) fills: fill_layer::FillLayer,
    pub(crate) replaying: bool,
    pub(crate) sample_window: Option<(i64, i64)>,
    pub settings: Settings,
    pub show_ema: bool,
    pub show_volume: bool,
    pub(crate) indicators: IndicatorSettings,
    price_scale_mode: PriceScaleMode,
    time_zone: TimeZone,
    view: View,
    original: Option<View>,
    bounds: Bounds<Pixels>,
    hover: Option<(f32, f32)>,
    drag: Option<(Drag, (f32, f32), Axes)>,
    measurement: Option<Measurement>,
    fibonacci_start: Option<Anchor>,
    channel_baseline: Option<Annotation>,
    pub(crate) drawing_error: Option<&'static str>,
    controls: drawing_controls::DrawingControls,
    pub(crate) can_edit_drawings: bool,
    pub(crate) linked_cursor: Option<(gpui::EntityId, i64)>,
    pub(crate) located_time_ms: Option<i64>,
    pub(crate) located_close_ms: Option<i64>,
    pub(crate) warmup: Option<crate::api::CandleWarmup>,
    pub(crate) warmup_loading: bool,
    warmup_backfill_count: usize,
}

impl Chart {
    pub fn new(bars: Vec<Candle>, as_of_ms: i64) -> Self {
        Self {
            settings: Settings::default(),
            price_scale_mode: PriceScaleMode::Linear,
            time_zone: TimeZone::system(),
            view: View::default(),
            bars,
            forming: None,
            as_of_ms,
            interval_ms: HOUR,
            instrument: Instrument::default(),
            show_ema: true,
            show_volume: false,
            indicators: IndicatorSettings::default(),
            drawings: Drawings::default(),
            drawing_undo_generation: 0,
            tool: None,
            history: None,
            history_original: None,
            hide_original: false,
            hide_adjusted: false,
            agent_marks: Vec::new(),
            fills: fill_layer::FillLayer::default(),
            replaying: false,
            sample_window: None,
            original: None,
            bounds: Bounds::default(),
            hover: None,
            drag: None,
            measurement: None,
            fibonacci_start: None,
            channel_baseline: None,
            drawing_error: None,
            controls: drawing_controls::DrawingControls::default(),
            can_edit_drawings: true,
            linked_cursor: None,
            located_time_ms: None,
            located_close_ms: None,
            warmup: None,
            warmup_loading: false,
            warmup_backfill_count: 0,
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
        let tail: Vec<_> = (0..120)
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
                    35. + (close - open).abs() * 0.72,
                )
            })
            .collect();
        // Work backwards from the original sample so its OHLC values stay unchanged.
        let mut warmup = Vec::with_capacity(420);
        close = tail[0].open;
        for i in 121..=420 {
            let open = close - (sample() - 192.);
            let time = Timestamp::from_millisecond(end - i * HOUR).unwrap();
            warmup.push(Candle::new(
                time,
                (
                    open,
                    open.max(close) + sample() * 0.5,
                    open.min(close) - sample() * 0.5,
                    close,
                ),
                35. + (close - open).abs() * 0.72,
            ));
            close = open;
        }
        warmup.reverse();
        warmup.extend(tail);
        Self::new(warmup, end)
    }
    pub fn locate(&mut self, mark: Annotation) {
        self.locate_snapshot(mark, None);
    }

    pub(crate) fn locate_snapshot(&mut self, mark: Annotation, viewport: Option<(i64, i64)>) {
        self.original.get_or_insert(self.view);
        self.history = Some(mark);
        self.reveal_annotation_in_viewport(mark, viewport);
    }

    pub(crate) fn reveal_annotation(&mut self, mark: Annotation) {
        self.reveal_annotation_in_viewport(mark, None);
    }

    fn reveal_annotation_in_viewport(&mut self, mark: Annotation, viewport: Option<(i64, i64)>) {
        self.cancel();
        let original = self.history_original.unwrap_or(mark);
        let time = if let Some((start, end)) = viewport {
            (start as f64, end as f64)
        } else {
            let start = mark.start_ms().min(original.start_ms()) as f64;
            let end = mark.end_ms().max(original.end_ms()) as f64;
            let center = (start + end) / 2.;
            let half = ((end - start) * 1.125).max(12. * self.interval_ms.max(1) as f64);
            (center - half, center + half)
        };
        let scale = if self.price_scale_mode == PriceScaleMode::Log {
            price_axis::PriceScale::Log
        } else {
            price_axis::PriceScale::Linear
        };
        let extent = |mark: Annotation| {
            viewport::annotation_price_extent(mark, time, scale).unwrap_or_else(|| {
                let (low, high) = mark.price_range();
                (low.as_f64(), high.as_f64())
            })
        };
        let (low, high) = extent(mark);
        let (low, high) = if let Some(original) = self.history_original {
            let (min, max) = extent(original);
            (low.min(min), high.max(max))
        } else {
            (low, high)
        };
        let (low, high, margin) = self.visible_candle_prices(time).map_or(
            (low, high, 0.4),
            |(candle_low, candle_high)| {
                let candle_low = if scale == price_axis::PriceScale::Log && candle_low <= 0. {
                    low
                } else {
                    candle_low
                };
                (low.min(candle_low), high.max(candle_high), 0.12)
            },
        );
        let resolution = scale.step_at(high, self.price_resolution((low, high)));
        let (low, high) = (scale.coordinate(low), scale.coordinate(high));
        let pad = ((high - low) * margin).max(12. * resolution);
        let price = (scale.price(low - pad), scale.price(high + pad));
        self.view = View {
            time: Some(time),
            price: Some(price),
        };
        self.settings.auto_scale = false;
    }
    #[cfg(test)]
    pub fn restore(&mut self) {
        self.history = None;
        if let Some(v) = self.original.take() {
            self.view = v;
            self.settings.auto_scale = v.price.is_none();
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
        self.measurement = None;
        self.fibonacci_start = None;
        self.channel_baseline = None;
        self.drawing_error = None;
        self.controls.close();
    }

    pub fn select_tool(&mut self, tool: Option<Tool>) {
        self.cancel();
        if self.history.is_none() && self.can_edit_drawings {
            self.tool = tool;
        }
    }

    pub fn can_undo(&self) -> bool {
        self.history.is_none()
            && (self.fibonacci_start.is_some()
                || self.channel_baseline.is_some()
                || self.drawings.can_undo())
    }

    pub fn can_redo(&self) -> bool {
        self.history.is_none() && self.drawings.can_redo()
    }

    pub fn undo(&mut self) {
        if self.fibonacci_start.take().is_some() || self.channel_baseline.take().is_some() {
            self.clear_pointer();
            self.drawing_error = None;
            return;
        }
        if self.can_undo() {
            self.cancel();
            self.drawings.undo();
            self.drawing_undo_generation += 1;
            self.clear_hidden_selection();
        }
    }

    pub fn redo(&mut self) {
        if self.can_redo() {
            self.cancel();
            self.drawings.redo();
            self.clear_hidden_selection();
        }
    }

    pub(crate) fn get_agent_draft_drawing(
        &self,
        source: crate::annotation::AgentSource,
    ) -> Option<usize> {
        self.drawings
            .agent_copy(source)
            .filter(|index| self.drawings.attached.contains(index))
    }

    pub(crate) fn adopt_agent_drawing(&mut self, source: crate::annotation::AgentSource) {
        self.hide_adjusted = false;
        if let Some(index) = self.get_agent_draft_drawing(source) {
            self.drawings.selected = Some(index);
            self.reveal_annotation(self.drawings.marks[index]);
        } else {
            self.reveal_annotation(source.original);
            self.drawings
                .apply_agent_drawing(source, source.original, self.instrument);
        }
    }

    pub(crate) fn clear_hidden_selection(&mut self) {
        if self.hide_adjusted
            && self
                .drawings
                .selected
                .is_some_and(|i| self.drawings.agent_source(i).is_some())
        {
            self.drawings.selected = None;
        }
    }

    pub fn remove_selected(&mut self) {
        if let Some(id) = self.drawings.selected
            && self.history.is_none()
            && !self.drawings.is_locked(id)
        {
            self.cancel();
            self.drawings.remove(id);
        }
    }

    pub fn duplicate_selected(&mut self) {
        if let Some(mark) = self
            .drawings
            .selected
            .and_then(|id| self.drawings.marks.get(id).copied())
            && self.history.is_none()
        {
            self.cancel();
            let axes = self.axes();
            let reference = mark.price_range().0;
            let value = reference.as_f64();
            let offset = (axes.price.value(0.) - axes.price.value(12.))
                .max(self.instrument.price_step(value));
            let shift = |direction| {
                let target = self
                    .instrument
                    .round_price(value + direction as f64 * offset)?;
                drawing::shift_mark(
                    mark,
                    Grip::Body,
                    direction * self.interval_ms,
                    target.difference_units(reference),
                    self.instrument,
                )
            };
            let copy = shift(1).or_else(|| shift(-1)).unwrap_or(mark);
            let style = self
                .drawings
                .selected
                .and_then(|i| self.drawings.style(i))
                .cloned()
                .unwrap_or_default();
            self.drawings.add_with_style(copy, style);
        }
    }

    pub fn toggle_lock(&mut self) {
        if let Some(id) = self.drawings.selected
            && self.history.is_none()
        {
            self.cancel();
            self.drawings.toggle_lock(id);
        }
    }

    pub fn is_selected_locked(&self) -> bool {
        self.history.is_none()
            && self
                .drawings
                .selected
                .is_some_and(|id| self.drawings.is_locked(id))
    }

    pub fn reset(&mut self) {
        self.cancel();
        self.warmup_backfill_count = 0;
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
        let hit = |id: usize| {
            if self.hide_adjusted && d.agent_source(id).is_some() {
                return None;
            }
            let mark = d.marks[id];
            if d.is_text(id) {
                return drawing::text_hit_box(axes, mark, d.style(id)?)
                    .filter(|b| b.contains(&point(px(pos.0), px(pos.1))))
                    .map(|_| (id, Grip::Body));
            }
            let active = d.selected == Some(id);
            let grip = if active && !d.is_locked(id) {
                axes.hit_grip(mark, pos)
            } else {
                None
            };
            grip.or_else(|| axes.hit_mark(mark, pos, active))
                .map(|grip| (id, grip))
        };
        d.selected
            .and_then(hit)
            .or_else(|| (0..d.marks.len()).rev().find_map(hit))
    }

    pub(crate) fn update_agent_marks(&mut self, marks: Vec<AgentMark>) {
        if let Some((Drag::Adjust(source), ..)) = self.drag
            && !marks
                .iter()
                .any(|mark| mark.get_adjustment_source() == Some(source))
        {
            self.drag = None;
        }
        self.agent_marks = marks;
    }

    fn hit_agent_drawing(
        &self,
        axes: Axes,
        pos: (f32, f32),
    ) -> Option<crate::annotation::AgentSource> {
        self.agent_marks
            .iter()
            .filter_map(|mark| {
                let source = mark.get_adjustment_source()?;
                let grip = axes
                    .hit_grip(mark.annotation, pos)
                    .or_else(|| axes.hit_mark(mark.annotation, pos, mark.selected))?;
                let distance = match (mark.annotation, grip) {
                    (_, Grip::Corner { .. } | Grip::Start | Grip::End) => -1.,
                    (Annotation::Horizontal { price, .. }, _) => {
                        (axes.price.at(price.as_f64()) - pos.1).abs()
                    }
                    (_, Grip::Body) => 6.,
                    _ => 0.,
                };
                if self
                    .drawings
                    .agent_copy(source)
                    .is_some_and(|i| self.drawings.is_locked(i))
                {
                    return None;
                }
                Some((source, distance, mark.selected))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1).then(b.2.cmp(&a.2)))
            .map(|hit| hit.0)
    }

    fn begin(&mut self, pos: (f32, f32)) {
        self.drawing_error = None;
        let axes = self.axes();
        let drag = if pos.0 > axes.time.range.1 {
            if !(axes.price.range.1..=axes.price.range.0).contains(&pos.1) {
                return;
            }
            Drag::Price
        } else if pos.1 > axes.price.range.0 && pos.1 < self.time_axis_y() {
            Drag::Pan
        } else if pos.1 > axes.price.range.0 {
            Drag::Time
        } else if !axes.contains(pos) {
            return;
        } else if self.history.is_some() || !self.can_edit_drawings {
            Drag::Pan
        } else if let Some(tool) = self.tool {
            Drag::Draw(tool)
        } else {
            let hit = self.hit_drawing(axes, pos);
            if hit.is_none()
                && let Some(source) = self.hit_agent_drawing(axes, pos)
            {
                self.drag = Some((Drag::Adjust(source), pos, axes));
                return;
            }
            self.measurement = None;
            let d = &mut self.drawings;
            d.selected = hit.map(|(i, _)| i);
            match hit {
                Some((id, grip)) if !d.is_locked(id) => {
                    Drag::Edit(Edit::new(id, d.marks[id], grip))
                }
                _ => Drag::Pan,
            }
        };
        self.drag = Some((drag, pos, axes));
    }

    fn preview(&self, pos: (f32, f32)) -> Option<Annotation> {
        if let Some(baseline) = self.channel_baseline {
            return self
                .preview_channel(self.axes(), baseline, pos)
                .or(Some(baseline));
        }
        if let Some(start) = self.fibonacci_start {
            return self.preview_fibonacci(self.axes(), start, pos);
        }
        match self.drag {
            Some((Drag::Adjust(source), from, axes)) => {
                self.preview_agent_drawing(source, axes, from, pos)
            }
            Some((Drag::Draw(tool), from, axes)) if tool != Tool::Text => {
                self.preview_drawing(tool, axes, from, pos)
            }
            None if self.history.is_none() && self.tool == Some(Tool::Horizontal) => {
                let axes = self.axes();
                if axes.contains(pos) {
                    self.preview_drawing(Tool::Horizontal, axes, pos, pos)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    fn displayed_mark(&self, id: usize) -> Annotation {
        match self.drag {
            Some((Drag::Edit(edit), ..)) if edit.id == id => edit.preview,
            Some((Drag::Edit(edit), ..)) => self
                .drawings
                .channel_preview(edit.id, edit.preview, self.instrument)
                .filter(|(i, _)| *i == id)
                .map_or(self.drawings.marks[id], |(_, mark)| mark),
            _ => self.drawings.marks[id],
        }
    }

    fn displayed_measurement(&self) -> Option<Measurement> {
        match self.drag {
            Some((Drag::Draw(Tool::Measure), from, axes)) => self.measure(axes, from, self.hover?),
            _ => self.measurement,
        }
    }
    fn update_drag(&mut self, (x, y): (f32, f32)) {
        let Some((drag, (x0, y0), axes)) = self.drag else {
            return;
        };
        let dt = axes.time.value(x) - axes.time.value(x0);
        match drag {
            Drag::Pan => {
                if dt != 0. || self.view.time.is_some() {
                    let (start, end) = axes.time.domain;
                    self.shift_time((start - dt, end - dt));
                }
                if y0 <= axes.price.range.0 && self.view.price.is_some() {
                    self.view.price = Some(axes.price.pan_domain(y0, y));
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
            Drag::Edit(mut edit) => {
                let next = self.update_edit(edit, axes, (x0, y0), (x, y));
                if let Annotation::Position(position) = edit.base {
                    self.drawing_error = next.is_none().then(|| position.direction.price_order());
                    edit.preview = next.unwrap_or(edit.base);
                } else if matches!(edit.base, Annotation::Channel(_))
                    || self.drawings.channel_partner(edit.id).is_some()
                {
                    let next = next.filter(|mark| {
                        self.drawings.channel_partner(edit.id).is_none()
                            || self
                                .drawings
                                .channel_preview(edit.id, *mark, self.instrument)
                                .is_some()
                    });
                    self.drawing_error = next
                        .is_none()
                        .then_some("通道需要有效的价格和非零宽度，两边须可移动");
                    edit.preview = next.unwrap_or(edit.base);
                } else if let Some(mark) = next {
                    edit.preview = mark;
                }
                self.drag = Some((Drag::Edit(edit), (x0, y0), axes));
            }
            Drag::Draw(_) | Drag::Adjust(_) => {}
        }
    }

    pub(crate) fn has_fibonacci_start(&self) -> bool {
        self.fibonacci_start.is_some()
    }

    pub(crate) fn has_channel_baseline(&self) -> bool {
        self.channel_baseline.is_some()
    }

    fn commit_drawing(&mut self, mark: Annotation) {
        // Repeat gestures reuse a personal drawing; Agent copies carry their own provenance.
        if let Some(i) = self
            .drawings
            .marks
            .iter()
            .enumerate()
            .rposition(|(i, old)| {
                *old == mark && !self.drawings.is_text(i) && self.drawings.agent_source(i).is_none()
            })
        {
            self.drawings.selected = Some(i);
            self.drawings.attach(i);
        } else {
            self.drawings.add(mark);
        }
        self.tool = None;
    }

    fn place_fibonacci_anchor(&mut self, axes: Axes, pos: (f32, f32)) {
        if let Some(start) = self.fibonacci_start {
            if let Some(mark) = self.preview_fibonacci(axes, start, pos) {
                self.fibonacci_start = None;
                self.commit_drawing(mark);
            } else {
                self.drawing_error = Some("第二点需与第一点的时间和价格不同");
            }
        } else {
            self.fibonacci_start = self.anchor_at(axes, pos).filter(|a| a.ms > 0);
        }
    }

    fn finish(&mut self, pos: (f32, f32)) {
        if let Some((Drag::Draw(Tool::Fibonacci), from, axes)) = self.drag {
            self.drag = None;
            if axes.contains(pos) && (pos.0 - from.0).hypot(pos.1 - from.1) <= 5. {
                self.place_fibonacci_anchor(axes, pos);
            }
            return;
        }
        if let Some((Drag::Draw(Tool::Channel), from, axes)) = self.drag {
            self.drag = None;
            if let Some(baseline) = self.channel_baseline {
                if axes.contains(pos) && (pos.0 - from.0).hypot(pos.1 - from.1) <= 5. {
                    if let Some(mark) = self.preview_channel(axes, baseline, pos) {
                        self.channel_baseline = None;
                        self.commit_drawing(mark);
                    } else {
                        self.drawing_error = Some("请点击离开基准边的有效价位，通道宽度必须大于零");
                    }
                }
            } else {
                self.channel_baseline =
                    self.preview_drawing(Tool::Channel, axes, from, axes.clamp_point(pos));
                if self.channel_baseline.is_none() {
                    self.drawing_error = Some("请拖动基准边，起止时间必须不同");
                }
            }
            return;
        }
        let pos = match self.drag {
            Some((Drag::Draw(_) | Drag::Edit(_), _, axes)) => axes.clamp_point(pos),
            _ => pos,
        };
        self.update_drag(pos);
        let Some((drag, from, axes)) = self.drag.take() else {
            return;
        };
        match drag {
            Drag::Adjust(source) if self.can_edit_drawings && self.history.is_none() => {
                if self.hit_agent_drawing(axes, from) == Some(source)
                    && let Some(mark) = self.preview_agent_drawing(source, axes, from, pos)
                {
                    self.hide_adjusted = false;
                    self.drawings
                        .apply_agent_drawing(source, mark, self.instrument);
                }
            }
            Drag::Edit(edit) if self.drawings.marks.get(edit.id) == Some(&edit.base) => {
                self.drawings
                    .replace(edit.id, edit.preview, self.instrument);
            }
            Drag::Draw(Tool::Measure) => {
                self.measurement = self.measure(axes, from, pos);
                if self.measurement.is_some() {
                    self.tool = None;
                }
            }
            Drag::Draw(Tool::Text) => {
                if let Some(mark) = self.preview_drawing(Tool::Text, axes, from, pos) {
                    self.drawings.add_with_style(
                        mark,
                        crate::annotation::DrawingStyle {
                            text_only: true,
                            ..Default::default()
                        },
                    );
                    self.tool = None;
                }
            }
            Drag::Draw(tool) => {
                if let Some(mark) = self.preview_drawing(tool, axes, from, pos) {
                    self.commit_drawing(mark);
                } else if let Tool::Position(direction) = tool {
                    self.drawing_error = Some(direction.price_order());
                }
            }
            _ => {}
        }
    }
    fn cursor(&self) -> CursorStyle {
        let Some(pos) = self.hover else {
            return CursorStyle::Crosshair;
        };
        let axes = self.axes();
        if let Some((drag, _, _)) = self.drag {
            return match drag {
                Drag::Pan
                | Drag::Edit(Edit {
                    grip: Grip::Body, ..
                }) => CursorStyle::ClosedHand,
                Drag::Price
                | Drag::Adjust(_)
                | Drag::Edit(Edit {
                    grip: Grip::Profit | Grip::Stop | Grip::Entry | Grip::ChannelWidth,
                    ..
                }) => CursorStyle::ResizeUpDown,
                Drag::Time
                | Drag::Edit(Edit {
                    grip: Grip::Start | Grip::End,
                    ..
                }) => CursorStyle::ResizeLeftRight,
                Drag::Draw(_)
                | Drag::Edit(Edit {
                    grip: Grip::Corner { .. },
                    ..
                }) => CursorStyle::Crosshair,
            };
        }
        if pos.0 > axes.time.range.1 {
            return if (axes.price.range.1..=axes.price.range.0).contains(&pos.1) {
                CursorStyle::ResizeUpDown
            } else {
                CursorStyle::Arrow
            };
        }
        if pos.1 > axes.price.range.0 && pos.1 < self.time_axis_y() {
            return CursorStyle::Crosshair;
        }
        if pos.1 > axes.price.range.0 {
            return CursorStyle::ResizeLeftRight;
        }
        if self.history.is_none()
            && self.tool.is_none()
            && axes.contains(pos)
            && let Some((id, grip)) = self.hit_drawing(axes, pos)
        {
            if self.drawings.is_locked(id) {
                return CursorStyle::Arrow;
            }
            return match grip {
                Grip::Start | Grip::End => CursorStyle::ResizeLeftRight,
                Grip::ChannelWidth => CursorStyle::ResizeUpDown,
                Grip::Body => CursorStyle::OpenHand,
                Grip::Corner { .. } => CursorStyle::Crosshair,
                _ => CursorStyle::ResizeUpDown,
            };
        }
        if self.can_edit_drawings
            && self.history.is_none()
            && self.tool.is_none()
            && axes.contains(pos)
            && self.hit_agent_drawing(axes, pos).is_some()
        {
            return CursorStyle::ResizeUpDown;
        }
        CursorStyle::Crosshair
    }
}

impl Render for Chart {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let left = MouseButton::Left;
        let focus = self
            .controls
            .focus
            .get_or_insert_with(|| cx.focus_handle())
            .clone();
        self.plot(cx)
            .id("candles")
            .track_focus(&focus)
            .on_key_down(cx.listener(Self::drawing_key_down))
            .child(self.drawing_overlays(cx))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|chart, e: &MouseDownEvent, window, cx| {
                    cx.emit(ChartActivated);
                    if chart.can_edit_drawings && chart.history.is_none() {
                        chart.focus_drawing_controls(window, cx);
                        chart.open_drawing_menu(chart.local(e.position));
                        cx.notify();
                    }
                }),
            )
            .cursor(self.cursor())
            .child(ely_charts::measure(cx.entity(), |chart| &mut chart.bounds))
            .on_mouse_down(
                left,
                cx.listener(|chart, e: &MouseDownEvent, window, cx| {
                    cx.emit(ChartActivated);
                    chart.focus_drawing_controls(window, cx);
                    chart.controls.close();
                    let pos = chart.local(e.position);
                    let axes = chart.axes();
                    if e.click_count == 2
                        && chart.history.is_none()
                        && pos.1 >= chart.time_axis_y()
                        && pos.0 <= axes.time.range.1
                    {
                        chart.view.time = None;
                    } else if e.click_count == 2
                        && pos.0 > axes.time.range.1
                        && chart.history.is_none()
                    {
                        if (axes.price.range.1..=axes.price.range.0).contains(&pos.1) {
                            chart.set_auto_scale(true);
                        }
                    } else if e.click_count == 2 && chart.tool.is_none() {
                        if chart.can_edit_drawings
                            && chart.history.is_none()
                            && axes.contains(pos)
                            && let Some((id, _)) = chart.hit_drawing(axes, pos)
                        {
                            chart.drawings.selected = Some(id);
                            chart.open_drawing_properties(false, window, cx);
                        } else {
                            chart.reset();
                        }
                    } else {
                        chart.begin(pos);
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
                cx.emit(ChartPointer(chart.pointer_time()));
                cx.notify();
            }))
            .on_mouse_up(
                left,
                cx.listener(|chart, e: &MouseUpEvent, window, cx| {
                    let has_text_tool = chart.tool == Some(Tool::Text);
                    let pos = chart.local(e.position);
                    chart.finish(pos);
                    chart.hover = Some(pos);
                    if has_text_tool && chart.tool.is_none() {
                        chart.open_drawing_properties(true, window, cx);
                    }
                    cx.emit(ChartPointer(chart.pointer_time()));
                    cx.notify();
                }),
            )
            .on_mouse_up_out(
                left,
                cx.listener(|chart, e: &MouseUpEvent, _, cx| {
                    // A gesture started here owns its release even over another pane.
                    // Cancelling the tool or switching sessions already clears the drag.
                    if chart.drag.is_some() {
                        chart.finish(chart.local(e.position));
                        chart.clear_pointer();
                        cx.emit(ChartPointer(None));
                        cx.notify();
                    }
                }),
            )
            .on_hover(cx.listener(|chart, inside: &bool, _, cx| {
                if !inside {
                    chart.hover = None;
                    cx.emit(ChartPointer(None));
                    cx.notify();
                }
            }))
            .on_scroll(cx.listener(|chart, event: &ScrollEvent, _, cx| {
                cx.emit(ChartActivated);
                let pos = chart.local(event.position);
                let d = event.delta.pixel_delta(px(24.));
                if d.x.abs() > d.y.abs() && chart.drag.is_none() {
                    let axis = chart.axes().time;
                    let delta = axis.value(0.) - axis.value(d.x.into());
                    chart.shift_time((axis.domain.0 + delta, axis.domain.1 + delta));
                } else {
                    // A 60 px outward scroll reduces candle spacing by 6%.
                    // Compose in log space so split events and their inverses agree.
                    let factor = 0.94_f64.powf(f64::from(f32::from(d.y)) / 60.);
                    chart.zoom(pos, factor);
                }
                chart.hover = Some(pos);
                cx.emit(ChartPointer(chart.pointer_time()));
                cx.notify();
            }))
            .on_pinch(cx.listener(|chart, e: &PinchEvent, _, cx| {
                cx.emit(ChartActivated);
                let pos = chart.local(e.position);
                chart.zoom(pos, (-f64::from(e.delta)).exp());
                chart.hover = Some(pos);
                cx.emit(ChartPointer(chart.pointer_time()));
                cx.notify();
            }))
    }
}

#[cfg(test)]
mod tests {
    use super::{Annotation, Chart, HOUR, Tool};
    use crate::annotation::{Direction, Instrument, Position, Price};
    use gpui::{Bounds, point, px, size};

    fn position(mark: Annotation) -> Position {
        let Annotation::Position(position) = mark else {
            panic!("expected position drawing");
        };
        position
    }
    fn chart_for_tests() -> Chart {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        chart
    }

    #[test]
    fn adjustment_requires_a_visible_unchanged_dialogue_line_and_vertical_motion() {
        let mut c = chart_for_tests();
        let a = c.axes();
        let price = c.instrument.round_price(a.price.value(200.)).unwrap();
        let origin = Annotation::Horizontal {
            start_ms: c.as_of_ms - HOUR,
            price,
        };
        let from = (100., a.price.at(price.as_f64()));
        let to = (120., from.1 - 40.);
        c.agent_marks.push(super::AgentMark {
            dialogue: false,
            can_adjust: true,
            drawing_ref: uuid::Uuid::new_v4(),
            revision: 5,
            annotation: origin,
            selected: false,
        });
        c.begin(from);
        c.finish(to);
        assert!(c.drawings.snapshot().is_empty());
        c.reset();
        c.agent_marks[0].dialogue = true;
        let mut marks = c.agent_marks.clone();
        marks[0].can_adjust = false;
        c.update_agent_marks(marks.clone());
        c.begin(from);
        assert!(c.preview(to).is_none());
        c.finish(to);
        assert!(c.drawings.snapshot().is_empty());
        c.reset();
        marks[0].can_adjust = true;
        c.update_agent_marks(marks.clone());
        c.begin(from);
        assert!(c.preview(to).is_some());
        marks[0].can_adjust = false;
        c.update_agent_marks(marks.clone());
        marks[0].can_adjust = true;
        c.update_agent_marks(marks);
        c.finish(to);
        assert!(c.drawings.snapshot().is_empty());
        c.reset();
        for end in [from, (300., from.1 + 1.), (-1., 60.)] {
            c.begin(from);
            c.finish(end);
        }
        c.begin(from);
        assert!(c.preview(to).is_some());
        c.agent_marks[0].revision += 1;
        c.finish(to);
        assert!(!c.can_undo());
        c.begin(from);
        c.finish(to);
        let source = c.drawings.agent_source(0).unwrap();
        assert_eq!(source.revision, 6);
        assert_eq!(source.original, origin);
        assert_eq!(c.agent_marks[0].annotation, origin);
        assert_eq!(c.drawings.marks[0].start_ms(), origin.start_ms());
        c.drawings.toggle_lock(0);
        let before = c.drawings.snapshot();
        c.begin(from);
        c.finish((100., 120.));
        assert_eq!(c.drawings.snapshot(), before);
    }

    #[test]
    fn adopting_the_same_revision_reselects_the_hidden_draft_adjustment() {
        let mut chart = chart_for_tests();
        let level = |price| Annotation::Horizontal {
            start_ms: 1_735_686_000_000,
            price: Instrument::Btc.round_price(price).unwrap(),
        };
        let source = crate::annotation::AgentSource {
            drawing_ref: uuid::Uuid::new_v4(),
            revision: 2,
            original: level(94_000.),
        };
        chart.adopt_agent_drawing(source);
        let drawing_id = chart.drawings.drawing_id(0).unwrap();
        let adjusted = level(93_800.);
        chart.drawings.replace(0, adjusted, chart.instrument);
        chart.hide_adjusted = true;
        chart.clear_hidden_selection();

        chart.adopt_agent_drawing(source);
        assert_eq!(chart.drawings.marks, [adjusted]);
        assert_eq!(chart.drawings.drawing_id(0), Some(drawing_id));
        assert_eq!(chart.drawings.agent_source(0), Some(source));
        assert_eq!(chart.drawings.attached, [0]);
        assert_eq!(chart.drawings.selected, Some(0));
        assert!(!chart.hide_adjusted);

        let next = crate::annotation::AgentSource {
            revision: 3,
            original: level(94_100.),
            ..source
        };
        chart.adopt_agent_drawing(next);
        assert_eq!(chart.drawings.marks, [adjusted, next.original]);
        assert_eq!(chart.drawings.agent_source(0), Some(source));
        assert_eq!(chart.drawings.agent_source(1), Some(next));

        chart.drawings.detach(0);
        chart.adopt_agent_drawing(source);
        assert_eq!(chart.drawings.marks, [source.original, next.original]);
        assert_eq!(chart.drawings.drawing_id(0), Some(drawing_id));
        assert_eq!(chart.drawings.attached, [1, 0]);
    }

    #[test]
    fn creating_a_personal_line_keeps_a_coincident_agent_copy_separate() {
        for hide_adjusted in [true, false] {
            let mut chart = chart_for_tests();
            let mark = Annotation::Horizontal {
                start_ms: 1_735_686_000_000,
                price: Instrument::Btc.round_price(94_000.).unwrap(),
            };
            let source = crate::annotation::AgentSource {
                drawing_ref: uuid::Uuid::new_v4(),
                revision: 2,
                original: mark,
            };
            chart.adopt_agent_drawing(source);
            chart.drawings.detach(0);
            chart.hide_adjusted = hide_adjusted;
            chart.clear_hidden_selection();

            chart.commit_drawing(mark);
            chart.commit_drawing(mark);
            assert_eq!(chart.drawings.marks, [mark, mark]);
            assert_eq!(chart.drawings.agent_source(0), Some(source));
            assert_eq!(chart.drawings.agent_source(1), None);
            assert_eq!(chart.drawings.selected, Some(1));
            assert_eq!(chart.drawings.attached, [1]);
            assert_eq!(chart.hide_adjusted, hide_adjusted);
        }
    }

    #[test]
    fn latest_fits_visible_candles_and_leaves_space_after_the_last_bar() {
        let mut c = chart_for_tests();
        let outside = c.bars.len() - 125;
        c.bars[outside].high = 140000.;
        let a = c.axes();
        let end = c.bars.last().unwrap().time.as_millisecond() as f64;
        assert!((a.spacing() - 6.5).abs() < 0.01);
        assert!((a.time.range.1 - a.time.at(end) - a.time.range.1 * 0.15).abs() < 0.01);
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
        c.select_tool(Some(Tool::Position(Direction::Long)));
        c.begin((600., 200.));
        c.finish((700., 125.));
        let mark = c.drawings.snapshot()[0];
        assert!(mark.start_ms() > c.as_of_ms);
        let t = c.axes().time.value(650.);
        c.zoom((650., 180.), 0.2);
        assert!((c.axes().time.value(650.) - t).abs() < 1.);
        // At 5x the right handle is outside the plot, but it remains reachable by panning.
        assert!((c.axes().time.at(mark.start_ms() as f64) - 400.).abs() < 0.01);
        assert!((c.axes().time.at(mark.end_ms() as f64) - 900.).abs() < 0.01);
        c.begin((320., 320.));
        c.finish((170., 320.));
        assert!((c.axes().time.at(mark.end_ms() as f64) - 750.).abs() < 0.01);
    }

    #[test]
    fn oscillator_gutters_and_utc_corner_do_not_scale_price_or_move_drawings() {
        let mut c = chart_for_tests();
        c.indicators.atr = true;
        c.indicators.macd = true;
        c.indicators.rsi = true;
        let axes = c.axes();
        let right = axes.time.range.1 + 15.;
        let before = c.preferences();
        for y in [axes.price.range.0 + 15., c.time_axis_y() + 10.] {
            c.begin((right, y));
            c.finish((right, y - 40.));
            c.zoom((right, y), 0.75);
            assert_eq!(c.preferences(), before);
        }
        c.begin((300., axes.price.range.0 + 10.));
        c.finish((350., axes.price.range.0 + 20.));
        assert!(c.visible_range_ms().0 < axes.time.domain.0 as i64);
        assert!(c.view.price.is_none() && c.drawings.marks.is_empty());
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
        c.select_tool(Some(Tool::Position(Direction::Short)));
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
    fn locating_a_mark_switches_auto_off_until_refitted_or_restored() {
        let mut chart = chart_for_tests();
        let mark = Annotation::Horizontal {
            start_ms: chart.as_of_ms - HOUR,
            price: Price::from_dollars(50_000),
        };
        assert!(chart.is_auto_scale());
        chart.reveal_annotation(mark);
        assert!(chart.view.price.is_some());
        assert!(!chart.is_auto_scale());
        chart.set_auto_scale(true);
        assert!(chart.view.price.is_none());

        chart.locate(mark);
        assert!(!chart.is_auto_scale());
        chart.set_auto_scale(true);
        assert!(chart.axes().price.domain.0 < mark.price_range().0.as_f64());
        let axes = chart.axes();
        chart.zoom(
            (
                axes.time.range.1 + 10.,
                axes.price.range.0.midpoint(axes.price.range.1),
            ),
            0.8,
        );
        assert!(!chart.is_auto_scale());
        chart.restore();
        assert!(chart.is_auto_scale());
        assert!(chart.view.price.is_none());
    }

    #[test]
    fn editing_freezes_the_scale_then_fits_the_mark_and_history_restores_the_view() {
        let mut c = chart_for_tests();
        c.select_tool(Some(Tool::Position(Direction::Long)));
        c.begin((250., 230.));
        c.finish((530., 110.));
        let sent = c.drawings.snapshot()[0];
        let a = c.axes();
        c.begin((390., a.price.at(position(sent).take_profit.as_f64())));
        c.update_drag((390., 29.));
        assert_eq!(a.price, c.axes().price);
        c.finish((390., 29.));
        let edited = c.drawings.snapshot()[0];
        assert!(position(edited).take_profit > position(sent).take_profit);
        assert!(c.axes().price.domain.1 > position(edited).take_profit.as_f64());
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
        chart.select_tool(Some(Tool::Position(Direction::Long)));
        chart.begin((250., 230.));
        chart.finish((530., 110.));
        let sent = chart.drawings.snapshot()[0];
        let axes = chart.axes();
        let x = axes.time.at(sent.start_ms().midpoint(sent.end_ms()) as f64);
        let y = axes.price.at(position(sent).entry.as_f64());
        chart.begin((x, y));
        chart.finish((x, y + 18.));
        chart.zoom((320., 180.), 0.6);
        chart.apply_settings(super::Settings {
            auto_scale: false,
            ..chart.settings
        });
        let live = chart.axes();
        let edited = chart.drawings.snapshot()[0];
        assert_ne!(position(edited).entry, position(sent).entry);

        chart.locate(sent);
        chart.bounds.size = size(px(384.), px(320.));
        assert_eq!(chart.history, Some(sent));
        let historical = chart.axes();
        assert!(historical.contains((
            historical.time.at(sent.start_ms() as f64),
            historical.price.at(position(sent).take_profit.as_f64())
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
        chart.select_tool(Some(Tool::Position(Direction::Long)));
        chart.begin((240., 220.));
        chart.update_drag((500., 130.));
        chart.finish((500., 130.));
        chart.finish((500., 130.));
        let first = chart.drawings.snapshot()[0];
        assert_eq!(chart.drawings.marks.as_slice(), &[first]);
        assert_eq!(chart.drawings.snapshot(), vec![first]);

        chart.select_tool(Some(Tool::Position(Direction::Short)));
        chart.begin((570., 210.));
        chart.finish((700., 300.));
        let marks = chart.drawings.snapshot();
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[0], first);
        assert_eq!(position(marks[1]).direction, Direction::Short);
    }

    #[test]
    fn position_r_tracks_each_grip_before_release_and_preserves_sent_levels() {
        for direction in [Direction::Long, Direction::Short] {
            for (grip, offset, expected) in [
                (super::Grip::Profit, 1_005., "1.01R"),
                (super::Grip::Stop, -500., "4.00R"),
                (super::Grip::Entry, 500., "1.00R"),
            ] {
                let mut chart = chart_for_tests();
                chart.settings.magnet = false;
                chart.view.price = Some((47_000., 53_000.));
                let axes = chart.axes();
                let y = |delta| axes.price.at(50_000. + direction.sign() as f64 * delta);
                chart.select_tool(Some(Tool::Position(direction)));
                chart.begin((240., y(0.)));
                chart.finish((490., y(2_000.)));
                let sent = chart.drawings.snapshot()[0];
                let from = super::drawing::grip_point(chart.axes(), sent, grip);
                let to = (from.0, y(offset));
                chart.begin(from);
                chart.update_drag(to);
                let preview = chart.displayed_mark(0);
                assert_eq!(position(preview).reward_risk_label(), expected);
                assert_eq!(chart.drawings.snapshot(), [sent]);
                chart.finish(to);
                assert_eq!(chart.drawings.snapshot(), [preview]);
                chart.undo();
                assert_eq!(chart.drawings.snapshot(), [sent]);
                chart.redo();
                chart.locate(sent);
                assert_eq!(
                    position(chart.history.unwrap()).reward_risk_label(),
                    "2.00R"
                );
                chart.restore();
                assert_eq!(chart.drawings.snapshot(), [preview]);
            }
        }
    }

    #[test]
    fn position_keeps_the_dragged_target_and_rejects_crossing_entry() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.view.price = Some((47_000., 53_000.));
        let axes = chart.axes();
        let entry = axes.price.at(50_000.);
        let target = axes.price.at(52_010.);
        chart.select_tool(Some(Tool::Position(Direction::Long)));
        chart.begin((240., entry));
        chart.finish((490., axes.price.at(49_000.)));
        assert!(chart.drawings.snapshot().is_empty());
        assert_eq!(chart.drawing_error, Some(Direction::Long.price_order()));

        chart.begin((240., entry));
        chart.finish((490., target));
        let original = chart.drawings.snapshot()[0];
        assert_eq!(position(original).take_profit.to_string(), "52010");
        assert_eq!(position(original).stop_loss.to_string(), "48995");
        let from = super::drawing::grip_point(chart.axes(), original, super::Grip::Profit);
        chart.begin(from);
        chart.update_drag((from.0, from.1 + 20.));
        assert_ne!(chart.displayed_mark(0), original);
        chart.finish((from.0, chart.axes().price.at(49_000.)));
        assert_eq!(chart.drawings.snapshot(), [original]);
        assert_eq!(chart.drawing_error, Some(Direction::Long.price_order()));
        chart.undo();
        assert!(chart.drawings.snapshot().is_empty());
        chart.redo();
        assert_eq!(chart.drawings.snapshot(), [original]);
    }

    #[test]
    fn release_past_the_plot_commits_at_the_edge_unless_cancelled() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.view.price = Some((90_000., 100_000.));
        let axes = chart.axes();
        chart.select_tool(Some(Tool::Trend));
        chart.begin((210., 250.));
        chart.finish((1100., -30.));
        let mark = chart.drawings.marks[0];
        assert_eq!(mark.end_ms(), axes.time.domain.1.round() as i64);
        assert!(matches!(mark, Annotation::Trend { end_price, .. }
            if end_price == Price::from_dollars(100_000)));
        chart.begin((axes.time.range.1, axes.price.range.1));
        chart.finish((1200., 620.));
        assert!(
            matches!(chart.drawings.marks[0], Annotation::Trend { end_price, .. }
            if end_price == Price::from_dollars(90_000))
        );
        chart.undo();
        assert_eq!(chart.drawings.marks, vec![mark]);
        chart.select_tool(Some(Tool::Rectangle));
        chart.begin((170., 218.));
        chart.cancel();
        chart.finish((1100., -30.));
        assert_eq!(chart.drawings.marks, vec![mark]);
    }

    #[test]
    fn wide_draw_and_invalid_drag_keep_the_original_price() {
        let mut c = Chart::example();
        c.bounds = Bounds::new(point(px(0.), px(0.)), size(px(860.), px(440.)));
        c.zoom((400., 220.), 4.);
        c.select_tool(Some(Tool::Position(Direction::Long)));
        c.begin((112., 200.));
        c.finish((680., 130.));
        let mark = c.drawings.snapshot()[0];
        assert!(mark.end_ms() - mark.start_ms() > 100 * HOUR);
        let y = c.axes().price.at(position(mark).take_profit.as_f64());
        c.begin((400., y));
        c.update_drag((400., y + 30.));
        let edited = c.displayed_mark(0);
        assert!(position(edited).take_profit < position(mark).take_profit);
        assert_eq!(c.drawings.snapshot(), vec![mark]);
        c.finish((400., 245.));
        assert_eq!(c.drawings.snapshot(), vec![mark]);
        assert_eq!(c.drawing_error, Some(Direction::Long.price_order()));
    }
    #[test]
    fn draw_edit_zoom_replay_both_directions() {
        for direction in [Direction::Long, Direction::Short] {
            let mut chart = Chart::example();
            chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(860.), px(440.)));
            chart.select_tool(Some(Tool::Position(direction)));
            chart.begin((200., 200.));
            chart.finish((490., 200. - 80. * direction.sign() as f32));
            let mark = chart.drawings.snapshot()[0];
            let axes = chart.axes();
            let y = axes.price.at(position(mark).take_profit.as_f64());
            chart.begin((360., y));
            chart.finish((360., y - 24.));
            assert!(
                position(chart.drawings.snapshot()[0]).take_profit > position(mark).take_profit
            );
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

    #[test]
    fn horizontal_and_position_edits_are_independent_and_cancel_is_lossless() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.select_tool(Some(Tool::Horizontal));
        chart.begin((300., 360.));
        chart.finish((300., 360.));
        chart.select_tool(Some(Tool::Position(Direction::Short)));
        chart.begin((160., 210.));
        chart.finish((350., 300.));
        let sent = chart.drawings.snapshot();
        assert!(matches!(
            sent.as_slice(),
            [Annotation::Horizontal { .. }, Annotation::Position(_)]
        ));

        let y = chart.axes().price.at(sent[0].price_range().0.as_f64());
        chart.begin((480., y));
        chart.update_drag((500., y - 20.));
        assert_eq!(chart.drawings.selected, Some(0));
        assert_ne!(chart.displayed_mark(0), sent[0]);
        assert_eq!(chart.drawings.snapshot(), sent);
        chart.cancel();
        chart.finish((500., y - 20.));
        assert_eq!(chart.drawings.snapshot(), sent);

        chart.begin((480., y));
        chart.finish((500., y - 20.));
        let edited = chart.drawings.snapshot();
        assert_eq!(edited[0].start_ms(), sent[0].start_ms());
        assert_ne!(edited[0], sent[0]);
        assert_eq!(edited[1], sent[1]);
        chart.undo();
        assert_eq!(chart.drawings.snapshot(), sent);
        chart.redo();
        assert_eq!(chart.drawings.snapshot(), edited);

        chart.toggle_lock();
        assert!(chart.is_selected_locked());
        chart.remove_selected();
        assert_eq!(chart.drawings.snapshot(), edited);
        chart.duplicate_selected();
        assert!(!chart.is_selected_locked());
        assert_eq!(chart.drawings.snapshot().len(), 3);
        chart.undo();
        assert!(chart.is_selected_locked());
        chart.toggle_lock();
        chart.remove_selected();
        assert_eq!(chart.drawings.snapshot(), vec![sent[1]]);
        assert!(!chart.can_redo());
    }

    #[test]
    fn selected_support_takes_priority_over_a_later_position_fill() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.select_tool(Some(Tool::Horizontal));
        chart.begin((100., 180.));
        chart.finish((100., 180.));
        chart.select_tool(Some(Tool::Position(Direction::Long)));
        chart.begin((250., 250.));
        chart.finish((500., 120.));
        let before = chart.drawings.snapshot();
        let y = chart.axes().price.at(before[0].price_range().0.as_f64());
        chart.begin((125., y));
        chart.finish((125., y));
        chart.begin((380., y));
        chart.finish((380., y + 15.));
        let after = chart.drawings.snapshot();
        assert_ne!(after[0], before[0]);
        assert_eq!(after[1], before[1]);
    }

    #[test]
    fn unselected_position_accepts_price_level_drags() {
        for grip in [super::Grip::Entry, super::Grip::Profit, super::Grip::Stop] {
            let mut chart = chart_for_tests();
            chart.settings.magnet = false;
            chart.select_tool(Some(Tool::Position(Direction::Long)));
            chart.begin((250., 230.));
            chart.finish((500., 120.));
            chart.drawings.selected = None;
            let before = position(chart.drawings.marks[0]);
            let axes = chart.axes();
            let from = super::drawing::grip_point(axes, Annotation::Position(before), grip);
            chart.begin(from);
            chart.finish((from.0, from.1 - 12.));
            let after = position(chart.drawings.marks[0]);
            assert_eq!(
                (after.start_ms, after.end_ms),
                (before.start_ms, before.end_ms)
            );
            assert_eq!(after.entry > before.entry, grip == super::Grip::Entry);
            assert_eq!(
                after.take_profit > before.take_profit,
                grip == super::Grip::Profit
            );
            assert_eq!(
                after.stop_loss > before.stop_loss,
                grip == super::Grip::Stop
            );
        }
    }

    #[test]
    fn repeated_position_gestures_do_not_duplicate_the_draft() {
        let mut chart = chart_for_tests();
        chart.view.price = Some((90_000., 100_000.));
        let gestures = [
            (Tool::Horizontal, (250., 320.), (250., 320.)),
            (Tool::Position(Direction::Long), (274., 260.), (391., 166.)),
            (Tool::Position(Direction::Short), (416., 140.), (610., 212.)),
        ];
        for _ in 0..2 {
            for (tool, start, end) in gestures {
                chart.select_tool(Some(tool));
                chart.begin(start);
                chart.finish(end);
                chart.finish(end);
            }
            assert_eq!(chart.drawings.marks.len(), 3);
            assert_eq!(chart.drawings.attached, vec![0, 1, 2]);
        }
        chart.duplicate_selected();
        assert_eq!(chart.drawings.attached.len(), 4);
        assert_ne!(chart.drawings.marks[2], chart.drawings.marks[3]);
    }

    #[test]
    fn price_handles_snap_at_cursor_and_short_drags_span_one_candle() {
        let mut chart = chart_for_tests();
        chart.view.price = Some((90_000., 100_000.));
        let axes = chart.axes();
        let index = chart.bars.len() - 55;
        let ms = chart.bars[index].time.as_millisecond();
        for b in &mut chart.bars {
            b.open = 90_200.;
            b.close = 90_300.;
            b.high = 90_500.;
            b.low = 90_100.;
        }
        chart.bars[index].high = 97_100.;
        let x = axes.time.at(ms as f64);
        let base = Annotation::Position(Position {
            direction: Direction::Long,
            start_ms: ms - 4 * HOUR,
            end_ms: ms + 34 * HOUR,
            entry: Price::from_dollars(95_000),
            take_profit: Price::from_dollars(96_000),
            stop_loss: Price::from_dollars(94_200),
        });
        let edit = super::drawing::Edit::new(0, base, super::Grip::Profit);
        let updated = chart
            .update_edit(
                edit,
                axes,
                (x, axes.price.at(96_000.)),
                (x, axes.price.at(97_150.)),
            )
            .unwrap();
        assert_eq!(position(updated).take_profit, Price::from_dollars(97_100));
        for tool in [Tool::Trend, Tool::Rectangle] {
            let mark = chart
                .preview_drawing(tool, axes, (x, 210.), (x + 1., 230.))
                .unwrap();
            assert_eq!(mark.end_ms() - mark.start_ms(), chart.interval_ms);
        }
    }

    #[test]
    fn direct_adjustments_preserve_each_published_geometry_and_attachment_index() {
        for tool in [
            Tool::Trend,
            Tool::Rectangle,
            Tool::Position(Direction::Short),
        ] {
            let mut chart = chart_for_tests();
            chart.settings.magnet = false;
            let axes = chart.axes();
            let (from, to) = if tool == Tool::Position(Direction::Short) {
                // A short stop starts half the target span above entry. Leave room to drag it up.
                let entry = axes.price.range.1 + 100.;
                ((140., entry), (360., entry + 130.))
            } else {
                ((140., 270.), (360., 140.))
            };
            let original = chart.preview_drawing(tool, axes, from, to).unwrap();
            let id = uuid::Uuid::new_v4();
            chart.agent_marks.push(super::AgentMark {
                dialogue: true,
                can_adjust: true,
                drawing_ref: id,
                revision: 9,
                annotation: original,
                selected: false,
            });
            let grip = if matches!(tool, Tool::Position(_)) {
                super::Grip::Stop
            } else {
                super::Grip::Corner {
                    time: true,
                    price: true,
                }
            };
            let from = super::drawing::grip_point(chart.axes(), original, grip);
            assert!(
                chart.axes().contains(from),
                "grip {grip:?} at {from:?} outside price pane for {original:?}"
            );
            chart.begin(from);
            assert!(
                matches!(chart.drag, Some((super::Drag::Adjust(_), _, _))),
                "missed grip {grip:?} on {original:?}"
            );
            let destination = (from.0 + 24., from.1 - 20.);
            assert!(axes.contains(destination));
            if matches!(tool, Tool::Position(_)) {
                chart.finish((destination.0, axes.price.range.1 - 1.));
                assert!(chart.drawings.marks.is_empty());
                chart.begin(from);
            }
            chart.finish(destination);
            assert_eq!(
                chart.drawings.marks.len(),
                1,
                "failed to adjust {original:?} with {grip:?} at {from:?}"
            );
            let adjusted = chart.drawings.marks[0];
            assert_ne!(adjusted, original);
            assert_eq!(chart.agent_marks[0].annotation, original);
            assert_eq!(adjusted.start_ms(), original.start_ms());
            let changes = super::adjustment_changes(original, adjusted);
            if matches!(tool, Tool::Position(_)) {
                assert_eq!(changes.len(), 1);
                assert!(changes[0].starts_with("止损"));
            } else {
                assert_eq!(changes.len(), 2);
            }
            chart.undo();
            assert!(chart.drawings.snapshot().is_empty());
            chart.redo();
            let mut discussion =
                crate::api::Discussion::btc(chart.as_of_ms, chart.drawings.snapshot());
            discussion.record_adjustments(&chart.drawings);
            assert_eq!(discussion.annotations, [adjusted]);
            let reference = &discussion.adjustments[0];
            assert_eq!(
                (
                    reference.annotation_index,
                    reference.drawing_ref,
                    reference.revision
                ),
                (0, id, 9)
            );
        }
    }

    #[test]
    fn log_rectangle_body_drag_moves_each_edge_by_the_pointer_delta() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.set_price_scale_mode(super::PriceScaleMode::Log);
        chart.set_auto_scale(false);
        chart.view.price = Some((50., 800.));
        let axes = chart.axes();
        let mark = Annotation::Rectangle {
            start_ms: axes.time.value(200.).round() as i64,
            end_ms: axes.time.value(600.).round() as i64,
            start_price: Price::from_dollars(100),
            end_price: Price::from_dollars(400),
        };
        chart.drawings.add(mark);
        chart.begin((400., axes.price.at(400.)));
        chart.finish((400., axes.price.at(600.)));
        let moved = chart.drawings.marks[0];
        assert_eq!(moved.start_ms(), mark.start_ms());
        assert_eq!(moved.end_ms(), mark.end_ms());
        assert_eq!(
            moved.price_range(),
            (Price::from_dollars(150), Price::from_dollars(600))
        );
    }

    #[test]
    fn log_channel_width_click_places_the_other_rail_at_the_pointer() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.set_price_scale_mode(super::PriceScaleMode::Log);
        chart.set_auto_scale(false);
        chart.view.price = Some((25., 800.));
        let axes = chart.axes();
        let start_ms = axes.time.value(200.).round() as i64;
        let end_ms = axes.time.value(600.).round() as i64;
        let trend = Annotation::Trend {
            start_ms,
            end_ms,
            start_price: Price::from_dollars(100),
            end_price: Price::from_dollars(400),
        };
        let x = axes.time.at(start_ms.midpoint(end_ms) as f64);
        assert!(
            chart
                .preview_channel(axes, trend, (x, axes.price.at(200.)))
                .is_none()
        );
        for (start, end, index) in [(200., 500., 1), (50., 350., 0)] {
            let y = axes.price.at(start).midpoint(axes.price.at(end));
            let Some(Annotation::Channel(channel)) = chart.preview_channel(axes, trend, (x, y))
            else {
                panic!("expected a channel through the width click");
            };
            let rails = channel.rails();
            assert_eq!(rails[1 - index], trend);
            let (low, high) = rails[index].price_range();
            assert_eq!((low.as_f64(), high.as_f64()), (start, end));
            let rail_midpoint = axes
                .price
                .at(low.as_f64())
                .midpoint(axes.price.at(high.as_f64()));
            assert!((rail_midpoint - y).abs() < 0.01);
        }
    }

    #[test]
    fn trend_and_rectangle_endpoints_move_without_moving_the_opposite_anchor() {
        let mut chart = chart_for_tests();
        chart.settings.magnet = false;
        chart.select_tool(Some(Tool::Trend));
        chart.begin((380., 145.));
        chart.finish((150., 270.));
        let start = chart.drawings.marks[0];
        let Annotation::Trend {
            start_ms,
            end_ms,
            start_price,
            end_price,
        } = start
        else {
            panic!("expected trend");
        };
        assert!(start_ms < end_ms && start_price < end_price);
        let axes = chart.axes();
        let x = axes.time.at(end_ms as f64);
        let y = axes.price.at(end_price.as_f64());
        chart.begin((x, y));
        chart.finish((x + 35., y + 24.));
        let Annotation::Trend {
            start_ms: t0,
            end_ms: t1,
            start_price: p0,
            end_price: p1,
        } = chart.drawings.marks[0]
        else {
            panic!("expected trend");
        };
        assert_eq!((t0, p0), (start_ms, start_price));
        assert!(t1 > end_ms && p1 < end_price);
        let axes = chart.axes();
        let x = axes.time.at(t0.midpoint(t1) as f64);
        let y = axes.price.at(p0.as_f64().midpoint(p1.as_f64()));
        chart.begin((x, y));
        chart.finish((x + 25., y + 12.));
        let moved_trend = chart.drawings.marks[0];
        assert!(moved_trend.start_ms() > t0);
        assert_eq!(moved_trend.end_ms() - moved_trend.start_ms(), t1 - t0);

        chart.select_tool(Some(Tool::Rectangle));
        chart.begin((590., 190.));
        chart.finish((720., 300.));
        let Annotation::Rectangle {
            start_ms,
            end_ms,
            start_price,
            end_price,
        } = chart.drawings.marks[1]
        else {
            panic!("expected rectangle");
        };
        let axes = chart.axes();
        let x = axes.time.at(start_ms as f64);
        let y = axes.price.at(end_price.as_f64());
        chart.begin((x, y));
        chart.finish((x - 28., y + 20.));
        let Annotation::Rectangle {
            start_ms: t0,
            end_ms: t1,
            start_price: p0,
            end_price: p1,
        } = chart.drawings.marks[1]
        else {
            panic!("expected rectangle");
        };
        assert_eq!((t1, p0), (end_ms, start_price));
        assert!(t0 < start_ms && p1 < end_price);
        assert_eq!(chart.drawings.marks[0], moved_trend);
    }

    #[test]
    fn eth_half_tick_stops_round_consistently_across_adjacent_entries() {
        let mut chart = chart_for_tests();
        chart.instrument = Instrument::Eth;
        chart.settings.magnet = false;
        chart.view.price = Some((2999., 3001.));
        let axes = chart.axes();
        for (entry, target, stop) in [
            (3000.1, 3000.4, "3000"),
            (3000.2, 3000.5, "3000.1"),
            (3000.3, 3000.6, "3000.2"),
        ] {
            let mark = chart
                .preview_drawing(
                    Tool::Position(Direction::Long),
                    axes,
                    (200., axes.price.at(entry)),
                    (460., axes.price.at(target)),
                )
                .unwrap();
            let Annotation::Position(position) = mark else {
                unreachable!()
            };
            assert_eq!(position.stop_loss.to_string(), stop);
        }
    }

    #[test]
    fn fractional_drawings_commit_edit_and_round_trip_through_json() {
        use super::{Grip, drawing};

        let mut chart = chart_for_tests();
        chart.instrument = Instrument::Sol;
        chart.settings.magnet = false;
        chart.view.price = Some((8.118, 8.128));
        let axes = chart.axes();
        let price = |value: &str| value.parse::<Price>().unwrap();
        let start = (200., axes.price.at(8.1234));
        let end = (550., axes.price.at(8.1254));
        for (tool, grip, original, edited) in [
            (
                Tool::Horizontal,
                Grip::Corner {
                    time: false,
                    price: false,
                },
                "8.1234",
                "8.1237",
            ),
            (
                Tool::Trend,
                Grip::Corner {
                    time: true,
                    price: true,
                },
                "8.1254",
                "8.1257",
            ),
            (
                Tool::Rectangle,
                Grip::Corner {
                    time: true,
                    price: true,
                },
                "8.1254",
                "8.1257",
            ),
            (
                Tool::Position(Direction::Long),
                Grip::Profit,
                "8.1254",
                "8.1257",
            ),
            (
                Tool::Position(Direction::Short),
                Grip::Profit,
                "8.1214",
                "8.1217",
            ),
        ] {
            chart.drawings = Default::default();
            chart.select_tool(Some(tool));
            chart.begin(start);
            let end = if tool == Tool::Position(Direction::Short) {
                (end.0, axes.price.at(8.1214))
            } else {
                end
            };
            chart.finish(end);
            let mark = chart.drawings.snapshot()[0];
            assert!(mark.is_valid_for(Instrument::Sol));
            assert!(!mark.is_valid_for(Instrument::Eth));
            if let Annotation::Position(p) = mark {
                assert_eq!(p.entry, price("8.1234"));
                assert_eq!(p.reward_risk_label(), "2.00R");
            }
            let from = drawing::grip_point(axes, mark, grip);
            assert_eq!(from.1, axes.price.at(price(original).as_f64()));
            chart.begin(from);
            chart.finish((from.0, axes.price.at(price(edited).as_f64())));
            let updated = chart.drawings.snapshot()[0];
            assert_eq!(
                drawing::grip_point(axes, updated, grip).1,
                axes.price.at(price(edited).as_f64())
            );
            let wire = serde_json::to_string(&updated).unwrap();
            assert_eq!(serde_json::from_str::<Annotation>(&wire).unwrap(), updated);
            assert!(wire.contains(edited));
        }
    }

    #[test]
    fn fractional_snap_and_measure_use_the_same_candle_levels() {
        let mut chart = chart_for_tests();
        chart.instrument = Instrument::Sol;
        chart.view.price = Some((8.119, 8.129));
        let index = chart.bars.len() - 30;
        let bar = &mut chart.bars[index];
        bar.open = 8.1234;
        bar.close = 8.1243;
        bar.low = 8.1213;
        bar.high = 8.1262;
        let ms = bar.time.as_millisecond();
        let axes = chart.axes();
        let x = axes.time.at(ms as f64) + 1.25;
        let start = (x, axes.price.at(8.1213) + 2.);
        let end = (x, axes.price.at(8.1262) - 2.);
        chart.select_tool(Some(Tool::Measure));
        chart.begin(start);
        chart.finish(end);
        let measurement = chart.displayed_measurement().unwrap();
        assert!(chart.drawings.snapshot().is_empty());
        assert_eq!((measurement.start.ms, measurement.end.ms), (ms, ms));
        assert_eq!(measurement.start.price.to_string(), "8.1213");
        assert_eq!(measurement.end.price.to_string(), "8.1262");
        assert_eq!(
            format!(
                "{:+}",
                measurement.end.price.difference(measurement.start.price)
            ),
            "+0.0049"
        );
        assert_eq!(
            format!(
                "{:+}",
                measurement.start.price.difference(measurement.end.price)
            ),
            "-0.0049"
        );
    }

    #[test]
    fn measurement_never_attaches_and_located_horizontal_keeps_candles_in_view() {
        let mut chart = chart_for_tests();
        chart.select_tool(Some(Tool::Horizontal));
        chart.begin((470., 180.));
        chart.finish((470., 180.));
        let mark = chart.drawings.marks[0];
        chart.select_tool(Some(Tool::Measure));
        chart.begin((300., 270.));
        chart.finish((480., 190.));
        assert!(chart.displayed_measurement().is_some());
        assert_eq!(chart.drawings.snapshot(), vec![mark]);
        chart.locate(mark);
        assert!(chart.displayed_measurement().is_none());
        let axes = chart.axes();
        let (low, high) = chart.visible_candle_prices(axes.time.domain).unwrap();
        assert!(axes.price.domain.0 < low && axes.price.domain.1 > high);
        for tool in [
            Tool::Horizontal,
            Tool::Position(Direction::Long),
            Tool::Measure,
        ] {
            chart.select_tool(Some(tool));
            chart.begin((220., 130.));
            chart.finish((430., 200.));
            assert!(chart.tool.is_none());
        }
        chart.undo();
        chart.remove_selected();
        chart.toggle_lock();
        chart.duplicate_selected();
        assert!(!chart.can_undo() && !chart.can_redo());
        assert_eq!(chart.history, Some(mark));
        assert_eq!(chart.drawings.snapshot(), vec![mark]);
    }

    #[test]
    fn spacing_zoom_and_magnetic_distance_scale_with_the_market_interval() {
        for interval in [HOUR / 4, HOUR * 4, HOUR * 24] {
            let mut chart = chart_for_tests();
            chart.interval_ms = interval;
            let end = chart.as_of_ms;
            let count = chart.bars.len() as i64;
            for (i, candle) in chart.bars.iter_mut().enumerate() {
                candle.time =
                    super::Timestamp::from_millisecond(end - (count - i as i64) * interval)
                        .unwrap();
            }
            let a = chart.axes();
            assert!((a.spacing() - 6.5).abs() < 0.01);
            let index = chart.bars.len() - 30;
            let candle = chart.bars[index];
            let x = a.time.at(candle.time.as_millisecond() as f64) + 1.25;
            let y = a.price.at(candle.high) - 2.;
            let snapped = chart
                .preview_drawing(Tool::Horizontal, a, (x, y), (x, y))
                .unwrap();
            assert_eq!(snapped.start_ms(), candle.time.as_millisecond());
            assert_eq!(
                snapped.price_range().0,
                Price::from_dollars(candle.high.round() as i64)
            );
            chart.bars.remove(index);
            let free = chart
                .preview_drawing(Tool::Horizontal, a, (x, y), (x, y))
                .unwrap();
            assert_eq!(free.start_ms(), a.time.value(x).round() as i64);
            assert_eq!(
                free.price_range().0,
                Price::from_dollars(a.price.value(y).round() as i64)
            );
            chart.zoom((x, y), 0.001);
            let a = chart.axes();
            assert_eq!(a.time.domain.1 - a.time.domain.0, (8 * interval) as f64);
        }
    }
}
