use super::*;
use crate::{
    annotation::Instrument,
    api::{CandleHistory, ChartKey, Interval, WarmupPages},
};

impl Chart {
    pub(crate) fn market_key(&self) -> Option<ChartKey> {
        Some(ChartKey::new(
            self.instrument,
            Interval::from_ms(self.interval_ms)?,
        ))
    }

    pub(crate) fn new_market_chart(key: ChartKey, bars: Vec<Candle>, as_of_ms: i64) -> Self {
        let mut chart = Self::new(bars, as_of_ms);
        chart.instrument = key.instrument;
        chart.interval_ms = key.interval.ms();
        chart
    }

    pub(crate) fn from_candle_history(key: ChartKey, history: CandleHistory) -> Self {
        let mut chart = Self::new_market_chart(key, history.bars, history.as_of_ms);
        chart.warmup = history.warmup;
        chart
    }

    pub(crate) fn can_apply_candle_warmup(&self) -> bool {
        self.drag.is_none()
    }

    pub(crate) fn apply_candle_warmup(&mut self, mut pages: WarmupPages) {
        // Keep already loaded candles, including any reconciled while the read was in flight.
        pages.bars.retain(|bar| {
            self.bars
                .binary_search_by_key(&bar.time, |bar| bar.time)
                .is_err()
        });
        self.warmup_backfill_count += pages.bars.len();
        self.merge_candle_slots(pages.bars);
        if let Some(warmup) = self.warmup {
            let interval = self.market_key().expect("market chart").interval;
            self.warmup = warmup.update(interval, &self.bars, pages.retry);
        }
    }

    pub(crate) fn market_example(key: ChartKey) -> Self {
        let example = Self::example();
        if key == ChartKey::default() {
            return example;
        }
        let scale = match key.instrument {
            Instrument::Btc => 1.0,
            Instrument::Eth => 0.035,
            Instrument::Sol => 0.0018,
        };
        let duration = key.interval.ms();
        let cutoff = example.as_of_ms.div_euclid(duration) * duration;
        let count = example.bars.len() as i64;
        let bars = example
            .bars
            .into_iter()
            .enumerate()
            .map(|(i, bar)| {
                let time = Timestamp::from_millisecond(cutoff - (count - i as i64) * duration)
                    .expect("example chart timestamp");
                Candle::new(
                    time,
                    (
                        bar.open * scale,
                        bar.high * scale,
                        bar.low * scale,
                        bar.close * scale,
                    ),
                    bar.volume,
                )
            })
            .collect();
        Self::new_market_chart(key, bars, cutoff)
    }
    pub(crate) fn forming_candle(&self) -> Option<Candle> {
        self.forming
    }

    pub(crate) fn last_closed_ms(&self) -> i64 {
        self.bars.last().unwrap().time.as_millisecond() + self.interval_ms
    }

    pub(crate) fn can_update_market(&self) -> bool {
        self.history.is_none() && self.drag.is_none()
    }

    pub(crate) fn should_load_older_market(&self) -> bool {
        self.can_update_market() && self.is_near_history_edge()
    }

    // A forming candle stays on the chart across a boundary until the closed
    // endpoint replaces it. The next forming bar can then take its own slot.
    pub(crate) fn update_forming_candle(&mut self, latest: Option<Candle>, retain: bool) -> bool {
        if !self.can_update_market() {
            return false;
        }
        let close = self.last_closed_ms();
        let next = latest
            .filter(|bar| bar.time.as_millisecond() == close)
            .or_else(|| {
                self.forming
                    .filter(|bar| retain && bar.time.as_millisecond() >= close)
            });
        let changed = self.forming != next;
        self.forming = next;
        changed
    }

    pub(crate) fn merge_closed_candles(
        &mut self,
        bars: Vec<Candle>,
        draft_cutoff: Option<i64>,
    ) -> bool {
        if !self.can_update_market() {
            return false;
        }
        let previous_close = self.last_closed_ms();
        if !self.merge_candle_slots(bars) {
            return false;
        }
        let close = self.last_closed_ms();
        if close > previous_close && close > self.as_of_ms {
            if self.drawings.draft_as_of_ms.is_none() {
                self.drawings.draft_as_of_ms = draft_cutoff;
            }
            self.as_of_ms = close;
        }
        if self
            .forming
            .is_some_and(|bar| bar.time.as_millisecond() < close)
        {
            self.forming = None;
        }
        true
    }

    fn merge_candle_slots(&mut self, bars: Vec<Candle>) -> bool {
        if bars.is_empty() {
            return false;
        }
        let first = self.bars.partition_point(|b| b.time < bars[0].time);
        let last = self
            .bars
            .partition_point(|b| b.time <= bars.last().unwrap().time);
        let mut merged = Vec::with_capacity(last - first + bars.len());
        let mut existing = self.bars[first..last].iter().copied().peekable();
        for bar in bars {
            while let Some(old) = existing.next_if(|old| old.time < bar.time) {
                merged.push(old);
            }
            if existing.peek().is_some_and(|old| old.time == bar.time) {
                existing.next();
            }
            merged.push(bar);
        }
        merged.extend(existing);
        if merged == self.bars[first..last] {
            return false;
        }
        self.bars.splice(first..last, merged);
        true
    }

