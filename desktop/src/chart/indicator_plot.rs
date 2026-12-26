use super::*;
use crate::chart::indicators::Readings;

const MID: u32 = 0xc27924;
const BAND: u32 = 0x487bc6;
const RSI: u32 = 0x7954ac;
const MACD: u32 = 0x276fbe;

#[derive(Clone, Copy)]
struct Sample {
    x: f32,
    values: Readings,
}

type Line = (fn(Readings) -> Option<f64>, u32);

pub(super) struct IndicatorPlot {
    samples: Vec<Sample>,
    current: Readings,
}

impl IndicatorPlot {
    pub(super) fn new(c: &Chart, a: Axes, bar: Option<Candle>) -> Self {
        let values = c.indicator_series();
        let mut samples = Vec::new();
        let mut current = Readings::default();
        if !values.is_empty() {
            let start = c
                .bars
                .partition_point(|b| (b.time.as_millisecond() as f64) < a.time.domain.0)
                .saturating_sub(1);
            let end = (c
                .bars
                .partition_point(|b| b.time.as_millisecond() as f64 <= a.time.domain.1)
                + 1)
            .min(c.bars.len());
            for i in start..end {
                samples.push(Sample {
                    x: a.time.at(c.bars[i].time.as_millisecond() as f64),
                    values: values[i],
                });
            }
            if let Some(bar) = bar {
                let i = c
                    .bars
                    .partition_point(|b| b.time < bar.time)
                    .min(values.len() - 1);
                current = values[i];
            }
        }
        Self { samples, current }
    }

    pub(super) fn overlays(&self, c: &Chart, a: Axes, content: Div) -> Div {
        let mut lines: Vec<Line> = vec![(|v| v.sma, MID)];
        if c.indicators.boll {
            lines.push((|v| v.bands.map(|b| b[0]), BAND));
            lines.push((|v| v.bands.map(|b| b[1]), BAND));
        }
        content.child(plot_series(self.samples.clone(), a.price, lines, None))
    }

    pub(super) fn legend(&self, c: &Chart, width: f32) -> Div {
        let quote = |v: Option<f64>| v.map_or_else(|| "—".into(), |p| c.instrument.format_price(p));
        let mean = quote(self.current.sma);
        let length = c.indicators.length();
        let sigma = c.indicators.deviations();
        let text = match (c.indicators.sma, c.indicators.boll) {
            (true, true) => format!("SMA {length}  {mean}   BOLL {sigma}σ"),
            (_, true) => format!("BOLL {length}  {sigma}σ   {mean}"),
            _ => format!("SMA {length}   {mean}"),
        };
        let mut line = label(6., c.overlay_top() + 9., text)
            .text_color(rgb(MID))
            .flex()
            .gap(px(8.));
        if c.indicators.boll {
            let [lower, upper] = [0, 1].map(|i| quote(self.current.bands.map(|pair| pair[i])));
            line = line.child(
                div()
                    .text_color(rgb(BAND))
                    .child(format!("↑ {upper}  ↓ {lower}")),
            );
        }
        line.text_size(px(if width < 380. { 11. } else { 12. }))
    }

