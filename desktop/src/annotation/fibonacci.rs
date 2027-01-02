use super::{Instrument, Price};
use serde::{Deserialize, Serialize};

/// The anchors are kept in selection order. Zero is the second anchor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fibonacci {
    pub start_ms: i64,
    pub start_price: Price,
    pub end_ms: i64,
    pub end_price: Price,
}

impl Fibonacci {
    pub(crate) const LEVELS: [(i128, &'static str); 7] = [
        (0, "0%"),
        (236, "23.6%"),
        (382, "38.2%"),
        (500, "50%"),
        (618, "61.8%"),
        (786, "78.6%"),
        (1000, "100%"),
    ];

    pub(crate) fn is_valid_for(self, instrument: Instrument) -> bool {
        let valid_time = |ms| (1..=9_007_199_254_740_991).contains(&ms);
        valid_time(self.start_ms)
            && valid_time(self.end_ms)
            && self.start_ms != self.end_ms
            && self.start_price != self.end_price
            && self.start_price.is_valid_for(instrument)
            && self.end_price.is_valid_for(instrument)
    }

    pub(crate) fn is_rising(self) -> bool {
        self.start_price < self.end_price
    }

    pub(crate) fn direction_label(self) -> &'static str {
        if self.is_rising() {
            "低 → 高"
        } else {
            "高 → 低"
        }
    }

    pub(crate) fn reversed(self) -> Self {
        Self {
            start_ms: self.end_ms,
            start_price: self.end_price,
            end_ms: self.start_ms,
            end_price: self.start_price,
        }
    }

    pub(crate) fn levels(self) -> impl Iterator<Item = (&'static str, String, f64)> {
        Self::LEVELS.into_iter().map(move |(ratio, label)| {
            let (units, fraction) = self
                .end_price
                .interpolate_thousandths(self.start_price, ratio);
            let price = format!(
                "{}.{:07}",
                units / 10_000,
                (units % 10_000) * 1000 + fraction
            );
            let value = (units as f64 + fraction as f64 / 1000.) / 10_000.;
            (
                label,
                price.trim_end_matches('0').trim_end_matches('.').into(),
                value,
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::annotation::Annotation;

    #[test]
    fn fibonacci_preserves_direction_and_exact_levels_without_tick_rounding() {
        let fib = Fibonacci {
            start_ms: 20,
            start_price: "8.1234".parse().unwrap(),
            end_ms: 10,
            end_price: "8.1259".parse().unwrap(),
        };
        let values = |fib: Fibonacci| fib.levels().map(|(_, price, _)| price).collect::<Vec<_>>();
        assert_eq!(
            values(fib),
            [
                "8.1259", "8.12531", "8.124945", "8.12465", "8.124355", "8.123935", "8.1234"
            ]
        );
        assert_eq!(
            values(fib.reversed()),
            [
                "8.1234", "8.12399", "8.124355", "8.12465", "8.124945", "8.125365", "8.1259"
            ]
        );
        let mark = Annotation::Fibonacci(fib);
        assert_eq!((mark.start_ms(), mark.end_ms()), (10, 20));
        let wire = serde_json::json!({"kind":"fibonacci_retracement","start_ms":20,"start_price":"8.1234","end_ms":10,"end_price":"8.1259"});
        assert_eq!(serde_json::to_value(mark).unwrap(), wire);
        assert_eq!(serde_json::from_value::<Annotation>(wire).unwrap(), mark);
        assert!(!mark.is_valid_for(Instrument::Btc));
        assert!(!Annotation::Fibonacci(Fibonacci { end_ms: 20, ..fib }).is_valid());
        assert!(
            !Annotation::Fibonacci(Fibonacci {
                end_price: fib.start_price,
                ..fib
            })
            .is_valid()
        );
    }
}
