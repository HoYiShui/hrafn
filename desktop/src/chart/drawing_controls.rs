use super::*;
use crate::{
    annotation::{Direction, ParallelChannel, StrokePattern},
    palette::Palette,
};
use ely_core::forms::{InputEvent, TextInput};
use ely_core::primitives::FocusScope;
use gpui::prelude::FluentBuilder;
use uuid::Uuid;

const COLORS: [(&str, u32); 7] = [
    ("蓝", 0x3869c8),
    ("紫", 0x7954b6),
    ("青", 0x087964),
    ("红", 0xbd414b),
    ("橙", 0xb66313),
    ("灰", 0x596375),
    ("黑", 0x202432),
];

#[derive(Clone, Copy, PartialEq)]
enum Panel {
    Color,
    Width,
    Pattern,
    Opacity,
    Menu(Option<(f32, f32)>),
    Layers,
}

#[derive(Clone, Copy)]
enum Command {
    Show(Panel),
    Coordinates,
    Direction(Direction),
    Text,
    Color(Option<u32>),
    Width(u8),
    Pattern(StrokePattern),
    Opacity(u8),
    Select(Uuid),
    Layer(i8),
    Attachment,
    Lock,
    Duplicate,
    Channel,
    ExtendTrend,
    ReverseFibonacci,
    Delete,
    Apply,
    Close,
}

struct Properties {
    id: Uuid,
    focus: FocusHandle,
    fields: Vec<(&'static str, Entity<TextInput>)>,
    is_text: bool,
    direction: Option<Direction>,
    error: Option<&'static str>,
}

impl Properties {
    fn parse_coordinates(
        &self,
        mut original: Annotation,
        instrument: Instrument,
        cx: &App,
    ) -> Result<Annotation, &'static str> {
        if let Annotation::Position(position) = &mut original
            && let Some(direction) = self.direction
        {
            position.direction = direction;
        }
        let values: Vec<_> = self
            .fields
            .iter()
            .map(|(_, input)| input.read(cx).committed())
            .collect();
        drawing::parse_coordinates(original, &values, instrument)
    }
}

#[derive(Default)]
pub(super) struct DrawingControls {
    pub(super) focus: Option<FocusHandle>,
    panel: Option<Panel>,
    properties: Option<Properties>,
}

impl DrawingControls {
    pub(super) fn close(&mut self) {
        self.panel = None;
        self.properties = None;
    }

    pub(super) fn has_properties(&self) -> bool {
        self.properties.is_some()
    }
}

fn surface(p: &Palette) -> Div {
    div()
        .bg(rgb(p.overlay))
        .text_color(rgb(p.text))
        .text_size(px(14.))
        .rounded(px(8.))
        .border_1()
        .border_color(rgb(p.border))
        .shadow_sm()
        .occlude()
        .on_mouse_down(MouseButton::Left, |_, window, cx| {
            window.prevent_default();
            cx.stop_propagation();
        })
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_up(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_move(|_, _, cx| cx.stop_propagation())
        .on_scroll(|_, _, cx| cx.stop_propagation())
}

fn drawing_name(mark: Annotation, text_only: bool) -> &'static str {
    if text_only {
        return "文字";
    }
    match mark {
        Annotation::Horizontal { .. } => "水平线",
        Annotation::Trend { .. } => "趋势线",
        Annotation::Rectangle { .. } => "矩形",
        Annotation::Fibonacci(_) => "斐波那契回撤",
        Annotation::Channel(_) => "平行通道",
        Annotation::Position(p) => p.direction.label(),
    }
}

