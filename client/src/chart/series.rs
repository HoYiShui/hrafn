use super::{Command, Instrument, Layout};
use crate::geometry::candle_widths;
use crate::market::{Candle, Indicators, indicator_series, merge_candle_slots, missing_windows};
use serde::Deserialize;

/// Geometry for an already projected candle, including Desktop log and percent axes.
pub struct CandleGlyph {
    pub x: f32,
    pub top: f32,
    pub bottom: f32,
    pub high: f32,
    pub low: f32,
    pub volume: Option<(f32, f32)>,
    pub rising: bool,
    pub ink: u32,
    pub inside: Option<u32>,
}
pub struct CandleMetrics {
    pub scale: f32,
    pub body: f32,
    pub wick: f32,
}
impl CandleMetrics {
    pub fn new(spacing: f32, scale: f32, mono: bool) -> Self {
        let (body, wick) = candle_widths(spacing, scale, mono);
        Self { scale, body, wick }
    }
    pub fn draw(&self, g: CandleGlyph, out: &mut Vec<Command>) {
        let Self { scale, body, wick } = *self;
        let snap = |v: f32| (v * scale).round() / scale;
        let x = snap(g.x);
        let left = snap(x - body / 2.);
        let y = snap(g.top);
        let height = (snap(g.bottom) - y).max(1. / scale);
        let mut rect = |x: f32, y: f32, w: f32, h: f32, color: u32| {
            out.push(Command::rect(0, (x, y), (x + w, y + h), color))
        };
        if let Some((bottom, h)) = g.volume {
            let h = snap(h);
            rect(
                left,
                bottom - h,
                body,
                h,
                g.ink << 8 | if g.rising { 38 } else { 68 },
            );
        }
        let high = snap(g.high);
        rect(
            snap(x - wick / 2.),
            high,
            wick,
            (snap(g.low) - high).max(1. / scale),
            g.ink << 8 | 255,
        );
        rect(left, y, body, height, g.ink << 8 | 255);
        if let Some(fill) = g.inside
            && body > 2. * wick
            && height > 2. * wick
        {
            rect(
                left + wick,
                y + wick,
                body - 2. * wick,
                height - 2. * wick,
                fill << 8 | 255,
            );
        }
    }
}
#[derive(Debug, Deserialize)]
pub struct Page {
    kind: String,
    pub instrument: Instrument,
    pub interval: String,
    pub as_of_ms: i64,
    status: String,
    forming_excluded: bool,
    missing_count: usize,
    candles: Vec<Bar>,
    venue: String,
    network: String,
    basis: String,
    instrument_type: String,
}
#[derive(Debug, Deserialize)]
struct Bar {
    open_time_ms: i64,
    close_time_ms: i64,
    open: String,
    high: String,
    low: String,
    close: String,
    volume: String,
}
impl Bar {
    fn candle(self, interval: i64, cutoff: i64) -> Option<Candle> {
        let parse = |s: String| s.parse::<f64>().ok().filter(|x| x.is_finite());
        let c = Candle {
            time_ms: self.open_time_ms,
            open: parse(self.open)?,
            high: parse(self.high)?,
            low: parse(self.low)?,
            close: parse(self.close)?,
            volume: parse(self.volume)?,
        };
        (c.time_ms >= 0
            && c.time_ms % interval == 0
            && c.time_ms.checked_add(interval) == Some(self.close_time_ms)
            && self.close_time_ms <= cutoff
            && c.low > 0.
            && c.low <= c.open.min(c.close)
            && c.high >= c.open.max(c.close)
            && c.volume >= 0.)
            .then_some(c)
    }
}
#[derive(Default)]
pub struct Series {
    pub instrument: Option<Instrument>,
    pub interval_ms: i64,
    pub cutoff_ms: i64,
    pub stale: bool,
    pub missing: bool,
    pub bars: Vec<Candle>,
    pub gaps: Vec<(i64, i64)>,
    pub generation: u64,
    pub layer: Vec<Command>,
    pub scale: f32,
}
impl Series {
    pub fn load(
        &mut self,
        page: Page,
        width: f32,
        height: f32,
        scale: f32,
        generation: u64,
    ) -> Result<Layout, &'static str> {
        let interval = match page.interval.as_str() {
            "15m" => 900_000,
            "1h" => 3_600_000,
            "4h" => 14_400_000,
            "1d" => 86_400_000,
            _ => return Err("unsupported_interval"),
        };
        let end = page.as_of_ms - page.as_of_ms % interval;
        if !matches!(page.status.as_str(), "current" | "stale")
            || page.forming_excluded != (page.as_of_ms != end)
            || page.kind != "candles"
            || page.venue != "hyperliquid"
            || page.network != "MAINNET"
            || page.basis != "perpetual_trade_ohlcv"
            || page.instrument_type != "perpetual"
            || !(0.5..=16.).contains(&scale)
        {
            return Err("invalid_market");
        }
        let same = self.instrument == Some(page.instrument) && self.interval_ms == interval;
        if self.instrument.is_some()
            && (generation < self.generation
                || (generation == self.generation && (!same || page.as_of_ms < self.cutoff_ms)))
        {
            return Err("stale_market");
        }
        let bars = page
            .candles
            .into_iter()
            .map(|b| b.candle(interval, end))
            .collect::<Option<Vec<_>>>()
            .ok_or("invalid_ohlc")?;
        if bars.is_empty() || !bars.windows(2).all(|w| w[0].time_ms < w[1].time_ms) {
            return Err("missing_or_unordered");
        }
        let mut merged = if same && generation == self.generation {
            self.bars.clone()
        } else {
            Vec::new()
        };
        merge_candle_slots(&mut merged, bars, |b| b.time_ms);
        let visible = &merged[merged
            .len()
            .saturating_sub((width / 7.).clamp(4., 500.) as usize)..];
        let high = visible.iter().map(|b| b.high).fold(0., f64::max);
        let low = visible.iter().map(|b| b.low).fold(high, f64::min);
        let margin = ((high - low) * 0.1).max(page.instrument.price_step(high) * 3.);
        let last = merged.last().unwrap().time_ms;
        let l = Layout {
            width,
            height,
            low: page
                .instrument
                .round_price((low - margin).max(page.instrument.price_step(low)))
                .ok_or("price_range")?,
            high: page
                .instrument
                .round_price(high + margin)
                .ok_or("price_range")?,
            start_ms: (visible[0].time_ms - interval / 2).max(0),
            end_ms: last.checked_add(interval * 2).ok_or("time_range")?,
        };
        if !l.is_valid() {
            return Err("invalid_layout");
        }
        let gaps = missing_windows(
            merged[0].time_ms,
            end,
            interval,
            merged.iter().map(|b| b.time_ms),
        );
        *self = Self {
            instrument: Some(page.instrument),
            interval_ms: interval,
            cutoff_ms: page.as_of_ms,
            stale: page.status == "stale",
            missing: page.missing_count != 0 || !gaps.is_empty(),
            bars: merged,
            gaps,
            generation,
            scale,
            layer: vec![],
        };
        Ok(l)
    }
    pub fn project(&mut self, l: Layout) {
        self.layer.clear();
        if self.bars.is_empty() {
            return;
        }
        let spacing = l.width * (self.interval_ms as f64 / (l.end_ms - l.start_ms) as f64) as f32;
        let metrics = CandleMetrics::new(spacing, self.scale, false);
        for (a, b) in &self.gaps {
            self.layer.push(Command::rect(
                0,
                (l.x(*a) - spacing / 2., 0.),
                (l.x(*b) - spacing / 2., l.height),
                0xd99b3628,
            ))
        }
        for b in &self.bars {
            let x = l.x(b.time_ms);
            if x < -spacing || x > l.width + spacing {
                continue;
            }
            let rising = b.close >= b.open;
            metrics.draw(
                CandleGlyph {
                    x,
                    top: l.y(b.open.max(b.close)),
                    bottom: l.y(b.open.min(b.close)),
                    high: l.y(b.high),
                    low: l.y(b.low),
                    volume: None,
                    rising,
                    ink: if rising { 0x159a80 } else { 0xd85353 },
                    inside: None,
                },
                &mut self.layer,
            );
        }
        let indicators = indicator_series(
            &self.bars,
            self.interval_ms,
            self.cutoff_ms,
            Indicators {
                ema: Some(20),
                ..Default::default()
            },
        );
        let mut previous = None;
        for (b, r) in self.bars.iter().zip(indicators) {
            if let Some(v) = r.ema {
                let p = (l.x(b.time_ms), l.y(v));
                if let Some((t, q)) = previous
                    && t + self.interval_ms == b.time_ms
                {
                    self.layer.push(Command::line(1, q, p, 1.2, 0xd99939ff));
                }
                previous = Some((b.time_ms, p));
            }
        }
        self.layer.retain_mut(|cmd| l.clip(cmd));
    }
}
