use serde::{Deserialize, Serialize};

mod channel;
mod fibonacci;
pub use channel::ParallelChannel;
mod presentation;
pub use fibonacci::Fibonacci;
mod price;
pub use presentation::{AgentSource, DrawingPresentation, DrawingStyle, StrokePattern};
pub use price::{Instrument, Price};

pub const HOUR: i64 = 3_600_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Long,
    Short,
}

impl Direction {
    pub fn label(self) -> &'static str {
        match self {
            Self::Long => "多头",
            Self::Short => "空头",
        }
    }

    pub fn price_order(self) -> &'static str {
        match self {
            Self::Long => "多头需满足：止损 < 入场 < 目标",
            Self::Short => "空头需满足：目标 < 入场 < 止损",
        }
    }

    pub fn sign(self) -> i64 {
        match self {
            Self::Long => 1,
            Self::Short => -1,
        }
    }
}

/// A chart drawing representing a hypothetical position.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Position {
    pub direction: Direction,
    pub start_ms: i64,
    pub end_ms: i64,
    #[serde(deserialize_with = "deserialize_position_price")]
    pub entry: Price,
    #[serde(deserialize_with = "deserialize_position_price")]
    pub take_profit: Price,
    #[serde(deserialize_with = "deserialize_position_price")]
    pub stop_loss: Price,
}

const MAX_POSITION_PRICE: Price = Price::from_dollars(1_000_000_000);

fn deserialize_position_price<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Price, D::Error> {
    let price = Price::deserialize(d)?;
    if price > MAX_POSITION_PRICE {
        return Err(serde::de::Error::custom("invalid position price"));
    }
    Ok(price)
}

impl Position {
    fn is_valid_for(self, instrument: Instrument) -> bool {
        let (low, high) = match self.direction {
            Direction::Long => (self.stop_loss, self.take_profit),
            Direction::Short => (self.take_profit, self.stop_loss),
        };
        (1_500_000_000_000..4_102_444_800_000).contains(&self.start_ms)
            && self.end_ms > self.start_ms
            && high <= MAX_POSITION_PRICE
            && low < self.entry
            && self.entry < high
            && [low, self.entry, high]
                .into_iter()
                .all(|p| p.is_valid_for(instrument))
    }

    pub fn risk_per_unit(self) -> Price {
        self.entry
            .max(self.stop_loss)
            .difference(self.entry.min(self.stop_loss))
    }

    pub fn reward_per_unit(self) -> Price {
        self.entry
            .max(self.take_profit)
            .difference(self.entry.min(self.take_profit))
    }