fn control(
    p: &'static Palette,
    id: impl Into<ElementId>,
    title: impl Into<SharedString>,
    active: bool,
    enabled: bool,
    command: Command,
    cx: &Context<Chart>,
) -> Stateful<Div> {
    let title = title.into();
    window_button_probe!(div(), format!("drawing-control-{title}"))
        .id(id)
        .role(Role::Button)
        .aria_label(title.clone())
        .h(px(28.))
        .px(px(8.))
        .flex()
        .items_center()
        .gap(px(4.))
        .rounded(px(8.))
        .whitespace_nowrap()
        .text_color(rgb(if active { p.accent } else { p.text }))
        .when(active, |b| b.bg(rgb(p.accent_fill)))
        .when(!enabled, |b| {
            b.opacity(0.42)
                .a11y_synthetic_children(|nodes| nodes.parent_node().set_disabled())
        })
        .when(enabled, |b| {
            b.cursor_pointer()
                .hover(|s| s.bg(rgb(p.hover)))
                .on_click(cx.listener(move |chart, _, window, cx| {
                    cx.stop_propagation();
                    chart.apply_drawing_command(command, window, cx);
                }))
        })
        .child(title)
}

impl Chart {
    pub(crate) fn is_drawing_layers_open(&self) -> bool {
        self.controls.panel == Some(Panel::Layers)
    }

    pub(crate) fn toggle_drawing_layers(&mut self) {
        let open = !self.is_drawing_layers_open();
        self.cancel();
        self.controls.panel = open.then_some(Panel::Layers);
    }

    pub(crate) fn focus_drawing_controls(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(focus) = &self.controls.focus {
            window.focus(focus, cx);
        }
    }

    pub(super) fn open_drawing_menu(&mut self, pos: (f32, f32)) {
        let axes = self.axes();
        if !self.can_edit_drawings || self.history.is_some() || !axes.contains(pos) {
            return;
        }
        let hit = self.hit_drawing(axes, pos);
        self.cancel();
        self.drawings.selected = hit.map(|(index, _)| index);
        self.controls.panel = Some(Panel::Menu(Some(pos)));
    }

    pub(super) fn open_drawing_properties(
        &mut self,
        is_text: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(index) = self.drawings.selected else {
            return;
        };
        let Some(id) = self.drawings.drawing_id(index) else {
            return;
        };
        if !self.can_edit_drawings || self.history.is_some() || self.drawings.is_locked(index) {
            return;
        }
        let values = if is_text {
            vec![(
                "图上文字",
                self.drawings
                    .style(index)
                    .map_or_else(String::new, |s| s.text.clone()),
            )]
        } else {
            drawing::coordinate_fields(self.drawings.marks[index])
        };
        let fields: Vec<_> = values
            .into_iter()
            .map(|(label, value)| {
                let input = cx.new(|cx| {
                    let mut input = TextInput::new(window, cx).placeholder(label);
                    input.set_text(value, cx);
                    input
                });
                cx.subscribe_in(
                    &input,
                    window,
                    |chart, _, event: &InputEvent, window, cx| {
                        if *event == InputEvent::Submit {
                            chart.apply_drawing_command(Command::Apply, window, cx);
                        } else if *event == InputEvent::Changed
                            && let Some(properties) = &mut chart.controls.properties
                            && properties.direction.is_some()
                        {
                            properties.error = None;
                            cx.notify();
                        }
                    },
                )
                .detach();
                (label, input)
            })
            .collect();
        let first = fields[0].1.read(cx).focus().clone();
        window.defer(cx, move |window, cx| window.focus(&first, cx));
        self.drawing_error = None;
        self.controls.panel = None;
        let direction = match self.drawings.marks[index] {
            Annotation::Position(mark) if !is_text => Some(mark.direction),
            _ => None,
        };
        self.controls.properties = Some(Properties {
            id,
            focus: cx.focus_handle(),
            fields,
            is_text,
            direction,
            error: None,
        });
        self.hover = None;
    }

