use crate::annotation::{Annotation, Fibonacci, Grip, Instrument, ParallelChannel, Price};
#[derive(Clone, Copy)]
pub struct Anchor {
    pub ms: i64,
    pub price: Price,
}
pub fn shift_mark(
    mark: Annotation,
    grip: Grip,
    dt: i64,
    dp: i128,
    instrument: Instrument,
) -> Option<Annotation> {
    shift_mark_by(mark, grip, dt, |price| price.checked_shift(dp), instrument)
}

pub fn shift_mark_by(
    mark: Annotation,
    grip: Grip,
    dt: i64,
    shift_price: impl Fn(Price) -> Option<Price> + Copy,
    instrument: Instrument,
) -> Option<Annotation> {
    let shift = |price| shift_price(price)?.rounded(instrument);
    let next = match mark {
        Annotation::Position(mut p) => {
            match grip {
                Grip::Body => {
                    p.start_ms = p.start_ms.checked_add(dt)?;
                    p.end_ms = p.end_ms.checked_add(dt)?;
                    p.entry = shift(p.entry)?;
                    p.take_profit = shift(p.take_profit)?;
                    p.stop_loss = shift(p.stop_loss)?;
                }
                Grip::Entry => p.entry = shift(p.entry)?,
                Grip::Profit => p.take_profit = shift(p.take_profit)?,
                Grip::Stop => p.stop_loss = shift(p.stop_loss)?,
                Grip::Start => p.start_ms = p.start_ms.checked_add(dt)?,
                Grip::End => p.end_ms = p.end_ms.checked_add(dt)?,
                Grip::Corner { .. } | Grip::ChannelWidth => return None,
            }
            Annotation::Position(p)
        }
        Annotation::Channel(channel) => {
            let [lower, _] = channel.rails();
            let (trend, width) = if grip == Grip::ChannelWidth {
                let upper = shift_price(channel.upper_end_price)?;
                (lower, upper.difference_units(channel.lower_end_price))
            } else {
                let trend = if grip == Grip::Body {
                    Annotation::Trend {
                        start_ms: channel.start_ms.checked_add(dt)?,
                        end_ms: channel.end_ms.checked_add(dt)?,
                        start_price: shift_price(channel.lower_start_price)?,
                        end_price: shift_price(channel.lower_end_price)?,
                    }
                } else {
                    shift_mark_by(lower, grip, dt, shift_price, instrument)?
                };
                (trend, channel.width())
            };
            if width <= 0 {
                return None;
            }
            Annotation::Channel(ParallelChannel::from_trend(trend, width, instrument)?)
        }
        Annotation::Horizontal { start_ms, price } => Annotation::Horizontal {
            start_ms: start_ms.checked_add(dt)?,
            price: shift(price)?,
        },
        Annotation::Trend {
            mut start_ms,
            mut end_ms,
            mut start_price,
            mut end_price,
        }
        | Annotation::Rectangle {
            mut start_ms,
            mut end_ms,
            mut start_price,
            mut end_price,
        }
        | Annotation::Fibonacci(Fibonacci {
            mut start_ms,
            mut end_ms,
            mut start_price,
            mut end_price,
        }) => {
            if matches!(grip, Grip::Body | Grip::Corner { time: false, .. }) {
                start_ms = start_ms.checked_add(dt)?;
            }
            if matches!(grip, Grip::Body | Grip::Corner { time: true, .. }) {
                end_ms = end_ms.checked_add(dt)?;
            }
            if matches!(grip, Grip::Body | Grip::Corner { price: false, .. }) {
                start_price = shift(start_price)?;
            }
            if matches!(grip, Grip::Body | Grip::Corner { price: true, .. }) {
                end_price = shift(end_price)?;
            }
            if matches!(mark, Annotation::Trend { .. }) {
                Annotation::Trend {
                    start_ms,
                    end_ms,
                    start_price,
                    end_price,
                }
            } else if matches!(mark, Annotation::Rectangle { .. }) {
                Annotation::Rectangle {
                    start_ms,
                    end_ms,
                    start_price,
                    end_price,
                }
            } else {
                Annotation::Fibonacci(Fibonacci {
                    start_ms,
                    end_ms,
                    start_price,
                    end_price,
                })
            }
        }
    };
    next.is_valid_for(instrument).then_some(next)
}

