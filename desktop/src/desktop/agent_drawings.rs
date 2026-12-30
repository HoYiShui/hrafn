use super::{layout::*, *};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use crate::{
    annotation::AgentSource,
    api::{ChartDrawing, MessageState, SessionPage},
    chart::AgentMark,
};
use gpui::prelude::FluentBuilder;
use std::collections::HashSet;

fn drawing_link_text<'a>(label: &'a str, market: &str) -> &'a str {
    let text = label.trim();
    match text.strip_prefix(market) {
        Some("") => "",
        Some(rest) if rest.starts_with([' ', '·', '｜', '|', '：', ':']) => {
            rest.trim_start_matches([' ', '·', '｜', '|', '：', ':'])
        }
        _ => text,
    }
}

#[cfg(test)]
mod drawing_link_tests {
    use super::{
        AgentLayer, ChartDrawing, DrawingAdoption, DrawingSource::*, SessionPage, SourcedDrawing,
        Uuid, drawing_layer_summary, drawing_link_text, json,
    };

    #[test]
    fn layer_summary_identifies_the_drawings_that_toggle_together() {
        assert_eq!(drawing_layer_summary([]), None);
        assert_eq!(drawing_layer_summary([Watch]), Some(("Watch", 1)));
        assert_eq!(
            drawing_layer_summary([Dialogue, Dialogue]),
            Some(("Agent", 2))
        );
        for sources in [[Dialogue, Watch], [Watch, Dialogue]] {
            assert_eq!(drawing_layer_summary(sources), Some(("Agent / Watch", 2)));
        }
    }

    #[test]
    fn dialogue_adoption_requires_the_cached_version_to_be_confirmed() {
        let snapshot = |id| {
            json!({
                "instrument":"ETH", "interval":"15m", "as_of_ms":1798249500000_i64,
                "drawing_ref":Uuid::from_u128(id), "revision":1, "removed":false,
                "label":"观察线", "annotation":{"kind":"horizontal_line",
                    "start_ms":1798248600000_i64, "price":"3450.5"}
            })
        };
        let drawing = |id, seq| SourcedDrawing {
            snapshot: serde_json::from_value::<ChartDrawing>(snapshot(id)).unwrap(),
            seq,
            event: Uuid::from_u128(seq as u128),
        };
        let dependent = drawing(10, 5);
        let independent = drawing(11, 6);
        let dependent_key = dependent.key(Dialogue);
        let independent_key = independent.key(Dialogue);
        let mut layer = AgentLayer::default();
        assert!(layer.can_adopt_dialogue_drawing(dependent_key));
        layer.dialogue_adoption_pending = true;
        assert!(!layer.can_adopt_dialogue_drawing(dependent_key));
        assert!(!layer.can_adopt_dialogue_drawing(independent_key));

        let page: SessionPage = serde_json::from_value(json!({
            "schema_version":1, "session_ref":Uuid::nil(), "name":"测试会话", "messages":[{
                "session_ref":Uuid::nil(), "event_ref":independent.event, "seq":independent.seq,
                "request_id":"request-6", "result":{
                    "state":"reply", "text":"独立原答", "chart_drawings":[snapshot(11)]
                }
            }]
        }))
        .unwrap();
        layer.confirm_dialogue_drawings([&dependent, &independent].into_iter(), &[page]);
        assert!(!layer.can_adopt_dialogue_drawing(dependent_key));
        assert!(layer.can_adopt_dialogue_drawing(independent_key));
    }

    #[test]
    fn held_adoption_has_a_different_element_after_loss_or_replacement() {
        use super::{ChartKey, DrawingKey};

        for source in [Dialogue, Watch] {
            let held = DrawingAdoption {
                key: DrawingKey {
                    chart: ChartKey::default(),
                    id: Uuid::from_u128(10),
                    revision: 1,
                    event: Uuid::from_u128(5),
                    source,
                },
                history_generation: 0,
                watch_generation: 0,
                access_generation: 0,
            };
            let revalidated = match source {
                Dialogue => DrawingAdoption {
                    history_generation: 1,
                    ..held
                },
                Watch => DrawingAdoption {
                    watch_generation: 1,
                    ..held
                },
            };
            let replaced = DrawingAdoption {
                key: DrawingKey {
                    revision: 2,
                    ..held.key
                },
                ..held
            };
            for current in [revalidated, replaced] {
                assert_ne!(held, current);
                assert_ne!(held.element_id(0), current.element_id(0));
            }
        }
    }