    /// Only the chart and its footer follow uncommitted edits. Attachments use saved marks.
    pub(crate) fn selected_preview(&self, cx: &App) -> Option<Annotation> {
        let index = self.drawings.selected?;
        if let Some(properties) = &self.controls.properties
            && properties.direction.is_some()
            && self.drawings.drawing_id(index) == Some(properties.id)
        {
            return properties
                .parse_coordinates(self.drawings.marks[index], self.instrument, cx)
                .ok();
        }
        if self.drawing_error.is_some() && matches!(self.drag, Some((Drag::Edit(_), ..))) {
            return None;
        }
        Some(self.displayed_mark(index))
    }

    fn apply_drawing_properties(&mut self, cx: &App) -> bool {
        let Some(properties) = &mut self.controls.properties else {
            return false;
        };
        let Some(index) = self.drawings.drawing_index(properties.id) else {
            return true;
        };
        if self.drawings.is_locked(index) {
            return true;
        }
        if properties
            .fields
            .iter()
            .any(|(_, input)| input.read(cx).edits().1)
        {
            return false;
        }
        if properties.is_text {
            let mut style = self.drawings.style(index).cloned().unwrap_or_default();
            style.text = properties.fields[0]
                .1
                .read(cx)
                .committed()
                .trim()
                .to_owned();
            self.drawings.update_style(index, style);
        } else {
            match properties.parse_coordinates(self.drawings.marks[index], self.instrument, cx) {
                Ok(mark) => {
                    if !self.drawings.replace(index, mark, self.instrument) {
                        properties.error = Some("请检查通道另一侧的锁定状态和价格精度");
                        return false;
                    }
                }
                Err(error) => {
                    properties.error = Some(error);
                    return false;
                }
            }
        }
        true
    }

    fn parallel_trend(&self, index: usize) -> Option<Annotation> {
        let mark = self.drawings.marks[index];
        let (low, high) = mark.price_range();
        let step = self.instrument.price_step(high.as_f64());
        let (bottom, top) = self.axes().price.domain;
        let distance = (((top - bottom) * 0.1 / step).round().max(1.)) * step;
        let direction = if top - high.as_f64() >= low.as_f64() - bottom {
            1.
        } else {
            -1.
        };
        [direction, -direction].into_iter().find_map(|sign| {
            let shifted = self
                .instrument
                .round_price(high.as_f64() + sign * distance)?;
            let offset = shifted.difference_units(high);
            let edge = drawing::shift_mark(mark, Grip::Body, 0, offset, self.instrument)?;
            (offset != 0 && edge.price_range().0.difference_units(low) == offset).then_some(edge)
        })
    }

    fn extended_trend(&self, index: usize) -> Option<Annotation> {
        let mark = self.drawings.marks[index];
        let channel = match mark {
            Annotation::Channel(c) => Some(c),
            _ => None,
        };
        let Annotation::Trend {
            start_ms,
            end_ms,
            start_price,
            end_price,
        } = channel.map_or(mark, |c| c.rails()[0])
        else {
            return None;
        };
        let right = self.axes().time.domain.1.round() as i64;
        if right <= end_ms {
            return None;
        }
        let slope = end_price.difference(start_price).as_f64() / (end_ms - start_ms) as f64;
        let end_price = self
            .instrument
            .round_price(end_price.as_f64() + slope * (right - end_ms) as f64)?;
        let trend = Annotation::Trend {
            start_ms,
            end_ms: right,
            start_price,
            end_price,
        };
        match channel {
            Some(c) => ParallelChannel::from_trend(trend, c.width(), self.instrument)
                .map(Annotation::Channel),
            None => Some(trend),
        }
    }

