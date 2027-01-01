pub struct ReplayClock<T = super::Candle> {
    time: fn(&T) -> i64,
    bars: Vec<T>,
    interval_ms: i64,
    pub cursor_ms: i64,
}

impl<T: Copy> ReplayClock<T> {
    pub fn new(
        bars: &[T],
        interval_ms: i64,
        visible_start_ms: i64,
        fill_ms: Option<i64>,
        time: fn(&T) -> i64,
    ) -> Option<Self> {
        if interval_ms <= 0 {
            return None;
        }
        let first = match fill_ms {
            Some(fill_ms) => Self::get_fill_bar(bars, interval_ms, fill_ms, time),
            None => bars
                .iter()
                .find(|bar| time(bar) >= visible_start_ms)
                .or_else(|| bars.last()),
        }?;
        Some(Self {
            time,
            bars: bars.to_vec(),
            interval_ms,
            cursor_ms: time(first) + interval_ms,
        })
    }

    pub fn get_fill_bar(
        bars: &[T],
        interval_ms: i64,
        fill_ms: i64,
        time: fn(&T) -> i64,
    ) -> Option<&T> {
        if interval_ms <= 0 {
            return None;
        }
        let open = fill_ms.div_euclid(interval_ms) * interval_ms;
        let index = bars.binary_search_by_key(&open, |bar| time(bar)).ok()?;
        bars.get(index)
    }

    pub fn visible_bars(&self) -> &[T] {
        &self.bars[..self.bars.partition_point(|bar| {
            super::is_closed((self.time)(bar), self.interval_ms, self.cursor_ms)
        })]
    }

    pub fn next_close(&self) -> Option<i64> {
        self.bars
            .get(self.visible_bars().len())
            .filter(|bar| (self.time)(bar) == self.cursor_ms)
            .map(|_| self.cursor_ms + self.interval_ms)
    }

    pub fn is_at_gap(&self) -> bool {
        self.visible_bars().len() < self.bars.len() && self.next_close().is_none()
    }

    pub fn step(&mut self) -> bool {
        let Some(next) = self.next_close() else {
            return false;
        };
        self.cursor_ms = next;
        true
    }
}
