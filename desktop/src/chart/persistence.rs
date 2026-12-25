use super::{Chart, Settings, Timestamp, View};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct ChartPreferences {
    settings: Settings,
    show_ema: bool,
    show_volume: bool,
    // Manual time coordinates are UTC milliseconds. A following chart stores no range.
    view: View,
}

impl Default for ChartPreferences {
    fn default() -> Self {
        Self {
            settings: Settings::default(),
            show_ema: true,
            show_volume: false,
            view: View::default(),
        }
    }
}

impl Chart {
    pub(crate) fn preferences(&self) -> ChartPreferences {
        ChartPreferences {
            settings: self.settings,
            show_ema: self.show_ema,
            show_volume: self.show_volume,
            view: self.view,
        }
    }

    pub(crate) fn restore_preferences(&mut self, saved: ChartPreferences) {
        self.view = View {
            time: saved.view.time.filter(|&(start, end)| {
                is_axis_range((start, end))
                    && start >= Timestamp::MIN.as_millisecond() as f64
                    && end <= Timestamp::MAX.as_millisecond() as f64
            }),
            price: saved.view.price.filter(|r| is_axis_range(*r)),
        };
        self.settings = saved.settings;
        self.settings.auto_scale = self.view.price.is_none();
        self.show_ema = saved.show_ema;
        self.show_volume = saved.show_volume;
    }
}

fn is_axis_range((start, end): (f64, f64)) -> bool {
    start.is_finite() && end.is_finite() && end > start && (end - start).is_finite()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ely_finance::Candle;
    use jiff::Timestamp;

    #[test]
    fn restores_an_absolute_time_range_with_newer_market_data() {
        let chart = Chart::example();
        let time = (1_735_600_000_000., 1_735_660_000_000.);
        let mut saved = chart.preferences();
        saved.view = View {
            time: Some(time),
            price: Some((91_000., 97_000.)),
        };
        let later = 1_764_000_000_000;
        let bar = Candle::new(
            Timestamp::from_millisecond(later).unwrap(),
            (51_000., 51_030., 50_990., 51_020.),
            1.,
        );
        let mut reopened = Chart::new(vec![bar], later);
        reopened.restore_preferences(saved);
        assert_eq!(reopened.axes().time.domain, time);
        assert_eq!(reopened.axes().price.domain, (91_000., 97_000.));
        assert_eq!(reopened.as_of_ms, later);
        reopened.restore_preferences(chart.preferences());
        assert!(reopened.axes().time.domain.1 > later as f64);
    }

    #[test]
    fn restores_display_preferences_with_incomplete_axis_data() {
        let mut chart = Chart::example();
        let saved = serde_json::from_value(serde_json::json!({
            "settings": {"grid": true, "auto_scale": false},
            "show_volume": true,
            "view": {"price": [55_000, 55_000]}
        }))
        .unwrap();
        chart.restore_preferences(saved);
        assert!(chart.settings.grid && chart.settings.ohlc && chart.settings.auto_scale);
        assert!(chart.show_volume && chart.show_ema);
        assert!(chart.view.price.is_none() && chart.view.time.is_none());
    }
}
