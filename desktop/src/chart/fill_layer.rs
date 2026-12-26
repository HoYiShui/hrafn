use super::{Axes, Chart};
use crate::api::fills::{ChartFill, ChartFills, FillSide};
use crate::palette::Palette;
use gpui::*;
use uuid::Uuid;

#[derive(Default)]
pub(crate) struct FillLayer {
    pub page: ChartFills,
    pub selected: Option<Uuid>,
    pub unavailable: bool,
}

impl FillLayer {
    pub(crate) fn apply(&mut self, result: Result<ChartFills, String>) -> bool {
        let unavailable = result.is_err();
        let page = result.unwrap_or_default();
        if self.page == page && self.unavailable == unavailable {
            return false;
        }
        self.selected = self
            .selected
            .filter(|id| page.fills.iter().any(|fill| fill.fill_ref == *id));
        self.page = page;
        self.unavailable = unavailable;
        true
    }

    pub(crate) fn selected(&self) -> Option<&ChartFill> {
        self.page
            .fills
            .iter()
            .find(|fill| Some(fill.fill_ref) == self.selected)
    }

    pub(crate) fn select_relative(&mut self, next: bool) {
        let fills = &self.page.fills;
        let index = fills
            .iter()
            .position(|fill| Some(fill.fill_ref) == self.selected);
        self.selected = match index {
            Some(index) if next => fills.get((index + 1) % fills.len()),
            Some(index) => fills.get(index.checked_sub(1).unwrap_or(fills.len() - 1)),
            None => fills.first(),
        }
        .map(|fill| fill.fill_ref);
    }
}

impl Chart {
    pub(super) fn plot_fills(&self, mut layer: Div, axes: Axes, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let (bottom, top) = axes.price.range;
        let right = axes.time.range.1;
        for fill in &self.fills.page.fills {
            let x = axes.time.at(fill.executed_at_ms as f64);
            let Ok(price) = fill.price.parse::<f64>() else {
                continue;
            };
            let y = axes.price.at(price);
            if right < 16. || !(0. ..=right).contains(&x) || !y.is_finite() || bottom < top + 16. {
                continue;
            }
            let fill_ref = fill.fill_ref;
            let chosen = self.fills.selected == Some(fill_ref);
            let (glyph, color, tint) = match fill.side {
                FillSide::Buy => ("▲", p.positive, p.positive_fill),
                FillSide::Sell => ("▼", p.negative, p.error_fill),
            };
            layer = layer.child(
                div()
                    .id(SharedString::from(format!("fill-{fill_ref}")))
                    .role(Role::Button)
                    .aria_label(format!("{}成交 {}", fill.side.label(), fill.price))
                    .absolute()
                    .left(px((x - 8.).clamp(0., right - 16.)))
                    .top(px((y - top - 8.).clamp(0., bottom - top - 16.)))
                    .size(px(16.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(rgb(if chosen { color } else { p.border_strong }))
                    .bg(rgb(if chosen { tint } else { p.surface }))
                    .text_color(rgb(color))
                    .text_center()
                    .text_size(px(10.))
                    .line_height(px(14.))
                    .cursor_pointer()
                    .child(glyph)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(move |chart, _, _, cx| {
                        chart.fills.selected = Some(fill_ref);
                        cx.stop_propagation();
                        cx.notify();
                    })),
            );
        }
        layer
    }
}
