use super::*;

#[derive(Clone, Copy)]
pub struct Settings {
    pub grid: bool,
    pub last_price: bool,
    pub ohlc: bool,
    pub magnet: bool,
    pub hollow_up: bool,
    pub auto_scale: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            grid: true,
            last_price: true,
            ohlc: true,
            magnet: true,
            hollow_up: false,
            auto_scale: true,
        }
    }
}

// None follows the latest bars on the time axis and fits visible prices on the right axis.
#[derive(Clone, Copy, Default)]
pub(super) struct View {
    pub time: Option<(f64, f64)>,
    pub price: Option<(f64, f64)>,
}

#[derive(Clone, Copy)]
pub(super) struct Axes {
    pub time: Linear,
    pub price: Linear,
}

const HOUR_MS: f64 = HOUR as f64;

impl Axes {
    pub fn spacing(self) -> f32 {
        (self.time.range.1 - self.time.range.0)
            / ((self.time.domain.1 - self.time.domain.0) / HOUR_MS) as f32
    }
    pub fn contains(self, (x, y): (f32, f32)) -> bool {
        (self.time.range.0..=self.time.range.1).contains(&x)
            && (self.price.range.1..=self.price.range.0).contains(&y)
    }
}

fn scaled(axis: Linear, pixel: f32, factor: f64, min: f64, max: f64) -> (f64, f64) {
    let (lo, hi) = axis.domain;
    let width = ((hi - lo) * factor).clamp(min, max.max(hi - lo));
    let anchor = axis.value(pixel);
    let start = anchor + (lo - anchor) * (width / (hi - lo));
    (start, start + width)
}

impl Chart {
    pub fn apply_settings(&mut self, settings: Settings) {
        if settings.auto_scale != self.settings.auto_scale {
            self.view.price = (!settings.auto_scale).then(|| self.axes().price.domain);
        }
        self.settings = settings;
    }

    pub(super) fn axes(&self) -> Axes {
        // Auto-ranging a moving grip would move its scale under the pointer.
        if let Some((Drag::Edit(..) | Drag::Draw(_), _, axes)) = self.drag {
            return axes;
        }
        let width = (f32::from(self.bounds.size.width) - 80.).max(16.);
        let top = if self.settings.ohlc { 28. } else { 4. };
        let bottom = (f32::from(self.bounds.size.height) - 32.).max(top + 4.);
        let domain = self.view.time.unwrap_or_else(|| {
            let last = self.bars.last().unwrap().time.as_millisecond() as f64;
            let hours = (f64::from(width) / 10.).clamp(8., 120.);
            let end = last + (hours * 0.075).min(8.) * HOUR_MS;
            (end - hours * HOUR_MS, end)
        });
        let time = Linear::new(domain, (0., width));
        let price = self
            .view
            .price
            .unwrap_or_else(|| self.visible_prices(domain));
        Axes {
            time,
            price: Linear::new(price, (bottom, top)),
        }
    }

    fn visible_prices(&self, (start, end): (f64, f64)) -> (f64, f64) {
        let mut low = f64::INFINITY;
        let mut high = f64::NEG_INFINITY;
        for b in &self.bars {
            let ms = b.time.as_millisecond() as f64;
            if (start - HOUR_MS * 0.5..=end + HOUR_MS * 0.5).contains(&ms) {
                low = low.min(b.low);
                high = high.max(b.high);
            }
        }
        if low > high {
            // An empty time interval is not a candle. Keep a usable scale without filling the gap.
            let center = (start + end) / 2.;
            let nearest = self
                .bars
                .iter()
                .min_by_key(|b| b.time.as_millisecond().abs_diff(center as i64))
                .unwrap();
            (low, high) = (nearest.low, nearest.high);
        }
        let width = (high - low).max(20.) / 0.7;
        let mut range = (low - width * 0.1, high + width * 0.2);
        for m in &self.drawings.marks {
            if m.start_ms as f64 <= end && m.end_ms as f64 >= start {
                range.0 = range
                    .0
                    .min(m.stop_loss.min(m.take_profit) as f64 - width * 0.04);
                range.1 = range
                    .1
                    .max(m.stop_loss.max(m.take_profit) as f64 + width * 0.04);
            }
        }
        range
    }

    pub(super) fn shift_time(&mut self, (start, end): (f64, f64)) {
        let first = self.bars[0].time.as_millisecond() as f64;
        let last = self.bars.last().unwrap().time.as_millisecond() as f64;
        let width = end - start;
        let inset = (width * 0.25).min((last - first) / 2.);
        let mut min = first + inset - width;
        let mut max = last - inset;
        let marks = match &self.history {
            Some(m) => std::slice::from_ref(m),
            None => self.drawings.marks.as_slice(),
        };
        for m in marks {
            min = min.min(m.start_ms as f64 - width);
            max = max.max(m.end_ms as f64);
        }
        let start = start.clamp(min, max);
        self.view.time = Some((start, start + width));
    }

    pub(super) fn scale_time(&mut self, a: Axes, x: f32, factor: f64) {
        self.shift_time(scaled(a.time, x, factor, 8. * HOUR_MS, 240. * HOUR_MS));
    }

    pub(super) fn scale_price(&mut self, a: Axes, y: f32, factor: f64) {
        self.view.price = Some(scaled(a.price, y, factor, 12., 100_000.));
        if self.history.is_none() {
            self.settings.auto_scale = false;
        }
    }

    pub(super) fn zoom(&mut self, (x, y): (f32, f32), factor: f64) {
        if self.drag.is_some() || !factor.is_finite() || factor == 1. {
            return;
        }
        let a = self.axes();
        if x > a.time.range.1 {
            self.scale_price(a, y, factor);
        } else {
            self.scale_time(a, x, factor);
            if self.view.price.is_some() && a.contains((x, y)) {
                self.scale_price(a, y, factor);
            }
        }
    }
}
