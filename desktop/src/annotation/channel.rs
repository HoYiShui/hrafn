use super::{Annotation, Instrument, Price};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ParallelChannel {
    pub start_ms: i64,
    pub end_ms: i64,
    pub lower_start_price: Price,
    pub lower_end_price: Price,
    pub upper_start_price: Price,
    pub upper_end_price: Price,
}

impl ParallelChannel {
    pub(crate) fn from_trend(
        trend: Annotation,
        offset: i128,
        instrument: Instrument,
    ) -> Option<Self> {
        let Annotation::Trend {
            start_ms,
            end_ms,
            start_price,
            end_price,
        } = trend
        else {
            return None;
        };
        let parallel_start = start_price.checked_shift(offset)?;
        let parallel_end = end_price.checked_shift(offset)?;
        let channel = Self {
            start_ms,
            end_ms,
            lower_start_price: start_price.min(parallel_start),
            lower_end_price: end_price.min(parallel_end),
            upper_start_price: start_price.max(parallel_start),
            upper_end_price: end_price.max(parallel_end),
        };
        channel.is_valid_for(instrument).then_some(channel)
    }

    pub(crate) fn width(self) -> i128 {
        self.upper_start_price
            .difference_units(self.lower_start_price)
    }

    pub(crate) fn is_valid_for(self, instrument: Instrument) -> bool {
        let width = self.width();
        self.start_ms > 0
            && self.start_ms < self.end_ms
            && self.end_ms <= 9_007_199_254_740_991
            && width > 0
            && width == self.upper_end_price.difference_units(self.lower_end_price)
            && [
                self.lower_start_price,
                self.lower_end_price,
                self.upper_start_price,
                self.upper_end_price,
            ]
            .into_iter()
            .all(|price| price.is_valid_for(instrument))
    }

    pub(crate) fn rails(self) -> [Annotation; 2] {
        [
            (self.lower_start_price, self.lower_end_price),
            (self.upper_start_price, self.upper_end_price),
        ]
        .map(|(start_price, end_price)| Annotation::Trend {
            start_ms: self.start_ms,
            end_ms: self.end_ms,
            start_price,
            end_price,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn channel_round_trips_both_rails_and_rejects_invalid_geometry() {
        let wire = json!({"kind":"parallel_channel","start_ms":20,"end_ms":30,
            "lower_start_price":"8.1259","lower_end_price":"8.1234",
            "upper_start_price":"8.1266","upper_end_price":"8.1241"});
        let mark: Annotation = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(mark).unwrap(), wire);
        assert!(mark.is_valid_for(Instrument::Sol));
        assert!(!mark.is_valid_for(Instrument::Btc));
        assert_eq!(
            mark.price_range(),
            ("8.1234".parse().unwrap(), "8.1266".parse().unwrap())
        );
        for (field, value) in [
            ("start_ms", json!(30)),
            ("upper_end_price", json!("8.1242")),
            ("upper_end_price", json!("0")),
            ("upper_start_price", json!("8.1259")),
        ] {
            let mut invalid = wire.clone();
            invalid[field] = value;
            assert!(serde_json::from_value::<Annotation>(invalid).is_err());
        }
        let Annotation::Channel(channel) = mark else {
            unreachable!()
        };
        let [lower, upper] = channel.rails();
        assert_eq!(
            ParallelChannel::from_trend(lower, channel.width(), Instrument::Sol),
            Some(channel)
        );
        assert_eq!(
            ParallelChannel::from_trend(upper, -channel.width(), Instrument::Sol),
            Some(channel)
        );
        assert!(ParallelChannel::from_trend(lower, 0, Instrument::Sol).is_none());
    }
}
