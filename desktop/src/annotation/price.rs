use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};
use std::{fmt, str::FromStr};

#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "UPPERCASE")]
pub enum Instrument {
    #[default]
    Btc,
    Eth,
    Sol,
}

impl Instrument {
    pub const ALL: [Self; 3] = [Self::Btc, Self::Eth, Self::Sol];

    pub fn label(self) -> &'static str {
        match self {
            Self::Btc => "BTC",
            Self::Eth => "ETH",
            Self::Sol => "SOL",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|item| item.label() == value)
    }

    fn max_decimals(self) -> usize {
        match self {
            Self::Btc => 1,
            Self::Eth => 2,
            Self::Sol => 4,
        }
    }

    pub fn decimals(self, value: f64) -> usize {
        let magnitude = value.abs();
        let significant_decimals = if magnitude >= 10_000. {
            0
        } else if magnitude >= 1_000. {
            1
        } else if magnitude >= 100. {
            2
        } else if magnitude >= 10. {
            3
        } else {
            4
        };
        self.max_decimals().min(significant_decimals)
    }

    pub fn format_price(self, value: f64) -> String {
        let factor = self.price_factor(value) as f64;
        let rounded = (value * factor).round() / factor;
        let rounded = if rounded == 0. { 0. } else { rounded };
        let decimals = self.decimals(rounded);
        format!("{rounded:.decimals$}")
    }

    fn price_factor(self, value: f64) -> i128 {
        10_i128.pow(self.decimals(value) as u32)
    }

    pub(crate) fn price_step(self, value: f64) -> f64 {
        1. / self.price_factor(value) as f64
    }

    pub(crate) fn round_price(self, value: f64) -> Option<Price> {
        let factor = self.price_factor(value);
        let step = Price::SCALE / factor;
        let ticks = (value * factor as f64).round();
        if !ticks.is_finite() || ticks <= 0. || ticks > (Price::MAX / step) as f64 {
            return None;
        }
        Price::from_units((ticks as i128).checked_mul(step)?)
            .filter(|price| price.is_valid_for(self))
    }
}

/// Dollar prices in units of 1/10,000. Widened to preserve the full legacy i64 dollar range.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Price(i128);

impl Price {
    const SCALE: i128 = 10_000;
    const MAX: i128 = i128::MAX;

    pub const fn from_dollars(value: i64) -> Self {
        Self(value as i128 * Self::SCALE)
    }

    pub fn as_f64(self) -> f64 {
        self.0 as f64 / Self::SCALE as f64
    }

    pub(crate) fn is_positive(self) -> bool {
        self.0 > 0
    }

    pub(crate) fn is_valid_for(self, instrument: Instrument) -> bool {
        if !self.is_positive() {
            return false;
        }
        self.0 % self.step_units(instrument) == 0
    }

    fn step_units(self, instrument: Instrument) -> i128 {
        let integer = self.0 / Self::SCALE;
        let integer_digits = if integer == 0 {
            0
        } else {
            integer.ilog10() + 1
        };
        let decimals = instrument
            .max_decimals()
            .min(5_u32.saturating_sub(integer_digits) as usize);
        Self::SCALE / 10_i128.pow(decimals as u32)
    }

    pub(crate) fn rounded(self, instrument: Instrument) -> Option<Self> {
        let step = self.step_units(instrument);
        let remainder = self.0 % step;
        self.checked_shift(if 2 * remainder >= step {
            step - remainder
        } else {
            -remainder
        })
    }

    pub(crate) fn initial_stop(self, instrument: Instrument, target: Self) -> Option<Self> {
        let gain = target.difference_units(self);
        let offset = (-gain).signum();
        let raw = self.checked_shift((-gain).div_euclid(2))?;
        let stop = if raw.step_units(instrument) == 1 && gain % 2 != 0 {
            raw.checked_shift(1)?
        } else {
            raw.rounded(instrument)?
        };
        if stop != self {
            return Some(stop);
        }
        // One target tick can round half the distance back to entry. Use the first
        // available stop tick on the opposite side, including across price bands.
        let adjacent = self.checked_shift(offset)?;
        self.checked_shift(offset * adjacent.step_units(instrument))
    }

    fn from_units(units: i128) -> Option<Self> {
        (1..=Self::MAX).contains(&units).then_some(Self(units))
    }

    pub(crate) fn checked_shift(self, units: i128) -> Option<Self> {
        Self::from_units(self.0.checked_add(units)?)
    }

    pub(crate) fn difference_units(self, base: Self) -> i128 {
        self.0 - base.0
    }

    pub(crate) fn difference(self, base: Self) -> Self {
        Self(self.difference_units(base))
    }

    /// Interpolate by thousandths, retaining the fractional part of a price unit.
    pub(super) fn interpolate_thousandths(self, to: Self, ratio: i128) -> (i128, i128) {
        let delta = to.difference_units(self);
        // Split before multiplying so even the largest supported prices fit.
        let tail = (delta % 1000) * ratio;
        let offset = (delta / 1000) * ratio + tail.div_euclid(1000);
        (self.0 + offset, tail.rem_euclid(1000))
    }
}

impl fmt::Display for Price {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.0 < 0 {
            f.write_str("-")?;
        } else if f.sign_plus() {
            f.write_str("+")?;
        }
        let value = self.0.abs();
        write!(f, "{}", value / Self::SCALE)?;
        let fraction = value % Self::SCALE;
        if fraction != 0 {
            let fraction = format!("{fraction:04}");
            write!(f, ".{}", fraction.trim_end_matches('0'))?;
        }
        Ok(())
    }
}

impl FromStr for Price {
    type Err = &'static str;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        const INVALID_PRICE: &str = "invalid chart price";
        let (integer, fraction) = text.split_once('.').unwrap_or((text, ""));
        let dollars = integer.parse::<i128>().map_err(|_| INVALID_PRICE)?;
        let fraction = match fraction.len() {
            0 => 0,
            digits @ 1..=4 => {
                let fraction = fraction.parse::<u16>().map_err(|_| INVALID_PRICE)?;
                i128::from(fraction) * (Self::SCALE / 10_i128.pow(digits as u32))
            }
            _ => return Err(INVALID_PRICE),
        };
        let units = dollars
            .checked_mul(Self::SCALE)
            .and_then(|v| v.checked_add(fraction))
            .ok_or(INVALID_PRICE)?;
        Self::from_units(units)
            .filter(|price| price.is_valid_for(Instrument::Sol) && price.to_string() == text)
            .ok_or(INVALID_PRICE)
    }
}

impl Serialize for Price {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Price {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(D::Error::custom)
    }
}