    #[test]
    fn only_remove_a_complete_repeated_market_label() {
        for (text, expected) in [
            ("BTC 15m 观察线复绘", "观察线复绘"),
            ("BTC 15m · 回踩", "回踩"),
            ("BTC 15m", ""),
            ("BTC 15min", "BTC 15min"),
            ("ETH 15m 对比", "ETH 15m 对比"),
            ("BTC 15m -1.3%", "-1.3%"),
        ] {
            assert_eq!(drawing_link_text(text, "BTC 15m"), expected);
        }
    }
}

pub(super) struct SourcedDrawing {
    pub snapshot: ChartDrawing,
    pub seq: i64,
    pub event: Uuid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum DrawingSource {
    Dialogue,
    Watch,
}

impl DrawingSource {
    fn label(self) -> &'static str {
        match self {
            Self::Dialogue => "Agent",
            Self::Watch => "Watch",
        }
    }
}

fn drawing_layer_summary(
    sources: impl IntoIterator<Item = DrawingSource>,
) -> Option<(&'static str, usize)> {
    let mut sources = sources.into_iter();
    let first = sources.next()?;
    let mut label = first.label();
    let mut count = 1;
    for source in sources {
        if source != first {
            label = "Agent / Watch";
        }
        count += 1;
    }
    Some((label, count))
}