pub fn grip_anchor(mark: Annotation, grip: Grip) -> Anchor {
    let (ms, price) = match mark {
        Annotation::Position(p) => (
            match grip {
                Grip::End => p.end_ms,
                Grip::Entry | Grip::Profit | Grip::Stop => p.start_ms.midpoint(p.end_ms),
                _ => p.start_ms,
            },
            match grip {
                Grip::Profit => p.take_profit,
                Grip::Stop => p.stop_loss,
                _ => p.entry,
            },
        ),
        Annotation::Horizontal { start_ms, price } => (start_ms, price),
        Annotation::Channel(c) => {
            if grip == Grip::ChannelWidth {
                (c.end_ms, c.upper_end_price)
            } else {
                return grip_anchor(c.rails()[0], grip);
            }
        }
        Annotation::Trend {
            start_ms,
            end_ms,
            start_price,
            end_price,
        }
        | Annotation::Rectangle {
            start_ms,
            end_ms,
            start_price,
            end_price,
        }
        | Annotation::Fibonacci(Fibonacci {
            start_ms,
            end_ms,
            start_price,
            end_price,
        }) => (
            if matches!(grip, Grip::Corner { time: true, .. }) {
                end_ms
            } else {
                start_ms
            },
            if matches!(grip, Grip::Corner { price: true, .. }) {
                end_price
            } else {
                start_price
            },
        ),
    };
    Anchor { ms, price }
}

pub fn grips(mark: Annotation) -> &'static [Grip] {
    const START: Grip = Grip::Corner {
        time: false,
        price: false,
    };
    const END: Grip = Grip::Corner {
        time: true,
        price: true,
    };
    match mark {
        Annotation::Horizontal { .. } => &[START],
        Annotation::Trend { .. } | Annotation::Fibonacci(_) => &[START, END],
        Annotation::Channel(_) => &[START, END, Grip::ChannelWidth],
        Annotation::Rectangle { .. } => &[
            START,
            Grip::Corner {
                time: true,
                price: false,
            },
            Grip::Corner {
                time: false,
                price: true,
            },
            END,
        ],
        Annotation::Position(_) => &[
            Grip::Start,
            Grip::End,
            Grip::Entry,
            Grip::Profit,
            Grip::Stop,
        ],
    }
}

pub fn distance(a: (f32, f32), b: (f32, f32)) -> f32 {
    (a.0 - b.0).hypot(a.1 - b.1)
}

pub fn segment_distance((x, y): (f32, f32), start: (f32, f32), end: (f32, f32)) -> f32 {
    let (sx, sy) = (f64::from(start.0), f64::from(start.1));
    let (dx, dy) = (f64::from(end.0) - sx, f64::from(end.1) - sy);
    let (px, py) = (f64::from(x) - sx, f64::from(y) - sy);
    let span = dx * dx + dy * dy;
    if span == 0. {
        return distance((x, y), start);
    }
    let fraction = ((px * dx + py * dy) / span).clamp(0., 1.);
    (px - fraction * dx).hypot(py - fraction * dy) as f32
}

pub fn candle_widths(spacing: f32, scale: f32, mono: bool) -> (f32, f32) {
    let slot = (spacing * scale).floor().max(1.);
    let wick = if mono {
        1.
    } else {
        scale.floor().max(1.).min(slot)
    };
    let gutter = (slot * if spacing < 5. { 0.14 } else { 0.21 })
        .round()
        .max(1.);
    let mut body = (slot - gutter).max(wick);
    // Keep the centre of the body and the wick on the same physical pixel.
    if (body - wick) % 2. != 0. {
        body -= 1.;
    }
    (body / scale, wick / scale)
}