    fn apply_drawing_command(
        &mut self,
        command: Command,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_edit_drawings || self.history.is_some() {
            return;
        }
        if matches!(command, Command::Apply) && !self.apply_drawing_properties(cx) {
            cx.notify();
            return;
        }
        if let Command::Direction(direction) = command {
            if let Some(properties) = &mut self.controls.properties
                && let Some(previous) = properties.direction
                && previous != direction
                && properties
                    .fields
                    .iter()
                    .all(|(_, input)| !input.read(cx).edits().1)
            {
                let stop = &properties.fields[1].1;
                let target = &properties.fields[2].1;
                let stop_text = stop.read(cx).committed().to_owned();
                let target_text = target.read(cx).committed().to_owned();
                stop.update(cx, |input, cx| input.set_text(target_text, cx));
                target.update(cx, |input, cx| input.set_text(stop_text, cx));
                properties.direction = Some(direction);
                properties.error = None;
                let entry = properties.fields[0].1.read(cx).focus().clone();
                window.defer(cx, move |window, cx| window.focus(&entry, cx));
                cx.notify();
            }
            return;
        }
        self.focus_drawing_controls(window, cx);
        self.hover = None;
        match command {
            Command::Show(panel) => {
                self.controls.properties = None;
                self.controls.panel = (self.controls.panel != Some(panel)).then_some(panel);
            }
            Command::Coordinates => self.open_drawing_properties(false, window, cx),
            Command::Text => self.open_drawing_properties(true, window, cx),
            Command::Close | Command::Apply => self.controls.close(),
            Command::Duplicate => self.duplicate_selected(),
            Command::Channel => {
                if let Some(i) = self.drawings.selected
                    && !self.drawings.is_locked(i)
                    && self.drawings.channel_partner(i).is_none()
                    && let Some(edge) = self.parallel_trend(i)
                {
                    if self.drawings.agent_source(i).is_some() {
                        // Preserve the adopted trend and its source revision.
                        self.drawings.add_channel(i, edge);
                    } else if let Annotation::Trend { start_price, .. } = self.drawings.marks[i]
                        && let Annotation::Trend {
                            start_price: parallel_price,
                            ..
                        } = edge
                        && let Some(channel) = ParallelChannel::from_trend(
                            self.drawings.marks[i],
                            parallel_price.difference_units(start_price),
                            self.instrument,
                        )
                    {
                        self.drawings.promote_trend_to_channel(i, channel);
                    }
                }
            }
            Command::ExtendTrend => {
                if let Some(i) = self.drawings.selected
                    && !self.drawings.is_locked(i)
                    && let Some(mark) = self.extended_trend(i)
                {
                    self.drawings.replace(i, mark, self.instrument);
                }
            }
            Command::ReverseFibonacci => {
                if let Some(i) = self.drawings.selected
                    && !self.drawings.is_locked(i)
                    && let Annotation::Fibonacci(fib) = self.drawings.marks[i]
                {
                    self.drawings.replace(
                        i,
                        Annotation::Fibonacci(fib.reversed()),
                        self.instrument,
                    );
                }
            }
            Command::Delete => self.remove_selected(),
            Command::Lock => self.toggle_lock(),
            Command::Select(id) => {
                self.drawings.selected = self.drawings.drawing_index(id);
                if self
                    .drawings
                    .selected
                    .is_some_and(|i| self.drawings.agent_source(i).is_some())
                {
                    self.hide_adjusted = false;
                }
            }
            _ => {
                if let Some(i) = self.drawings.selected {
                    let mut style = self.drawings.style(i).cloned().unwrap_or_default();
                    match command {
                        Command::Color(color) => style.color = color,
                        Command::Width(width) => style.width = width,
                        Command::Pattern(pattern) => style.pattern = pattern,
                        Command::Opacity(opacity) => style.opacity = opacity,
                        Command::Attachment => {
                            if self.drawings.attached.contains(&i) {
                                self.drawings.detach(i);
                            } else {
                                self.drawings.attach(i);
                            }
                        }
                        Command::Layer(step) => {
                            let to = i
                                .saturating_add_signed(step as isize)
                                .min(self.drawings.marks.len() - 1);
                            self.drawings.move_to_layer(i, to);
                            cx.notify();
                            return;
                        }
                        _ => unreachable!(),
                    }
                    self.drawings.update_style(i, style);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn drawing_key_down(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(focus) = &self.controls.focus else {
            return;
        };
        let stroke = &event.keystroke;
        if let Some(properties) = &self.controls.properties
            && properties.focus.contains_focused(window, cx)
        {
            if stroke.key != "escape"
                || stroke.modifiers.modified()
                || properties
                    .fields
                    .iter()
                    .any(|(_, field)| field.read(cx).edits().1)
            {
                return;
            }
            self.apply_drawing_command(Command::Close, window, cx);
        } else {
            if !focus.is_focused(window) || !self.can_edit_drawings || self.history.is_some() {
                return;
            }
            let m = stroke.modifiers;
            let primary = m.secondary(cx) && !m.alt;
            match (stroke.key.as_str(), primary, m.shift) {
                ("z", true, false) => self.undo(),
                ("z", true, true) | ("y", true, false) => self.redo(),
                ("d", true, false) if self.drawings.selected.is_some() => self.duplicate_selected(),
                ("escape", false, false) => {
                    if self.controls.panel.is_some() {
                        self.controls.close();
                    } else {
                        self.cancel();
                        self.drawings.selected = None;
                    }
                }
                ("backspace" | "delete", false, false) if !m.modified() => self.remove_selected(),
                ("enter", false, false) if !m.modified() && self.drawings.selected.is_some() => {
                    self.open_drawing_properties(false, window, cx);
                }
                ("l", false, false) if !m.modified() => {
                    self.apply_drawing_command(Command::Show(Panel::Layers), window, cx)
                }
                ("t", false, false) if !m.modified() => self.select_tool(Some(Tool::Text)),
                ("p", false, false) if !m.modified() => {
                    self.select_tool((self.tool != Some(Tool::Channel)).then_some(Tool::Channel))
                }
                ("f", false, false) if !m.modified() => self
                    .select_tool((self.tool != Some(Tool::Fibonacci)).then_some(Tool::Fibonacci)),
                _ => return,
            }
        }
        cx.stop_propagation();
        window.prevent_default();
        cx.notify();
    }

    pub(super) fn drawing_overlays(&self, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let mut overlays = div().absolute().inset_0();
        let axes = self.axes();
        let right = axes.time.range.1;
        let bottom = f32::from(self.bounds.size.height);
        if !self.can_edit_drawings || self.history.is_some() || self.tool.is_some() || right < 128.
        {
            return overlays;
        }
        let selected = self.drawings.selected;
        let locked = self.is_selected_locked();
        let text_only = selected.is_some_and(|i| self.drawings.is_text(i));
        let style = selected
            .and_then(|i| self.drawings.style(i))
            .cloned()
            .unwrap_or_default();
        let top = if self.indicators.sma || self.indicators.boll {
            72.
        } else {
            50.
        };
        let available = right - 16.;
        let toolbar_right = f32::from(self.bounds.size.width) - right + 8.;
        if selected.is_some() && self.drag.is_none() && self.controls.properties.is_none() {
            let mut bar = surface(p)
                .absolute()
                .top(px(top))
                .right(px(toolbar_right))
                .max_w(px(available))
                .p(px(4.))
                .flex()
                .flex_wrap()
                .gap(px(4.));
            for (name, panel, enabled) in [
                ("颜色", Panel::Color, true),
                ("线宽", Panel::Width, !text_only),
                ("线型", Panel::Pattern, !text_only),
                ("透明度", Panel::Opacity, true),
            ] {
                if enabled {
                    let mut item = control(
                        p,
                        name,
                        name,
                        self.controls.panel == Some(panel),
                        !locked,
                        Command::Show(panel),
                        cx,
                    );
                    if panel == Panel::Color {
                        item = item.child(
                            div()
                                .size(px(9.))
                                .rounded_full()
                                .bg(rgb(style.color.unwrap_or(p.chart.drawing))),
                        );
                    }
                    bar = bar.child(item);
                }
            }
            if let Some(i) = selected
                && matches!(
                    self.drawings.marks[i],
                    Annotation::Trend { .. } | Annotation::Channel(_)
                )
            {
                if matches!(self.drawings.marks[i], Annotation::Channel(_)) {
                    bar = bar.child("拖动上沿终点调宽");
                } else if self.drawings.channel_partner(i).is_none() {
                    let channel = control(
                        p,
                        "parallel-channel",
                        if self.drawings.agent_source(i).is_some() {
                            "复制平行线"
                        } else {
                            "平行通道"
                        },
                        false,
                        !locked && self.parallel_trend(i).is_some(),
                        Command::Channel,
                        cx,
                    );
                    bar = bar.child(window_button_probe!(div(), "parallel-channel").child(channel));
                } else {
                    bar = bar.child("拖动轨道调宽");
                }
                let extend = control(
                    p,
                    "extend-trend",
                    "延至右侧",
                    false,
                    !locked && self.extended_trend(i).is_some(),
                    Command::ExtendTrend,
                    cx,
                );
                bar = bar.child(window_button_probe!(div(), "extend-trend").child(extend));
            }
            if selected.is_some_and(|i| matches!(self.drawings.marks[i], Annotation::Fibonacci(_)))
            {
                let reverse = control(
                    p,
                    "fibonacci-reverse",
                    "反转方向",
                    false,
                    !locked,
                    Command::ReverseFibonacci,
                    cx,
                );
                bar = bar.child(window_button_probe!(div(), "fibonacci-reverse").child(reverse));
            }
            let position =
                selected.filter(|&i| matches!(self.drawings.marks[i], Annotation::Position(_)));
            if let Some(i) = position {
                let attached = self.drawings.attached.contains(&i);
                let label = if attached {
                    "已加入草稿"
                } else {
                    "加入草稿"
                };
                let attachment = control(
                    p,
                    "position-attachment",
                    label,
                    attached,
                    true,
                    Command::Attachment,
                    cx,
                );
                bar =
                    bar.child(window_button_probe!(div(), "position-attachment").child(attachment));
            }
            let coordinates = control(
                p,
                "coordinates",
                if position.is_some() {
                    "改价"
                } else {
                    "坐标"
                },
                false,
                !locked,
                Command::Coordinates,
                cx,
            );
            overlays = overlays.child(
                bar.child(window_button_probe!(div(), "drawing-coordinates").child(coordinates))
                    .child(control(
                        p,
                        "text",
                        "文字",
                        false,
                        !locked,
                        Command::Text,
                        cx,
                    ))
                    .child(control(
                        p,
                        "drawing-menu",
                        "⋯",
                        locked,
                        true,
                        Command::Show(Panel::Menu(None)),
                        cx,
                    )),
            );
        }
        if let Some(properties) = &self.controls.properties {
            return overlays.child(self.properties_panel(properties, right, bottom, cx));
        }
        let Some(panel) = self.controls.panel else {
            return overlays;
        };
        let contextual = if let Panel::Menu(pos) = panel {
            pos
        } else {
            None
        };
        let width = (if panel == Panel::Layers {
            280_f32
        } else {
            248.
        })
        .min(available);
        let y = contextual.map_or(top + if available < 352. { 76. } else { 44. }, |(_, y)| {
            y.min((bottom - 245.).max(4.))
        });
        let x = contextual.map_or(right - width - 8., |(x, _)| x.clamp(8., right - width - 8.));
        let menu = surface(p)
            .absolute()
            .left(px(x))
            .top(px(y))
            .w(px(width))
            .max_h(px((bottom - y - 8.).max(0.)))
            .p(px(4.));
        let mut options = div()
            .id("drawing-options")
            .max_h_full()
            .overflow_y_scroll()
            .flex()
            .flex_wrap()
            .gap(px(4.));
        match panel {
            Panel::Color => {
                options = options.child(control(
                    p,
                    "default-color",
                    "默认",
                    style.color.is_none(),
                    !locked,
                    Command::Color(None),
                    cx,
                ));
                for (name, color) in COLORS {
                    options = options.child(
                        control(
                            p,
                            name,
                            name,
                            style.color == Some(color),
                            !locked,
                            Command::Color(Some(color)),
                            cx,
                        )
                        .child(div().size(px(12.)).rounded_full().bg(rgb(color))),
                    );
                }
            }
            Panel::Width => {
                for width in 1..=4 {
                    let label = format!("{width} px");
                    options = options.child(control(
                        p,
                        ("width", width as usize),
                        label,
                        style.width == width,
                        !locked,
                        Command::Width(width),
                        cx,
                    ));
                }
            }
            Panel::Pattern => {
                for (pattern, name) in [
                    (StrokePattern::Solid, "实线"),
                    (StrokePattern::Dashed, "虚线"),
                    (StrokePattern::Dotted, "点线"),
                ] {
                    options = options.child(control(
                        p,
                        name,
                        name,
                        style.pattern == pattern,
                        !locked,
                        Command::Pattern(pattern),
                        cx,
                    ));
                }
            }
            Panel::Opacity => {
                for opacity in [25, 50, 75, 100] {
                    options = options.child(control(
                        p,
                        ("opacity", opacity as usize),
                        format!("{opacity}%"),
                        style.opacity == opacity,
                        !locked,
                        Command::Opacity(opacity),
                        cx,
                    ));
                }
            }
            Panel::Menu(_) => {
                options = options.flex_col().items_stretch();
                if let Some(i) = selected {
                    let title = if self.drawings.attached.contains(&i) {
                        "从草稿移除"
                    } else {
                        "加入对话草稿"
                    };
                    for (name, enabled, command) in [
                        ("精确坐标  ↵", !locked, Command::Coordinates),
                        ("编辑文字", !locked, Command::Text),
                        (if locked { "解锁" } else { "锁定" }, true, Command::Lock),
                        (
                            "上移一层",
                            !locked && i + 1 < self.drawings.marks.len(),
                            Command::Layer(1),
                        ),
                        ("下移一层", !locked && i > 0, Command::Layer(-1)),
                        ("复制  ⌘D", true, Command::Duplicate),
                        ("删除  ⌫", !locked, Command::Delete),
                    ] {
                        options =
                            options.child(control(p, name, name, false, enabled, command, cx));
                    }
                    if !text_only {
                        options = options.child(control(
                            p,
                            "attachment",
                            title,
                            false,
                            true,
                            Command::Attachment,
                            cx,
                        ));
                    }
                }
                options = options.child(control(
                    p,
                    "layers",
                    "图形管理  L",
                    false,
                    true,
                    Command::Show(Panel::Layers),
                    cx,
                ));
            }
            Panel::Layers => {
                options = options.flex_col().items_stretch().child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .pl(px(6.))
                        .child("图形管理")
                        .child(control(
                            p,
                            "close-layers",
                            "关闭",
                            false,
                            true,
                            Command::Close,
                            cx,
                        )),
                );
                if self.drawings.marks.is_empty() {
                    options = options.child(div().px(px(8.)).child("暂无图形"));
                }
                for (i, &mark) in self.drawings.marks.iter().enumerate().rev() {
                    let Some(id) = self.drawings.drawing_id(i) else {
                        continue;
                    };
                    let name = drawing_name(mark, self.drawings.is_text(i));
                    let text = self
                        .drawings
                        .style(i)
                        .map(|s| s.text.as_str())
                        .filter(|s| !s.is_empty());
                    let label = format!(
                        "{name} · {}",
                        text.map(str::to_owned)
                            .unwrap_or_else(|| mark.price_range().0.to_string())
                    );
                    options = options.child(
                        div()
                            .flex()
                            .items_center()
                            .min_w_0()
                            .gap(px(4.))
                            .child(
                                control(
                                    p,
                                    id,
                                    label,
                                    selected == Some(i),
                                    true,
                                    Command::Select(id),
                                    cx,
                                )
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden(),
                            )
                            .when(selected == Some(i), |row| {
                                row.child(control(
                                    p,
                                    "layer-up",
                                    "上移",
                                    false,
                                    !locked && i + 1 < self.drawings.marks.len(),
                                    Command::Layer(1),
                                    cx,
                                ))
                                .child(control(
                                    p,
                                    "layer-down",
                                    "下移",
                                    false,
                                    !locked && i > 0,
                                    Command::Layer(-1),
                                    cx,
                                ))
                            }),
                    );
                }
            }
        }
        overlays.child(menu.child(options))
    }

    fn properties_panel(
        &self,
        properties: &Properties,
        right: f32,
        bottom: f32,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let width = (right - 16.).min(336.);
        let height = (bottom - 16.).max(0.);
        let mut fields = div().flex().flex_col().gap(px(8.));
        for (label, input) in &properties.fields {
            fields = fields.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .min_w_0()
                    .child(*label)
                    .child(
                        div()
                            .min_w_0()
                            .px(px(8.))
                            .py(px(4.))
                            .text_size(px(14.))
                            .line_height(px(20.))
                            .rounded(px(8.))
                            .border_1()
                            .border_color(rgb(p.border))
                            .child(input.clone()),
                    ),
            );
        }
        surface(p)
            .absolute()
            .top(px(8.))
            .left(px((right - width) / 2.))
            .w(px(width))
            .max_h(px(height))
            .p(px(8.))
            .child(
                FocusScope::new(&properties.focus).trap().child(
                    div()
                        .id("drawing-properties")
                        .max_h(px((height - 20.).max(0.)))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap(px(8.))
                        .child(
                            div()
                                .text_size(px(18.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(if properties.is_text {
                                    "图上文字"
                                } else if properties.direction.is_some() {
                                    "头寸风险收益"
                                } else {
                                    "精确坐标 · UTC"
                                }),
                        )
                        .when_some(properties.direction, |panel, chosen| {
                            let summary = match self.selected_preview(cx) {
                                Some(Annotation::Position(pos)) => format!(
                                    "每单位风险 {} · 收益 {} · {}",
                                    pos.risk_per_unit(),
                                    pos.reward_per_unit(),
                                    pos.reward_risk_label()
                                ),
                                _ => "收益/风险 — · 请检查价位与时间".into(),
                            };
                            panel
                                .child(div().text_color(rgb(p.accent)).child(summary))
                                .child(
                                    div().flex().gap(px(4.)).children(
                                        [
                                            (Direction::Long, "position-long"),
                                            (Direction::Short, "position-short"),
                                        ]
                                        .into_iter()
                                        .map(
                                            |(direction, id)| {
                                                let button = control(
                                                    p,
                                                    id,
                                                    direction.label(),
                                                    chosen == direction,
                                                    true,
                                                    Command::Direction(direction),
                                                    cx,
                                                );
                                                window_button_probe!(div(), id).child(button)
                                            },
                                        ),
                                    ),
                                )
                        })
                        .child(fields)
                        .when_some(properties.error, |panel, error| {
                            panel.child(div().text_color(rgb(p.negative)).child(error))
                        })
                        .child(
                            div()
                                .flex()
                                .justify_end()
                                .gap(px(4.))
                                .child(control(
                                    p,
                                    "cancel-properties",
                                    "取消",
                                    false,
                                    true,
                                    Command::Close,
                                    cx,
                                ))
                                .child(control(
                                    p,
                                    "apply-properties",
                                    "应用",
                                    true,
                                    true,
                                    Command::Apply,
                                    cx,
                                )),
                        ),
                ),
            )
    }
}
