use super::{
    agent_drawings::SourcedDrawing,
    dialogue_reference::ReferenceNavigation,
    markdown::{Document, DocumentCache},
    progress::MessageProgress,
    state::UnavailableDrawings,
};
use crate::api::{
    ChartDrawing, ChartKey, DialogueAudience, DialogueEvidence, DialogueMessage, DialogueReference,
    Discussion, MessageOrigin, MessageResult, MessageState, ProgressStage, Receipt, ResultProtocol,
    ResultRead,
};
use gpui::{FollowMode, ListAlignment, ListState, px};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct MessageIdentity {
    pub origin: MessageOrigin,
    pub event_ref: Uuid,
    pub request_id: String,
    pub seq: i64,
}

pub(super) struct Message {
    pub identity: Option<MessageIdentity>,
    pub received_at: Option<jiff::Timestamp>,
    local_id: Uuid,
    question_document: DocumentCache,
    reply_document: DocumentCache,
    pub text: Option<String>,
    pub reply_to: Option<DialogueReference>,
    pub audience: Option<DialogueAudience>,
    pub discussion: Option<Discussion>,
    pub submitted_viewport: Option<(i64, i64)>,
    pub attachment: Option<crate::api::AttachmentInfo>,
    pub discussion_only: bool,
    pub attachment_unavailable: bool,
    pub study_links: Vec<crate::api::studies::StudyLink>,
    pub evidence: DialogueEvidence,
    pub evidence_open: bool,
    pub web_source_open: Option<Uuid>,
    pub reveal_web_source: bool,
    pub receipt_open: bool,
    pub state: MessageState,
    pub progress: MessageProgress,
    pub result_checked: bool,
    observation: u64,
    history_observation: u64,
    history_drawings: Vec<ChartDrawing>,
    drawing_observation: u64,
}

impl Message {
    pub fn is_telegram(&self) -> bool {
        self.identity
            .as_ref()
            .is_some_and(|id| id.origin == MessageOrigin::Telegram)
    }

    pub fn http_identity(&self) -> Option<&MessageIdentity> {
        self.identity
            .as_ref()
            .filter(|id| id.origin == MessageOrigin::Http)
    }

    pub fn id(&self) -> Uuid {
        self.identity
            .as_ref()
            .map_or(self.local_id, |id| id.event_ref)
    }

    pub fn web_sources(&self) -> &[crate::api::web_sources::WebSourceCall] {
        if matches!(self.state, MessageState::Reply { .. }) && self.evidence.reply_ref.is_some() {
            &self.evidence.web_sources
        } else {
            &[]
        }
    }

    pub fn select_web_source(&mut self, selected: Option<Uuid>) {
        self.web_source_open = selected;
        self.reveal_web_source = selected.is_some();
    }

    fn clear_web_sources(&mut self) {
        self.evidence.web_sources.clear();
        self.select_web_source(None);
    }

    pub fn question_document(&self) -> Option<std::rc::Rc<Document>> {
        self.text
            .as_deref()
            .filter(|text| !text.is_empty())
            .map(|text| self.question_document.get(text))
    }

    pub fn has_hidden_reply(&self) -> bool {
        self.state.is_hidden_reply()
    }

    pub fn reply_document(&self) -> Option<std::rc::Rc<Document>> {
        if let MessageState::Reply { text, .. } = &self.state {
            let visible = if self.has_hidden_reply() {
                "原回复的依据已变化或无法核实，内容已隐藏。你可以重新查询。"
            } else {
                text.as_str()
            };
            Some(self.reply_document.get(visible))
        } else {
            self.progress
                .preview()
                .map(|text| self.reply_document.get(text))
        }
    }

    pub fn local(text: String, discussion: Option<Discussion>) -> Self {
        Self {
            identity: None,
            received_at: None,
            local_id: Uuid::new_v4(),
            question_document: DocumentCache::default(),
            reply_document: DocumentCache::default(),
            text: Some(text),
            reply_to: None,
            audience: None,
            discussion,
            submitted_viewport: None,
            attachment: None,
            discussion_only: false,
            attachment_unavailable: false,
            study_links: Vec::new(),
            evidence: DialogueEvidence::default(),
            evidence_open: false,
            web_source_open: None,
            reveal_web_source: false,
            receipt_open: false,
            state: MessageState::Received,
            progress: MessageProgress::default(),
            result_checked: false,
            observation: 0,
            history_observation: 0,
            history_drawings: Vec::new(),
            drawing_observation: 0,
        }
    }

    pub fn from_receipt(
        request_id: Uuid,
        receipt: Receipt,
        text: String,
        discussion: Option<Discussion>,
        discussion_only: bool,
    ) -> Self {
        Self {
            discussion_only,
            identity: Some(MessageIdentity {
                origin: MessageOrigin::Http,
                event_ref: receipt.event_ref,
                request_id: request_id.to_string(),
                seq: receipt.seq,
            }),
            ..Self::local(text, discussion)
        }
    }

    pub fn from_history(message: DialogueMessage, observation: u64) -> Self {
        let mut attachment_unavailable = message.discussion.is_some();
        let discussion = message.discussion.and_then(|mut value| {
            let items = value.get_mut("annotations")?.as_array_mut()?;
            let count = items.len();
            if !(1..=8).contains(&count) {
                return None;
            }
            let annotations = std::mem::take(items);
            let mut discussion = serde_json::from_value::<Discussion>(value).ok()?;
            let key = discussion.supported_key()?;
            // Historical HTTP attachments can contain integers beyond the native price range.
            let mut indices = vec![None; count];
            for (index, item) in annotations.into_iter().enumerate() {
                if let Ok(mark) = serde_json::from_value::<crate::annotation::Annotation>(item)
                    && mark.is_valid_for(key.instrument)
                {
                    indices[index] = Some(discussion.annotations.len());
                    discussion.annotations.push(mark);
                }
            }
            discussion.adjustments.retain_mut(|item| {
                let Some(&Some(index)) = indices.get(item.annotation_index) else {
                    return false;
                };
                item.annotation_index = index;
                item.revision > 0 && !item.drawing_ref.is_nil()
            });
            attachment_unavailable = discussion.annotations.len() != count;
            (!discussion.annotations.is_empty()).then_some(discussion)
        });
        let submitted_viewport = discussion.as_ref().and_then(|discussion| {
            if message.origin != MessageOrigin::Http {
                return None;
            }
            message
                .chart_context?
                .get_viewport_for_discussion(discussion)
        });
        Self {
            identity: Some(MessageIdentity {
                origin: message.origin,
                event_ref: message.event_ref,
                seq: message.seq,
                request_id: message.request_id,
            }),
            received_at: message
                .received_at_ms
                .filter(|ms| *ms > 0)
                .and_then(|ms| jiff::Timestamp::from_millisecond(ms).ok()),
            local_id: Uuid::nil(),
            question_document: DocumentCache::default(),
            reply_document: DocumentCache::default(),
            text: message.text,
            reply_to: message.reply_to,
            audience: message.audience,
            attachment_unavailable,
            discussion,
            submitted_viewport,
            attachment: message.attachment,
            discussion_only: message.discussion_only,
            study_links: message.study_links,
            evidence: message.evidence,
            evidence_open: false,
            web_source_open: None,
            reveal_web_source: false,
            receipt_open: false,
            state: message.result.state,
            progress: MessageProgress::default(),
            result_checked: false,
            observation: 0,
            history_observation: observation,
            history_drawings: message.result.chart_drawings,
            drawing_observation: 0,
        }
    }

    fn has_readable_reply(&self) -> bool {
        matches!(self.state, MessageState::Reply { .. }) && !self.has_hidden_reply()
    }

