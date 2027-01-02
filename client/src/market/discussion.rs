use crate::annotation::{Annotation, Drawings, Instrument};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The host's supported chart keys determine which historical snapshots can open.
pub trait MarketKey: Copy + Default {
    fn instrument(self) -> Instrument;
    fn interval_label(self) -> &'static str;
    fn from_labels(instrument: Instrument, interval: &str) -> Option<Self>;
}

/// UTC endpoints belong to the attached annotation, even after a chart switch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AnchorRange {
    pub start_ms: i64,
    pub end_ms: i64,
    horizontal: bool,
}

impl AnchorRange {
    pub fn from_annotation(mark: Annotation) -> Self {
        Self {
            start_ms: mark.start_ms(),
            end_ms: mark.end_ms(),
            horizontal: matches!(mark, Annotation::Horizontal { .. }),
        }
    }

    pub fn midpoint(self) -> i64 {
        self.start_ms.midpoint(self.end_ms)
    }

    pub fn intersects(self, (left, right): (i64, i64)) -> bool {
        self.horizontal || (self.end_ms >= left && self.start_ms <= right)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Discussion<K> {
    #[serde(skip)]
    key: std::marker::PhantomData<K>,
    pub venue: String,
    pub network: String,
    pub instrument: String,
    pub instrument_type: String,
    pub interval: String,
    pub as_of_ms: i64,
    pub annotations: Vec<Annotation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adjustments: Vec<Adjustment>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Adjustment {
    pub annotation_index: usize,
    pub drawing_ref: Uuid,
    pub revision: u64,
}

impl<K: MarketKey> Discussion<K> {
    pub fn btc(as_of_ms: i64, annotations: Vec<Annotation>) -> Self {
        Self::new(K::default(), as_of_ms, annotations)
    }

    pub fn new(key: K, as_of_ms: i64, annotations: Vec<Annotation>) -> Self {
        Self {
            key: std::marker::PhantomData,
            venue: "hyperliquid".into(),
            network: "MAINNET".into(),
            instrument: key.instrument().label().into(),
            instrument_type: "perpetual".into(),
            interval: key.interval_label().into(),
            as_of_ms,
            annotations,
            adjustments: Vec::new(),
        }
    }

    pub fn record_adjustments(&mut self, drawings: &Drawings) {
        self.adjustments = drawings
            .attached
            .iter()
            .enumerate()
            .filter_map(|(annotation_index, &index)| {
                let source = drawings.agent_source(index)?;
                (self.annotations[annotation_index] != source.original).then_some(Adjustment {
                    annotation_index,
                    drawing_ref: source.drawing_ref,
                    revision: source.revision,
                })
            })
            .collect();
    }

    /// Equal geometry alone cannot prove which author revision was adjusted.
    pub fn restore_attachments(
        &self,
        marks: &mut Vec<Annotation>,
        saved: &[usize],
        presentation: &Drawings,
    ) -> Vec<usize> {
        let mut attached = Vec::new();
        for (position, &mark) in self.annotations.iter().enumerate() {
            let preferred = saved.get(position).copied();
            let adjustment = self
                .adjustments
                .iter()
                .find(|item| item.annotation_index == position);
            let matches = |i| {
                if marks.get(i) != Some(&mark) || presentation.is_text(i) || attached.contains(&i) {
                    return false;
                }
                match (adjustment, presentation.agent_source(i)) {
                    (Some(item), Some(source)) => {
                        item.drawing_ref == source.drawing_ref
                            && item.revision == source.revision
                            && source.original != mark
                    }
                    (None, Some(source)) => preferred == Some(i) && source.original == mark,
                    (None, None) => true,
                    (Some(_), None) => false,
                }
            };
            let index = preferred
                .filter(|&i| matches(i))
                .or_else(|| (0..marks.len()).find(|&i| matches(i)))
                .unwrap_or_else(|| {
                    marks.push(mark);
                    marks.len() - 1
                });
            attached.push(index);
        }
        attached
    }

    pub fn remove_annotation(&mut self, index: usize) {
        self.annotations.remove(index);
        self.adjustments.retain_mut(|item| {
            if item.annotation_index == index {
                return false;
            }
            if item.annotation_index > index {
                item.annotation_index -= 1;
            }
            true
        });
    }

    pub fn matches_viewport(&self, instrument: &str, interval: &str, cutoff_ms: i64) -> bool {
        self.instrument == instrument && self.interval == interval && self.as_of_ms == cutoff_ms
    }

    pub fn supported_key(&self) -> Option<K> {
        if self.venue != "hyperliquid"
            || self.network != "MAINNET"
            || self.instrument_type != "perpetual"
            || self.as_of_ms <= 0
            || self.as_of_ms > (1_i64 << 53) - 1
        {
            return None;
        }
        let instrument = Instrument::parse(&self.instrument)?;
        if instrument.label() != self.instrument {
            return None;
        }
        K::from_labels(instrument, &self.interval)
    }
}
