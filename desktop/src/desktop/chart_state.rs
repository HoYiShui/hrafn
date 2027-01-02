use super::{Session, workspace::WorkspaceLayout};
use crate::{
    annotation::{Annotation, DrawingHistory, DrawingPresentation, Drawings, Instrument},
    api::{ChartKey, Discussion, Interval},
    chart::{Chart, ChartPreferences},
};
use serde::{
    Deserialize, Deserializer, Serialize, Serializer, de::DeserializeOwned, ser::SerializeMap,
};
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
pub(super) struct ChartWorkspace {
    #[serde(deserialize_with = "deserialize_or_default")]
    pub active_interval_ms: Option<i64>,
    #[serde(deserialize_with = "deserialize_or_default")]
    pub active_instrument: Instrument,
    #[serde(deserialize_with = "deserialize_or_default")]
    pub layout: WorkspaceLayout,
    #[serde(deserialize_with = "deserialize_or_default")]
    pub pair: Option<super::chart_pair::ChartPair>,
    #[serde(
        deserialize_with = "deserialize_charts",
        serialize_with = "serialize_charts"
    )]
    pub charts: BTreeMap<ChartKey, SavedChart>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
pub(super) struct SavedChart {
    #[serde(deserialize_with = "deserialize_or_default")]
    preferences: ChartPreferences,
    #[serde(deserialize_with = "deserialize_or_default")]
    drawings: SavedDrawings,
    #[serde(deserialize_with = "deserialize_or_default")]
    pub layout: Option<WorkspaceLayout>,
    #[serde(deserialize_with = "deserialize_or_default")]
    pub agent_hidden: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default)]
struct SavedDrawings {
    marks: Vec<Annotation>,
    #[serde(deserialize_with = "deserialize_or_default")]
    presentation: DrawingPresentation,
    #[serde(deserialize_with = "deserialize_or_default")]
    history: DrawingHistory,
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

impl ChartWorkspace {
    pub(super) fn active_key(&self) -> Option<ChartKey> {
        let interval = Interval::from_ms(self.active_interval_ms?)?;
        Some(ChartKey::new(self.active_instrument, interval))
    }
}

fn serialize_charts<S: Serializer>(
    charts: &BTreeMap<ChartKey, SavedChart>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let mut entries = serializer.serialize_map(Some(charts.len()))?;
    for (key, chart) in charts {
        let interval_ms = key.interval.ms();
        // Existing BTC workspaces use the interval alone as their JSON key.
        let name = if key.instrument == Instrument::Btc {
            interval_ms.to_string()
        } else {
            format!("{}:{interval_ms}", key.instrument.label())
        };
        entries.serialize_entry(&name, chart)?;
    }
    entries.end()
}

fn deserialize_charts<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<ChartKey, SavedChart>, D::Error> {
    let charts: BTreeMap<String, serde_json::Value> = deserialize_or_default(deserializer)?;
    Ok(charts
        .into_iter()
        .filter_map(|(name, chart)| {
            let (instrument, interval) = match name.split_once(':') {
                Some((instrument, interval)) => (Instrument::parse(instrument)?, interval),
                None => (Instrument::Btc, name.as_str()),
            };
            let key = ChartKey::new(instrument, Interval::from_ms(interval.parse().ok()?)?);
            Some((key, serde_json::from_value(chart).ok()?))
        })
        .collect())
}

impl SavedChart {
    pub(super) fn update(&mut self, chart: &Chart) -> bool {
        let preferences = chart.preferences();
        let drawings = &chart.drawings;
        if self.preferences == preferences
            && self.drawings.presentation == drawings.presentation
            && self.drawings.history == drawings.history
            && self.drawings.marks == drawings.marks
            && self.drawings.attached == drawings.attached
            && self.drawings.locked == drawings.locked_ids()
        {
            return false;
        }
        self.preferences = preferences;
        self.drawings
            .presentation
            .clone_from(&drawings.presentation);
        self.drawings.history.clone_from(&drawings.history);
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
                let matches = |i| {
                    marks.get(i) == Some(&mark)
                        && !self.presentation.is_text(i)
                        && !attached.contains(&i)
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
        }
        drawings.restore_committed(marks, locked, attached, discussion.map(|d| d.as_of_ms));
        drawings.restore_presentation(self.presentation.clone(), self.history.clone());
        // A receipt can arrive while the live chart is unavailable. Its old undo
        // snapshots must not put the submitted attachments back into a new draft.
        if discussion.is_none() && !self.attached.is_empty() {
            drawings.clear_attachments();
        }
    }
}

impl Session {
    pub(super) fn saved_chart_key(&self) -> Option<ChartKey> {
        let state = self.continuity.online()?;
        state.data.chart_workspace.active_key()
    }

