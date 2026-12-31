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
            .left(px(8.))
            .max_w(px((width - 16.).max(0.)))
            .overflow_hidden()
            .h(px(20.))
            .flex()
            .items_center()
            .gap(px(if width < 384. { 4. } else { 8. }))
            .text_size(px(if width < 384. { 11. } else { 12. }))
            .line_height(px(20.))
            .whitespace_nowrap()
            .text_color(rgb(p.muted))
            .child("EMA");
        let readings = self.values[index].map(|v| v.map(|n| instrument.format_price(n)));
        for (k, reading) in readings.iter().enumerate() {
            if readings[..k].contains(reading) {
                continue;
            }
            let mut group = div().flex().items_center().flex_shrink_0();
            for (i, _) in readings.iter().enumerate().filter(|(_, v)| *v == reading) {
                group = group.child(div().text_color(rgb(p.chart.ema[i])).child(format!(
                    "{}{}",
                    if i == k { "" } else { "/" },
                    self.lengths[i]
                )));
            }
            line = line.child(
                group.child(
                    div()
                        .ml(px(4.))
                        .child(reading.clone().unwrap_or_else(|| "—".into())),
                ),
            );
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

    pub(super) fn price_tags(
        &self,
        a: Axes,
        instrument: Instrument,
        mut reserved: Vec<(f32, String)>,
    ) -> Vec<(f32, String, usize)> {
        let Some(values) = self.values.last() else {
            return vec![];
        };
        let (bottom, top) = a.price.range;
        let mut tags = Vec::new();
        // Keep each label on its line. The legend retains every omitted period.
        for (k, &value) in values.iter().enumerate() {
            let Some(value) = value else { continue };
            let y = a.price.at(value);
            let text = axis_price(a, instrument, value);
            if (top + LABEL_HEIGHT / 2. ..=bottom - LABEL_HEIGHT / 2.).contains(&y)
                && reserved
                    .iter()
                    .all(|(pos, label)| (y - pos).abs() >= LABEL_HEIGHT + 4. && *label != text)
            {
                reserved.push((y, text.clone()));
                tags.push((y, text, k));
            }
        }
        tags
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
    fn zoom_keeps_ema_at_the_same_hour_and_backfill_restores_a_gap() {
        let mut chart = Chart::example();
        let open = chart.bars[160].time.as_millisecond();
        let end = chart.last_closed_ms();
        chart.restore_review_viewport(open, end);
        let reading = Studies::new(&chart).values[160];
        assert!(reading[3].is_some());
        assert_eq!(chart.visible_warmup_count(), 160);
        chart.zoom_time(2.);
        assert_eq!(chart.visible_warmup_count(), 0);
        assert_eq!(Studies::new(&chart).values[160], reading);

        chart.restore_review_viewport(open, end);
        let missing = chart.bars.remove(100);
        assert_eq!(chart.visible_warmup_count(), 59);
        assert_eq!(chart.bars[159].time.as_millisecond(), open);
        assert_eq!(Studies::new(&chart).values[159][3], None);
        assert!(chart.merge_closed_candles(vec![missing], None));
        assert_eq!(chart.visible_warmup_count(), 160);
        assert_eq!(Studies::new(&chart).values[160], reading);
    }

    #[test]
    fn nearby_ema_labels_stay_on_their_own_side_of_the_close() {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(344.), px(560.)));
        let mut a = chart.axes();
        a.price.domain = (49_000., 50_000.);
        let s = Studies {
            lengths: chart.indicators.group(),
            values: vec![[180., 188., 239., 300.].map(|y| Some(a.price.value(y)))],
        };
        let tags = s.price_tags(a, chart.instrument, vec![(240., String::new())]);
        assert_eq!(tags.len(), 2);
        assert_eq!([tags[0].2, tags[1].2], [0, 3]);
        assert!((tags[0].0 - 180.).abs() < 0.01);
        assert!((tags[1].0 - 300.).abs() < 0.01);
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
        let tags = s.price_tags(a, chart.instrument, vec![]);
        assert_eq!(tags.len(), 1);
        assert!((tags[0].0 - 240.).abs() < 0.01);
        for reserved in [
            vec![(239., String::new()), (259., String::new())],
            vec![(300., tags[0].1.clone())],
        ] {
            assert!(s.price_tags(a, chart.instrument, reserved).is_empty());
        }
    }
}