    pub(super) fn displayed_last_candle(&self) -> Candle {
        self.forming.unwrap_or_else(|| *self.bars.last().unwrap())
    }

    pub(super) fn visible_bars(&self, (start, end): (f64, f64)) -> &[Candle] {
        let first = self
            .bars
            .partition_point(|b| (b.time.as_millisecond() as f64) < start);
        let last = self
            .bars
            .partition_point(|b| b.time.as_millisecond() as f64 <= end);
        &self.bars[first..last]
    }
}

#[cfg(test)]
mod tests {
    use super::{Annotation, Candle, Chart, HOUR, Timestamp, Tool};
    use gpui::{Bounds, point, px, size};

    fn bar_for_tests(open: i64, close: f64) -> Candle {
        Candle::new(
            Timestamp::from_millisecond(open).unwrap(),
            (100., 130., 90., close),
            3.,
        )
    }

    #[test]
    fn synthetic_charts_cover_each_market_and_interval_with_closed_aligned_bars() {
        for instrument in super::Instrument::ALL {
            for interval in [
                super::Interval::M15,
                super::Interval::H1,
                super::Interval::H4,
                super::Interval::D1,
            ] {
                let key = super::ChartKey::new(instrument, interval);
                let example = Chart::market_example(key);
                assert_eq!(example.market_key(), Some(key));
                assert_eq!(example.last_closed_ms(), example.as_of_ms);
                assert!(example.bars.windows(2).all(|pair| {
                    let open = pair[0].time.as_millisecond();
                    open % interval.ms() == 0
                        && pair[1].time.as_millisecond() - open == interval.ms()
                }));
                let close = example.bars.last().unwrap().close;
                match instrument {
                    super::Instrument::Btc => assert!((90_000. ..100_000.).contains(&close)),
                    super::Instrument::Eth => assert!((3_000. ..4_000.).contains(&close)),
                    super::Instrument::Sol => assert!((150. ..200.).contains(&close)),
                }
            }
        }
    }

    #[test]
    fn provisional_replacement_preserves_draft_cutoff_and_avoids_duplicate_slots() {
        let mut chart = Chart::new(vec![bar_for_tests(HOUR, 105.)], 2 * HOUR);
        let provisional = bar_for_tests(2 * HOUR, 110.);
        let next = bar_for_tests(3 * HOUR, 115.);
        assert!(chart.update_forming_candle(Some(provisional), true));
        let viewport = chart.visible_range_ms();
        assert!(!chart.update_forming_candle(Some(next), true));
        assert_eq!(chart.forming, Some(provisional));
        assert_eq!(chart.visible_range_ms(), viewport);
        assert_eq!(chart.bars.len(), 1);
        assert_eq!(chart.as_of_ms, 2 * HOUR);

        let confirmed = bar_for_tests(2 * HOUR, 112.);
        assert!(chart.merge_closed_candles(vec![confirmed], Some(2 * HOUR)));
        assert!(chart.update_forming_candle(Some(next), true));
        assert_eq!(chart.bars, [bar_for_tests(HOUR, 105.), confirmed]);
        assert_eq!(chart.forming, Some(next));
        assert_eq!(chart.as_of_ms, 3 * HOUR);
        assert_eq!(chart.drawings.draft_as_of_ms, Some(2 * HOUR));
        assert!(!chart.merge_closed_candles(vec![confirmed], Some(3 * HOUR)));
        assert_eq!(chart.forming, Some(next));
    }

    #[test]
    fn prepending_preserves_viewport_and_pauses_market_updates_during_user_input() {
        let mut chart = Chart::example();
        chart.bounds = Bounds::new(point(px(0.), px(0.)), size(px(904.), px(480.)));
        let first = chart.bars[0].time.as_millisecond();
        let cutoff = chart.as_of_ms;
        chart.shift_time(((first - 40 * HOUR) as f64, (first + 40 * HOUR) as f64));
        assert!(chart.should_load_older_market());
        let viewport = chart.visible_range_ms();
        let older = bar_for_tests(first - HOUR, 105.);
        let live = bar_for_tests(cutoff, 115.);

        chart.select_tool(Some(Tool::Trend));
        chart.begin((100., 180.));
        assert!(!chart.update_forming_candle(Some(live), true));
        assert!(!chart.merge_closed_candles(vec![older], None));
        chart.cancel();
        assert!(chart.merge_closed_candles(vec![older], None));
        assert_eq!(chart.bars[0], older);
        assert_eq!(chart.visible_range_ms(), viewport);
        assert_eq!(chart.as_of_ms, cutoff);

        let mark = Annotation::Horizontal {
            start_ms: first,
            price: crate::annotation::Price::from_dollars(100),
        };
        chart.locate(mark);
        assert!(!chart.update_forming_candle(Some(live), true));
        assert!(!chart.should_load_older_market());
    }
}