    pub(super) fn restore_live_chart(&mut self, chart: &mut Chart) {
        let Some(state) = self.continuity.online() else {
            return;
        };
        let Some(key) = chart.market_key() else {
            return;
        };
        let discussion = state
            .data
            .draft
            .discussion
            .as_ref()
            .filter(|d| d.supported_key() == Some(key) && !d.annotations.is_empty());
        if let Some(saved) = state.data.chart_workspace.charts.get(&key) {
            saved.restore(chart, discussion);
            if saved.agent_hidden {
                self.agent_layer.hidden.insert(key);
            } else {
                self.agent_layer.hidden.remove(&key);
            }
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
            price: crate::annotation::Price::from_dollars(price),
        }
    }

    #[test]
    fn adjustment_follows_the_copy_across_reorder_restore_and_receipt() {
        let source = crate::annotation::AgentSource {
            drawing_ref: uuid::Uuid::new_v4(),
            revision: 7,
            original: mark(51000),
        };
        let mut chart = Chart::example();
        let draft = |d: &Drawings| {
            let mut discussion = Discussion::btc(1_735_800_000_000, d.snapshot());
            discussion.record_adjustments(d);
            discussion
        };
        let d = &mut chart.drawings;
        d.add(mark(51050));
        d.apply_agent_drawing(source, source.original, chart.instrument);
        let legacy = serde_json::to_value(draft(d)).unwrap();
        assert!(legacy.get("adjustments").is_none());
        assert_eq!(
            serde_json::from_value::<Discussion>(legacy).unwrap(),
            draft(d)
        );
        d.replace(1, mark(51050), chart.instrument);
        d.move_to_layer(1, 0);
        let mut pending = draft(d);
        assert_eq!(
            serde_json::to_value(&pending).unwrap()["adjustments"],
            serde_json::json!([
                {"annotation_index":1, "drawing_ref":source.drawing_ref, "revision":7}
            ])
        );
        pending.remove_annotation(0);
        d.detach(1);
        assert_eq!(draft(d), pending);
        assert_eq!(pending.adjustments[0].annotation_index, 0);
        let mut saved = SavedChart::default();
        saved.update(&chart);
        let saved: SavedChart =
            serde_json::from_value(serde_json::to_value(saved).unwrap()).unwrap();
        saved.restore(&mut chart, Some(&pending));
        assert_eq!(draft(&chart.drawings), pending);
        saved.restore(&mut chart, None);
        chart.undo();
        assert!(chart.drawings.snapshot().is_empty());
        chart.redo();
        assert!(chart.drawings.snapshot().is_empty());
        chart.drawings.replace(0, mark(51070), chart.instrument);
        assert_eq!(draft(&chart.drawings).adjustments, pending.adjustments);
        chart.undo();
        assert!(chart.drawings.snapshot().is_empty());
    }