    pub fn reward_risk_label(self) -> String {
        let sign = i128::from(self.direction.sign());
        let risk = self.entry.difference_units(self.stop_loss) * sign;
        let reward = self.take_profit.difference_units(self.entry) * sign;
        if risk <= 0 || reward <= 0 {
            return "—".into();
        }
        let hundredths = (100 * reward + risk / 2) / risk;
        format!("{}.{:02}R", hundredths / 100, hundredths % 100)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", tag = "kind", deny_unknown_fields)]
pub enum Annotation {
    #[serde(rename = "horizontal_line")]
    Horizontal { start_ms: i64, price: Price },
    #[serde(rename = "trend_line")]
    Trend {
        start_ms: i64,
        end_ms: i64,
        start_price: Price,
        end_price: Price,
    },
    #[serde(rename = "rectangle")]
    Rectangle {
        start_ms: i64,
        end_ms: i64,
        start_price: Price,
        end_price: Price,
    },
    #[serde(rename = "fibonacci_retracement")]
    Fibonacci(Fibonacci),
    #[serde(rename = "parallel_channel")]
    Channel(ParallelChannel),
    #[serde(untagged)]
    Position(Position),
}

impl Serialize for Annotation {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Annotation::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for Annotation {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mark = Annotation::deserialize(deserializer)?;
        if matches!(mark, Self::Position(_)) || mark.is_valid() {
            return Ok(mark);
        }
        Err(serde::de::Error::custom(
            "invalid chart annotation geometry",
        ))
    }
}

impl Annotation {
    pub fn start_ms(self) -> i64 {
        match self {
            Self::Position(p) => p.start_ms,
            Self::Fibonacci(f) => f.start_ms.min(f.end_ms),
            Self::Channel(c) => c.start_ms,
            Self::Horizontal { start_ms, .. }
            | Self::Trend { start_ms, .. }
            | Self::Rectangle { start_ms, .. } => start_ms,
        }
    }

    pub fn end_ms(self) -> i64 {
        match self {
            Self::Position(p) => p.end_ms,
            Self::Fibonacci(f) => f.start_ms.max(f.end_ms),
            Self::Channel(c) => c.end_ms,
            Self::Horizontal { start_ms, .. } => start_ms,
            Self::Trend { end_ms, .. } | Self::Rectangle { end_ms, .. } => end_ms,
        }
    }

    pub fn is_valid(self) -> bool {
        self.is_valid_for(Instrument::Sol)
    }

    pub fn is_valid_for(self, instrument: Instrument) -> bool {
        match self {
            Self::Position(p) => p.is_valid_for(instrument),
            Self::Fibonacci(f) => f.is_valid_for(instrument),
            Self::Channel(c) => c.is_valid_for(instrument),
            Self::Horizontal { start_ms, price } => start_ms > 0 && price.is_valid_for(instrument),
            Self::Trend {
                start_ms, end_ms, ..
            }
            | Self::Rectangle {
                start_ms, end_ms, ..
            } => {
                let (low, high) = self.price_range();
                start_ms > 0
                    && end_ms > start_ms
                    && low.is_valid_for(instrument)
                    && high.is_valid_for(instrument)
                    && (low != high || matches!(self, Self::Trend { .. }))
            }
        }
    }

    pub fn price_range(self) -> (Price, Price) {
        match self {
            Self::Position(p) => (
                p.stop_loss.min(p.take_profit),
                p.stop_loss.max(p.take_profit),
            ),
            Self::Fibonacci(f) => (
                f.start_price.min(f.end_price),
                f.start_price.max(f.end_price),
            ),
            Self::Channel(c) => (
                c.lower_start_price.min(c.lower_end_price),
                c.upper_start_price.max(c.upper_end_price),
            ),
            Self::Horizontal { price, .. } => (price, price),
            Self::Trend {
                start_price,
                end_price,
                ..
            }
            | Self::Rectangle {
                start_price,
                end_price,
                ..
            } => (start_price.min(end_price), start_price.max(end_price)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Horizontal,
    Trend,
    Rectangle,
    Fibonacci,
    Channel,
    Text,
    Position(Direction),
    Measure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grip {
    Body,
    Entry,
    Profit,
    Stop,
    Start,
    End,
    ChannelWidth,
    Corner { time: bool, price: bool },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct DrawingState {
    presentation: DrawingPresentation,
    marks: Vec<Annotation>,
    selected: Option<usize>,
    attached: Vec<usize>,
    draft_as_of_ms: Option<i64>,
    locked: Vec<usize>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DrawingHistory {
    undo: Vec<DrawingState>,
    redo: Vec<DrawingState>,
}

impl DrawingHistory {
    pub fn clear_attachments(&mut self) -> bool {
        let mut changed = false;
        for state in self.undo.iter_mut().chain(&mut self.redo) {
            changed |= !state.attached.is_empty() || state.draft_as_of_ms.is_some();
            state.attached.clear();
            state.draft_as_of_ms = None;
        }
        changed
    }
}

#[derive(Default)]
pub struct Drawings {
    pub presentation: DrawingPresentation,
    pub history: DrawingHistory,
    pub marks: Vec<Annotation>,
    pub selected: Option<usize>,
    pub attached: Vec<usize>,
    pub attachments_blocked: bool,
    pub draft_as_of_ms: Option<i64>,
    locked: Vec<usize>,
}

impl Drawings {
    pub fn restore_committed(
        &mut self,
        marks: Vec<Annotation>,
        locked: Vec<usize>,
        attached: Vec<usize>,
        draft_as_of_ms: Option<i64>,
    ) {
        *self = Self {
            marks,
            locked,
            attached,
            draft_as_of_ms,
            ..Self::default()
        };
        self.presentation.restore_ids(self.marks.len());
    }

    pub fn restore_presentation(
        &mut self,
        mut presentation: DrawingPresentation,
        mut history: DrawingHistory,
    ) {
        presentation.restore_ids(self.marks.len());
        for state in history.undo.iter_mut().chain(&mut history.redo) {
            state.presentation.restore_ids(state.marks.len());
            state.attached.retain(|&i| i < state.marks.len());
            state.locked.retain(|&i| i < state.marks.len());
            state.selected = state.selected.filter(|&i| i < state.marks.len());
        }
        self.presentation = presentation;
        self.history = history;
    }

    pub fn add(&mut self, mark: Annotation) {
        self.add_with_style(mark, DrawingStyle::default());
    }

    pub fn attach(&mut self, id: usize) {
        if !self.attachments_blocked
            && id < self.marks.len()
            && !self.presentation.is_text(id)
            && !self.attached.contains(&id)
        {
            self.record_change();
            self.attached.push(id);
            self.draft_as_of_ms = None;
        }
    }

    pub fn detach(&mut self, id: usize) {
        if let Some(index) = self.attached.iter().position(|&i| i == id) {
            self.record_change();
            self.attached.remove(index);
            if self.attached.is_empty() {
                self.draft_as_of_ms = None;
            }
        }
    }

    pub fn remove(&mut self, id: usize) {
        if id >= self.marks.len() {
            return;
        }
        self.record_change();
        if self.attached.as_slice() == [id] {
            self.draft_as_of_ms = None;
        }
        self.marks.remove(id);
        self.presentation.remove(id);
        for ids in [&mut self.attached, &mut self.locked] {
            ids.retain(|&i| i != id);
            for other in ids {
                if *other > id {
                    *other -= 1;
                }
            }
        }
        self.selected = None;
    }

    pub fn snapshot(&self) -> Vec<Annotation> {
        self.attached.iter().map(|&i| self.marks[i]).collect()
    }

    pub fn channel_preview(
        &self,
        id: usize,
        mark: Annotation,
        instrument: Instrument,
    ) -> Option<(usize, Annotation)> {
        let partner = self.channel_partner(id)?;
        let Annotation::Trend {
            start_price: base,
            end_price: end,
            ..
        } = self.marks[id]
        else {
            return None;
        };
        let Annotation::Trend {
            start_price: other, ..
        } = self.marks[partner]
        else {
            return None;
        };
        let Annotation::Trend {
            start_ms,
            end_ms,
            start_price,
            end_price,
        } = mark
        else {
            return None;
        };
        // Translating a rail vertically changes width. Editing its slope moves both endpoints of the other rail.
        let offset = if start_price.difference_units(base) == end_price.difference_units(end) {
            other.difference_units(start_price)
        } else {
            other.difference_units(base)
        };
        if offset == 0 {
            return None;
        }
        let parallel = Annotation::Trend {
            start_ms,
            end_ms,
            start_price: start_price.checked_shift(offset)?,
            end_price: end_price.checked_shift(offset)?,
        };
        (parallel.is_valid_for(instrument)
            && (!self.is_locked(partner) || parallel == self.marks[partner]))
            .then_some((partner, parallel))
    }

    pub fn replace(&mut self, id: usize, mark: Annotation, instrument: Instrument) -> bool {
        if self.marks.get(id).is_some_and(|&old| old != mark) {
            let parallel = self.channel_preview(id, mark, instrument);
            if self.channel_partner(id).is_some() && parallel.is_none() {
                return false;
            }
            self.record_change();
            if let Some((partner, edge)) = parallel {
                self.marks[partner] = edge;
                if self.attached.contains(&partner) {
                    self.draft_as_of_ms = None;
                }
            }
            self.marks[id] = mark;
            // Re-editing a sent copy is one undoable change, including attachment.
            if !self.attachments_blocked
                && self.agent_source(id).is_some()
                && !self.attached.contains(&id)
            {
                self.attached.push(id);
            }
            if self.attached.contains(&id) {
                self.draft_as_of_ms = None;
            }
        }
        true
    }

    pub fn locked_ids(&self) -> &[usize] {
        &self.locked
    }

    pub fn is_locked(&self, id: usize) -> bool {
        self.locked.contains(&id)
    }

    pub fn toggle_lock(&mut self, id: usize) {
        if id >= self.marks.len() {
            return;
        }
        self.record_change();
        if let Some(index) = self.locked.iter().position(|&i| i == id) {
            self.locked.remove(index);
        } else {
            self.locked.push(id);
        }
    }

    pub fn can_undo(&self) -> bool {
        self.history
            .undo
            .iter()
            .rev()
            .any(|state| self.differs_from(state))
    }

    pub fn can_redo(&self) -> bool {
        self.history
            .redo
            .iter()
            .rev()
            .any(|state| self.differs_from(state))
    }

    pub fn undo(&mut self) {
        while let Some(state) = self.history.undo.pop() {
            if self.differs_from(&state) {
                self.history.redo.push(self.state());
                self.restore(state);
                break;
            }
        }
    }

    pub fn redo(&mut self) {
        while let Some(state) = self.history.redo.pop() {
            if self.differs_from(&state) {
                self.history.undo.push(self.state());
                self.restore(state);
                break;
            }
        }
    }

    fn differs_from(&self, state: &DrawingState) -> bool {
        state.presentation != self.presentation
            || state.marks != self.marks
            || state.locked != self.locked
            || state.attached != self.attached
            || state.draft_as_of_ms != self.draft_as_of_ms
    }

    pub fn clear_attachments(&mut self) {
        self.attached.clear();
        self.history.clear_attachments();
        self.draft_as_of_ms = None;
    }

    fn record_change(&mut self) {
        self.history.undo.push(self.state());
        self.history.redo.clear();
    }

    fn state(&self) -> DrawingState {
        DrawingState {
            presentation: self.presentation.clone(),
            marks: self.marks.clone(),
            selected: self.selected,
            attached: self.attached.clone(),
            draft_as_of_ms: self.draft_as_of_ms,
            locked: self.locked.clone(),
        }
    }

    fn restore(&mut self, state: DrawingState) {
        self.presentation = state.presentation;
        self.marks = state.marks;
        self.selected = state.selected;
        if self.attachments_blocked {
            self.attached.clear();
            self.draft_as_of_ms = None;
        } else {
            self.attached = state.attached;
            self.draft_as_of_ms = state.draft_as_of_ms;
        }
        self.locked = state.locked;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn channel_preserves_width_on_endpoint_edit_and_survives_reorder_and_undo() {
        let rail = |start, end| Annotation::Trend {
            start_ms: 100,
            end_ms: 200,
            start_price: Price::from_dollars(start),
            end_price: Price::from_dollars(end),
        };
        let mut d = Drawings::default();
        d.add(rail(100, 110));
        d.add_channel(0, rail(115, 125));
        d.move_to_layer(0, 1);
        d.presentation =
            serde_json::from_str(&serde_json::to_string(&d.presentation).unwrap()).unwrap();
        assert_eq!(d.channel_partner(0), Some(1));
        assert!(d.replace(1, rail(100, 120), Instrument::Btc));
        assert_eq!(d.snapshot(), [rail(100, 120), rail(115, 135)]);
        d.undo();
        assert_eq!(d.snapshot(), [rail(100, 110), rail(115, 125)]);
        d.redo();
        d.toggle_lock(0);
        assert!(!d.replace(1, rail(100, 150), Instrument::Btc));
        assert!(d.replace(1, rail(105, 125), Instrument::Btc));
        assert_eq!(d.snapshot(), [rail(105, 125), rail(115, 135)]);
        d.remove(1);
        assert_eq!(d.channel_partner(0), None);
        d.undo();
        assert_eq!(d.channel_partner(0), Some(1));
    }

    #[test]
    fn mixed_wire_round_trip_preserves_flat_shapes_and_legacy_positions() {
        let wire = json!([
            {"direction":"long", "start_ms":1_800_000_000_000_i64, "end_ms":1_800_003_600_000_i64,
                "entry":"100", "take_profit":"110", "stop_loss":"95"},
            {"kind":"horizontal_line", "start_ms":2, "price":"9007199254740993"},
            {"kind":"trend_line", "start_ms":2, "end_ms":3, "start_price":"108", "end_price":"100"},
            {"kind":"rectangle", "start_ms":3, "end_ms":4, "start_price":"96", "end_price":"102"}
        ]);
        let marks: Vec<Annotation> = serde_json::from_value(wire.clone()).unwrap();
        assert!(marks.iter().all(|m| m.is_valid()));
        assert_eq!(marks[1].start_ms(), marks[1].end_ms());
        let Annotation::Position(position) = marks[0] else {
            panic!("expected legacy position");
        };
        assert_eq!(position.reward_risk_label(), "2.00R");
        assert_eq!(serde_json::to_value(marks).unwrap(), wire);
    }

    #[test]
    fn position_r_uses_exact_price_units_and_requires_ordered_levels() {
        for (instrument, entry, stop, target, expected) in [
            (Instrument::Btc, "51200", "51100", "51401", "2.01R"),
            (Instrument::Eth, "800.01", "799.98", "800.06", "1.67R"),
            (Instrument::Sol, "8.1234", "8.1231", "8.1238", "1.33R"),
        ] {
            let mut p = Position {
                start_ms: 1_800_000_000_000,
                end_ms: 1_800_003_600_000,
                direction: Direction::Long,
                entry: entry.parse().unwrap(),
                stop_loss: stop.parse().unwrap(),
                take_profit: target.parse().unwrap(),
            };
            assert!(p.is_valid_for(instrument));
            assert_eq!(p.reward_risk_label(), expected);
            p.direction = Direction::Short;
            assert_eq!(p.reward_risk_label(), "—");
            p.stop_loss = p.entry;
            assert_eq!(p.reward_risk_label(), "—");
            p.direction = Direction::Long;
            assert_eq!(p.reward_risk_label(), "—");
        }
    }

    #[test]
    fn price_precision_follows_instrument_and_significant_digits() {
        for instrument in Instrument::ALL {
            assert_eq!(Instrument::parse(instrument.label()), Some(instrument));
            let wire = json!(instrument.label());
            assert_eq!(serde_json::to_value(instrument).unwrap(), wire);
            assert_eq!(
                serde_json::from_value::<Instrument>(wire).unwrap(),
                instrument
            );
        }
        assert_eq!(Instrument::default(), Instrument::Btc);
        assert_eq!(Instrument::parse("DOGE"), None);

        for (text, allowed) in [
            ("9223372036854775807", [true, true, true]),
            ("9223372036854775808", [true, true, true]),
            ("9007199254740993123456789", [true, true, true]),
            ("17014118346046923173168730371588410", [true, true, true]),
            ("1234.5", [true, true, true]),
            ("123.45", [false, true, true]),
            ("12.345", [false, false, true]),
            ("1.2345", [false, false, true]),
            ("0.0001", [false, false, true]),
        ] {
            let wire = json!({"kind":"horizontal_line", "start_ms":1, "price":text});
            let mark: Annotation = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(
                Instrument::ALL.map(|i| mark.is_valid_for(i)),
                allowed,
                "{text}"
            );
            assert_eq!(mark.price_range().0.to_string(), text);
            assert_eq!(serde_json::to_value(mark).unwrap(), wire);
        }

        for text in [
            "17014118346046923173168730371588411",
            "9223372036854775807.1",
            "12345.1",
            "1234.56",
            "123.456",
            "12.3456",
            "0.00001",
            "1.2300",
            "0.0",
            ".5",
            "-0.1",
            "1.",
            "+1.2",
            "1e1",
        ] {
            let wire = json!({"kind":"horizontal_line", "start_ms":1, "price":text});
            assert!(
                serde_json::from_value::<Annotation>(wire).is_err(),
                "{text}"
            );
        }
    }

    #[test]
    fn malformed_shape_wire_is_rejected() {
        let bad: [Value; 8] = [
            json!({"kind":"horizontal_line", "start_ms":0, "price":"1"}),
            json!({"kind":"horizontal_line", "start_ms":1, "price":1}),
            json!({"kind":"horizontal_line", "start_ms":1, "price":"01"}),
            json!({"kind":"horizontal_line", "start_ms":1, "price":"0"}),
            json!({"kind":"horizontal_line", "start_ms":1, "price":"1", "end_ms":2}),
            json!({"kind":"trend_line", "start_ms":-1, "end_ms":2, "start_price":"3", "end_price":"3"}),
            json!({"kind":"trend_line", "start_ms":2, "end_ms":2, "start_price":"3", "end_price":"4"}),
            json!({"kind":"rectangle", "start_ms":1, "end_ms":2, "start_price":"3", "end_price":"3"}),
        ];
        for value in bad {
            assert!(
                serde_json::from_value::<Annotation>(value.clone()).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn removing_several_original_marks_keeps_their_cutoff_for_undo() {
        let mut drawings = Drawings::default();
        for price in [1, 2, 3] {
            drawings.add(Annotation::Horizontal {
                start_ms: 1,
                price: Price::from_dollars(price),
            });
        }
        drawings.draft_as_of_ms = Some(14);
        drawings.remove(1);
        drawings.detach(1);
        drawings.detach(0);
        assert_eq!(drawings.draft_as_of_ms, None);
        for n in 1..=3 {
            drawings.undo();
            assert_eq!(drawings.attached.len(), n);
            assert_eq!(drawings.draft_as_of_ms, Some(14));
        }
    }
    #[test]
    fn attachment_undo_restores_draft_cutoff_until_the_draft_is_sent() {
        let mut drawings = Drawings::default();
        let mark = Annotation::Horizontal {
            start_ms: 1,
            price: Price::from_dollars(100),
        };
        drawings.add(mark);
        drawings.draft_as_of_ms = Some(14);
        drawings.detach(0);
        assert!(drawings.snapshot().is_empty());
        assert_eq!(drawings.draft_as_of_ms, None);
        drawings.undo();
        assert_eq!(drawings.snapshot(), vec![mark]);
        assert_eq!(drawings.draft_as_of_ms, Some(14));
        drawings.redo();
        assert_eq!(drawings.draft_as_of_ms, None);
        drawings.undo();
        drawings.clear_attachments();
        drawings.undo();
        assert!(drawings.snapshot().is_empty());
        assert_eq!(drawings.draft_as_of_ms, None);
        drawings.redo();
        assert!(drawings.snapshot().is_empty());
        assert_eq!(drawings.draft_as_of_ms, None);
    }

    #[test]
    fn attachment_actions_restore_order_and_sent_snapshots_are_values() {
        let mut drawings = Drawings::default();
        let support = Annotation::Horizontal {
            start_ms: 1,
            price: Price::from_dollars(100),
        };
        let trend = Annotation::Trend {
            start_ms: 1,
            end_ms: 2,
            start_price: Price::from_dollars(100),
            end_price: Price::from_dollars(120),
        };
        drawings.add(support);
        drawings.add(trend);
        drawings.detach(0);
        drawings.attach(0);
        assert_eq!(drawings.snapshot(), vec![trend, support]);
        drawings.undo();
        assert_eq!(drawings.snapshot(), vec![trend]);
        drawings.undo();
        assert_eq!(drawings.snapshot(), vec![support, trend]);
        drawings.redo();
        drawings.redo();
        assert_eq!(drawings.snapshot(), vec![trend, support]);

        drawings.remove(0);
        assert_eq!(drawings.snapshot(), vec![trend]);
        drawings.undo();
        let sent = drawings.snapshot();
        drawings.clear_attachments();
        drawings.undo();
        assert!(drawings.snapshot().is_empty());
        assert_eq!(sent, vec![trend, support]);
    }
}
