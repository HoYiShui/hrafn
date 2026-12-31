use super::{Chart, Linear};
use ely_charts::nice_step;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum PriceScaleMode {
    #[default]
    Linear,
    Percent,
    Log,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum PriceScale {
    Linear,
    Percent(f64),
    Log,
}

impl PriceScale {
    pub(super) fn coordinate(self, price: f64) -> f64 {
        match self {
            Self::Linear => price,
            Self::Percent(base) => (price - base) / base * 100.,
            Self::Log => price.max(f64::MIN_POSITIVE).ln(),
        }
    }

    pub(super) fn price(self, coordinate: f64) -> f64 {
        match self {
            Self::Linear => coordinate,
            Self::Percent(base) => base + coordinate / 100. * base,
            Self::Log => coordinate
                .clamp(f64::MIN_POSITIVE.ln(), f64::MAX.ln())
                .exp(),
        }
    }

    // Drawing segments are straight between the projected endpoints.
    pub(super) fn interpolate(self, start: f64, end: f64, fraction: f64) -> f64 {
        let start = self.coordinate(start);
        let end = self.coordinate(end);
        self.price(start + (end - start) * fraction)
    }

    pub(super) fn step_at(self, price: f64, step: f64) -> f64 {
        match self {
            Self::Linear => step,
            Self::Percent(base) => step / base * 100.,
            Self::Log => (step / price).ln_1p(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct PriceAxis {
    pub domain: (f64, f64),
    pub range: (f32, f32),
    pub(super) scale: PriceScale,
}

impl PriceAxis {
    pub(super) fn coordinates(self) -> Linear {
        Linear::new(
            (
                self.scale.coordinate(self.domain.0),
                self.scale.coordinate(self.domain.1),
            ),
            self.range,
        )
    }

    pub(super) fn at(self, price: f64) -> f32 {
        self.coordinates().at(self.scale.coordinate(price))
    }

    pub(super) fn value(self, pixel: f32) -> f64 {
        self.scale.price(self.coordinates().value(pixel))
    }

    pub(super) fn shift_price(self, price: f64, from: f32, to: f32) -> f64 {
        let axis = self.coordinates();
        let delta = axis.value(to) - axis.value(from);
        self.scale.price(self.scale.coordinate(price) + delta)
    }

    pub(super) fn pan_domain(self, from: f32, to: f32) -> (f64, f64) {
        if from == to {
            return self.domain;
        }
        (
            self.shift_price(self.domain.0, to, from),
            self.shift_price(self.domain.1, to, from),
        )
    }

    pub(super) fn ticks(self, resolution: f64) -> std::vec::IntoIter<f64> {
        let (low, high) = self.domain;
        let count = ((self.range.0 - self.range.1) / 44.).max(2.) as usize;
        if self.scale == PriceScale::Log && high / low >= 10. {
            let mut ticks = Vec::new();
            for power in (low.log10().floor() as i32)..=(high.log10().floor() as i32) {
                let decade = 10_f64.powi(power);
                for value in [decade, 2. * decade, 5. * decade] {
                    if (low.max(resolution)..=high).contains(&value)
                        && ticks
                            .last()
                            .is_none_or(|&previous| self.at(previous) - self.at(value) >= 38.)
                    {
                        ticks.push(value);
                    }
                }
            }
            return ticks.into_iter();
        }
        // For a narrow log view, use round prices and place them with the log mapping.
        let scale = if self.scale == PriceScale::Log {
            PriceScale::Linear
        } else {
            self.scale
        };
        let (low, high) = (scale.coordinate(low), scale.coordinate(high));
        let span = high - low;
        // Roundoff in the price endpoints can push an exact span over a step threshold.
        let roundoff = low.abs().max(high.abs()) * f64::EPSILON;
        let span = if span > roundoff {
            span - roundoff
        } else {
            span
        };
        let step = nice_step(span, count).max(scale.step_at(high, resolution));
        let start = (low / step).ceil();
        (0..=count)
            .map(|i| (start + i as f64) * step)
            .take_while(|&value| value <= high)
            .map(|value| scale.price(value))
            .collect::<Vec<_>>()
            .into_iter()
    }
}

impl Chart {
    pub(crate) fn price_scale_mode(&self) -> PriceScaleMode {
        self.price_scale_mode
    }

    pub(crate) fn set_price_scale_mode(&mut self, mode: PriceScaleMode) {
        if self.price_scale_mode != mode {
            self.clear_pointer();
            self.price_scale_mode = mode;
            if self.view.price.is_some() {
                self.view.price = Some(self.axes().price.domain);
            }
        }
    }

    pub(crate) fn is_auto_scale(&self) -> bool {
        self.settings.auto_scale
    }

    pub(crate) fn set_auto_scale(&mut self, enabled: bool) {
        self.clear_pointer();
        self.view.price = (!enabled).then(|| self.axes().price.domain);
        self.settings.auto_scale = enabled;
    }

    pub(super) fn price_scale_for_time(&self, (start, end): (f64, f64)) -> PriceScale {
        match self.price_scale_mode {
            PriceScaleMode::Linear => PriceScale::Linear,
            PriceScaleMode::Log => PriceScale::Log,
            PriceScaleMode::Percent => {
                let half = self.interval_ms.max(1) as f64 / 2.;
                let (left, right) = ((start - half).next_up(), (end + half).next_down());
                let base = self
                    .visible_bars((left, right))
                    .first()
                    .copied()
                    .unwrap_or_else(|| self.displayed_last_candle())
                    .close;
                PriceScale::Percent(if base > 0. && base.is_finite() {
                    base
                } else {
                    1.
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Chart, PriceScale, PriceScaleMode};
    use crate::annotation::HOUR;
    use gpui::{Bounds, point, px, size};

    #[test]
    fn percent_ticks_and_inverse_use_the_first_visible_close() {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        let bar = chart.bars[300];
        let start = bar.time.as_millisecond() as f64;
        chart.view.time = Some((start, start + 3. * HOUR as f64));
        let before = chart.axes();
        assert!(chart.is_auto_scale());
        chart.set_price_scale_mode(PriceScaleMode::Percent);
        let after = chart.axes();
        assert_eq!(after.time, before.time);
        assert_eq!(after.price.scale, PriceScale::Percent(bar.close));
        assert_eq!(after.price.scale.coordinate(bar.close), 0.);
        assert!(after.price.ticks(1.).any(|tick| tick == bar.close));
        assert!((after.price.value(after.price.at(bar.close)) - bar.close).abs() < 0.001);
        assert!(chart.is_auto_scale());
    }

    #[test]
    fn log_scale_maps_ratios_and_keeps_manual_zoom_and_pan_under_the_pointer() {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        chart.set_auto_scale(false);
        chart.view.price = Some((100., 800.));
        let linear = chart.axes().price.at(200.);
        chart.set_price_scale_mode(PriceScaleMode::Log);
        let axes = chart.axes();
        let [a, b, c] = [100., 200., 400.].map(|price| axes.price.at(price));
        assert!((a - b - (b - c)).abs() < 0.001);
        assert!((linear - b).abs() > 10.);
        assert!(!chart.is_auto_scale());
        let y = (axes.price.range.0 + axes.price.range.1) / 2.;
        let price = axes.price.value(y);
        chart.zoom((axes.time.range.1 + 10., y), 0.65);
        assert!((chart.axes().price.value(y) - price).abs() < 1e-8);
        chart.begin((100., y));
        chart.finish((100., y + 32.));
        assert!((chart.axes().price.at(price) - y - 32.).abs() < 0.001);
        chart.set_auto_scale(true);
        assert_eq!(chart.price_scale_mode(), PriceScaleMode::Log);
        assert!(chart.axes().price.domain.0 > 800.);
    }
}
