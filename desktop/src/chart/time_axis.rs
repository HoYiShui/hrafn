use super::{Chart, HOUR, Linear, TimeZone, Timestamp};

impl Chart {
    pub(crate) fn time_zone(&self) -> &TimeZone {
        &self.time_zone
    }

    pub(crate) fn set_time_zone(&mut self, zone: TimeZone) {
        self.time_zone = zone;
    }

    pub(crate) fn format_clock(&self, now: Timestamp) -> String {
        let local = now.to_zoned(self.time_zone.clone());
        let seconds = local.offset().seconds();
        let time = local.strftime("%H:%M:%S");
        if seconds == 0 {
            return format!("{time} (UTC)");
        }
        let sign = if seconds < 0 { '-' } else { '+' };
        let seconds = seconds.abs();
        let hours = seconds / 3600;
        let minutes = (seconds % 3600) / 60;
        let remainder = seconds % 60;
        let suffix = if remainder != 0 {
            format!(":{minutes:02}:{remainder:02}")
        } else if minutes != 0 {
            format!(":{minutes:02}")
        } else {
            String::new()
        };
        format!("{time} (UTC{sign}{hours}{suffix})")
    }

    pub(super) fn format_axis_time(&self, ms: i64, format: &str) -> String {
        Timestamp::from_millisecond(ms)
            .map(|t| self.time_zone.to_datetime(t).strftime(format).to_string())
            .unwrap_or_default()
    }
}

pub(super) fn time_ticks(time: Linear, interval: i64, zone: &TimeZone) -> Vec<(f32, String, bool)> {
    let span = time.domain.1 - time.domain.0;
    let min_step = span * 72. / f64::from(time.range.1);
    let Ok(start) = Timestamp::from_millisecond(time.domain.0.ceil() as i64) else {
        return Vec::new();
    };
    let end = time.domain.1.floor() as i64;
    if interval >= 24 * HOUR && span >= (60 * 24 * HOUR) as f64 {
        return month_ticks(time, zone, start, end, min_step);
    }
    let interval = interval.max(1);
    let step = [
        1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 72, 96, 144, 192, 288, 480, 672, 960, 1344, 2016,
        2688, 4032, 5376, 8064, 12096, 16128, 24192, 32256, 48384, 64512, 96768, 129024, 193536,
    ]
    .into_iter()
    .map(|n: i64| n * (HOUR / 4))
    .find(|&n| n as f64 >= min_step && n % interval == 0)
    .unwrap_or_else(|| ((min_step / interval as f64).ceil() as i64).max(1) * interval);
    let mut ticks: Vec<(f32, String, bool)> = Vec::new();
    let mut start_ms = start.as_millisecond();
    let mut offset_ms = i64::from(zone.to_offset(start).seconds()) * 1000;
    // Align each constant-offset segment in local time. The underlying axis stays in UTC,
    // so a spring-forward hour has no position and a repeated hour has two positions.
    let transitions = zone
        .following(start)
        .map(|t| {
            (
                t.timestamp().as_millisecond(),
                i64::from(t.offset().seconds()) * 1000,
            )
        })
        .take_while(|&(ms, _)| ms <= end)
        .chain(std::iter::once((end + 1, 0)));
    for (until, next_offset) in transitions {
        let first = start_ms + (-(start_ms + offset_ms)).rem_euclid(step);
        for ms in (first..until).step_by(step as usize) {
            let x = time.at(ms as f64);
            if !(24. ..=time.range.1 - 24.).contains(&x) {
                continue;
            }
            let day = (ms + offset_ms).rem_euclid(24 * HOUR) == 0;
            if let Some(&(previous, _, previous_day)) = ticks.last()
                && x - previous < 71.99
            {
                if day && !previous_day {
                    ticks.pop();
                } else {
                    continue;
                }
            }
            if let Ok(timestamp) = Timestamp::from_millisecond(ms) {
                let local = zone.to_datetime(timestamp);
                let text = local.strftime(if day { "%m/%d" } else { "%H:%M" });
                ticks.push((x, text.to_string(), day));
            }
        }
        start_ms = until;
        offset_ms = next_offset;
    }
    ticks
}