pub(super) fn build_watch_layer_hint<'a>(
    drawings: impl Iterator<Item = &'a SourcedDrawing>,
    viewport: &ChartContext,
    reply_to: Option<DialogueReference>,
) -> Option<serde_json::Value> {
    // A Desktop reference quotes a paired Telegram Topic. Its current route
    // cannot also authorize an HTTP Watch publication.
    if reply_to.is_some() {
        return None;
    }
    let mut drawings = drawings.filter(|draw| viewport.can_include_drawing(&draw.snapshot));
    let first = drawings.next()?;
    let drawing_refs: Vec<_> = std::iter::once(first)
        .chain(drawings)
        .take(8)
        .map(|draw| draw.snapshot.drawing_ref)
        .collect();
    Some(json!({ "message_ref": first.event, "drawing_refs": drawing_refs }))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct DrawingKey {
    chart: ChartKey,
    id: Uuid,
    revision: u64,
    event: Uuid,
    source: DrawingSource,
}

impl DrawingKey {
    fn get_agent_source(self, original: Annotation) -> Option<AgentSource> {
        (self.source == DrawingSource::Dialogue).then_some(AgentSource {
            drawing_ref: self.id,
            revision: self.revision,
            original,
        })
    }
}

impl SourcedDrawing {
    fn key(&self, source: DrawingSource) -> DrawingKey {
        DrawingKey {
            chart: self.snapshot.chart_key(),
            id: self.snapshot.drawing_ref,
            revision: self.snapshot.revision,
            event: self.event,
            source,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DrawingAdoption {
    key: DrawingKey,
    history_generation: u64,
    watch_generation: u64,
    access_generation: u64,
}

impl DrawingAdoption {
    fn element_id(self, index: usize) -> ElementId {
        format!("adopt-{index}-{self:?}").into()
    }
}

#[derive(Default)]
pub(super) struct AgentLayer {
    pub(super) hidden: HashSet<ChartKey>,
    selected: Option<DrawingKey>,
    reveal: Option<(DrawingKey, Pixels)>,
    pub(super) dialogue_adoption_pending: bool,
    unverified_dialogue_drawings: HashSet<DrawingKey>,
}

impl AgentLayer {
    pub(super) fn confirm_dialogue_drawings<'a>(
        &mut self,
        cached: impl Iterator<Item = &'a SourcedDrawing>,
        pages: &[SessionPage],
    ) {
        let pending = std::mem::take(&mut self.dialogue_adoption_pending);
        if !pending && self.unverified_dialogue_drawings.is_empty() {
            return;
        }
        let confirmed: HashSet<_> = pages
            .iter()
            .flat_map(|page| &page.messages)
            .filter(|message| {
                matches!(message.result.state, MessageState::Reply { .. })
                    && !message.result.state.is_hidden_reply()
            })
            .flat_map(|message| {
                message
                    .result
                    .chart_drawings
                    .iter()
                    .filter(|draw| !draw.removed)
                    .map(|draw| DrawingKey {
                        chart: draw.chart_key(),
                        id: draw.drawing_ref,
                        revision: draw.revision,
                        event: message.event_ref,
                        source: DrawingSource::Dialogue,
                    })
            })
            .collect();
        // A history read can succeed without confirming every cached version.
        if pending {
            self.unverified_dialogue_drawings = cached
                .map(|draw| draw.key(DrawingSource::Dialogue))
                .collect();
        }
        self.unverified_dialogue_drawings
            .retain(|key| !confirmed.contains(key));
    }

    fn can_adopt_dialogue_drawing(&self, key: DrawingKey) -> bool {
        !self.dialogue_adoption_pending && !self.unverified_dialogue_drawings.contains(&key)
    }

    pub fn cancel_reveal(&mut self) {
        self.reveal = None;
    }

    pub fn clear_source(&mut self) {
        self.selected = None;
        self.cancel_reveal();
    }

    pub fn clear_watch_source(&mut self) {
        self.selected = self
            .selected
            .filter(|key| key.source != DrawingSource::Watch);
        self.reveal = self
            .reveal
            .filter(|(key, _)| key.source != DrawingSource::Watch);
    }
}

impl Session {
    fn valid_history(&self, snapshot: &HistoryChart) -> bool {
        if let Some(event) = snapshot.message_event
            && !self.conversation.messages.iter().any(|m| m.id() == event)
        {
            return false;
        }
        match &snapshot.link {
            Some(HistoryLink::Watch(id, source, line)) => {
                self.watch.original_line(*id, *source).as_ref() == Some(line)
                    && self.conversation.messages.iter().any(|m| {
                        m.identity
                            .as_ref()
                            .is_some_and(|i| i.event_ref == source.event_ref && i.seq == source.seq)
                            && m.discussion.as_ref().is_some_and(|d| line.matches(d))
                    })
            }
            Some(HistoryLink::Study(task, revision)) => self
                .studies
                .items
                .iter()
                .any(|s| s.task_ref == *task && s.revision == *revision),
            None => true,
        }
    }

    pub(super) fn prune_history(&mut self) {
        let Some(mut snapshot) = self.history_chart.take() else {
            return;
        };
        if let Some(view) = &mut snapshot.watch_close {
            view.previous = view.previous.take().filter(|old| self.valid_history(old));
        }
        if self.valid_history(&snapshot) {
            self.history_chart = Some(snapshot);
        }
    }

    fn agent_chart(&self) -> Option<&Entity<Chart>> {
        if self.ready && self.history_chart.is_none() {
            self.visible_chart()
        } else {
            None
        }
    }

    fn get_agent_drawing(&self, key: DrawingKey) -> Option<&SourcedDrawing> {
        if !self.ready {
            return None;
        }
        match key.source {
            DrawingSource::Dialogue => self
                .conversation
                .chart_drawings()
                .find(|draw| draw.key(key.source) == key),
            DrawingSource::Watch => self
                .watch
                .chart_drawings()
                .find(|draw| draw.key(key.source) == key),
        }
    }

    fn get_chart_drawing(&self, key: DrawingKey, cx: &App) -> Option<&SourcedDrawing> {
        let chart = self.agent_chart()?.read(cx);
        if chart.market_key() != Some(key.chart) || self.agent_layer.hidden.contains(&key.chart) {
            return None;
        }
        self.layer_drawings(key.chart)
            .find_map(|(visible, drawing)| (visible == key).then_some(drawing))
    }

    fn get_drawing_adoption(&self, key: DrawingKey) -> DrawingAdoption {
        DrawingAdoption {
            key,
            history_generation: self.history_generation,
            watch_generation: self.watch.read_generation(),
            access_generation: self.result_poll.access_generation,
        }
    }

    fn get_chart_for_drawing_adoption(
        &self,
        key: DrawingKey,
        source: Option<AgentSource>,
        cx: &App,
    ) -> Option<&Entity<Chart>> {
        let can_adopt = match key.source {
            DrawingSource::Dialogue => self.agent_layer.can_adopt_dialogue_drawing(key),
            DrawingSource::Watch => self.watch.can_adopt_drawings(),
        };
        self.chart.as_ref().filter(|chart| {
            let chart = chart.read(cx);
            let has_draft =
                source.is_some_and(|source| chart.get_agent_draft_drawing(source).is_some());
            self.continuity.can_edit()
                && !chart.drawings.attachments_blocked
                && (has_draft || (can_adopt && chart.drawings.attached.len() < MAX_ATTACHED))
        })
    }

    pub(super) fn watch_layer_hint(
        &self,
        viewport: &ChartContext,
        reply_to: Option<DialogueReference>,
        cx: &App,
    ) -> Option<serde_json::Value> {
        let key = self.agent_chart()?.read(cx).market_key()?;
        if self.agent_layer.hidden.contains(&key) || self.watch.chart_drawings_are_stale() {
            return None;
        }
        let marks = self
            .layer_drawings(key)
            .filter_map(|(key, draw)| (key.source == DrawingSource::Watch).then_some(draw));
        build_watch_layer_hint(marks, viewport, reply_to)
    }

    fn layer_drawings(
        &self,
        chart: ChartKey,
    ) -> impl Iterator<Item = (DrawingKey, &SourcedDrawing)> {
        let explicit = self.agent_layer.selected.filter(|key| {
            key.source == DrawingSource::Watch
                && key.chart == chart
                && self.get_agent_drawing(*key).is_some()
        });
        let watch_event = explicit.map(|key| key.event).or_else(|| {
            self.watch
                .chart_drawings()
                .find(|draw| draw.snapshot.chart_key() == chart)
                .map(|draw| draw.event)
        });
        let watch_drawings = self.watch.chart_drawings().filter(move |draw| {
            Some(draw.event) == watch_event && draw.snapshot.chart_key() == chart
        });
        let watch_refs = watch_drawings.clone();
        let dialogue_drawings = self.conversation.chart_drawings().filter(move |draw| {
            draw.snapshot.chart_key() == chart
                && (explicit.is_none()
                    || !watch_refs
                        .clone()
                        .any(|watch| watch.snapshot.drawing_ref == draw.snapshot.drawing_ref))
        });
        let watch_drawings = watch_drawings.filter(move |draw| {
            explicit.is_some()
                || !self.conversation.chart_drawings().any(|dialogue| {
                    dialogue.snapshot.chart_key() == chart
                        && dialogue.snapshot.drawing_ref == draw.snapshot.drawing_ref
                })
        });
        watch_drawings
            .map(|draw| (draw.key(DrawingSource::Watch), draw))
            .chain(dialogue_drawings.map(|draw| (draw.key(DrawingSource::Dialogue), draw)))
    }
}

impl Desktop {
    pub(super) fn refresh_agent_layer(&mut self, cx: &mut Context<Self>) {
        self.check_watch_candles_access(cx);
        self.sessions[self.current].prune_history();
        let s = &mut self.sessions[self.current];
        if s.agent_layer
            .selected
            .is_some_and(|key| s.get_agent_drawing(key).is_none())
        {
            s.agent_layer.selected = None;
            s.agent_layer.cancel_reveal();
        }
        if let Some(snapshot) = &s.history_chart
            && let Some(key) = snapshot.watch_source
            && s.get_agent_drawing(key).is_none_or(|draw| {
                draw.snapshot.as_of_ms != snapshot.as_of_ms
                    || Some(draw.snapshot.annotation) != snapshot.mark
            })
        {
            s.history_chart = None;
        }
        if let Some(snapshot) = &s.history_chart
            && let Some(key) = snapshot.source_chart
            && let Some((id, revision)) = snapshot.source
            && (!s.ready || s.conversation.drawing_revision(key, id, revision).is_none())
        {
            s.history_chart = None;
        }
        if s.history_chart.is_none()
            && let Some(companion) = s.companion_chart(cx).cloned()
            && let Some(key) = companion.read(cx).market_key()
        {
            let mut marks = Vec::new();
            if s.agent_chart().is_some() && !s.agent_layer.hidden.contains(&key) {
                for (key, drawing) in s.layer_drawings(key) {
                    marks.push(AgentMark {
                        dialogue: key.source == DrawingSource::Dialogue,
                        can_adjust: s.agent_layer.can_adopt_dialogue_drawing(key),
                        drawing_ref: key.id,
                        revision: key.revision,
                        annotation: drawing.snapshot.annotation,
                        selected: false,
                    });
                }
                marks.sort_unstable_by_key(|mark| mark.drawing_ref);
            }
            if companion.read(cx).agent_marks != marks {
                companion.update(cx, |chart, cx| {
                    chart.update_agent_marks(marks);
                    cx.notify();
                });
            }
        }
        let Some(chart) = s.visible_chart().cloned() else {
            return;
        };
        let c = chart.read(cx);
        let Some(chart_key) = c.market_key() else {
            return;
        };
        if let Some((id, revision)) = s.history_chart.as_ref().and_then(|h| h.source) {
            let original = s
                .conversation
                .drawing_revision(chart_key, id, revision)
                .map(|(_, draw)| draw.annotation)
                .filter(|mark| Some(*mark) != c.history);
            if c.history_original != original {
                chart.update(cx, |c, cx| {
                    c.history_original = original;
                    c.hide_adjusted = false;
                    c.hide_original = false;
                    if let Some(mark) = c.history {
                        c.reveal_annotation(mark);
                    }
                    cx.notify();
                });
            }
            return;
        }
        let active = s.agent_chart().is_some();
        let pending_reveal = s
            .agent_layer
            .reveal
            .filter(|(key, _)| active && !s.market_loading && key.chart == chart_key);
        let visible = active && !s.agent_layer.hidden.contains(&chart_key);
        let mut marks = Vec::new();
        let mut reveal = None;
        if visible {
            for (key, drawing) in s.layer_drawings(chart_key) {
                if pending_reveal.is_some_and(|(pending, _)| pending == key) {
                    reveal = Some(drawing.snapshot.annotation);
                }
                marks.push(AgentMark {
                    dialogue: key.source == DrawingSource::Dialogue,
                    can_adjust: s.agent_layer.can_adopt_dialogue_drawing(key),
                    drawing_ref: key.id,
                    revision: key.revision,
                    annotation: drawing.snapshot.annotation,
                    selected: s.agent_layer.selected == Some(key),
                });
            }
            marks.sort_unstable_by_key(|mark| mark.drawing_ref);
        }
        if reveal.is_some() || !s.market_loading {
            s.agent_layer.cancel_reveal();
        }
        if marks != c.agent_marks || reveal.is_some() {
            chart.update(cx, |c, cx| {
                let selection = |marks: &[AgentMark]| {
                    marks.iter().find(|mark| mark.selected).map(|mark| {
                        (
                            mark.dialogue,
                            mark.drawing_ref,
                            mark.revision,
                            mark.annotation,
                        )
                    })
                };
                let selected = selection(&marks);
                if selected.is_some() && (reveal.is_some() || selected != selection(&c.agent_marks))
                {
                    c.drawings.selected = None;
                    c.cancel();
                }
                c.update_agent_marks(marks);
                if let Some(mark) = reveal {
                    c.reveal_annotation(mark);
                }
                cx.notify();
            });
        }
        if let Some(mark) = reveal {
            self.locate_chart_pair_if_present(mark.start_ms(), cx);
        }
    }

    pub(super) fn select_agent_mark(
        &mut self,
        chart: &Entity<Chart>,
        id: Uuid,
        revision: u64,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.sessions[self.current];
        if s.agent_chart() != Some(chart) {
            return;
        }
        let Some(chart_key) = chart.read(cx).market_key() else {
            return;
        };
        if s.agent_layer.hidden.contains(&chart_key) {
            return;
        }
        let clicked = s
            .layer_drawings(chart_key)
            .find_map(|(key, _)| (key.id == id && key.revision == revision).then_some(key));
        if let Some(key) = clicked {
            s.agent_layer.selected = (s.agent_layer.selected != clicked).then_some(key);
            cx.notify();
        }
    }

    fn reveal_agent_drawing(
        &mut self,
        index: usize,
        key: DrawingKey,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index || self.sessions[index].get_agent_drawing(key).is_none() {
            return;
        }
        if !self.switch_market_chart(key.chart, cx) {
            return;
        }
        let session = &mut self.sessions[index];
        if key.source == DrawingSource::Watch {
            session.watch.open = false;
        }
        let layer = &mut session.agent_layer;
        layer.selected = Some(key);
        layer.reveal = Some((key, window.viewport_size().width));
        self.open_agent_reveal_if_ready(cx);
        cx.notify();
    }

    pub(super) fn open_agent_reveal_if_ready(&mut self, cx: &mut Context<Self>) {
        let index = self.current;
        let s = &mut self.sessions[index];
        let Some((key, width)) = s.agent_layer.reveal else {
            return;
        };
        if s.market_loading
            || s.get_agent_drawing(key).is_none()
            || s.agent_chart()
                .and_then(|chart| chart.read(cx).market_key())
                != Some(key.chart)
        {
            return;
        }
        s.dock.tab = super::dock::Tab::Chart;
        self.workspace.show_history(width);
        if s.agent_layer.hidden.remove(&key.chart) {
            self.sync_draft(index, cx);
        }
    }

    fn reveal_agent_source(
        &mut self,
        index: usize,
        key: DrawingKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let Some(s) = self.sessions.get(index) else {
            return;
        };
        if key.source == DrawingSource::Watch {
            if s.get_chart_drawing(key, cx).is_some() {
                if self.workspace.is_chart_focused() {
                    self.restore_layout(window, cx);
                }
                self.open_watch_reply(index, key.event, cx);
            }
            return;
        }
        let Some(row) = s
            .get_chart_drawing(key, cx)
            .and_then(|draw| s.conversation.source_row(draw))
        else {
            return;
        };
        self.reveal_drawing_message(index, row, window, cx);
    }

    fn reveal_drawing_message(
        &mut self,
        index: usize,
        row: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.workspace.return_to_chat(window.viewport_size().width);
        let scroll = &self.sessions[index].conversation.scroll;
        scroll.set_follow_mode(FollowMode::Normal);
        scroll.scroll_to(ListOffset {
            item_ix: row,
            offset_in_item: px(0.),
        });
        window.focus(&self.focus, cx);
        self.invalidate_timeline(index, cx);
        cx.notify();
    }

    fn adopt_agent_drawing(
        &mut self,
        index: usize,
        adoption: DrawingAdoption,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let s = &self.sessions[index];
        let key = adoption.key;
        if s.agent_layer.selected != Some(key) || s.get_drawing_adoption(key) != adoption {
            return;
        }
        let Some(draw) = s.get_chart_drawing(key, cx) else {
            return;
        };
        let mark = draw.snapshot.annotation;
        let source = key.get_agent_source(mark);
        let Some(chart) = s.get_chart_for_drawing_adoption(key, source, cx) else {
            return;
        };
        chart.clone().update(cx, |c, cx| {
            if let Some(source) = source {
                c.adopt_agent_drawing(source);
            } else {
                c.reveal_annotation(mark);
                c.drawings.add(mark);
            }
            cx.notify();
        });
        self.sessions[index].agent_layer.selected = None;
        self.sync_draft(index, cx);
        cx.notify();
    }

    pub(super) fn chart_drawing_links(
        &self,
        index: usize,
        event: Uuid,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> impl Iterator<Item = Stateful<Div>> {
        Self::drawing_links(
            index,
            event,
            DrawingSource::Dialogue,
            self.sessions[index].conversation.chart_drawings(),
            desktop,
            p,
        )
    }

    pub(super) fn watch_drawing_links(
        &self,
        index: usize,
        message: Uuid,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> impl Iterator<Item = Stateful<Div>> {
        Self::drawing_links(
            index,
            message,
            DrawingSource::Watch,
            self.sessions[index].watch.chart_drawings(),
            desktop,
            p,
        )
    }

    fn drawing_links<'a>(
        index: usize,
        event: Uuid,
        source: DrawingSource,
        drawings: impl Iterator<Item = &'a SourcedDrawing>,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> impl Iterator<Item = Stateful<Div>> {
        let mut drawings: Vec<_> = drawings.filter(|draw| draw.event == event).collect();
        drawings
            .sort_unstable_by_key(|draw| (draw.snapshot.chart_key(), draw.snapshot.drawing_ref));
        drawings.into_iter().map(move |draw| {
            let desktop = desktop.clone();
            let key = draw.key(source);
            let market = format!(
                "{} {}",
                key.chart.instrument.label(),
                key.chart.interval.label()
            );
            let label = drawing_link_text(&draw.snapshot.label, &market).to_owned();
            let id = match source {
                DrawingSource::Dialogue => format!(
                    "agent-locate-{}-{}-{}",
                    key.chart.instrument.label(),
                    key.chart.interval.label(),
                    key.id,
                ),
                DrawingSource::Watch => format!(
                    "watch-locate-{}-{}-{}-{}",
                    key.event,
                    key.chart.instrument.label(),
                    key.chart.interval.label(),
                    key.id,
                ),
            };
            button(p, id, false)
                .w_full()
                .min_w_0()
                .h(px(30.))
                .justify_start()
                .text_color(rgb(p.accent))
                .desktop_tip(Tooltip::text("在图表中定位并查看完整理由"))
                .child(
                    div()
                        .flex_shrink_0()
                        .whitespace_nowrap()
                        .child(format!("{} · {market}", source.label())),
                )
                .child(div().min_w_0().flex_1().truncate().child(label))
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(move |_, window, cx| {
                    desktop.update(cx, |app, cx| {
                        app.reveal_agent_drawing(index, key, window, cx)
                    });
                })
        })
    }

    pub(super) fn drawing_versions(&self, cx: &Context<Self>) -> Option<Div> {
        let p = Palette::get(cx);
        let index = self.current;
        let session = &self.sessions[index];
        let entity = session.visible_chart()?;
        let chart = entity.read(cx);
        let key = chart.market_key()?;
        let history = session.history_chart.is_some();
        let source = if let Some(snapshot) = &session.history_chart {
            snapshot.source
        } else {
            chart
                .drawings
                .selected
                .and_then(|i| chart.drawings.agent_source(i))
                .map(|s| (s.drawing_ref, s.revision))
        };
        let has_versions = if history {
            chart.history_original.is_some()
        } else {
            (0..chart.drawings.marks.len()).any(|i| chart.drawings.agent_source(i).is_some())
        };
        if !has_versions && source.is_none() {
            return None;
        }
        let mut bar = row()
            .flex_shrink_0()
            .min_w_0()
            .justify_end()
            .flex_wrap()
            .when(history, |bar| {
                bar.border_t_1()
                    .border_color(rgb(p.border))
                    .bg(rgb(p.chart.background))
            })
            .when(!history, |bar| {
                // Adding an adjustment must not rescale the live plot beneath a drag.
                bar.absolute()
                    .right(px(6.))
                    .bottom(px(32.))
                    .max_w_full()
                    .occlude()
                    .rounded(px(8.))
                    .bg(rgb(p.surface))
            })
            .p(px(4.))
            .gap(px(4.));
        // Hiding the selected live copy removes its source actions. Keep the
        // visibility toggle at the trailing edge so it stays under the pointer.
        let mut live_toggle = None;
        if has_versions {
            for (id, label, original, shown) in [
                ("version-agent", "Agent 原版", true, !chart.hide_original),
                ("version-mine", "我的版本", false, !chart.hide_adjusted),
            ] {
                if original && !history {
                    continue;
                }
                let target = entity.clone();
                let visibility = format!("{}{label}", if shown { "隐藏" } else { "显示" });
                let toggle = button(p, id, shown)
                    .h(px(24.))
                    .aria_label(visibility.clone())
                    .desktop_tip(Tooltip::text(visibility))
                    .child(label)
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if app.current != index
                            || app.sessions[index].visible_chart() != Some(&target)
                        {
                            return;
                        }
                        target.update(cx, |c, cx| {
                            c.cancel();
                            if original {
                                c.hide_original = shown;
                            } else {
                                c.hide_adjusted = shown;
                                c.clear_hidden_selection();
                            }
                            cx.notify();
                        });
                        cx.notify();
                    }));
                if history {
                    bar = bar.child(toggle);
                } else {
                    live_toggle = Some(toggle);
                }
            }
        }
        if let Some((id, revision)) = source {
            if session
                .conversation
                .drawing_revision(key, id, revision)
                .is_none()
            {
                return Some(
                    bar.child(format!("Agent v{revision} 原版暂不可用"))
                        .children(live_toggle),
                );
            }
            for (name, label, open_chart) in [
                ("version-chart", format!("回原图 · v{revision}"), true),
                ("version-message", "原消息".to_owned(), false),
            ] {
                if open_chart
                    && session
                        .history_chart
                        .as_ref()
                        .is_some_and(|h| h.source_chart.is_some())
                {
                    bar = bar.child(format!("Agent 原图 · v{revision}"));
                    continue;
                }
                let target = entity.clone();
                bar = bar.child(
                    button(p, name, false)
                        .h(px(24.))
                        .aria_label(label.clone())
                        .child(label)
                        .on_click(cx.listener(move |app, _, window, cx| {
                            if app.current != index
                                || app.sessions[index].visible_chart() != Some(&target)
                            {
                                return;
                            }
                            let Some((row, snapshot)) = app.sessions[index]
                                .conversation
                                .drawing_revision(key, id, revision)
                            else {
                                return;
                            };
                            if open_chart {
                                let original = Discussion::new(
                                    key,
                                    snapshot.as_of_ms,
                                    vec![snapshot.annotation],
                                );
                                app.open_sourced_snapshot(
                                    index,
                                    SnapshotOrigin::Agent(row),
                                    original,
                                    0,
                                    window,
                                    cx,
                                );
                                if let Some(snapshot) = &mut app.sessions[index].history_chart {
                                    snapshot.source = Some((id, revision));
                                    snapshot.source_chart = Some(key);
                                }
                            } else {
                                app.reveal_drawing_message(index, row, window, cx);
                            }
                        })),
                );
            }
        }
        Some(bar.children(live_toggle))
    }

    pub(super) fn agent_layer_panel(&self, cx: &Context<Self>) -> Option<Div> {
        let p = Palette::get(cx);
        let index = self.current;
        let s = &self.sessions[index];
        let chart = s.agent_chart()?.read(cx);
        let chart_key = chart.market_key()?;
        let (label, count) =
            drawing_layer_summary(s.layer_drawings(chart_key).map(|(key, _)| key.source))?;
        let visible = !s.agent_layer.hidden.contains(&chart_key);
        let action = if visible { "隐藏" } else { "显示" };
        let stale_watch =
            label != DrawingSource::Dialogue.label() && s.watch.chart_drawings_are_stale();
        let toggle_label = if stale_watch {
            format!("{action} {label} 图层 · Watch 为上次同步")
        } else {
            format!("{action} {label} 图层")
        };
        let selected = s
            .agent_layer
            .selected
            .and_then(|key| s.get_chart_drawing(key, cx));
        Some(
            div()
                .absolute()
                .inset_0()
                .child(
                    button(p, "agent-layer-toggle", visible)
                        .absolute()
                        .top(px(44.))
                        .right(px(6.))
                        .h(px(24.))
                        .px(px(8.))
                        .border_1()
                        .border_color(rgb(p.border))
                        .bg(rgb(if visible { p.accent_fill } else { p.surface }))
                        .aria_label(toggle_label.clone())
                        .desktop_tip(Tooltip::text(toggle_label))
                        .child(if visible && stale_watch {
                            format!("{label} · {count} · Watch 待刷新")
                        } else if visible {
                            format!("{label} · {count}")
                        } else {
                            format!("{label} 已隐藏")
                        })
                        .on_click(cx.listener(move |app, _, _, cx| {
                            if app.current != index {
                                return;
                            }
                            let layer = &mut app.sessions[index].agent_layer;
                            if !layer.hidden.remove(&chart_key) {
                                layer.hidden.insert(chart_key);
                                layer.clear_source();
                            }
                            app.sync_draft(index, cx);
                            cx.notify();
                        })),
                )
                .when_some(
                    s.agent_layer.selected.zip(selected),
                    |panel, (key, draw)| {
                        let Some(bounds) = chart.agent_reason_bounds(draw.snapshot.annotation)
                        else {
                            return panel;
                        };
                        let source = key.get_agent_source(draw.snapshot.annotation);
                        let can_adopt = s.get_chart_for_drawing_adoption(key, source, cx).is_some();
                        let adopt_label =
                            match source.and_then(|source| chart.drawings.agent_copy(source)) {
                                Some(i) if chart.drawings.attached.contains(&i) => "选中草稿版本",
                                Some(_) => "采纳原版到草稿",
                                None => "采纳到草稿",
                            };
                        panel.child(
                            anchored().position(bounds.origin).child(
                                div()
                                    .w(bounds.size.width)
                                    .occlude()
                                    .p(px(8.))
                                    .rounded(px(8.))
                                    .border_1()
                                    .border_color(rgb(p.border))
                                    .bg(rgb(p.surface))
                                    .shadow_sm()
                                    .flex()
                                    .flex_col()
                                    .gap(px(4.))
                                    .child(div().text_size(px(14.)).text_color(rgb(p.muted)).child(
                                        format!(
                                            "{} · {} {} · 消息 #{} · v{}",
                                            key.source.label(),
                                            key.chart.instrument.label(),
                                            key.chart.interval.label(),
                                            draw.seq,
                                            key.revision,
                                        ),
                                    ))
                                    .child(
                                        div()
                                            .id("agent-reason")
                                            .w_full()
                                            .min_w_0()
                                            .max_h(
                                                (bounds.size.height - px(75.))
                                                    .max(px(19.))
                                                    .min(px(144.)),
                                            )
                                            .overflow_y_scroll()
                                            .whitespace_normal()
                                            .text_size(px(14.))
                                            .line_height(px(20.))
                                            .child(StyledText::new(draw.snapshot.label.clone())),
                                    )
                                    .child(
                                        row()
                                            .gap(px(4.))
                                            .flex_wrap()
                                            .child(
                                                button(p, "agent-source", false)
                                                    .h(px(26.))
                                                    .aria_label("查看原消息")
                                                    .child("查看原消息")
                                                    .on_click(cx.listener(
                                                        move |app, _, window, cx| {
                                                            app.reveal_agent_source(
                                                                index, key, window, cx,
                                                            );
                                                        },
                                                    )),
                                            )
                                            .when(key.source == DrawingSource::Watch, |r| {
                                                r.child(
                                                    button(p, "watch-trigger-view", false)
                                                        .h(px(26.))
                                                        .child("触发时")
                                                        .desktop_tip(Tooltip::text(
                                                            "只看提醒时已收盘的 K 线",
                                                        ))
                                                        .on_click(cx.listener(
                                                            move |app, _, window, cx| {
                                                                if app.current != index
                                                                    || app.sessions[index]
                                                                        .agent_layer
                                                                        .selected
                                                                        != Some(key)
                                                                {
                                                                    return;
                                                                }
                                                                let Some(draw) = app.sessions
                                                                    [index]
                                                                    .get_chart_drawing(key, cx)
                                                                else {
                                                                    return;
                                                                };
                                                                let snapshot = Discussion::new(
                                                                    key.chart,
                                                                    draw.snapshot.as_of_ms,
                                                                    vec![draw.snapshot.annotation],
                                                                );
                                                                app.open_sourced_snapshot(
                                                                    index,
                                                                    SnapshotOrigin::Watch(key),
                                                                    snapshot,
                                                                    0,
                                                                    window,
                                                                    cx,
                                                                );
                                                            },
                                                        )),
                                                )
                                            })
                                            .when(can_adopt, |r| {
                                                let adoption = s.get_drawing_adoption(key);
                                                // GPUI keeps the press in the element's state across renders.
                                                r.child(
                                                    div().id(adoption.element_id(index)).child(
                                                        button(p, "agent-adopt", true)
                                                            .h(px(26.))
                                                            .aria_label(adopt_label)
                                                            .child(adopt_label)
                                                            .on_click(cx.listener(
                                                                move |app, _, _, cx| {
                                                                    app.adopt_agent_drawing(
                                                                        index, adoption, cx,
                                                                    );
                                                                },
                                                            )),
                                                    ),
                                                )
                                            }),
                                    ),
                            ),
                        )
                    },
                ),
        )
    }
}
