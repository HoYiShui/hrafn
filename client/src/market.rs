//! Candle times are UTC opens. Each series belongs to one market and interval.
mod discussion;
mod indicators;
mod replay;

pub use discussion::*;
pub use indicators::*;
pub use replay::*;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Candle {
    pub time_ms: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

pub fn is_closed(open_ms: i64, interval_ms: i64, cutoff_ms: i64) -> bool {
    open_ms
        .checked_add(interval_ms)
        .is_some_and(|end| end <= cutoff_ms)
}

/// Keep the previous provisional slot until reconciliation closes it.
pub fn forming_candle<T: Copy>(
    current: Option<T>,
    latest: Option<T>,
    retain: bool,
    close: i64,
    time: impl Fn(&T) -> i64,
) -> Option<T> {
    latest
        .filter(|bar| time(bar) == close)
        .or_else(|| current.filter(|bar| retain && time(bar) >= close))
}

/// Reconcile a validated, strictly increasing page. Only splice its overlap.
pub fn merge_candle_slots<T: Copy + PartialEq>(
    series: &mut Vec<T>,
    bars: Vec<T>,
    time: impl Fn(&T) -> i64,
) -> bool {
    if bars.is_empty() {
        return false;
    }
    let first = series.partition_point(|b| time(b) < time(&bars[0]));
    let last = series.partition_point(|b| time(b) <= time(bars.last().unwrap()));
    let mut merged = Vec::with_capacity(last - first + bars.len());
    let mut existing = series[first..last].iter().copied().peekable();
    for bar in bars {
        while let Some(old) = existing.next_if(|old| time(old) < time(&bar)) {
            merged.push(old);
        }
        if existing.peek().is_some_and(|old| time(old) == time(&bar)) {
            existing.next();
        }
        merged.push(bar);
    }
    merged.extend(existing);
    if merged == series[first..last] {
        return false;
    }
    series.splice(first..last, merged);
    true
}

/// A delayed warmup read cannot overwrite a reconciled slot or extend the cutoff.
pub fn apply_candle_warmup<T: Copy + PartialEq>(
    series: &mut Vec<T>,
    mut bars: Vec<T>,
    interval_ms: i64,
    cutoff_ms: i64,
    time: impl Fn(&T) -> i64,
) -> usize {
    bars.retain(|bar| {
        is_closed(time(bar), interval_ms, cutoff_ms)
            && series.binary_search_by_key(&time(bar), &time).is_err()
    });
    let count = bars.len();
    merge_candle_slots(series, bars, time);
    count
}

pub fn missing_windows(
    mut start_ms: i64,
    end_ms: i64,
    interval_ms: i64,
    opens: impl Iterator<Item = i64>,
) -> Vec<(i64, i64)> {
    let mut missing = Vec::new();
    for open in opens {
        if start_ms < open {
            missing.push((start_ms, open));
        }
        start_ms = open + interval_ms;
    }
    if start_ms < end_ms {
        missing.push((start_ms, end_ms));
    }
    missing
}

#[cfg(test)]
mod tests;
