use super::*;
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StrokePattern {
    #[default]
    Solid,
    Dashed,
    Dotted,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DrawingStyle {
    pub color: Option<u32>,
    pub width: u8,
    pub pattern: StrokePattern,
    pub opacity: u8,
    pub text: String,
    pub text_only: bool,
}

impl Default for DrawingStyle {
    fn default() -> Self {
        Self {
            color: None,
            width: 1,
            pattern: StrokePattern::Solid,
            opacity: 100,
            text: String::new(),
            text_only: false,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DrawingPresentation {
    ids: Vec<Uuid>,
    styles: BTreeMap<Uuid, DrawingStyle>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    sources: BTreeMap<Uuid, AgentSource>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    channels: BTreeMap<Uuid, Uuid>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSource {
    pub drawing_ref: Uuid,
    pub revision: u64,
    pub original: Annotation,
}

impl DrawingPresentation {
    pub(super) fn restore_ids(&mut self, count: usize) {
        self.ids.truncate(count);
        self.ids.resize_with(count, Uuid::new_v4);
        let mut seen = HashSet::new();
        for id in &mut self.ids {
            if id.is_nil() || !seen.insert(*id) {
                *id = Uuid::new_v4();
                seen.insert(*id);
            }
        }
        self.sources.retain(|id, source| {
            seen.contains(id) && source.revision > 0 && !source.drawing_ref.is_nil()
        });
        self.styles.retain(|id, _| seen.contains(id));
        let mut paired = HashSet::new();
        self.channels.retain(|a, b| {
            a != b && seen.contains(a) && seen.contains(b) && paired.insert(*a) && paired.insert(*b)
        });
    }

    pub fn is_text(&self, index: usize) -> bool {
        self.ids
            .get(index)
            .and_then(|id| self.styles.get(id))
            .is_some_and(|style| style.text_only)
    }

    pub(super) fn remove(&mut self, index: usize) {
        let id = self.ids.remove(index);
        self.styles.remove(&id);
        self.sources.remove(&id);
        self.channels.retain(|a, b| *a != id && *b != id);
    }

    pub(super) fn move_to(&mut self, from: usize, to: usize) {
        let id = self.ids.remove(from);
        self.ids.insert(to, id);
    }
}

impl Drawings {
    /// Project the remote identity without recording a user edit or attaching it to a draft.
    pub fn apply_workspace_drawing(
        &mut self,
        id: Uuid,
        mark: Annotation,
        source: Option<AgentSource>,
    ) -> bool {
        if let Some(index) = self.drawing_index(id) {
            if self.marks[index] == mark && self.agent_source(index) == source {
                return false;
            }
            self.marks[index] = mark;
        } else {
            self.presentation.ids.push(id);
            self.marks.push(mark);
        }
        if let Some(source) = source {
            self.presentation.sources.insert(id, source);
        } else {
            self.presentation.sources.remove(&id);
        }
        true
    }

    pub fn channel_partner(&self, index: usize) -> Option<usize> {
        let id = self.drawing_id(index)?;
        let other = self.presentation.channels.iter().find_map(|(&a, &b)| {
            if id == a {
                Some(b)
            } else if id == b {
                Some(a)
            } else {
                None
            }
        })?;
        self.drawing_index(other)
    }

    pub fn add_channel(&mut self, base: usize, parallel: Annotation) {
        let id = self.presentation.ids[base];
        let style = self.style(base).cloned().unwrap_or_default();
        self.add_with_style(
            parallel,
            DrawingStyle {
                text: String::new(),
                ..style
            },
        );
        let edge = self.presentation.ids[self.marks.len() - 1];
        self.presentation.channels.insert(id, edge);
        if !self.attachments_blocked && !self.attached.contains(&base) {
            self.attached.push(base);
        }
    }

    pub fn promote_trend_to_channel(&mut self, index: usize, channel: ParallelChannel) {
        self.record_change();
        self.marks[index] = Annotation::Channel(channel);
        if !self.attachments_blocked && !self.attached.contains(&index) {
            self.attached.push(index);
        }
        self.draft_as_of_ms = None;
    }

    pub fn agent_source(&self, index: usize) -> Option<AgentSource> {
        self.presentation
            .sources
            .get(&self.drawing_id(index)?)
            .copied()
    }

    pub fn agent_copy(&self, source: AgentSource) -> Option<usize> {
        (0..self.marks.len())
            .rev()
            .find(|&i| self.agent_source(i) == Some(source))
    }

    pub fn apply_agent_drawing(
        &mut self,
        source: AgentSource,
        mark: Annotation,
        instrument: Instrument,
    ) {
        if let Some(index) = self.agent_copy(source) {
            if self.is_locked(index) {
                return;
            }
            if self.marks[index] == mark {
                self.attach(index);
            } else {
                self.replace(index, mark, instrument);
            }
            self.selected = Some(index);
        } else {
            self.add(mark);
            let id = self.presentation.ids[self.marks.len() - 1];
            self.presentation.sources.insert(id, source);
        }
    }

    pub fn add_with_style(&mut self, mark: Annotation, style: DrawingStyle) {
        self.record_change();
        let index = self.marks.len();
        let id = Uuid::new_v4();
        self.marks.push(mark);
        self.presentation.ids.push(id);
        if !self.attachments_blocked && !style.text_only {
            self.attached.push(index);
            self.draft_as_of_ms = None;
        }
        if style != DrawingStyle::default() {
            self.presentation.styles.insert(id, style);
        }
        self.selected = Some(index);
    }

    pub fn is_text(&self, index: usize) -> bool {
        self.presentation.is_text(index)
    }

    pub fn drawing_id(&self, index: usize) -> Option<Uuid> {
        self.presentation.ids.get(index).copied()
    }

    pub fn drawing_index(&self, id: Uuid) -> Option<usize> {
        self.presentation
            .ids
            .iter()
            .position(|&candidate| candidate == id)
    }

    pub fn style(&self, index: usize) -> Option<&DrawingStyle> {
        self.presentation.styles.get(&self.drawing_id(index)?)
    }

    pub fn update_style(&mut self, index: usize, style: DrawingStyle) {
        if let Some(id) = self.drawing_id(index)
            && !self.is_locked(index)
            && self.style(index).cloned().unwrap_or_default() != style
        {
            self.record_change();
            self.presentation.styles.insert(id, style);
        }
    }

    pub fn move_to_layer(&mut self, from: usize, to: usize) {
        if from == to || from >= self.marks.len() || to >= self.marks.len() || self.is_locked(from)
        {
            return;
        }
        self.record_change();
        let mark = self.marks.remove(from);
        self.marks.insert(to, mark);
        self.presentation.move_to(from, to);
        let remap = |index: &mut usize| {
            if *index == from {
                *index = to;
            } else if (from..=to).contains(index) {
                *index -= 1;
            } else if (to..=from).contains(index) {
                *index += 1;
            }
        };
        for index in self
            .attached
            .iter_mut()
            .chain(&mut self.locked)
            .chain(&mut self.selected)
        {
            remap(index);
        }
    }
}
