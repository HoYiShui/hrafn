use super::{Annotation, Axes, Chart, Grip, Instrument, Tool, price_axis::PriceScale};
use crate::annotation::{Fibonacci, ParallelChannel, Position, Price};

use crate::annotation::DrawingStyle;
use gpui::{Bounds, Pixels, point, px, size};
use jiff::Timestamp;

pub(super) fn text_hit_box(
    axes: Axes,
    mark: Annotation,
    style: &DrawingStyle,
) -> Option<Bounds<Pixels>> {
    let edge = axes.time.range.1;
    let (bottom, top) = axes.price.range;
    let x = axes.time.at(mark.start_ms() as f64);
    let y = axes.price.at(mark.price_range().0.as_f64());
    if !axes.contains((x, y)) || edge < 16. || bottom - top < 24. {
        return None;
    }
    let width = (12. + 12. * style.text.chars().count().max(2) as f32)
        .min(220.)
        .min(edge - 4.);
    let left = (x + 6.).clamp(2., edge - width - 2.);
    let upper = if y - 24. >= top {
        y - 24.
    } else {
        (y + 4.).min(bottom - 22.)
    };
    Some(Bounds::new(
        point(px(left), px(upper)),
        size(px(width), px(22.)),
    ))
}

pub(super) fn coordinate_fields(mark: Annotation) -> Vec<(&'static str, String)> {
    let utc = |ms: i64| {
        Timestamp::from_millisecond(ms).map_or_else(|_| ms.to_string(), |t| t.to_string())
    };
    match mark {
        Annotation::Horizontal { start_ms, price } => {
            vec![("时间", utc(start_ms)), ("价格", price.to_string())]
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
        }) => vec![
            ("起始时间", utc(start_ms)),
            ("起点价格", start_price.to_string()),
            ("结束时间", utc(end_ms)),
            ("终点价格", end_price.to_string()),
        ],
        Annotation::Channel(c) => vec![
            ("起始时间", utc(c.start_ms)),
            ("下沿起点", c.lower_start_price.to_string()),
            ("上沿起点", c.upper_start_price.to_string()),
            ("结束时间", utc(c.end_ms)),
            ("下沿终点", c.lower_end_price.to_string()),
            ("上沿终点", c.upper_end_price.to_string()),
        ],
        Annotation::Position(p) => vec![
            ("入场", p.entry.to_string()),
            ("止损", p.stop_loss.to_string()),
            ("目标", p.take_profit.to_string()),
            ("起始时间", utc(p.start_ms)),
            ("结束时间", utc(p.end_ms)),
        ],
    }
}

pub(super) fn parse_coordinates(
    mark: Annotation,
    fields: &[&str],
    instrument: Instrument,
) -> Result<Annotation, &'static str> {
    let time = |i: usize| {
        let text = fields[i].trim();
        text.parse::<i64>()
            .ok()
            .or_else(|| {
                let t: Timestamp = text.parse().ok()?;
                let ms = t.as_millisecond();
                (Timestamp::from_millisecond(ms).ok() == Some(t)).then_some(ms)
            })
            .ok_or("输入带时区的时间（精确到毫秒）或 Unix 毫秒")
    };
    let price = |i: usize| {
        fields[i]
            .trim()
            .parse::<Price>()
            .ok()
            .filter(|p| p.is_valid_for(instrument))
            .ok_or("价格须为正数并符合标的报价精度")
    };
    let next = match mark {
        Annotation::Horizontal { .. } => Annotation::Horizontal {
            start_ms: time(0)?,
            price: price(1)?,
        },
        Annotation::Trend { .. } => Annotation::Trend {
            start_ms: time(0)?,
            start_price: price(1)?,
            end_ms: time(2)?,
            end_price: price(3)?,
        },
        Annotation::Rectangle { .. } => Annotation::Rectangle {
            start_ms: time(0)?,
            start_price: price(1)?,
            end_ms: time(2)?,
            end_price: price(3)?,
        },
        Annotation::Fibonacci(_) => Annotation::Fibonacci(Fibonacci {
            start_ms: time(0)?,
            start_price: price(1)?,
            end_ms: time(2)?,
            end_price: price(3)?,
        }),
        Annotation::Channel(_) => {
            let channel = ParallelChannel {
                start_ms: time(0)?,
                lower_start_price: price(1)?,
                upper_start_price: price(2)?,
                end_ms: time(3)?,
                lower_end_price: price(4)?,
                upper_end_price: price(5)?,
            };
            if !channel.is_valid_for(instrument) {
                return Err("结束时间须晚于起始时间，且上下沿价差须相等并大于零");
            }
            Annotation::Channel(channel)
        }
        Annotation::Position(p) => {
            let position = Position {
                direction: p.direction,
                entry: price(0)?,
                stop_loss: price(1)?,
                take_profit: price(2)?,
                start_ms: time(3)?,
                end_ms: time(4)?,
            };
            if position.end_ms <= position.start_ms {
                return Err("结束时间必须晚于起始时间");
            }
            let (low, high) = match position.direction {
                crate::annotation::Direction::Long => (position.stop_loss, position.take_profit),
                crate::annotation::Direction::Short => (position.take_profit, position.stop_loss),
            };
            if !(low < position.entry && position.entry < high) {
                return Err(position.direction.price_order());
            }
            Annotation::Position(position)
        }
    };
    next.is_valid_for(instrument)
        .then_some(next)
        .ok_or("检查起止时间及价位关系")
}