    fn apply_history_drawings(
        &mut self,
        observation: u64,
        mut drawings: Vec<ChartDrawing>,
        unavailable: &mut UnavailableDrawings,
    ) -> Option<(Vec<ChartDrawing>, bool)> {
        if observation < self.observation
            || observation < self.drawing_observation
            || self.state.is_pending()
        {
            return None;
        }
        self.drawing_observation = observation;
        if !self.has_readable_reply() {
            drawings.clear();
        }
        let identity = |draw: &ChartDrawing| {
            (
                draw.instrument,
                draw.interval.ms(),
                draw.drawing_ref,
                draw.revision,
            )
        };
        let mut lost_source = false;
        for old in self.history_drawings.iter().filter(|draw| !draw.removed) {
            let key = identity(old);
            if !drawings
                .iter()
                .any(|draw| !draw.removed && identity(draw) == key)
            {
                lost_source |= unavailable.insert(key);
            }
        }
        for draw in drawings.iter().filter(|draw| !draw.removed) {
            unavailable.remove(&identity(draw));
        }
        // Keep an accepted historical revision for comparison after the live layer advances.
        self.history_drawings.clone_from(&drawings);
        Some((drawings, lost_source))
    }

    fn apply_history_state(&mut self, state: MessageState, observation: u64) -> bool {
        if self.state == state {
            if matches!(state, MessageState::Stopped { .. }) {
                self.observation = self.observation.max(observation);
            }
            return false;
        }
        if observation < self.observation
            || self.rejects_late_reply(&state)
            || (!self.state.is_pending()
                && self.state != MessageState::Unavailable
                && state.is_pending())
            || (self.state == MessageState::Pending && state == MessageState::Received)
        {
            return false;
        }
        // A history terminal can arrive while the progress lookup is still in flight.
        // Drop its preview immediately, and keep asking for the authoritative result and tools.
        self.state = state;
        self.result_checked = false;
        self.observation = observation;
        if !self.state.is_pending() {
            self.progress.clear_preview();
            if self.state == MessageState::Unavailable {
                self.progress.apply_snapshot(None, false);
            }
        }
        true
    }

    fn rejects_late_reply(&self, state: &MessageState) -> bool {
        matches!(
            self.state,
            MessageState::Withdrawn | MessageState::Stopped { .. }
        ) && matches!(state, MessageState::NoReply | MessageState::Reply { .. })
    }

    fn apply_result(&mut self, result: MessageResult, observation: u64) -> bool {
        if observation <= self.observation
            || (!self.state.is_pending() && result.state.is_pending())
        {
            return false;
        }
        let mut state = result.state;
        let mut snapshot = result.progress;
        match snapshot.as_ref().map(|progress| progress.stage) {
            Some(ProgressStage::Received) if state.is_pending() => state = MessageState::Received,
            Some(ProgressStage::Withdrawn) => {
                state = MessageState::Withdrawn;
                snapshot = None;
            }
            _ => {}
        }
        if self.rejects_late_reply(&state) {
            return false;
        }
        self.observation = observation;
        let checked_stopped = !self.result_checked && matches!(state, MessageState::Stopped { .. });
        let changed = self.state != state || checked_stopped;
        if self.state != state {
            self.study_links.clear();
            self.clear_web_sources();
        }
        self.state = state;
        let progress_changed = self
            .progress
            .apply_snapshot(snapshot, self.state.is_pending());
        // A steered reply may close while one of its tools is still running.
        self.result_checked = !self.state.is_pending() && !self.progress.events_pending;
        changed || progress_changed
    }
}

struct DrawingRevision {
    revision: u64,
    drawing: Option<SourcedDrawing>,
}

pub(super) struct Conversation {
    pub messages: Vec<Message>,
    pub scroll: ListState,
    pub newest_history_seq: Option<i64>,
    pub next_before: Option<i64>,
    pub memory_source: Option<Uuid>,
    pub source_jump: Option<super::evidence::SourceJump>,
    pub reference: ReferenceNavigation,
    pub content_revision: u64,
    pub source_loss_revision: u64,
    drawings: HashMap<(ChartKey, Uuid), DrawingRevision>,
    pub unavailable_drawings: UnavailableDrawings,
    observation: u64,
}

impl Default for Conversation {
    fn default() -> Self {
        let scroll = ListState::new(0, ListAlignment::Top, px(240.));
        scroll.set_follow_mode(FollowMode::Tail);
        Self {
            messages: Vec::new(),
            scroll,
            newest_history_seq: None,
            next_before: None,
            source_jump: None,
            reference: ReferenceNavigation::default(),
            memory_source: None,
            content_revision: 0,
            source_loss_revision: 0,
            drawings: HashMap::new(),
            unavailable_drawings: UnavailableDrawings::new(),
            observation: 0,
        }
    }
}

impl Conversation {
    pub fn contains_submission(&self, pending: &super::state::PendingSend) -> bool {
        let request = pending.request_id.to_string();
        let Some(row) = self.messages.iter().rev().find(|row| {
            row.history_observation > 0
                && row
                    .http_identity()
                    .is_some_and(|id| id.request_id == request)
        }) else {
            return false;
        };
        let sent = pending.message();
        !row.attachment_unavailable
            && row.text.as_ref() == Some(&sent.text)
            && row.reply_to == sent.reply_to
            && row.discussion == sent.discussion
            && row.attachment == sent.attachment
            && row.discussion_only == sent.discussion_only
    }

    pub fn begin_read(&mut self) -> u64 {
        self.observation += 1;
        self.observation
    }

    pub fn clear(&mut self) {
        self.scroll.reset(0);
        self.scroll.set_follow_mode(FollowMode::Tail);
        self.messages.clear();
        self.content_revision += 1;
        self.drawings.clear();
        self.newest_history_seq = None;
        self.next_before = None;
        self.memory_source = None;
        self.source_jump = None;
        self.reference = ReferenceNavigation::default();
    }

    // The newest page alone says nothing about access to an older Topic or
    // a collapsed memory. Refresh through the oldest such row before pruning.
    pub fn oldest_source_seq(&self) -> Option<i64> {
        self.messages.iter().find_map(|m| {
            (self.memory_source == Some(m.id())
                || m.is_telegram()
                || m.reply_to.is_some()
                || !m.study_links.is_empty()
                || !m.evidence.memories.is_empty()
                || !m.evidence.web_sources.is_empty()
                || m.evidence_open)
                .then(|| m.identity.as_ref().map(|id| id.seq))
                .flatten()
        })
    }

    pub(super) fn oldest_readable_reply_seq(&self) -> Option<i64> {
        self.messages.iter().find_map(|message| {
            message
                .identity
                .as_ref()
                .filter(|_| message.has_readable_reply())
                .map(|id| id.seq)
        })
    }

    pub(super) fn remove_unavailable_adjustments(&self, discussion: &mut Discussion) {
        if let Some(chart) = discussion.supported_key() {
            discussion.adjustments.retain(|item| {
                !self.unavailable_drawings.contains(&(
                    chart.instrument,
                    chart.interval.ms(),
                    item.drawing_ref,
                    item.revision,
                ))
            });
        }
    }

    pub fn remove_unverified_sources(&mut self, observation: u64) -> HashSet<Uuid> {
        let mut removed = HashSet::new();
        for row in (0..self.messages.len()).rev() {
            let message = &mut self.messages[row];
            if message.history_observation >= observation {
                continue;
            }
            if message.is_telegram() || self.memory_source == Some(message.id()) {
                let event = message.id();
                if self.memory_source == Some(event) {
                    self.memory_source = None;
                }
                self.drawings.retain(|_, entry| {
                    entry
                        .drawing
                        .as_ref()
                        .is_none_or(|drawing| drawing.event != event)
                });
                self.messages.remove(row);
                self.scroll.splice(row..row + 1, 0);
                self.content_revision += 1;
                removed.insert(event);
            } else if message.reply_to.is_some()
                || !message.study_links.is_empty()
                || !message.evidence.memories.is_empty()
                || !message.evidence.web_sources.is_empty()
                || message.evidence_open
            {
                // A private follow-up can survive after its shared source disappears.
                // Only refreshed history can restore the link to that source.
                message.reply_to = None;
                self.content_revision += 1;
                message.study_links.clear();
                message.select_web_source(None);
                message.evidence = DialogueEvidence::default();
                self.scroll.remeasure_items(row..row + 1);
            }
        }
        if !removed.is_empty() {
            self.source_jump = None;
            for (row, message) in self.messages.iter_mut().enumerate() {
                let memories = &mut message.evidence.memories;
                let count = memories.len();
                memories.retain(|memory| {
                    !memory
                        .sources
                        .iter()
                        .chain(&memory.previous)
                        .chain(&memory.successor)
                        .any(|source| removed.contains(&source.event_ref))
                });
                if count != memories.len() {
                    self.scroll.remeasure_items(row..row + 1);
                }
            }
        }
        removed
    }

