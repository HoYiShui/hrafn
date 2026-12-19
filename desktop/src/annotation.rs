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
            Self::Long => "Long",
            Self::Short => "Short",
        }
    }
    pub fn sign(self) -> i64 {
        match self {
            Self::Long => 1,
            Self::Short => -1,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Annotation {
    pub direction: Direction,
    pub start_ms: i64,
    pub end_ms: i64,
    #[serde(with = "price")]
    pub entry: i64,
    #[serde(with = "price")]
    pub take_profit: i64,
    #[serde(with = "price")]
    pub stop_loss: i64,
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
            .filter(|p| (1..=1_000_000_000).contains(p) && p.to_string() == text)
            .ok_or_else(|| D::Error::custom("invalid BTC price"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grip {
    Body,
    Entry,
    Profit,
    Stop,
    Start,
    End,
}

impl Annotation {
    pub fn is_valid(self) -> bool {
        let s = self.direction.sign();
        (1_500_000_000_000..4_102_444_800_000).contains(&self.start_ms)
            && self.end_ms > self.start_ms
            && [self.entry, self.take_profit, self.stop_loss]
                .into_iter()
                .all(|p| (1..=1_000_000_000).contains(&p))
            && (self.take_profit - self.entry) * s > 0
            && (self.entry - self.stop_loss) * s > 0
    }

    pub fn shifted(self, grip: Grip, dt: i64, dp: i64) -> Option<Self> {
        let mut next = self;
        match grip {
            Grip::Body => {
                next.start_ms += dt;
                next.end_ms += dt;
                next.entry += dp;
                next.take_profit += dp;
                next.stop_loss += dp;
            }
            Grip::Entry => next.entry += dp,
            Grip::Profit => next.take_profit += dp,
            Grip::Stop => next.stop_loss += dp,
            Grip::Start => next.start_ms += dt,
            Grip::End => next.end_ms += dt,
        }
        next.is_valid().then_some(next)
    }
}

#[derive(Default)]
pub struct Drawings {
    pub marks: Vec<Annotation>,
    pub selected: Option<usize>,
    pub attached: Vec<usize>,
}

impl Drawings {
    pub fn add(&mut self, mark: Annotation) {
        let id = self.marks.len();
        self.marks.push(mark);
        self.selected = Some(id);
        self.attach(id);
    }
    pub fn attach(&mut self, id: usize) {
        if !self.attached.contains(&id) {
            self.attached.push(id);
        }
    }
    pub fn detach(&mut self, id: usize) {
        self.attached.retain(|&i| i != id);
    }
    pub fn remove(&mut self, id: usize) {
        self.detach(id);
        self.marks.remove(id);
        for other in &mut self.attached {
            if *other > id {
                *other -= 1;
            }
        }
        self.selected = None;
    }
    pub fn snapshot(&self) -> Vec<Annotation> {
        self.attached.iter().map(|&i| self.marks[i]).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn edits_follow_attachments_but_not_sent_messages() {
        let mut a = Drawings::default();
        let b = Drawings::default();
        for direction in [Direction::Long, Direction::Short] {
            let s = direction.sign();
            a.add(Annotation {
                direction,
                start_ms: 1_800_000_000_000,
                end_ms: 1_800_000_000_000 + HOUR,
                entry: 100,
                take_profit: 100 + s * 10,
                stop_loss: 100 - s * 5,
            });
            let id = a.selected.unwrap();
            let before = a.marks[id];
            a.detach(id);
            assert_eq!(a.marks[id], before);
            assert!(a.snapshot().is_empty());
            a.attach(id);
            a.attach(id);
            a.marks[id] = before.shifted(Grip::Profit, 0, s * 7).unwrap();
            let sent = a.snapshot();
            a.attached.clear();
            a.marks[id] = a.marks[id].shifted(Grip::Body, HOUR, 9).unwrap();
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0].take_profit, 100 + s * 17);
            assert_eq!(sent[0].start_ms, before.start_ms);
            assert_eq!(before.shifted(Grip::Stop, 0, 20 * s), None);
            assert_eq!(before.shifted(Grip::Entry, 0, 10 * s), None);
            assert_eq!(before.shifted(Grip::End, -HOUR, 0), None);
        }
        assert!(b.marks.is_empty());
        a.attach(1);
        a.remove(0);
        assert_eq!(a.snapshot()[0].direction, Direction::Short);
    }
}