#[test]
fn precise_coordinates_round_trip_without_float_or_bar_snapping() {
    let mark = Annotation::Horizontal {
        start_ms: 1_796_400_000_123,
        price: "0.0001".parse().unwrap(),
    };
    let fields = coordinate_fields(mark);
    let values: Vec<_> = fields.iter().map(|(_, value)| value.as_str()).collect();
    assert_eq!(parse_coordinates(mark, &values, Instrument::Sol), Ok(mark));
    assert!(parse_coordinates(mark, &values, Instrument::Btc).is_err());
    assert!(
        parse_coordinates(
            mark,
            &["2026-12-04T00:00:00.1234Z", "0.0001"],
            Instrument::Sol
        )
        .is_err()
    );
    let from_epoch = parse_coordinates(
        mark,
        &["1796400000123", "9007199254740993"],
        Instrument::Btc,
    )
    .unwrap();
    assert_eq!(from_epoch.start_ms(), mark.start_ms());
    assert_eq!(from_epoch.price_range().0.to_string(), "9007199254740993");
}

#[test]
fn channel_edit_keeps_two_parallel_rails_and_rejects_collapsed_width() {
    let channel = ParallelChannel {
        start_ms: 100,
        end_ms: 200,
        lower_start_price: "8.1259".parse().unwrap(),
        lower_end_price: "8.1234".parse().unwrap(),
        upper_start_price: "8.1266".parse().unwrap(),
        upper_end_price: "8.1241".parse().unwrap(),
    };
    let mark = Annotation::Channel(channel);
    let fields = coordinate_fields(mark);
    let values: Vec<_> = fields.iter().map(|(_, value)| value.as_str()).collect();
    assert_eq!(parse_coordinates(mark, &values, Instrument::Sol), Ok(mark));
    assert!(parse_coordinates(mark, &values, Instrument::Eth).is_err());
    let end = Grip::Corner {
        time: true,
        price: true,
    };
    let Some(Annotation::Channel(edited)) = shift_mark(mark, end, 10, 2, Instrument::Sol) else {
        panic!("expected valid channel");
    };
    assert_eq!(edited.width(), channel.width());
    assert_eq!(edited.end_ms, 210);
    assert_eq!(edited.lower_end_price.to_string(), "8.1236");
    assert_eq!(edited.upper_end_price.to_string(), "8.1243");
    assert!(
        shift_mark(
            mark,
            Grip::ChannelWidth,
            0,
            -channel.width(),
            Instrument::Sol
        )
        .is_none()
    );
    assert!(shift_mark(mark, end, -100, 0, Instrument::Sol).is_none());
}

const GRIP_RADIUS: f32 = 7.;
const SNAP_RADIUS: f32 = 8.;
const DRAG_THRESHOLD: f32 = 3.;

