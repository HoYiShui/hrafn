use super::{Session, workspace::WorkspaceLayout};
use crate::{
    annotation::{Annotation, Drawings},
    api::{Discussion, Interval},
    chart::{Chart, ChartPreferences},
};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
pub(super) struct ChartWorkspace {
    #[serde(deserialize_with = "deserialize_or_default")]
    pub active_interval_ms: Option<i64>,
    #[serde(deserialize_with = "deserialize_or_default")]
    pub layout: WorkspaceLayout,
    #[serde(deserialize_with = "deserialize_charts")]
    pub charts: BTreeMap<i64, SavedChart>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
pub(super) struct SavedChart {
    #[serde(deserialize_with = "deserialize_or_default")]
    preferences: ChartPreferences,
    #[serde(deserialize_with = "deserialize_or_default")]
    drawings: SavedDrawings,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default)]
struct SavedDrawings {
    marks: Vec<Annotation>,
    #[serde(deserialize_with = "deserialize_or_default")]
    locked: Vec<usize>,
    #[serde(deserialize_with = "deserialize_or_default")]
    attached: Vec<usize>,
}

// Optional chart data must not prevent reopening the draft and its pending requests.
pub(super) fn deserialize_or_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned + Default,
{
    let data = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(data).unwrap_or_default())
}

fn deserialize_charts<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<i64, SavedChart>, D::Error> {
    let charts: BTreeMap<String, serde_json::Value> = deserialize_or_default(deserializer)?;
    Ok(charts
        .into_iter()
        .filter_map(|(interval, chart)| {
            Some((interval.parse().ok()?, serde_json::from_value(chart).ok()?))
        })
        .collect())
}

impl SavedChart {
    pub(super) fn update(&mut self, chart: &Chart) -> bool {
        let preferences = chart.preferences();
        let drawings = &chart.drawings;
        if self.preferences == preferences
            && self.drawings.marks == drawings.marks
            && self.drawings.attached == drawings.attached
            && self.drawings.locked == drawings.locked_ids()
        {
            return false;
        }
        self.preferences = preferences;
        self.drawings.marks.clone_from(&drawings.marks);
        self.drawings.attached.clone_from(&drawings.attached);
        self.drawings.locked.clear();
        self.drawings
            .locked
            .extend_from_slice(drawings.locked_ids());
        true
    }

    pub(super) fn restore(&self, chart: &mut Chart, discussion: Option<&Discussion>) {
        chart.restore_preferences(self.preferences);
        self.drawings.restore(&mut chart.drawings, discussion);
    }

    pub(super) fn detach(&mut self, position: usize) {
        if position < self.drawings.attached.len() {
            self.drawings.attached.remove(position);
        }
    }
}

impl SavedDrawings {
    fn restore(&self, drawings: &mut Drawings, discussion: Option<&Discussion>) {
        let mut marks = self.marks.clone();
        let mut seen = HashSet::new();
        let locked = self
            .locked
            .iter()
            .copied()
            .filter(|&i| i < marks.len() && seen.insert(i))
            .collect();
        let mut attached = Vec::new();
        if let Some(draft) = discussion {
            for (position, &mark) in draft.annotations.iter().enumerate() {
                let preferred = self.attached.get(position).copied();
                let matches = |i| marks.get(i) == Some(&mark) && !attached.contains(&i);
                let index = preferred
                    .filter(|&i| matches(i))
                    .or_else(|| (0..marks.len()).find(|&i| matches(i)))
                    .unwrap_or_else(|| {
                        marks.push(mark);
                        marks.len() - 1
                    });
                attached.push(index);
            }
        }
        drawings.restore_committed(marks, locked, attached, discussion.map(|d| d.as_of_ms));
    }
}

impl Session {
    pub(super) fn saved_chart_interval(&self) -> Option<Interval> {
        let state = self.continuity.online()?;
        Interval::from_ms(state.data.chart_workspace.active_interval_ms?)
    }

    pub(super) fn restore_live_chart(&self, chart: &mut Chart) {
        let Some(state) = self.continuity.online() else {
            return;
        };
        let discussion = state.data.draft.discussion.as_ref().filter(|d| {
            d.supported_interval()
                .is_some_and(|interval| interval.ms() == chart.interval_ms)
                && !d.annotations.is_empty()
        });
        if let Some(saved) = state.data.chart_workspace.charts.get(&chart.interval_ms) {
            saved.restore(chart, discussion);
        } else {
            SavedDrawings::default().restore(&mut chart.drawings, discussion);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(price: i64) -> Annotation {
        Annotation::Horizontal {
            start_ms: 1_735_600_000_000,
            price,
        }
    }

    #[test]
    fn restores_only_current_draft_attachments_and_uses_saved_drawing_identity() {
        let mut chart = Chart::example();
        let marks = vec![mark(51_000), mark(51_000), mark(53_000), mark(54_000)];
        chart
            .drawings
            .restore_committed(marks.clone(), vec![1, 3], vec![1], None);
        chart.show_ema = false;
        chart.show_volume = true;
        chart.settings.grid = true;
        let mut saved = SavedChart::default();
        assert!(saved.update(&chart));
        assert!(!saved.update(&chart));
        let json = serde_json::to_string(&saved).unwrap();
        let saved: SavedChart = serde_json::from_str(&json).unwrap();
        let mut reopened = Chart::example();
        let discussion = Discussion::btc(1_735_800_000_000, vec![marks[1]]);
        saved.restore(&mut reopened, Some(&discussion));
        assert_eq!(reopened.drawings.marks, marks);
        assert_eq!(reopened.drawings.attached, [1]);
        assert!(!reopened.drawings.is_locked(0));
        assert!(reopened.drawings.is_locked(1));
        assert!(reopened.drawings.is_locked(3));
        assert!(!reopened.drawings.can_undo());
        assert_eq!(reopened.drawings.draft_as_of_ms, Some(discussion.as_of_ms));
        assert!(!reopened.show_ema && reopened.show_volume && reopened.settings.grid);

        // The receipt may have cleared the discussion while the chart was closed or revoked.
        saved.restore(&mut reopened, None);
        assert_eq!(reopened.drawings.marks, marks);
        assert!(reopened.drawings.attached.is_empty());
    }

    #[test]
    fn missing_local_drawings_recover_from_the_old_discussion_without_duplicates() {
        let old = mark(51_000);
        let other = mark(52_000);
        let saved = SavedDrawings {
            marks: vec![old],
            locked: vec![0, 100, 0],
            attached: vec![5],
        };
        let discussion = Discussion::btc(1_735_800_000_000, vec![old, other]);
        let mut drawings = Drawings::default();
        saved.restore(&mut drawings, Some(&discussion));
        assert_eq!(drawings.marks, [old, other]);
        assert_eq!(drawings.snapshot(), discussion.annotations);
        assert_eq!(drawings.locked_ids(), [0]);
    }
}