    pub(super) fn panes(&self, c: &Chart, a: Axes, mut root: Div, cursor: Option<f32>) -> Div {
        let count = c.indicators.pane_count();
        if count == 0 {
            return root;
        }
        let mut top = a.price.range.0;
        let height = (c.time_axis_y() - top) / count as f32;
        let right = a.time.range.1;
        let price = c.bars.last().map_or(0., |b| b.close);
        let digits = (c.instrument.decimals(price) + 1).min(5);
        for rsi in [true, false] {
            if !(if rsi {
                c.indicators.rsi
            } else {
                c.indicators.macd
            }) {
                continue;
            }
            let mut pane = rect(0., top, right + PRICE_GUTTER, height)
                .overflow_hidden()
                .bg(rgb(PAPER));
            let mut body = rect(0., 0., right, height).overflow_hidden();
            let range = ((height - 5.).max(24.), 22.);
            if rsi {
                let y = Linear::new((0., 100.), range);
                let high = y.at(70.);
                let low = y.at(30.);
                body = body.child(rect(0., high, right, low - high).bg(rgb(0xf7f5fc)));
                for (v, pos) in [("70", high), ("30", low)] {
                    body = body.child(rect(0., pos, right, 1.).bg(rgb(0xe1daf1)));
                    if height >= 70. {
                        pane = pane.child(price_label(right, pos, v.into()).text_size(px(11.)));
                    }
                }
                let value = self
                    .current
                    .rsi
                    .map_or_else(|| "—".to_owned(), |n| format!("{n:.2}"));
                body = body.child(plot_series(
                    self.samples.clone(),
                    y,
                    vec![(|v| v.rsi, RSI)],
                    None,
                ));
                pane = pane.child(
                    label(
                        6.,
                        12.,
                        format!("RSI  {}     {value}", c.indicators.rsi_length()),
                    )
                    .text_color(rgb(RSI)),
                );
            } else {
                let values = self
                    .samples
                    .iter()
                    .filter(|s| (0. ..=right).contains(&s.x))
                    .flat_map(|s| [s.values.macd, s.values.signal, s.values.histogram])
                    .flatten();
                let (lo, hi) = values.fold((0_f64, 0_f64), |(lo, hi), v| (lo.min(v), hi.max(v)));
                let pad = if lo == hi { 1. } else { (hi - lo) * 0.08 };
                let y = Linear::new((lo - pad, hi + pad), range);
                body = body
                    .child(rect(0., y.at(0.), right, 1.).bg(rgb(AXIS)))
                    .child(plot_series(
                        self.samples.clone(),
                        y,
                        vec![(|v| v.macd, MACD), (|v| v.signal, MID)],
                        Some(a.spacing()),
                    ));
                let mut legend = label(
                    6.,
                    12.,
                    if right < 350. {
                        "MACD".into()
                    } else {
                        let [fast, slow, signal] = c.indicators.macd_lengths();
                        format!("MACD  {fast}  {slow}  {signal}")
                    },
                )
                .flex()
                .gap(px(8.))
                .text_size(px(if right < 350. { 11. } else { 12. }));
                let hist = self.current.histogram;
                for (number, color) in [
                    (self.current.macd, MACD),
                    (self.current.signal, MID),
                    (hist, direction_ink(hist.unwrap_or(0.) >= 0.)),
                ] {
                    let text = number.map_or_else(|| "—".to_owned(), |n| format!("{n:.digits$}"));
                    legend = legend.child(div().text_color(rgb(color)).child(text));
                }
                pane = pane.child(legend).child(price_label(
                    right,
                    y.at(0.).clamp(10., (height - 10.).max(10.)),
                    "0".into(),
                ));
            }
            if let Some(x) = cursor {
                body = body.child(rect(x, 21., 1., height - 21.).bg(rgba(0x656e8066)));
            }
            root = root.child(
                pane.child(body)
                    .child(rect(0., 0., right, 1.).bg(rgb(AXIS)))
                    .child(rect(right, 0., 1., height).bg(rgb(AXIS))),
            );
            top += height;
        }
        root.child(rect(0., c.time_axis_y(), right, 1.).bg(rgb(AXIS)))
    }
}

fn plot_series(
    samples: Vec<Sample>,
    axis: Linear,
    lines: Vec<Line>,
    histogram: Option<f32>,
) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            if let Some(spacing) = histogram {
                let w = (spacing * 0.68).clamp(0.75, 16.);
                let zero = axis.at(0.);
                for s in &samples {
                    let Some(value) = s.values.histogram else {
                        continue;
                    };
                    let y = axis.at(value);
                    let rect = Rect {
                        x: s.x - w / 2.,
                        y: zero.min(y),
                        w,
                        h: (y - zero).abs(),
                    };
                    let ink = if value >= 0. { 0x49ac98aa } else { 0xdf7479aa };
                    window.paint_quad(fill(place(bounds.origin, rect), rgba(ink)));
                }
            }
            for (get, color) in lines {
                let mut path = PathBuilder::stroke(px(1.35));
                let mut open = false;
                let mut segments = false;
                for sample in &samples {
                    let Some(value) = get(sample.values) else {
                        open = false;
                        continue;
                    };
                    let pt = bounds.origin + point(px(sample.x), px(axis.at(value)));
                    if open {
                        path.line_to(pt);
                        segments = true;
                    } else {
                        path.move_to(pt);
                        open = true;
                    }
                }
                if segments && let Ok(path) = path.build() {
                    window.paint_path(path, rgb(color));
                }
            }
        },
    )
    .absolute()
    .size_full()
}