#[derive(Clone, Copy)]
pub(super) struct Anchor {
    pub ms: i64,
    pub price: Price,
}

impl Anchor {
    pub fn pixel(self, axes: Axes) -> (f32, f32) {
        (
            axes.time.at(self.ms as f64),
            axes.price.at(self.price.as_f64()),
        )
    }
}

#[derive(Clone, Copy)]
pub(super) struct Measurement {
    pub start: Anchor,
    pub end: Anchor,
}

#[derive(Clone, Copy)]
pub(super) struct Edit {
    pub id: usize,
    pub base: Annotation,
    pub grip: Grip,
    pub preview: Annotation,
}

impl Edit {
    pub fn new(id: usize, base: Annotation, grip: Grip) -> Self {
        Self {
            id,
            base,
            grip,
            preview: base,
        }
    }
}

impl Chart {
    pub(super) fn anchor_at(&self, axes: Axes, (x, y): (f32, f32)) -> Option<Anchor> {
        let (ms, value) = self.snap_anchor(
            axes,
            axes.time.value(x).round() as i64,
            axes.price.value(y),
            true,
            true,
        );
        Some(Anchor {
            ms,
            price: self.instrument.round_price(value)?,
        })
    }

    fn snap_anchor(
        &self,
        axes: Axes,
        mut ms: i64,
        mut value: f64,
        time: bool,
        price: bool,
    ) -> (i64, f64) {
        if !self.settings.magnet {
            return (ms, value);
        }
        let index = self.bars.partition_point(|b| b.time.as_millisecond() < ms);
        let bar = [index.checked_sub(1), Some(index)]
            .into_iter()
            .flatten()
            .filter_map(|i| self.bars.get(i))
            .chain(self.forming.iter())
            .min_by_key(|b| b.time.as_millisecond().abs_diff(ms));
        let Some(bar) = bar
            .filter(|b| b.time.as_millisecond().abs_diff(ms) <= self.interval_ms.max(1) as u64 / 2)
        else {
            return (ms, value);
        };
        if time {
            ms = bar.time.as_millisecond();
        }
        if price {
            let y = axes.price.at(value);
            if let Some(p) = [bar.open, bar.high, bar.low, bar.close]
                .into_iter()
                .map(|p| (p, (axes.price.at(p) - y).abs()))
                .min_by(|a, b| a.1.total_cmp(&b.1))
                .filter(|(_, distance)| *distance <= SNAP_RADIUS)
            {
                value = p.0;
            }
        }
        (ms, value)
    }

    pub(super) fn measure(
        &self,
        axes: Axes,
        from: (f32, f32),
        to: (f32, f32),
    ) -> Option<Measurement> {
        if distance(from, to) < DRAG_THRESHOLD {
            return None;
        }
        let start = self.anchor_at(axes, from)?;
        let end = self.anchor_at(axes, to)?;
        Some(Measurement { start, end })
    }

    pub(super) fn preview_fibonacci(
        &self,
        axes: Axes,
        start: Anchor,
        pos: (f32, f32),
    ) -> Option<Annotation> {
        if !axes.contains(pos) {
            return None;
        }
        let end = self.anchor_at(axes, pos)?;
        let mark = Annotation::Fibonacci(Fibonacci {
            start_ms: start.ms,
            start_price: start.price,
            end_ms: end.ms,
            end_price: end.price,
        });
        mark.is_valid_for(self.instrument).then_some(mark)
    }