fn month_ticks(
    time: Linear,
    zone: &TimeZone,
    start: Timestamp,
    end: i64,
    min_step: f64,
) -> Vec<(f32, String, bool)> {
    let step = [1, 2, 3, 6, 12, 24, 60]
        .into_iter()
        .find(|&months| (months * 28 * 24 * HOUR) as f64 >= min_step)
        .unwrap_or(60);
    let mut month = zone.to_datetime(start).date().first_of_month();
    let index = i64::from(month.year()) * 12 + i64::from(month.month()) - 1;
    let Ok(aligned) = month.checked_add(jiff::Span::new().months((-index).rem_euclid(step))) else {
        return Vec::new();
    };
    month = aligned;
    let mut ticks = Vec::new();
    while let Ok(at) = zone.to_timestamp(month.at(0, 0, 0, 0)) {
        let ms = at.as_millisecond();
        if ms > end {
            break;
        }
        let x = time.at(ms as f64);
        if (24. ..=time.range.1 - 24.).contains(&x) {
            let year = month.month() == 1;
            let text = month.strftime(if step >= 12 || year { "%Y" } else { "%b" });
            ticks.push((x, text.to_string(), year));
        }
        let Ok(next) = month.checked_add(jiff::Span::new().months(step)) else {
            break;
        };
        month = next;
    }
    ticks
}

#[cfg(test)]
mod tests {
    use super::{Chart, HOUR, Linear, TimeZone, Timestamp, time_ticks};
    use jiff::tz::{Offset, offset};

    fn timestamp_for_tests(value: &str) -> Timestamp {
        value.parse().unwrap()
    }

    #[test]
    fn time_zone_moves_the_midnight_tick_and_formats_the_same_market_timestamp() {
        let start = timestamp_for_tests("2025-01-01T12:00:00Z");
        let end = timestamp_for_tests("2025-01-02T04:00:00Z");
        let axis = Linear::new(
            (start.as_millisecond() as f64, end.as_millisecond() as f64),
            (0., 1600.),
        );
        let mut chart = Chart::example();
        let raw = chart.visible_range_ms();
        assert_eq!(chart.time_zone(), &TimeZone::system());
        for (zone, utc_midnight, clock) in [
            (TimeZone::UTC, "2025-01-02T00:00:00Z", "12:00:00 (UTC)"),
            (
                TimeZone::fixed(offset(8)),
                "2025-01-01T16:00:00Z",
                "20:00:00 (UTC+8)",
            ),
            (
                TimeZone::fixed(Offset::from_seconds(19_800).unwrap()),
                "2025-01-01T18:30:00Z",
                "17:30:00 (UTC+5:30)",
            ),
        ] {
            chart.set_time_zone(zone);
            let midnight = time_ticks(axis, HOUR, chart.time_zone())
                .into_iter()
                .find(|tick| tick.2)
                .unwrap();
            let at = timestamp_for_tests(utc_midnight).as_millisecond();
            assert_eq!(midnight.0, axis.at(at as f64));
            assert_eq!(midnight.1, "01/02");
            assert_eq!(chart.format_axis_time(at, "%m/%d %H:%M"), "01/02 00:00");
            assert_eq!(chart.format_clock(start), clock);
            assert_eq!(chart.visible_range_ms(), raw);
        }
    }

    #[test]
    fn daylight_saving_fold_emits_distinct_positions_for_the_repeated_hour() {
        let start = timestamp_for_tests("2025-11-02T03:00:00Z");
        let end = timestamp_for_tests("2025-11-02T10:00:00Z");
        let axis = Linear::new(
            (start.as_millisecond() as f64, end.as_millisecond() as f64),
            (0., 840.),
        );
        let zone = TimeZone::get("America/New_York").unwrap();
        let repeated: Vec<_> = time_ticks(axis, HOUR, &zone)
            .into_iter()
            .filter_map(|(x, text, _)| (text == "01:00").then_some(x))
            .collect();
        let expected = [2, 3].map(|hour| axis.at((start.as_millisecond() + hour * HOUR) as f64));
        assert_eq!(repeated, expected);
    }
}
