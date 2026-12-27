use super::*;

pub(super) struct Studies {
    lengths: [usize; 4],
    values: Vec<[Option<f64>; 4]>,
}

window_replay_fixture!(chart_probe, impl Chart {
    pub(crate) fn last_ema_group(&self) -> Option<[Option<f64>; 4]> {
        Studies::new(self).values.last().copied()
    }
});

impl Studies {
    pub(super) fn new(c: &Chart) -> Self {
        let lengths = c.indicators.group();
        let mut values = Vec::new();
        if c.show_ema {
            let mut avg = [0.; 4];
            let mut n = 0;
            let mut previous = None;
            for b in &c.bars {
                if !c.is_closed(b) {
                    values.resize(c.bars.len(), [None; 4]);
                    break;
                }
                let t = b.time.as_millisecond();
                if previous != Some(t) {
                    n = 0;
                }
                previous = Some(t + c.interval_ms);
                n += 1;
                values.push(std::array::from_fn(|k| {
                    let period = lengths[k];
                    avg[k] = if n == 1 {
                        b.close
                    } else {
                        avg[k] + 2. * (b.close - avg[k]) / (period as f64 + 1.)
                    };
                    (n >= period).then_some(avg[k])
                }));
            }
        }
        Self { lengths, values }
    }

    pub(super) fn legend(
        &self,
        p: &Palette,
        instrument: Instrument,
        index: usize,
        top: f32,
        width: f32,
    ) -> Div {
        let mut line = div()
            .absolute()
            .top(px(top))
            .left(px(6.))
            .h(px(21.))
            .flex()
            .items_center()
            .gap(px(if width < 385. { 6. } else { 10. }))
            .text_size(px(if width < 385. { 11. } else { 12. }))
            .line_height(px(18.))
            .whitespace_nowrap()
            .text_color(rgb(p.muted))
            .child(if width < 385. {
                "EMA".to_string()
            } else {
                format!("EMA  {}", self.lengths.map(|v| v.to_string()).join("  "))
            });
        for (k, v) in self.values[index].iter().enumerate() {
            let number = v.map_or_else(|| "—".into(), |n| instrument.format_price(n));
            let value = if width < 385. {
                format!("{}·{number}", self.lengths[k])
            } else {
                number
            };
            line = line.child(div().text_color(rgb(p.chart.ema[k])).child(value));
        }
        ely_core::typography::tabular(line)
    }

    pub(super) fn lines(
        &self,
        p: &'static Palette,
        c: &Chart,
        a: Axes,
    ) -> impl IntoElement + use<> {
        let start = c
            .bars
            .partition_point(|b| (b.time.as_millisecond() as f64) < a.time.domain.0)
            .saturating_sub(1);
        let end = (c
            .bars
            .partition_point(|b| b.time.as_millisecond() as f64 <= a.time.domain.1)
            + 1)
        .min(c.bars.len());
        let samples: Vec<_> = (start..end)
            .map(|i| {
                (
                    a.time.at(c.bars[i].time.as_millisecond() as f64),
                    self.values[i],
                    i > 0
                        && c.bars[i].time.as_millisecond() - c.bars[i - 1].time.as_millisecond()
                            != c.interval_ms,
                )
            })
            .collect();
        canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                for (k, ink) in p.chart.ema.into_iter().enumerate() {
                    let mut path = PathBuilder::stroke(px(if k == 3 { 1.45 } else { 0.9 }));
                    let mut open = false;
                    let mut segments = false;
                    for (x, readings, gap) in &samples {
                        if *gap {
                            open = false;
                        }
                        let Some(value) = readings[k] else {
                            open = false;
                            continue;
                        };
                        let p = bounds.origin + point(px(*x), px(a.price.at(value)));
                        if open {
                            path.line_to(p);
                            segments = true;
                        } else {
                            path.move_to(p);
                            open = true;
                        }
                    }
                    if segments && let Ok(path) = path.build() {
                        window.paint_path(path, rgb(ink));
                    }
                }
            },
        )
        .absolute()
        .size_full()
    }

    pub(super) fn price_tags(&self, a: Axes, mut reserved: Vec<f32>) -> Vec<(f32, f64, usize)> {
        let Some(values) = self.values.last() else {
            return vec![];
        };
        let (bottom, top) = a.price.range;
        let mut tags: Vec<_> = values
            .iter()
            .enumerate()
            .filter_map(|(k, &v)| v.map(|v| (a.price.at(v), v, k)))
            .filter(|(y, _, _)| (top..=bottom).contains(y))
            .collect();
        tags.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut lower = top + 10.;
        let mut out = Vec::new();
        for (i, &(y, v, ink)) in tags.iter().enumerate() {
            let upper = bottom - 10. - (tags.len() - 1 - i) as f32 * 20.;
            if lower > upper {
                break;
            }
            let target = y.clamp(lower, upper);
            let fits =
                |p: f32| p >= lower && p <= upper && reserved.iter().all(|r| (p - r).abs() >= 20.);
            let Some(pos) = std::iter::once(target)
                .chain(reserved.iter().flat_map(|r| [r - 20., r + 20.]))
                .filter(|&p| fits(p))
                .min_by(|x, z| (x - y).abs().total_cmp(&(z - y).abs()))
            else {
                continue;
            };
            if (pos - y).abs() > 82. {
                continue;
            }
            out.push((pos, v, ink));
            reserved.push(pos);
            lower = pos + 20.;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::{Chart, Studies};
    use gpui::{Bounds, point, px, size};
    #[test]
    fn ema_uses_closed_bars_and_restarts_after_gaps() {
        let mut chart = Chart::example();
        chart.show_ema = true;
        for b in &mut chart.bars {
            b.close = 100.;
        }
        chart.bars[103].close = 110.;
        let s = Studies::new(&chart);
        assert_eq!(s.values[8], [Some(100.), None, None, None]);
        assert_eq!(s.values[102][3], None);
        assert_eq!(
            s.values[103],
            [
                Some(102.),
                Some(100. + 20. / 27.),
                Some(100. + 20. / 53.),
                Some(100. + 20. / 105.)
            ]
        );
        chart.bars.remove(102);
        assert_eq!(Studies::new(&chart).values[102], [None; 4]);
    }
    #[test]
    fn clustered_prices_keep_the_cursor_and_close_unobstructed() {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(480.), px(560.)));
        let a = chart.axes();
        let s = Studies {
            lengths: chart.indicators.group(),
            values: vec![[Some(a.price.value(240.)); 4]],
        };
        let tags = s.price_tags(a, vec![239., 259.]);
        assert_eq!(tags.len(), 4);
        assert!(tags.windows(2).all(|p| p[1].0 - p[0].0 >= 20.));
        assert!(
            tags.iter()
                .all(|p| (p.0 - 239.).abs() >= 20. && (p.0 - 259.).abs() >= 20.)
        );
    }
}