    pub(super) fn preview_channel(
        &self,
        axes: Axes,
        trend: Annotation,
        pos: (f32, f32),
    ) -> Option<Annotation> {
        if !axes.contains(pos) {
            return None;
        }
        let Annotation::Trend {
            start_ms,
            end_ms,
            start_price,
            end_price,
        } = trend
        else {
            return None;
        };
        let time = axes.time.value(pos.0);
        let scale = axes.price.scale;
        let fraction = (time - start_ms as f64) / (end_ms - start_ms) as f64;
        // Outside a logarithmic rail's span, set the width at its nearest endpoint.
        let fraction = if scale == PriceScale::Log {
            fraction.clamp(0., 1.)
        } else {
            fraction
        };
        let (start, end) = (start_price.as_f64(), end_price.as_f64());
        let on_rail = scale.interpolate(start, end, fraction);
        if (axes.price.at(on_rail) - pos.1).abs() < 1. {
            return None;
        }
        let (_, price) = self.snap_anchor(
            axes,
            time.round() as i64,
            axes.price.value(pos.1),
            false,
            true,
        );
        let reference = start_price.max(end_price);
        let shifted = if scale == PriceScale::Log {
            // Both anchors receive one raw-price offset. Solve for the offset whose
            // projected rail crosses the chosen price at this time.
            let (low, high) = (start.min(end), start.max(end));
            let mut min_offset = (price - high).max(-low);
            let mut max_offset = price - low;
            for _ in 0..64 {
                let offset = min_offset.midpoint(max_offset);
                if scale.interpolate(start + offset, end + offset, fraction) < price {
                    min_offset = offset;
                } else {
                    max_offset = offset;
                }
            }
            reference.as_f64() + min_offset.midpoint(max_offset)
        } else {
            reference.as_f64() + (price - on_rail)
        };
        let offset = self
            .instrument
            .round_price(shifted)?
            .difference_units(reference);
        ParallelChannel::from_trend(trend, offset, self.instrument).map(Annotation::Channel)
    }

    pub(super) fn preview_drawing(
        &self,
        tool: Tool,
        axes: Axes,
        from: (f32, f32),
        to: (f32, f32),
    ) -> Option<Annotation> {
        let start = self.anchor_at(axes, from)?;
        let mark = match tool {
            Tool::Horizontal | Tool::Text => Annotation::Horizontal {
                start_ms: start.ms,
                price: start.price,
            },
            Tool::Trend | Tool::Rectangle | Tool::Channel
                if distance(from, to) >= DRAG_THRESHOLD =>
            {
                let mut end = self.anchor_at(axes, to)?;
                if start.ms == end.ms {
                    if tool == Tool::Channel {
                        return None;
                    }
                    let step = if to.0 < from.0 {
                        -self.interval_ms
                    } else {
                        self.interval_ms
                    };
                    end.ms = start.ms.checked_add(step)?;
                }
                let (left, right) = if start.ms <= end.ms {
                    (start, end)
                } else {
                    (end, start)
                };
                if matches!(tool, Tool::Trend | Tool::Channel) {
                    Annotation::Trend {
                        start_ms: left.ms,
                        end_ms: right.ms,
                        start_price: left.price,
                        end_price: right.price,
                    }
                } else {
                    Annotation::Rectangle {
                        start_ms: left.ms,
                        end_ms: right.ms,
                        start_price: left.price,
                        end_price: right.price,
                    }
                }
            }
            Tool::Position(direction) => {
                let end = self.anchor_at(axes, to)?;
                let end_ms = if (from.0 - to.0).abs() < 12. || start.ms == end.ms {
                    let width = (axes.time.domain.1 - axes.time.domain.0) * 0.28;
                    start
                        .ms
                        .saturating_add(width.round().max(self.interval_ms as f64) as i64)
                } else {
                    end.ms
                };
                let take_profit = if distance(from, to) < DRAG_THRESHOLD {
                    let height = (axes.price.range.0 - axes.price.range.1) * 0.20;
                    let target = from.1 - direction.sign() as f32 * height;
                    self.instrument.round_price(axes.price.shift_price(
                        start.price.as_f64(),
                        from.1,
                        target,
                    ))?
                } else {
                    end.price
                };
                if take_profit.difference_units(start.price).signum()
                    != i128::from(direction.sign())
                {
                    return None;
                }
                let stop_loss = start.price.initial_stop(self.instrument, take_profit)?;
                Annotation::Position(Position {
                    direction,
                    start_ms: start.ms.min(end_ms),
                    end_ms: start.ms.max(end_ms),
                    entry: start.price,
                    take_profit,
                    stop_loss,
                })
            }
            _ => return None,
        };
        mark.is_valid_for(self.instrument).then_some(mark)
    }

