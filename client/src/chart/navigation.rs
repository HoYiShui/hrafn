use super::{Annotation, Chart, Layout, Price};
use crate::annotation::{Direction, Fibonacci, Position};

impl Chart {
    pub fn selected_id(&self) -> Option<&str> {
        Some(&self.items.get(self.selected?)?.id)
    }
    pub(super) fn transform(
        &self,
        dx: f32,
        dy: f32,
        sx: f32,
        sy: f32,
    ) -> Result<Layout, &'static str> {
        let l = self.layout.ok_or("missing_layout")?;
        let range = (l.end_ms - l.start_ms) as f64;
        let duration = (range / f64::from(sx)).round().max(1.) as i64;
        let start_ms = l
            .start_ms
            .saturating_sub((range * f64::from(dx / l.width / sx)).round() as i64)
            .max(0);
        let end_ms = start_ms.checked_add(duration).ok_or("invalid_time")?;
        let span = (l.high.as_f64() - l.low.as_f64()) / f64::from(sy);
        let top = l.high.as_f64() + span * f64::from(dy / l.height);
        let price = |v| self.instrument.round_price(v).ok_or("invalid_price");
        Ok(Layout {
            start_ms,
            end_ms,
            low: price(top - span)?,
            high: price(top)?,
            ..l
        })
    }
    fn anchor(&self, (x, y): (f32, f32), snap: bool) -> Result<(i64, Price), &'static str> {
        let l = self.layout.ok_or("missing_layout")?;
        if !l.contains(x, y) {
            return Err("outside_chart");
        }
        let mut ms = l.start_ms.saturating_add(
            (f64::from(x / l.width) * (l.end_ms - l.start_ms) as f64).round() as i64,
        );
        let mut value =
            l.high.as_f64() - f64::from(y / l.height) * (l.high.as_f64() - l.low.as_f64());
        if snap && self.series.interval_ms > 0 {
            let step = self.series.interval_ms;
            ms = ms.saturating_add(step / 2) / step * step;
            if let Ok(i) = self.series.bars.binary_search_by_key(&ms, |b| b.time_ms) {
                let b = self.series.bars[i];
                if let Some(v) = [b.open, b.high, b.low, b.close]
                    .into_iter()
                    .min_by(|a, b| (a - value).abs().total_cmp(&(b - value).abs()))
                    && (l.y(v) - y).abs() <= 8.
                {
                    value = v
                }
            }
        }
        Ok((
            ms,
            self.instrument.round_price(value).ok_or("invalid_price")?,
        ))
    }
    pub(super) fn create_annotation(
        &self,
        tool: &str,
        from: (f32, f32),
        to: (f32, f32),
        snap: bool,
    ) -> Result<Annotation, &'static str> {
        let (mut start_ms, mut start_price) = self.anchor(from, snap)?;
        let (mut end_ms, mut end_price) = self.anchor(to, snap)?;
        if start_ms > end_ms && matches!(tool, "rectangle" | "trend_line") {
            std::mem::swap(&mut start_ms, &mut end_ms);
            std::mem::swap(&mut start_price, &mut end_price);
        }
        let mark = match tool {
            "horizontal_line" => Annotation::Horizontal {
                start_ms,
                price: start_price,
            },
            "trend_line" => Annotation::Trend {
                start_ms,
                end_ms,
                start_price,
                end_price,
            },
            "rectangle" => Annotation::Rectangle {
                start_ms,
                end_ms,
                start_price,
                end_price,
            },
            "fibonacci_retracement" => Annotation::Fibonacci(Fibonacci {
                start_ms,
                end_ms,
                start_price,
                end_price,
            }),
            "long" | "short" => Annotation::Position(Position {
                direction: if tool == "long" {
                    Direction::Long
                } else {
                    Direction::Short
                },
                start_ms,
                end_ms,
                entry: start_price,
                take_profit: end_price,
                stop_loss: start_price
                    .initial_stop(self.instrument, end_price)
                    .ok_or("invalid_stop")?,
            }),
            _ => return Err("unknown_tool"),
        };
        mark.is_valid_for(self.instrument)
            .then_some(mark)
            .ok_or("invalid_annotation")
    }
}