    #[test]
    fn restores_style_order_and_history_for_equal_geometry() {
        use crate::annotation::{DrawingStyle, StrokePattern};

        let mut chart = Chart::example();
        let support = mark(51_000);
        chart.drawings.add(support);
        chart.drawings.add(support);
        let first = chart.drawings.drawing_id(0).unwrap();
        let second = chart.drawings.drawing_id(1).unwrap();
        let style = DrawingStyle {
            color: Some(0x087964),
            width: 3,
            pattern: StrokePattern::Dashed,
            opacity: 50,
            text: "支撑".into(),
            ..DrawingStyle::default()
        };
        let sent = chart.drawings.snapshot();
        chart.drawings.update_style(0, style.clone());
        chart.drawings.move_to_layer(0, 1);
        chart.drawings.add_with_style(
            support,
            DrawingStyle {
                text_only: true,
                text: "备忘".into(),
                ..DrawingStyle::default()
            },
        );
        chart.drawings.attach(2);
        assert_eq!(chart.drawings.snapshot(), sent);
        assert_eq!(chart.drawings.attached, [1, 0]);
        let mut saved = SavedChart::default();
        assert!(saved.update(&chart));
        let encoded = serde_json::to_string(&saved).unwrap();
        let recovered: SavedChart = serde_json::from_str(&encoded).unwrap();
        let discussion = Discussion::btc(1_735_600_000_000, sent.clone());
        recovered.restore(&mut chart, Some(&discussion));
        assert_eq!(chart.drawings.drawing_id(0), Some(second));
        assert_eq!(chart.drawings.drawing_id(1), Some(first));
        assert_eq!(chart.drawings.style(1), Some(&style));
        assert!(chart.drawings.is_text(2));
        assert_eq!(chart.drawings.attached, [1, 0]);
        chart.undo();
        chart.undo();
        assert_eq!(chart.drawings.drawing_id(0), Some(first));
        assert_eq!(chart.drawings.style(0), Some(&style));
        chart.redo();
        assert_eq!(chart.drawings.drawing_id(1), Some(first));
        chart.drawings.clear_attachments();
        assert!(saved.update(&chart));
        saved.restore(&mut chart, None);
        chart.undo();
        chart.redo();
        assert!(chart.drawings.snapshot().is_empty());
        assert_eq!(discussion.annotations, sent);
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
    fn round_trips_decimal_drawings_layers_and_layouts_for_each_chart_key() {
        let workspace: ChartWorkspace = serde_json::from_value(serde_json::json!({
            "active_instrument": "SOL",
            "active_interval_ms": 3_600_000,
            "charts": {
                "3600000": {"drawings": {"marks": [{"kind": "horizontal_line", "start_ms": 1_735_600_000_000_i64, "price": "51000"}]}},
                "ETH:3600000": {"layout": {"chat_hidden": true}, "drawings": {"marks": [{"kind": "horizontal_line", "start_ms": 1_735_600_000_000_i64, "price": "224.25"}]}},
                "SOL:3600000": {"agent_hidden": true, "layout": {"chat_hidden": false}, "drawings": {"marks": [{"kind": "horizontal_line", "start_ms": 1_735_600_000_000_i64, "price": "9.1234"}], "attached": [0], "locked": [0]}}
            },
        })).unwrap();
        let saved = serde_json::to_value(&workspace).unwrap();
        assert!(saved["charts"].get("3600000").is_some());
        let reopened: ChartWorkspace = serde_json::from_value(saved).unwrap();
        assert_eq!(reopened, workspace);
        let key = ChartKey::new(Instrument::Sol, Interval::H1);
        assert_eq!(reopened.active_key(), Some(key));
        let sol = &reopened.charts[&key];
        let eth = &reopened.charts[&ChartKey::new(Instrument::Eth, Interval::H1)];
        assert_ne!(eth.layout, sol.layout);
        assert!(sol.agent_hidden && !eth.agent_hidden);
        assert_eq!(eth.drawings.marks[0].price_range().0.to_string(), "224.25");
        let mark = sol.drawings.marks[0];
        let cutoff = 1_735_689_600_123;
        let discussion = Discussion::new(key, cutoff, vec![mark]);
        let mut chart = Chart::market_example(key);
        sol.restore(&mut chart, Some(&discussion));
        assert_eq!(chart.drawings.snapshot(), [mark]);
        assert_eq!(mark.price_range().0.to_string(), "9.1234");
        assert_eq!(chart.drawings.draft_as_of_ms, Some(cutoff));
        assert!(chart.drawings.is_locked(0));
    }

    #[test]
    fn missing_local_drawings_recover_from_the_old_discussion_without_duplicates() {
        let old = mark(51_000);
        let other = mark(52_000);
        let saved = SavedDrawings {
            marks: vec![old],
            locked: vec![0, 100, 0],
            attached: vec![5],
            ..SavedDrawings::default()
        };
        let discussion = Discussion::btc(1_735_800_000_000, vec![old, other]);
        let mut drawings = Drawings::default();
        saved.restore(&mut drawings, Some(&discussion));
        assert_eq!(drawings.marks, [old, other]);
        assert_eq!(drawings.snapshot(), discussion.annotations);
        assert_eq!(drawings.locked_ids(), [0]);
    }
}
