use serde::{Deserialize, Serialize};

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
    #[serde(with = "position_price")]
    pub entry: i64,
    #[serde(with = "position_price")]
    pub take_profit: i64,
    #[serde(with = "position_price")]
    pub stop_loss: i64,
}

impl Position {
    fn is_valid(self) -> bool {
        (1_500_000_000_000..4_102_444_800_000).contains(&self.start_ms)
            && self.end_ms > self.start_ms
            && [self.entry, self.take_profit, self.stop_loss]
                .into_iter()
                .all(|p| (1..=1_000_000_000).contains(&p))
            && (self.take_profit - self.entry) * self.direction.sign() > 0
            && (self.entry - self.stop_loss) * self.direction.sign() > 0
    }

    pub fn reward_risk(self) -> f64 {
        self.take_profit.abs_diff(self.entry) as f64 / self.entry.abs_diff(self.stop_loss) as f64
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", tag = "kind", deny_unknown_fields)]
pub enum Annotation {
    #[serde(rename = "horizontal_line")]
    Horizontal {
        start_ms: i64,
        #[serde(with = "price")]
        price: i64,
    },
    #[serde(rename = "trend_line")]
    Trend {
        start_ms: i64,
        end_ms: i64,
        #[serde(with = "price")]
        start_price: i64,
        #[serde(with = "price")]
        end_price: i64,
    },
    #[serde(rename = "rectangle")]
    Rectangle {
        start_ms: i64,
        end_ms: i64,
        #[serde(with = "price")]
        start_price: i64,
        #[serde(with = "price")]
        end_price: i64,
    },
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
            Self::Horizontal { start_ms, .. }
            | Self::Trend { start_ms, .. }
            | Self::Rectangle { start_ms, .. } => start_ms,
        }
    }

    pub fn end_ms(self) -> i64 {
        match self {
            Self::Position(p) => p.end_ms,
            Self::Horizontal { start_ms, .. } => start_ms,
            Self::Trend { end_ms, .. } | Self::Rectangle { end_ms, .. } => end_ms,
        }
    }

    pub fn is_valid(self) -> bool {
        match self {
            Self::Position(p) => p.is_valid(),
            Self::Horizontal { start_ms, price } => start_ms > 0 && price > 0,
            Self::Trend {
                start_ms,
                end_ms,
                start_price,
                end_price,
            } => start_ms > 0 && end_ms > start_ms && start_price > 0 && end_price > 0,
            Self::Rectangle {
                start_ms,
                end_ms,
                start_price,
                end_price,
            } => {
                start_ms > 0
                    && end_ms > start_ms
                    && start_price > 0
                    && end_price > 0
                    && start_price != end_price
            }
        }
    }

    pub(crate) fn price_range(self) -> (i64, i64) {
        match self {
            Self::Position(p) => (
                p.stop_loss.min(p.take_profit),
                p.stop_loss.max(p.take_profit),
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

mod price {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(value: &i64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        let text = String::deserialize(d)?;
        text.parse::<i64>()
            .ok()
            .filter(|p| *p > 0 && p.to_string() == text)
            .ok_or_else(|| D::Error::custom("invalid BTC price"))
    }
}

mod position_price {
    pub use super::price::serialize;
    use serde::{Deserializer, de::Error};

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
        let price = super::price::deserialize(d)?;
        if price > 1_000_000_000 {
            return Err(D::Error::custom("invalid BTC price"));
        }
        Ok(price)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Horizontal,
    Trend,
    Rectangle,
    Position(Direction),
    Measure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Grip {
    Body,
    Entry,
    Profit,
    Stop,
    Start,
    End,
    Corner { time: bool, price: bool },
}

#[derive(Clone, Default, PartialEq, Eq)]
struct DrawingState {
    marks: Vec<Annotation>,
    selected: Option<usize>,
    attached: Vec<usize>,
    draft_as_of_ms: Option<i64>,
    locked: Vec<usize>,
}

#[derive(Default)]
pub struct Drawings {
    pub marks: Vec<Annotation>,
    pub selected: Option<usize>,
    pub attached: Vec<usize>,
    pub draft_as_of_ms: Option<i64>,
    locked: Vec<usize>,
    undo: Vec<DrawingState>,
    redo: Vec<DrawingState>,
}

impl Drawings {
    pub(crate) fn restore_committed(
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
    }

    pub fn add(&mut self, mark: Annotation) {
        self.record_change();
        let id = self.marks.len();
        self.marks.push(mark);
        self.selected = Some(id);
        self.attached.push(id);
        self.draft_as_of_ms = None;
    }

    pub fn attach(&mut self, id: usize) {
        if id < self.marks.len() && !self.attached.contains(&id) {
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

    pub(crate) fn replace(&mut self, id: usize, mark: Annotation) {
        if self.marks.get(id).is_some_and(|&old| old != mark) {
            self.record_change();
            self.marks[id] = mark;
            if self.attached.contains(&id) {
                self.draft_as_of_ms = None;
            }
        }
    }

    pub(crate) fn locked_ids(&self) -> &[usize] {
        &self.locked
    }

    pub(crate) fn is_locked(&self, id: usize) -> bool {
        self.locked.contains(&id)
    }

    pub(crate) fn toggle_lock(&mut self, id: usize) {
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

    pub(crate) fn can_undo(&self) -> bool {
        self.undo.iter().rev().any(|state| self.differs_from(state))
    }

    pub(crate) fn can_redo(&self) -> bool {
        self.redo.iter().rev().any(|state| self.differs_from(state))
    }

    pub(crate) fn undo(&mut self) {
        while let Some(state) = self.undo.pop() {
            if self.differs_from(&state) {
                self.redo.push(self.state());
                self.restore(state);
                break;
            }
        }
    }

    pub(crate) fn redo(&mut self) {
        while let Some(state) = self.redo.pop() {
            if self.differs_from(&state) {
                self.undo.push(self.state());
                self.restore(state);
                break;
            }
        }
    }

    fn differs_from(&self, state: &DrawingState) -> bool {
        state.marks != self.marks
            || state.locked != self.locked
            || state.attached != self.attached
            || state.draft_as_of_ms != self.draft_as_of_ms
    }

    pub(crate) fn clear_attachments(&mut self) {
        self.attached.clear();
        for state in self.undo.iter_mut().chain(&mut self.redo) {
            state.attached.clear();
            state.draft_as_of_ms = None;
        }
        self.draft_as_of_ms = None;
    }

    fn record_change(&mut self) {
        self.undo.push(self.state());
        self.redo.clear();
    }

    fn state(&self) -> DrawingState {
        DrawingState {
            marks: self.marks.clone(),
            selected: self.selected,
            attached: self.attached.clone(),
            draft_as_of_ms: self.draft_as_of_ms,
            locked: self.locked.clone(),
        }
    }

    fn restore(&mut self, state: DrawingState) {
        self.marks = state.marks;
        self.selected = state.selected;
        self.attached = state.attached;
        self.draft_as_of_ms = state.draft_as_of_ms;
        self.locked = state.locked;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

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
        assert_eq!(position.reward_risk(), 2.);
        assert_eq!(serde_json::to_value(marks).unwrap(), wire);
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
            drawings.add(Annotation::Horizontal { start_ms: 1, price });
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
            price: 100,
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
            price: 100,
        };
        let trend = Annotation::Trend {
            start_ms: 1,
            end_ms: 2,
            start_price: 100,
            end_price: 120,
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