    pub(super) fn preview_agent_drawing(
        &self,
        source: crate::annotation::AgentSource,
        axes: Axes,
        from: (f32, f32),
        to: (f32, f32),
    ) -> Option<Annotation> {
        if !axes.contains(to) {
            return None;
        }
        let base = source.original;
        let grip = axes
            .hit_grip(base, from)
            .or_else(|| axes.hit_mark(base, from, false))?;
        if matches!(base, Annotation::Horizontal { .. })
            && grip == Grip::Body
            && (to.1 - from.1).abs() < DRAG_THRESHOLD
        {
            return None;
        }
        // The published geometry has no local style or text attachment.
        let edit = Edit::new(self.drawings.marks.len(), base, grip);
        self.update_edit(edit, axes, from, to)
            .filter(|mark| *mark != base)
    }

    pub(super) fn update_edit(
        &self,
        edit: Edit,
        axes: Axes,
        from: (f32, f32),
        to: (f32, f32),
    ) -> Option<Annotation> {
        if distance(from, to) < DRAG_THRESHOLD {
            return Some(edit.base);
        }
        let dt = (axes.time.value(to.0) - axes.time.value(from.0)).round() as i64;
        let mut anchor = grip_anchor(edit.base, edit.grip);
        let horizontal_body = edit.grip == Grip::Body
            && matches!(edit.base, Annotation::Horizontal { .. })
            && !self.drawings.is_text(edit.id);
        if horizontal_body || matches!(edit.grip, Grip::Entry | Grip::Profit | Grip::Stop) {
            anchor.ms = axes.time.value(to.0).round() as i64;
        }
        let (time, price) = match edit.grip {
            Grip::Body => (!horizontal_body, true),
            Grip::Entry | Grip::Profit | Grip::Stop | Grip::ChannelWidth => (false, true),
            Grip::Start | Grip::End => (true, false),
            Grip::Corner { .. } => (true, true),
        };
        // Leave an untouched coordinate intact, even if the original value is off-grid.
        let (time, price) = (time && dt != 0, price && to.1 != from.1);
        let ms = anchor.ms.checked_add(if time { dt } else { 0 })?;
        let scale = axes.price.scale;
        let source = if scale == PriceScale::Log
            && edit.grip == Grip::Body
            && !self.drawings.is_text(edit.id)
        {
            axes.price.value(from.1)
        } else {
            anchor.price.as_f64()
        };
        let value = if price {
            axes.price.shift_price(source, from.1, to.1)
        } else {
            source
        };
        let (ms, value) = self.snap_anchor(axes, ms, value, time, price);
        let dt = ms.checked_sub(anchor.ms)?;
        if price && scale == PriceScale::Log {
            let delta = scale.coordinate(value) - scale.coordinate(source);
            let shift = |price: Price| {
                self.instrument
                    .round_price(scale.price(scale.coordinate(price.as_f64()) + delta))
            };
            if let Annotation::Channel(channel) = edit.base
                && edit.grip == Grip::Body
            {
                // Keep the grabbed rail under the pointer and rebuild the other
                // rail with the channel's stored raw-price width.
                let fraction = ((axes.time.value(from.0) - channel.start_ms as f64)
                    / (channel.end_ms - channel.start_ms) as f64)
                    .clamp(0., 1.);
                let rail_y = |start: Price, end: Price| {
                    axes.price
                        .at(scale.interpolate(start.as_f64(), end.as_f64(), fraction))
                };
                let upper = (rail_y(channel.upper_start_price, channel.upper_end_price) - from.1)
                    .abs()
                    < (rail_y(channel.lower_start_price, channel.lower_end_price) - from.1).abs();
                let rail = channel.rails()[usize::from(upper)];
                let offset = if upper {
                    -channel.width()
                } else {
                    channel.width()
                };
                let moved = shift_mark_by(rail, edit.grip, dt, shift, self.instrument)?;
                return ParallelChannel::from_trend(moved, offset, self.instrument)
                    .map(Annotation::Channel);
            }
            return shift_mark_by(edit.base, edit.grip, dt, shift, self.instrument);
        }
        let dp = if price {
            self.instrument
                .round_price(value)?
                .difference_units(anchor.price)
        } else {
            0
        };
        shift_mark(edit.base, edit.grip, dt, dp, self.instrument)
    }
}