    pub fn insert_local(&mut self, message: Message) {
        let row = self.messages.len();
        self.messages.push(message);
        self.content_revision += 1;
        self.scroll.splice(row..row, 1);
    }

    pub fn merge(&mut self, mut incoming: Message) {
        let identity = incoming.identity.as_ref().expect("remote message identity");
        let (seq, event) = (identity.seq, identity.event_ref);
        let drawings = std::mem::take(&mut incoming.history_drawings);
        if let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message.identity.as_ref().is_some_and(|known| {
                known.event_ref == identity.event_ref
                    || (known.origin == identity.origin && known.request_id == identity.request_id)
                    || known.seq == identity.seq
            })
        }) {
            if message.identity.as_ref() != Some(identity)
                || incoming.history_observation == 0
                || incoming.history_observation < message.history_observation
            {
                return;
            }
            message.history_observation = incoming.history_observation;
            // An older history snapshot cannot attach citations to a different live reply.
            if incoming.history_observation < message.observation && incoming.state != message.state
            {
                incoming.study_links.clear();
                incoming.clear_web_sources();
            }
            let content_changed = message.received_at != incoming.received_at
                || message.text != incoming.text
                || message.reply_to != incoming.reply_to
                || message.audience != incoming.audience
                || message.discussion != incoming.discussion
                || message.submitted_viewport != incoming.submitted_viewport
                || message.attachment != incoming.attachment
                || message.discussion_only != incoming.discussion_only
                || message.attachment_unavailable != incoming.attachment_unavailable
                || message.study_links != incoming.study_links
                || message.evidence != incoming.evidence;
            if content_changed {
                message.received_at = incoming.received_at;
                message.text = incoming.text;
                message.reply_to = incoming.reply_to;
                message.audience = incoming.audience;
                message.discussion = incoming.discussion;
                message.submitted_viewport = incoming.submitted_viewport;
                message.attachment = incoming.attachment;
                message.discussion_only = incoming.discussion_only;
                message.attachment_unavailable = incoming.attachment_unavailable;
                message.study_links = incoming.study_links;
                message.evidence = incoming.evidence;
            }
            let was_readable = message.has_readable_reply();
            let has_terminal_snapshot = !incoming.state.is_pending();
            let state_changed =
                message.apply_history_state(incoming.state, incoming.history_observation);
            let lost_reply = was_readable && !message.has_readable_reply();
            if message.web_source_open.is_some_and(|selected| {
                !message
                    .web_sources()
                    .iter()
                    .any(|call| call.tool.tool_call_ref == selected)
            }) {
                message.select_web_source(None);
            }
            let mut lost_source = lost_reply;
            if has_terminal_snapshot
                && let Some((drawings, lost_drawing)) = message.apply_history_drawings(
                    incoming.history_observation,
                    drawings,
                    &mut self.unavailable_drawings,
                )
            {
                lost_source |= lost_drawing;
                self.apply_drawing_snapshot(seq, event, drawings);
            }
            if lost_source {
                self.source_loss_revision += 1;
            }
            if state_changed || content_changed {
                self.content_revision += 1;
                self.scroll.remeasure_items(row..row + 1);
            }
            return;
        }
        let row = self.messages.partition_point(|message| {
            message
                .identity
                .as_ref()
                .is_some_and(|known| known.seq < identity.seq)
        });
        let snapshot = incoming.apply_history_drawings(
            incoming.history_observation,
            drawings,
            &mut self.unavailable_drawings,
        );
        self.messages.insert(row, incoming);
        self.content_revision += 1;
        self.scroll.splice(row..row, 1);
        if let Some((drawings, _)) = snapshot {
            self.apply_drawing_snapshot(seq, event, drawings);
        }
    }

    pub(super) fn source_row(&self, drawing: &SourcedDrawing) -> Option<usize> {
        let row = self.messages.partition_point(|message| {
            message
                .identity
                .as_ref()
                .is_some_and(|id| id.seq < drawing.seq)
        });
        self.messages
            .get(row)
            .filter(|message| {
                message.has_readable_reply()
                    && message
                        .identity
                        .as_ref()
                        .is_some_and(|id| id.event_ref == drawing.event)
            })
            .map(|_| row)
    }

    pub(super) fn original_annotation(
        &self,
        discussion: &Discussion,
        index: usize,
    ) -> Option<crate::annotation::Annotation> {
        let adjustment = discussion
            .adjustments
            .iter()
            .find(|item| item.annotation_index == index)?;
        let key = discussion.supported_key()?;
        self.drawing_revision(key, adjustment.drawing_ref, adjustment.revision)
            .map(|(_, snapshot)| snapshot.annotation)
    }

    pub(super) fn drawing_revision(
        &self,
        key: ChartKey,
        id: Uuid,
        revision: u64,
    ) -> Option<(usize, &ChartDrawing)> {
        if self
            .unavailable_drawings
            .contains(&(key.instrument, key.interval.ms(), id, revision))
        {
            return None;
        }
        let current = self.drawings.get(&(key, id))?.drawing.as_ref()?;
        if current.snapshot.revision == revision {
            return Some((self.source_row(current)?, &current.snapshot));
        }
        self.messages
            .iter()
            .enumerate()
            .filter(|(_, message)| message.has_readable_reply())
            .find_map(|(row, message)| {
                message
                    .history_drawings
                    .iter()
                    .find(|snapshot| {
                        !snapshot.removed
                            && snapshot.chart_key() == key
                            && snapshot.drawing_ref == id
                            && snapshot.revision == revision
                    })
                    .map(|snapshot| (row, snapshot))
            })
    }

    pub(super) fn chart_drawings(&self) -> impl Iterator<Item = &SourcedDrawing> {
        self.drawings
            .values()
            .filter_map(|entry| entry.drawing.as_ref())
            .filter(|drawing| {
                let draw = &drawing.snapshot;
                !self.unavailable_drawings.contains(&(
                    draw.instrument,
                    draw.interval.ms(),
                    draw.drawing_ref,
                    draw.revision,
                )) && self.source_row(drawing).is_some()
            })
    }

    fn apply_drawing_snapshot(
        &mut self,
        seq: i64,
        event: Uuid,
        drawings: Vec<ChartDrawing>,
    ) -> bool {
        let mut changed = false;
        for (&(key, id), entry) in &mut self.drawings {
            if entry
                .drawing
                .as_ref()
                .is_some_and(|draw| draw.event == event)
                && !drawings
                    .iter()
                    .any(|snapshot| snapshot.chart_key() == key && snapshot.drawing_ref == id)
            {
                entry.drawing = None;
                changed = true;
            }
        }
        if changed {
            let row = self.messages.partition_point(|message| {
                message.identity.as_ref().is_some_and(|id| id.seq < seq)
            });
            self.scroll.remeasure_items(row..row + 1);
        }
        for snapshot in drawings {
            let key = (snapshot.chart_key(), snapshot.drawing_ref);
            if let Some(old) = self.drawings.get(&key) {
                // Keep the revision watermark even if its source is withdrawn or unreadable.
                // A late history page must never resurrect the preceding version.
                if old.revision >= snapshot.revision {
                    continue;
                }
                if let Some(row) = old.drawing.as_ref().and_then(|old| self.source_row(old)) {
                    self.scroll.remeasure_items(row..row + 1);
                }
            }
            let revision = snapshot.revision;
            let drawing = (!snapshot.removed).then_some(SourcedDrawing {
                snapshot,
                seq,
                event,
            });
            if let Some(row) = drawing.as_ref().and_then(|draw| self.source_row(draw)) {
                self.scroll.remeasure_items(row..row + 1);
            }
            self.drawings
                .insert(key, DrawingRevision { revision, drawing });
            changed = true;
        }
        changed
    }

    pub(super) fn is_workspace_result_current(
        &self,
        request: &str,
        event: Uuid,
        observation: u64,
    ) -> bool {
        self.messages.iter().any(|message| {
            message
                .http_identity()
                .is_some_and(|id| id.request_id == request && id.event_ref == event)
                && observation > message.observation
                && observation >= message.drawing_observation
                && !matches!(
                    message.state,
                    MessageState::Withdrawn | MessageState::Stopped { .. }
                )
        })
    }

    pub(super) fn has_workspace_reply(&self, request: Uuid, event: Uuid) -> bool {
        let request = request.to_string();
        self.messages.iter().any(|message| {
            message
                .http_identity()
                .is_some_and(|id| id.request_id == request && id.event_ref == event)
                && matches!(message.state, MessageState::Reply { .. })
                && !message.state.is_hidden_reply()
        })
    }

    pub fn update_result(
        &mut self,
        request_id: &str,
        event_ref: Uuid,
        read: ResultRead,
        protocol: ResultProtocol,
        observation: u64,
    ) -> bool {
        let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message
                .http_identity()
                .is_some_and(|id| id.request_id == request_id && id.event_ref == event_ref)
        }) else {
            return false;
        };
        if observation <= message.observation || observation < message.drawing_observation {
            return false;
        }
        let was_readable = message.has_readable_reply();
        let mut drawings = Vec::new();
        let changed = match read {
            ResultRead::Found(mut result)
                if result.event_ref == event_ref
                    && result.progress.as_ref().is_none_or(|p| {
                        p.reply_ref.is_none_or(|reply| reply == event_ref)
                            && p.turn_ref
                                .zip(message.progress.turn_ref)
                                .is_none_or(|(turn, previous)| turn == previous)
                    }) =>
            {
                drawings = std::mem::take(&mut result.chart_drawings);
                message.apply_result(*result, observation)
            }
            read if matches!(read, ResultRead::Inaccessible)
                || (matches!(read, ResultRead::Missing)
                    && (protocol == ResultProtocol::Progress || !message.state.is_pending())) =>
            {
                message.observation = observation;
                message.result_checked = true;
                let changed = message.state != MessageState::Unavailable;
                message.study_links.clear();
                message.clear_web_sources();
                message.state = MessageState::Unavailable;
                message.progress.apply_snapshot(None, false) || changed
            }
            ResultRead::Missing if protocol == ResultProtocol::Legacy => {
                message.observation = observation;
                message.progress.apply_snapshot(None, false)
            }
            _ => false,
        };
        let seq = message.identity.as_ref().unwrap().seq;
        let mut lost_source = was_readable && !message.has_readable_reply();
        let draws_changed = message.observation == observation
            && message
                .apply_history_drawings(observation, drawings, &mut self.unavailable_drawings)
                .is_some_and(|(drawings, lost_drawing)| {
                    lost_source |= lost_drawing;
                    self.apply_drawing_snapshot(seq, event_ref, drawings)
                });
        if lost_source {
            self.source_loss_revision += 1;
        }
        if changed {
            self.content_revision += 1;
            self.scroll.remeasure_items(row..row + 1);
        }
        changed || draws_changed
    }

    pub(super) fn recheck_result(&mut self, event: Uuid, observation: u64) {
        if let Some(message) = self
            .messages
            .iter_mut()
            .find(|message| message.id() == event)
            && message.observation < observation
        {
            message.observation = observation;
            message.result_checked = false;
        }
    }

    pub fn recheck_visible_results(&mut self) {
        let start = self.scroll.logical_scroll_top().item_ix;
        let start = start.min(self.messages.len().saturating_sub(8));
        for message in self.messages.iter_mut().skip(start).take(8) {
            message.result_checked = false;
        }
    }

    pub fn toggle_activity(&mut self, event_ref: Uuid) -> bool {
        if let Some((row, message)) = self.messages.iter_mut().enumerate().find(|(_, message)| {
            message
                .identity
                .as_ref()
                .is_some_and(|id| id.event_ref == event_ref)
                && (message
                    .progress
                    .tools
                    .iter()
                    .any(|tool| !tool.is_web_source() || message.state.is_pending())
                    || !message.progress.events.is_empty()
                    || !message.web_sources().is_empty())
        }) {
            message.progress.expanded = !message.progress.expanded;
            message.progress.reveal_on_expand = message.progress.expanded;
            self.scroll.remeasure_items(row..row + 1);
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{annotation::Instrument, api::Interval};
    use serde_json::json;

    fn message_for_tests(seq: i64, state: serde_json::Value, observation: u64) -> Message {
        let event = Uuid::from_u128(seq as u128);
        let wire = serde_json::from_value(json!({
            "session_ref": Uuid::nil(), "event_ref": event, "seq": seq,
            "request_id": format!("request-{seq}"), "received_at_ms": 1798192805000_i64,
            "text": "同一句话", "discussion": null, "result": state,
        }))
        .unwrap();
        Message::from_history(wire, observation)
    }

    #[test]
    fn history_supplies_the_input_time_without_changing_receipt_identity() {
        let mut conversation = Conversation::default();
        let mut original = message_for_tests(1, json!({"state":"pending"}), 0);
        original.received_at = None;
        conversation.merge(original);
        conversation.merge(message_for_tests(1, json!({"state":"pending"}), 1));
        assert_eq!(conversation.messages.len(), 1);
        assert_eq!(
            conversation.messages[0]
                .received_at
                .unwrap()
                .as_millisecond(),
            1798192805000
        );
    }

    #[test]
    fn history_merges_a_viewport_only_from_its_own_http_attachment() {
        use super::{Conversation, Message};
        use serde_json::json;
        use uuid::Uuid;

        let cutoff = 1_798_491_600_000_i64;
        let start = 1_798_290_000_000_i64;
        let end = 1_798_329_600_000_i64;
        let event = Uuid::from_u128(1);
        let mut row = json!({
            "session_ref": Uuid::nil(), "event_ref": event, "seq": 1,
            "request_id": "viewport", "text": "选区", "result": {"state":"received"},
            "discussion": {"venue":"hyperliquid", "network":"MAINNET", "instrument_type":"perpetual",
                "instrument":"BTC", "interval":"1h", "as_of_ms":cutoff,
                "annotations":[{"kind":"horizontal_line", "start_ms":start, "price":"47000"}]}
        });
        let read = |row, observation| {
            Message::from_history(serde_json::from_value(row).unwrap(), observation)
        };
        let mut conversation = Conversation::default();
        conversation.merge(read(row.clone(), 1));
        assert_eq!(conversation.messages[0].submitted_viewport, None);
        let viewport = json!({"instrument":"BTC", "interval":"1h", "as_of_ms":cutoff,
            "visible_from_ms":start, "visible_to_ms":end});
        row["chart_context"] = viewport.clone();
        conversation.merge(read(row.clone(), 2));
        assert_eq!(conversation.messages.len(), 1);
        assert_eq!(
            conversation.messages[0].submitted_viewport,
            Some((start, end))
        );
        for (field, value) in [
            ("instrument", json!("ETH")),
            ("interval", json!("4h")),
            ("as_of_ms", json!(cutoff + 1)),
            ("visible_to_ms", json!(start)),
            ("visible_to_ms", json!("bad")),
        ] {
            row["chart_context"] = viewport.clone();
            row["chart_context"][field] = value;
            let message = read(row.clone(), 3);
            assert_eq!(message.submitted_viewport, None);
            assert!(message.discussion.is_some());
        }
        row["chart_context"] = viewport;
        row["origin"] = json!("telegram");
        row["request_id"] = json!(format!("tg-{event}"));
        assert_eq!(read(row, 3).submitted_viewport, None);
    }

    #[test]
    fn telegram_deduplicates_by_origin_and_never_accepts_http_results() {
        let mut conversation = Conversation::default();
        let event = Uuid::from_u128(1);
        let key = format!("tg-{event}");
        let topic = |observation| {
            let mut message = message_for_tests(1, json!({"state":"pending"}), observation);
            let identity = message.identity.as_mut().unwrap();
            identity.origin = MessageOrigin::Telegram;
            identity.request_id = key.clone();
            message
        };
        let mut http = message_for_tests(2, json!({"state":"received"}), 1);
        http.identity.as_mut().unwrap().request_id = key.clone();
        conversation.merge(http);
        conversation.merge(topic(1));
        conversation.merge(topic(2));
        assert_eq!(conversation.messages.len(), 2);
        assert!(conversation.messages[0].http_identity().is_none());
        assert!(conversation.messages[1].http_identity().is_some());
        assert!(!conversation.update_result(
            &key,
            event,
            ResultRead::Missing,
            ResultProtocol::Progress,
            3
        ));
        assert_eq!(conversation.messages[0].state, MessageState::Pending);
        assert!(conversation.remove_unverified_sources(2).is_empty());
        assert_eq!(conversation.oldest_source_seq(), Some(1));
        assert_eq!(
            conversation.remove_unverified_sources(3),
            HashSet::from([event])
        );
        assert_eq!(conversation.messages.len(), 1);
        assert_eq!(conversation.scroll.item_count(), 1);
        assert!(conversation.messages[0].http_identity().is_some());
    }

    #[test]
    fn unverified_quotes_lose_the_jump_but_keep_the_private_question() {
        let mut conversation = Conversation::default();
        let mut question = message_for_tests(2, json!({"state":"received"}), 1);
        question.reply_to = Some(DialogueReference {
            event_ref: Uuid::from_u128(1),
            part: crate::api::DialoguePart::Reply,
        });
        conversation.merge(question);
        conversation.remove_unverified_sources(1);
        assert!(conversation.messages[0].reply_to.is_some());
        conversation.remove_unverified_sources(2);
        assert_eq!(conversation.messages[0].reply_to, None);
        assert_eq!(conversation.messages[0].text.as_deref(), Some("同一句话"));
    }

    #[test]
    fn oversized_legacy_prices_do_not_hide_other_marks_or_confirm_a_partial_receipt() {
        let start = 1_798_185_600_000_i64;
        let wire = serde_json::from_value(json!({
            "session_ref": Uuid::nil(), "event_ref": Uuid::new_v4(), "seq": 1,
            "request_id": "partial", "received_at_ms": start + 5_000,
            "text": "历史标注", "result": {"state":"received"},
            "discussion": {"venue":"hyperliquid", "network":"MAINNET", "instrument_type":"perpetual",
                "instrument":"SOL", "interval":"1h", "as_of_ms":start + 4_000,
                "annotations":[
                    {"kind":"horizontal_line", "start_ms":start, "price":"9".repeat(1000)},
                    {"kind":"horizontal_line", "start_ms":start, "price":"9.1234"}
                ]}
        })).unwrap();
        let message = Message::from_history(wire, 1);
        assert!(message.attachment_unavailable);
        let marks = message.discussion.unwrap().annotations;
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].price_range().0.to_string(), "9.1234");
    }

    #[test]
    fn history_confirms_only_an_exact_submission_before_the_receipt() {
        use crate::desktop::state::SessionState;
        let mut state = SessionState::default();
        state.draft.replace("同一句话".into(), None);
        let pending = state
            .queue_submission(json!({"text":"同一句话"}).to_string())
            .unwrap();
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        assert!(!c.contains_submission(&pending));
        let mut matching = message_for_tests(2, json!({"state":"received"}), 2);
        matching.identity.as_mut().unwrap().request_id = pending.request_id.to_string();
        c.merge(matching);
        c.messages[1].attachment_unavailable = true;
        assert!(!c.contains_submission(&pending));
        c.messages[1].attachment_unavailable = false;
        c.messages[1].text = Some("另一条".into());
        assert!(!c.contains_submission(&pending));
        c.messages[1].text = Some("同一句话".into());
        assert!(c.contains_submission(&pending));
        assert!(
            state
                .reconcile_receipt(pending.request_id, false)
                .unwrap()
                .1
        );
        assert!(state.draft.text.is_empty());
        assert!(state.reconcile_receipt(pending.request_id, false).is_none());
        assert_eq!(c.messages.len(), 2);
    }

    #[test]
    fn attachment_history_confirms_only_matching_metadata_and_request() {
        let mut state = crate::desktop::state::SessionState::default();
        let pending = state
            .queue_submission(
                json!({
                    "text":"问题", "attachment":{"name":"表.csv", "body":"a\r\n\rb\n"}
                })
                .to_string(),
            )
            .unwrap();
        let mut row = message_for_tests(1, json!({"state":"received"}), 1);
        row.text = Some("问题".into());
        row.identity.as_mut().unwrap().request_id = pending.request_id.to_string();
        row.discussion_only = true;
        let mut c = Conversation::default();
        c.merge(row);
        assert!(!c.contains_submission(&pending));
        c.messages[0].attachment = Some(crate::api::AttachmentInfo {
            name: "表.csv".into(),
            line_count: 2,
        });
        assert!(!c.contains_submission(&pending));
        c.messages[0].attachment.as_mut().unwrap().line_count = 3;
        assert!(c.contains_submission(&pending));
        c.messages[0].attachment.as_mut().unwrap().name = "另一份.csv".into();
        assert!(!c.contains_submission(&pending));
    }

    fn result_for_tests(event: u128, state: serde_json::Value) -> ResultRead {
        let mut response = state;
        response["schema_version"] = json!(1);
        response["kind"] = json!("result");
        response["event_ref"] = json!(Uuid::from_u128(event));
        ResultRead::Found(serde_json::from_value(response).unwrap())
    }

    fn update_progress_for_tests(
        conversation: &mut Conversation,
        input: u128,
        observation: u64,
        state: serde_json::Value,
        stage: &str,
        tools: serde_json::Value,
        preview: serde_json::Value,
    ) -> bool {
        let mut state = state;
        state["progress"] = json!({"stage":stage,"tools":tools,"preview":preview});
        conversation.update_result(
            &format!("request-{input}"),
            Uuid::from_u128(input),
            result_for_tests(input, state),
            ResultProtocol::Progress,
            observation,
        )
    }

    #[test]
    fn terminal_snapshot_keeps_fast_tools_and_separates_replies_within_a_turn() {
        let mut c = Conversation::default();
        let turn = Uuid::from_u128(200);
        let tool = Uuid::from_u128(201);
        for id in [1, 2] {
            c.merge(message_for_tests(id, json!({"state":"pending"}), 1));
        }
        let update = |c: &mut Conversation, id: u128, observation, progress: serde_json::Value| {
            c.update_result(
                &format!("request-{id}"),
                Uuid::from_u128(id),
                result_for_tests(
                    id,
                    json!({"state":"reply","text":"最终正文","progress":progress}),
                ),
                ResultProtocol::Progress,
                observation,
            )
        };
        let start = json!({"seq":1,"kind":"tool_started","at_ms":8,"tool_call_ref":tool});
        let end = json!({"seq":2,"kind":"tool_finished","at_ms":9,"tool_call_ref":tool});
        let mut progress = json!({"turn_ref":turn,"reply_ref":Uuid::from_u128(1),"stage":"completed",
            "events":[end,start,start],"tools":[{"tool_call_ref":tool,"tool_name":"list_watches",
            "label":"列出观察","started_at_ms":8,"finished_at_ms":9,"status":"succeeded"}],
            "preview":{"attempt":Uuid::from_u128(900),"revision":5,"text":"不显示"}});
        assert!(!update(&mut c, 2, 2, progress.clone()));
        assert!(update(&mut c, 1, 3, progress.clone()));
        assert!(!update(&mut c, 1, 4, progress.clone()));
        assert!(c.messages[0].progress.preview().is_none());
        assert_eq!(
            c.messages[0]
                .progress
                .events
                .iter()
                .map(|item| item.seq)
                .collect::<Vec<_>>(),
            [1, 2]
        );
        progress["reply_ref"] = json!(Uuid::from_u128(2));
        progress["events"] = json!([{"seq":1,"at_ms":10,"kind":"auto_continue"}]);
        progress["tools"] = json!([]);
        assert!(update(&mut c, 2, 5, progress));
        assert!(c.toggle_activity(Uuid::from_u128(2)));
        assert_eq!(c.messages[1].progress.events.len(), 1);
        assert_eq!(c.messages[0].progress.events.len(), 2);
        assert_eq!(c.messages.len(), 2);
    }

    #[test]
    fn steered_reply_follows_pending_events_through_the_last_tool_result() {
        let mut c = Conversation::default();
        let (old, next, tool) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        c.merge(message_for_tests(1, json!({"state":"pending"}), 1));
        let mut progress = json!({"stage":"completed","turn_ref":Uuid::from_u128(4),"reply_ref":old,
            "events_pending":true,"events":[
                {"seq":1,"at_ms":1,"kind":"tool_started","tool_call_ref":tool},
                {"seq":2,"at_ms":2,"kind":"steered","next_reply_ref":next},
                {"seq":3,"at_ms":2,"kind":"tool_skipped","tool_call_ref":Uuid::from_u128(5),"tool_name":"list_watches"}],
            "tools":[{"tool_call_ref":tool,"tool_name":"get_candles","label":"查询 K 线","status":"running","started_at_ms":1}]});
        let update = |c: &mut Conversation, observation, p: &serde_json::Value| {
            c.update_result(
                "request-1",
                old,
                result_for_tests(1, json!({"state":"no_reply","progress":p})),
                ResultProtocol::Progress,
                observation,
            )
        };
        assert!(update(&mut c, 2, &progress));
        assert!(!c.messages[0].result_checked);
        assert!(c.messages[0].progress.events_pending);
        assert!(c.toggle_activity(old));
        assert!(!update(&mut c, 3, &progress));
        assert!(!c.messages[0].result_checked);
        let late = progress.clone();
        progress.as_object_mut().unwrap().remove("events_pending");
        progress["events"]
            .as_array_mut()
            .unwrap()
            .push(json!({"seq":4,"at_ms":5,"kind":"tool_finished","tool_call_ref":tool}));
        progress["tools"][0]["status"] = json!("succeeded");
        progress["tools"][0]["finished_at_ms"] = json!(5);
        assert!(update(&mut c, 5, &progress));
        assert!(!update(&mut c, 4, &late));
        assert!(c.messages[0].result_checked);
        assert!(!c.messages[0].progress.events_pending);
        assert!(c.messages[0].progress.expanded);
        assert_eq!(c.messages[0].progress.events.len(), 4);
        assert_eq!(
            c.messages[0].progress.tools[0].status,
            crate::api::ToolStatus::Succeeded
        );
    }

    #[test]
    fn authorized_tail_stays_visible_until_reply_but_missing_progress_retires_it() {
        for withdraw in [false, true] {
            let mut c = Conversation::default();
            c.merge(message_for_tests(1, json!({"state":"pending"}), 1));
            let preview =
                json!({"attempt":Uuid::from_u128(10),"revision":250,"text":"四、晚霞  \n夜幕。"});
            for observation in 2..=4 {
                let visible = !withdraw || observation == 2;
                let value = if withdraw && observation == 3 {
                    json!(null)
                } else {
                    preview.clone()
                };
                update_progress_for_tests(
                    &mut c,
                    1,
                    observation,
                    json!({"state":"pending"}),
                    "processing",
                    json!([]),
                    value,
                );
                assert_eq!(c.messages[0].progress.preview().is_some(), visible);
            }
            if !withdraw {
                assert!(update_progress_for_tests(
                    &mut c,
                    1,
                    5,
                    json!({"state":"reply","text":preview["text"]}),
                    "completed",
                    json!([]),
                    json!(null)
                ));
                assert_eq!(c.messages.len(), 1);
                assert!(c.messages[0].progress.preview().is_none());
                assert!(
                    matches!(&c.messages[0].state,MessageState::Reply{text,..} if text.as_str()=="四、晚霞  \n夜幕。")
                );
            }
        }
    }

    #[test]
    fn stopped_reply_cannot_be_replaced_by_late_output_or_history() {
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"stopped"}), 1));
        let late = json!({"state":"reply","text":"迟到的正文"});
        c.merge(message_for_tests(1, late.clone(), 2));
        assert!(!c.update_result(
            "request-1",
            Uuid::from_u128(1),
            result_for_tests(1, late),
            ResultProtocol::Progress,
            3
        ));
        assert!(matches!(c.messages[0].state, MessageState::Stopped { .. }));
        assert!(c.messages[0].reply_document().is_none());
    }

    #[test]
    fn late_stopped_results_cannot_restore_recovery_after_a_newer_read() {
        let mut conversation = Conversation::default();
        let event = Uuid::from_u128(1);
        let offered = json!({"state":"stopped", "notice":"待处理",
            "text_recovery":{"kind":"withdraw_text", "input_ref":event}});
        let resolved = json!({"state":"stopped"});
        conversation.merge(message_for_tests(1, offered.clone(), 1));
        let update = |conversation: &mut Conversation, observation, state| {
            conversation.update_result(
                "request-1",
                event,
                result_for_tests(1, state),
                ResultProtocol::Progress,
                observation,
            )
        };
        assert!(
            conversation.messages[0]
                .state
                .get_text_recovery(event)
                .is_some()
        );
        assert!(update(&mut conversation, 3, resolved.clone()));
        conversation.merge(message_for_tests(1, offered.clone(), 2));
        conversation.merge(message_for_tests(1, resolved, 5));
        assert!(!update(&mut conversation, 4, offered));
        assert!(
            conversation.messages[0]
                .state
                .get_text_recovery(event)
                .is_none()
        );
    }

    #[test]
    fn merges_actual_calls_per_input_and_drops_private_fields() {
        use crate::api::ToolStatus;
        let mut c = Conversation::default();
        for id in [1, 2] {
            c.merge(message_for_tests(id, json!({"state":"received"}), 1));
        }
        let pending = json!({"state":"pending"});
        let mut tool = json!({"tool_call_ref":Uuid::from_u128(100),"tool_name":"get_candles",
            "label":"查询 K 线","status":"running","started_at_ms":100,"finished_at_ms":null,
            "arguments":{"token":"synthetic-secret"},"result":{"raw":"ignored"}});
        assert!(update_progress_for_tests(
            &mut c,
            1,
            2,
            pending.clone(),
            "processing",
            json!([tool, tool]),
            json!(null)
        ));
        assert_eq!(c.messages[0].progress.tools.len(), 1);
        assert_eq!(c.messages[0].progress.tools[0].label(), Some("查询 K 线"));
        assert!(c.messages[1].progress.tools.is_empty());
        assert!(c.toggle_activity(Uuid::from_u128(1)));
        let running = tool.clone();
        tool["status"] = json!("failed");
        tool["finished_at_ms"] = json!(180);
        assert!(update_progress_for_tests(
            &mut c,
            1,
            4,
            pending.clone(),
            "processing",
            json!([tool]),
            json!(null)
        ));
        assert!(!update_progress_for_tests(
            &mut c,
            1,
            3,
            pending.clone(),
            "processing",
            json!([running]),
            json!(null)
        ));
        assert!(!update_progress_for_tests(
            &mut c,
            1,
            5,
            pending,
            "processing",
            json!([running]),
            json!(null)
        ));
        assert_eq!(c.messages[0].progress.tools[0].status, ToolStatus::Failed);
        assert_eq!(c.messages[0].progress.tools[0].finished_at_ms, Some(180));
        assert!(c.messages[0].progress.expanded);
        let mut internal = tool.clone();
        internal["tool_name"] = json!("record_input_processing");
        internal["tool_call_ref"] = json!(Uuid::from_u128(101));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            6,
            json!({"state":"reply","text":"最终正文"}),
            "completed",
            json!([tool, internal]),
            json!(null)
        ));
        assert_eq!(c.messages[0].progress.tools.len(), 1);
        assert!(c.messages[0].progress.expanded);
    }

    #[test]
    fn revises_withdraws_and_reconciles_full_authorized_previews() {
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        let pending = json!({"state":"pending"});
        let mut snapshot = |observation, attempt, revision, text| {
            let preview =
                json!({"attempt":Uuid::from_u128(attempt),"revision":revision,"text":text});
            update_progress_for_tests(
                &mut c,
                1,
                observation,
                pending.clone(),
                "processing",
                json!([]),
                preview,
            )
        };
        assert!(snapshot(2, 100, 1, "增"));
        assert!(snapshot(3, 100, 3, "增长后的完整临时正文"));
        assert!(!snapshot(4, 100, 2, "较早部分"));
        assert!(!snapshot(5, 100, 3, "冲突的重复版本"));
        assert!(snapshot(6, 101, 1, "新尝试"));
        assert!(!snapshot(7, 100, 4, "旧尝试迟到"));
        assert_eq!(c.messages[0].progress.preview().unwrap().as_ref(), "新尝试");
        assert!(update_progress_for_tests(
            &mut c,
            1,
            8,
            pending.clone(),
            "processing",
            json!([]),
            json!(null)
        ));
        assert!(c.messages[0].progress.preview().is_none());
        assert!(!update_progress_for_tests(
            &mut c,
            1,
            9,
            pending.clone(),
            "processing",
            json!([]),
            json!({"attempt":Uuid::from_u128(101),"revision":2,"text":"迟到的撤回内容"})
        ));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            10,
            pending,
            "processing",
            json!([]),
            json!({"attempt":Uuid::from_u128(102),"revision":3,"text":"上游已公开的安全片段", "reasoning":"ignored"})
        ));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            11,
            json!({"state":"reply","text":"断线后查回的完整正式正文"}),
            "completed",
            json!([]),
            json!(null)
        ));
        assert_eq!(
            c.messages[0].state,
            MessageState::Reply {
                text: "断线后查回的完整正式正文".into(),
                sent: false,
                order_view_ref: None,
            }
        );
        assert!(c.messages[0].progress.preview().is_none());
        assert_eq!(c.messages.len(), 1);
    }

    #[test]
    fn keeps_legacy_receipt_but_removes_revoked_preview_and_terminal() {
        let mut c = Conversation::default();
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        let event = Uuid::from_u128(1);
        assert!(!c.update_result(
            "request-1",
            event,
            ResultRead::Missing,
            ResultProtocol::Legacy,
            2
        ));
        assert_eq!(c.messages[0].state, MessageState::Received);
        assert!(update_progress_for_tests(
            &mut c,
            1,
            3,
            json!({"state":"pending"}),
            "processing",
            json!([]),
            json!({"attempt":Uuid::from_u128(100),"revision":1,"text":"等待撤回"})
        ));
        assert!(update_progress_for_tests(
            &mut c,
            1,
            4,
            json!({"state":"no_reply"}),
            "withdrawn",
            json!([]),
            json!(null)
        ));
        assert_eq!(c.messages[0].state, MessageState::Withdrawn);
        assert!(c.messages[0].progress.preview().is_none());
        assert!(c.update_result(
            "request-1",
            event,
            ResultRead::Inaccessible,
            ResultProtocol::Progress,
            5
        ));
        assert!(!c.update_result(
            "request-1",
            event,
            result_for_tests(1, json!({"state":"reply","text":"权限收回前的旧回包"})),
            ResultProtocol::Progress,
            4
        ));
        assert_eq!(c.messages[0].state, MessageState::Unavailable);
        assert!(c.messages[0].progress.tools.is_empty());
    }

    #[test]
    fn authorized_history_resumes_a_missing_result_without_rolling_back_a_reply() {
        let mut c = Conversation::default();
        let event = Uuid::from_u128(1);
        c.merge(message_for_tests(1, json!({"state":"received"}), 1));
        assert!(c.update_result(
            "request-1",
            event,
            ResultRead::Missing,
            ResultProtocol::Progress,
            3
        ));
        assert_eq!(c.messages[0].state, MessageState::Unavailable);
        c.merge(message_for_tests(1, json!({"state":"pending"}), 2));
        assert_eq!(c.messages[0].state, MessageState::Unavailable);
        c.merge(message_for_tests(1, json!({"state":"pending"}), 4));
        assert_eq!(c.messages[0].state, MessageState::Pending);
        assert!(!c.messages[0].result_checked);
        let reply = json!({"state":"reply", "text":"已恢复"});
        assert!(c.update_result(
            "request-1",
            event,
            result_for_tests(1, reply),
            ResultProtocol::Progress,
            5
        ));
        c.merge(message_for_tests(1, json!({"state":"pending"}), 6));
        assert!(matches!(c.messages[0].state, MessageState::Reply { .. }));
    }

    #[test]
    fn duplicate_pages_insert_by_seq_without_merging_equal_text_or_losing_newer_results() {
        let received = json!({"state":"received"});
        let mut c = Conversation::default();
        c.merge(message_for_tests(4, received.clone(), 1));
        c.merge(message_for_tests(9, received.clone(), 1));
        c.merge(message_for_tests(20, received.clone(), 2));
        c.update_result(
            "request-4",
            Uuid::from_u128(4),
            result_for_tests(4, json!({"state":"reply", "text":"first"})),
            ResultProtocol::Legacy,
            4,
        );
        c.merge(message_for_tests(2, received.clone(), 3));
        c.merge(message_for_tests(4, json!({"state":"no_reply"}), 3));
        c.merge(message_for_tests(9, received, 3));
        assert_eq!(
            c.messages
                .iter()
                .map(|m| m.identity.as_ref().unwrap().seq)
                .collect::<Vec<_>>(),
            [2, 4, 9, 20]
        );
        assert_eq!(c.scroll.item_count(), 4);
        assert_eq!(
            c.messages[1].state,
            MessageState::Reply {
                text: "first".into(),
                sent: false,
                order_view_ref: None,
            }
        );
        c.update_result(
            "request-4",
            Uuid::from_u128(4),
            result_for_tests(4, json!({"state":"reply", "text":"rechecked"})),
            ResultProtocol::Legacy,
            5,
        );
        assert_eq!(
            c.messages[1].state,
            MessageState::Reply {
                text: "rechecked".into(),
                sent: false,
                order_view_ref: None,
            }
        );
    }

    fn drawing_reply_for_tests(interval: &str, revision: u64, removed: bool) -> serde_json::Value {
        json!({"state":"reply", "text":"核对这条支撑线", "chart_drawings":[
            {"drawing_ref":Uuid::from_u128(400), "revision":revision, "interval":interval,
             "instrument":"BTC", "as_of_ms":1_798_192_805_000_i64, "label":"前次回踩",
             "annotation":{"kind":"horizontal_line","start_ms":1_798_188_000_000_i64,"price":"90000"},
             "removed":removed},
            {"drawing_ref":"malformed"}
        ]})
    }

    #[test]
    fn adjustment_history_uses_the_exact_authorized_revision() {
        let mut session = Conversation::default();
        let mut newer = drawing_reply_for_tests("1h", 2, false);
        newer["chart_drawings"][0]["annotation"]["price"] = json!("92000");
        session.merge(message_for_tests(3, newer, 1));
        let mut discussion: Discussion = serde_json::from_value(json!({
            "venue":"hyperliquid", "network":"MAINNET", "instrument_type":"perpetual",
            "instrument":"BTC", "interval":"1h", "as_of_ms":1_798_192_805_000_i64,
            "annotations":[{"kind":"horizontal_line", "start_ms":1_798_188_000_000_i64, "price":"91000"}],
            "adjustments":[{"drawing_ref":Uuid::from_u128(400), "revision":1, "annotation_index":0}]
        })).unwrap();
        assert!(session.original_annotation(&discussion, 0).is_none());
        session.merge(message_for_tests(
            1,
            drawing_reply_for_tests("1h", 1, false),
            2,
        ));
        let old = session.original_annotation(&discussion, 0).unwrap();
        assert_eq!(old.price_range().0.to_string(), "90000");
        discussion.interval = "4h".into();
        assert!(session.original_annotation(&discussion, 0).is_none());
        discussion.interval = "1h".into();
        session.merge(message_for_tests(
            1,
            json!({"state":"reply", "text":"已撤回"}),
            3,
        ));
        assert!(session.original_annotation(&discussion, 0).is_none());
    }

    #[test]
    fn account_source_loss_strips_only_known_new_sources_after_reopening() {
        use crate::desktop::{build_request, state::StateStore};

        let mut conversation = Conversation::default();
        let mut independent = drawing_reply_for_tests("1h", 1, false);
        independent["chart_drawings"][0]["drawing_ref"] = json!(Uuid::from_u128(401));
        conversation.merge(message_for_tests(
            1,
            drawing_reply_for_tests("1h", 1, false),
            1,
        ));
        conversation.merge(message_for_tests(2, independent, 1));
        let mut discussion = Discussion::btc(1_798_192_805_000, Vec::new());
        for (index, id) in [400, 401, 402].into_iter().enumerate() {
            let mark = conversation
                .chart_drawings()
                .next()
                .unwrap()
                .snapshot
                .annotation;
            discussion.annotations.push(mark);
            discussion.adjustments.push(
                serde_json::from_value(json!({
                    "annotation_index": index,
                    "drawing_ref": Uuid::from_u128(id),
                    "revision": 1,
                }))
                .unwrap(),
            );
        }
        let mut partial = discussion.clone();
        conversation.remove_unverified_sources(2);
        conversation.remove_unavailable_adjustments(&mut partial);
        assert_eq!(partial, discussion);

        let root = tempfile::tempdir().unwrap();
        let session = Uuid::new_v4();
        let (store, mut state) = StateStore::open(root.path(), 18000, session).unwrap();
        state
            .draft
            .replace("用户原稿".into(), Some(discussion.clone()));
        let draft = state.draft.clone();
        let body = build_request("用户原稿", Some(&discussion), None, None)
            .unwrap()
            .to_string();
        let pending = state.queue_submission(body).unwrap();
        conversation.merge(message_for_tests(
            1,
            json!({"state":"reply","text":"当前无法查看这条回复。请重新查询。"}),
            2,
        ));
        assert!(conversation.original_annotation(&discussion, 0).is_none());
        assert!(conversation.original_annotation(&discussion, 1).is_some());
        state.unavailable_drawings = conversation.unavailable_drawings;
        store.save(1, &state).unwrap();
        drop(store);

        let (_, loaded) = StateStore::open(root.path(), 18000, session).unwrap();
        let mut reopened = Conversation::default();
        reopened.unavailable_drawings = loaded.unavailable_drawings;
        let mut outbound = loaded.draft.discussion.clone().unwrap();
        reopened.remove_unavailable_adjustments(&mut outbound);
        assert_eq!(outbound.annotations, discussion.annotations);
        assert_eq!(outbound.adjustments, discussion.adjustments[1..]);
        assert_eq!(loaded.draft, draft);
        assert_eq!(loaded.pending, [pending]);
    }

    #[test]
    fn keeps_latest_drawing_revision_by_session_instrument_and_interval_across_history_pages() {
        let mut session = Conversation::default();
        let mut other = Conversation::default();
        session.merge(message_for_tests(
            4,
            drawing_reply_for_tests("1h", 2, false),
            1,
        ));
        session.merge(message_for_tests(
            2,
            drawing_reply_for_tests("1h", 1, false),
            2,
        ));
        session.merge(message_for_tests(
            5,
            drawing_reply_for_tests("4h", 1, false),
            2,
        ));
        other.merge(message_for_tests(
            4,
            drawing_reply_for_tests("1h", 1, false),
            1,
        ));
        assert_eq!(session.chart_drawings().count(), 2);
        let latest = session
            .chart_drawings()
            .find(|d| d.snapshot.interval == Interval::H1)
            .unwrap();
        assert_eq!(latest.snapshot.revision, 2);
        assert_eq!(latest.event, Uuid::from_u128(4));
        assert_eq!(session.source_row(latest), Some(1));
        assert_eq!(other.chart_drawings().next().unwrap().snapshot.revision, 1);

        let mut sol = drawing_reply_for_tests("1h", 1, false);
        sol["chart_drawings"][0]["instrument"] = json!("SOL");
        sol["chart_drawings"][0]["annotation"]["price"] = json!("9.1234");
        session.merge(message_for_tests(7, sol, 3));
        assert_eq!(session.chart_drawings().count(), 3);
        session.merge(message_for_tests(6, json!({"state":"pending"}), 3));
        assert!(!session.update_result(
            "request-6",
            Uuid::from_u128(6),
            result_for_tests(4, drawing_reply_for_tests("1h", 5, false)),
            ResultProtocol::Progress,
            4,
        ));
        assert!(session.update_result(
            "request-6",
            Uuid::from_u128(6),
            result_for_tests(6, drawing_reply_for_tests("1h", 3, true)),
            ResultProtocol::Progress,
            5,
        ));
        session.merge(message_for_tests(
            3,
            drawing_reply_for_tests("1h", 2, false),
            6,
        ));
        let remaining: HashMap<_, _> = session
            .chart_drawings()
            .map(|draw| {
                (
                    draw.snapshot.chart_key(),
                    draw.snapshot.annotation.price_range().0.to_string(),
                )
            })
            .collect();
        assert_eq!(
            remaining,
            HashMap::from([
                (ChartKey::new(Instrument::Btc, Interval::H4), "90000".into()),
                (
                    ChartKey::new(Instrument::Sol, Interval::H1),
                    "9.1234".into()
                ),
            ])
        );
        session.clear();
        assert_eq!(session.chart_drawings().count(), 0);
        assert_eq!(other.chart_drawings().count(), 1);
    }

    #[test]
    fn unreadable_or_withdrawn_sources_cannot_return_through_history() {
        for read in [
            ResultRead::Missing,
            result_for_tests(2, json!({"state":"withdrawn"})),
            result_for_tests(2, json!({"state":"no_reply"})),
        ] {
            let mut c = Conversation::default();
            let reply = drawing_reply_for_tests("1h", 2, false);
            c.merge(message_for_tests(2, reply.clone(), 1));
            assert_eq!(c.chart_drawings().count(), 1);
            assert!(c.update_result(
                "request-2",
                Uuid::from_u128(2),
                read,
                ResultProtocol::Progress,
                3
            ));
            c.merge(message_for_tests(
                1,
                drawing_reply_for_tests("1h", 1, false),
                4,
            ));
            c.merge(message_for_tests(2, reply, 5));
            assert_eq!(c.chart_drawings().count(), 0);
        }
    }

    #[test]
    fn history_reply_without_drawings_revokes_the_source_and_keeps_the_revision() {
        let mut c = Conversation::default();
        let event = Uuid::from_u128(2);
        let reply = drawing_reply_for_tests("1h", 2, false);
        c.merge(message_for_tests(2, reply.clone(), 1));
        assert_eq!(c.chart_drawings().count(), 1);
        c.merge(message_for_tests(
            2,
            json!({"state":"reply","text":"当前无法读取此回复"}),
            4,
        ));
        assert_eq!(c.chart_drawings().count(), 0);
        assert!(!c.update_result(
            "request-2",
            event,
            result_for_tests(2, reply.clone()),
            ResultProtocol::Progress,
            3
        ));
        c.merge(message_for_tests(2, reply, 5));
        assert_eq!(c.chart_drawings().count(), 0);
    }

    #[test]
    fn result_reply_without_drawings_revokes_the_source_and_keeps_the_revision() {
        let mut c = Conversation::default();
        let event = Uuid::from_u128(2);
        let reply = drawing_reply_for_tests("1h", 2, false);
        c.merge(message_for_tests(2, reply.clone(), 1));
        assert_eq!(c.chart_drawings().count(), 1);
        assert!(c.update_result(
            "request-2",
            event,
            result_for_tests(
                2,
                json!({"state":"reply","text":"核对这条支撑线","chart_drawings":[]})
            ),
            ResultProtocol::Progress,
            3
        ));
        assert_eq!(c.chart_drawings().count(), 0);
        c.merge(message_for_tests(2, reply, 4));
        c.merge(message_for_tests(
            1,
            drawing_reply_for_tests("1h", 1, false),
            5,
        ));
        assert_eq!(c.chart_drawings().count(), 0);
    }

    #[test]
    fn late_result_updates_the_original_session_and_event_after_prepend() {
        let mut a = Conversation::default();
        let mut b = Conversation::default();
        let received = json!({"state":"received"});
        a.merge(message_for_tests(3, received.clone(), 1));
        a.merge(message_for_tests(1, received.clone(), 2));
        b.merge(message_for_tests(3, received, 1));
        a.update_result(
            "request-3",
            Uuid::from_u128(1),
            result_for_tests(1, json!({"state":"no_reply"})),
            ResultProtocol::Legacy,
            3,
        );
        assert_eq!(a.messages[1].state, MessageState::Received);
        a.update_result(
            "request-3",
            Uuid::from_u128(3),
            result_for_tests(3, json!({"state":"no_reply"})),
            ResultProtocol::Legacy,
            4,
        );
        assert_eq!(a.messages[0].state, MessageState::Received);
        assert_eq!(a.messages[1].state, MessageState::NoReply);
        assert_eq!(b.messages[0].state, MessageState::Received);
    }
}