pub(super) fn shift_mark(
    mark: Annotation,
    grip: Grip,
    dt: i64,
    dp: i128,
    instrument: Instrument,
) -> Option<Annotation> {
    shift_mark_by(mark, grip, dt, |price| price.checked_shift(dp), instrument)
}

fn shift_mark_by(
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

fn grip_anchor(mark: Annotation, grip: Grip) -> Anchor {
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

pub(super) fn grips(mark: Annotation) -> &'static [Grip] {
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

pub(super) fn grip_point(axes: Axes, mark: Annotation, grip: Grip) -> (f32, f32) {
    grip_anchor(mark, grip).pixel(axes)
}

impl Axes {
    pub(super) fn hit_grip(self, mark: Annotation, pos: (f32, f32)) -> Option<Grip> {
        grips(mark)
            .iter()
            .copied()
            .map(|g| (g, grip_point(self, mark, g)))
            .filter(|(_, p)| self.contains(*p))
            .map(|(g, p)| (g, distance(p, pos)))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .filter(|(_, d)| *d <= GRIP_RADIUS)
            .map(|(g, _)| g)
    }

    pub(super) fn hit_mark(
        self,
        mark: Annotation,
        pos: (f32, f32),
        outline_only: bool,
    ) -> Option<Grip> {
        let (x, y) = pos;
        match mark {
            Annotation::Horizontal { price, .. } => {
                ((self.price.at(price.as_f64()) - y).abs() <= 5.).then_some(Grip::Body)
            }
            Annotation::Trend {
                start_ms,
                end_ms,
                start_price,
                end_price,
            } => {
                let start = (
                    self.time.at(start_ms as f64),
                    self.price.at(start_price.as_f64()),
                );
                let end = (
                    self.time.at(end_ms as f64),
                    self.price.at(end_price.as_f64()),
                );
                (segment_distance(pos, start, end) <= 5.).then_some(Grip::Body)
            }
            Annotation::Channel(c) => c
                .rails()
                .into_iter()
                .find_map(|rail| self.hit_mark(rail, pos, outline_only)),
            Annotation::Fibonacci(fib) => {
                let left = self.time.at(mark.start_ms() as f64);
                let hits_level = x >= left - 5.
                    && fib
                        .levels()
                        .any(|(_, _, value)| (self.price.at(value) - y).abs() <= 5.);
                let [start, end] = grips(mark) else {
                    unreachable!()
                };
                (hits_level
                    || segment_distance(
                        pos,
                        grip_point(self, mark, *start),
                        grip_point(self, mark, *end),
                    ) <= 5.)
                    .then_some(Grip::Body)
            }
            Annotation::Rectangle { .. } | Annotation::Position(_) => {
                let left = self.time.at(mark.start_ms() as f64);
                let right = self.time.at(mark.end_ms() as f64);
                let (low, high) = mark.price_range();
                let top = self.price.at(high.as_f64());
                let bottom = self.price.at(low.as_f64());
                if !(left - 5.0..=right + 5.0).contains(&x)
                    || !(top - 5.0..=bottom + 5.0).contains(&y)
                {
                    return None;
                }
                if let Annotation::Position(p) = mark
                    && let Some((grip, _)) = [
                        (Grip::Entry, p.entry),
                        (Grip::Profit, p.take_profit),
                        (Grip::Stop, p.stop_loss),
                    ]
                    .into_iter()
                    .map(|(g, price)| (g, (self.price.at(price.as_f64()) - y).abs()))
                    .min_by(|a, b| a.1.total_cmp(&b.1))
                    .filter(|(_, d)| *d <= 5.)
                {
                    return Some(grip);
                }
                (!outline_only
                    || [x - left, x - right, y - top, y - bottom]
                        .into_iter()
                        .any(|distance| distance.abs() <= 5.))
                .then_some(Grip::Body)
            }
        }
    }
}

fn distance(a: (f32, f32), b: (f32, f32)) -> f32 {
    (a.0 - b.0).hypot(a.1 - b.1)
}

fn segment_distance((x, y): (f32, f32), start: (f32, f32), end: (f32, f32)) -> f32 {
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
