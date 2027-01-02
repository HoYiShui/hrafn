use crate::desktop::tooltip::{Tooltip, TooltipExt};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

use crate::{
    api::{
        today::WatchSample,
        watch::{FollowUp, MarketCheck, MarketSample, Watch, WatchReadError, WatchSnapshot},
    },
    palette::Palette,
};
use gpui::prelude::FluentBuilder;
use gpui::*;
use jiff::Timestamp;
use uuid::Uuid;

use super::{
    Desktop,
    agent_drawings::SourcedDrawing,
    layout::{button, loading_label, row},
};

mod chart_origin;
mod close_charts;
pub(super) use close_charts::CloseView;
mod control;
mod execution;
#[path = "watch_inbox.rs"]
mod inbox;
mod recap;
mod result;
const BELL: &[u8] = include_bytes!("../../assets/watch-bell.svg");

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum RecordId {
    Episode(Uuid),
    Execution(Uuid),
    Reminder(Uuid),
    Watch(Uuid),
}

pub(super) struct WatchPanel {
    pub(super) open: bool,
    read: ReadState,
    last: Option<(Timestamp, WatchSnapshot)>,
    drawings: Vec<SourcedDrawing>,
    drawing_adoption_pending: bool,
    reading: bool,
    generation: u64,
    next_read: Option<Instant>,
    failures: u32,
    scroll: ListState,
    expanded: HashSet<RecordId>,
    today_source: Option<TodaySource>,
    close_read: Option<close_charts::CloseRead>,
    inbox: inbox::Inbox,
    controls: control::Controls,
}

impl WatchPanel {
    pub(super) fn shows_published_reply(&self, id: Uuid, text: &str) -> bool {
        self.open
            && self.last.as_ref().is_some_and(|(_, snapshot)| {
                snapshot.follow_ups.iter().any(|item| {
                    item.message_ref == id && item.is_published_market_reply() && item.text == text
                })
            })
    }
}

struct TodaySource {
    watch_ref: Uuid,
    revision: u64,
    sample: Option<WatchSample>,
}

impl TodaySource {
    fn matches(&self, watch: &Watch) -> bool {
        watch.watch_ref == self.watch_ref && watch.revision == self.revision
    }
}

#[derive(Default)]
enum ReadState {
    #[default]
    Idle,
    Loading,
    Failed(WatchReadError),
}

impl Default for WatchPanel {
    fn default() -> Self {
        Self {
            open: false,
            read: ReadState::Idle,
            last: None,
            drawings: Vec::new(),
            drawing_adoption_pending: false,
            reading: false,
            generation: 0,
            next_read: None,
            failures: 0,
            scroll: ListState::new(0, ListAlignment::Top, px(160.)),
            expanded: HashSet::new(),
            today_source: None,
            close_read: None,
            inbox: Default::default(),
            controls: Default::default(),
        }
    }
}

impl WatchPanel {
    pub(super) fn active_observation_count(&self, event_ref: Uuid, seq: i64) -> usize {
        let (ReadState::Idle, Some((_, snapshot))) = (&self.read, &self.last) else {
            return 0;
        };
        snapshot
            .watches
            .iter()
            .filter(|watch| {
                watch.status == "active"
                    && watch.kind == "observation"
                    && !matches!(watch.stage.as_deref(), Some("paused" | "expired"))
                    && watch
                        .origin
                        .is_some_and(|source| source.event_ref == event_ref && source.seq == seq)
            })
            .count()
    }

    pub(super) fn remove_dialogue_sources(&mut self, removed: &HashSet<Uuid>) {
        // Discard a read started under the previous grant without dropping
        // unrelated Watch records or their last-sync status.
        self.invalidate_read();
        if let Some((_, snapshot)) = &mut self.last {
            for watch in &mut snapshot.watches {
                if watch
                    .origin
                    .is_some_and(|source| removed.contains(&source.event_ref))
                {
                    watch.origin = None;
                    watch.chart_line = None;
                    watch.trend_line = None;
                    watch.trigger_details = None;
                    watch.control = None;
                    self.controls.remove(watch.watch_ref);
                    self.controls.notice = None;
                    self.controls.stale_target = None;
                }
            }
            let mut drawings_changed = false;
            for item in &mut snapshot.follow_ups {
                let count = item.event.sources.len();
                item.event
                    .sources
                    .retain(|source| !removed.contains(&source.event_ref));
                if item.event.sources.len() != count && !item.chart_drawings.is_empty() {
                    item.chart_drawings.clear();
                    drawings_changed = true;
                }
            }
            if drawings_changed {
                self.drawings = build_watch_drawings(snapshot);
            }
            self.scroll.remeasure_items(0..self.scroll.item_count());
        }
    }

    pub(super) fn revoke_access(&mut self) {
        self.generation += 1;
        self.reading = false;
        self.clear_snapshot();
        self.read = ReadState::Failed(WatchReadError::Inaccessible("访问权限已变更".into()));
    }

    fn invalidate_read(&mut self) {
        self.generation += 1;
        self.reading = false;
        self.next_read = None;
    }

    pub(super) fn activate(&mut self) {
        self.invalidate_read();
        self.failures = 0;
        self.read = ReadState::Idle;
    }

    pub(super) fn deactivate(&mut self) {
        self.open = false;
        self.activate();
        self.controls.notice = None;
        self.controls.stale_target = None;
        self.clear_content();
    }

    pub(super) fn chart_drawings(&self) -> impl Iterator<Item = &SourcedDrawing> + Clone {
        self.drawings.iter()
    }

    pub(super) fn chart_drawings_are_stale(&self) -> bool {
        self.failures > 0 && !self.drawings.is_empty()
    }

    pub(super) fn can_adopt_drawings(&self) -> bool {
        !self.drawing_adoption_pending
    }

    fn require_drawing_revalidation(&mut self) {
        self.drawing_adoption_pending = true;
        self.invalidate_read();
    }

    fn clear_snapshot(&mut self) {
        self.inbox.clear_publications();
        self.controls = Default::default();
        self.clear_content();
    }

    fn clear_content(&mut self) {
        self.last = None;
        self.today_source = None;
        self.close_read = None;
        self.drawings.clear();
        self.scroll.reset(0);
        self.expanded.clear();
    }

    fn begin_read(&mut self, now: Instant, manual: bool) -> Option<u64> {
        if self.reading || (!manual && self.next_read.is_some_and(|next| now < next)) {
            return None;
        }
        self.reading = true;
        if manual || self.last.is_none() {
            self.read = ReadState::Loading;
        }
        Some(self.generation)
    }

    fn complete_read(&mut self, generation: u64) -> bool {
        if self.generation != generation {
            return false;
        }
        self.reading = false;
        true
    }

    pub(super) fn read_generation(&self) -> u64 {
        self.generation
    }

    fn has_lost_publication(&self, next: &WatchSnapshot) -> bool {
        let Some((_, previous)) = &self.last else {
            return false;
        };
        let next: HashMap<_, _> = next
            .follow_ups
            .iter()
            .filter(|item| item.is_published_market_reply())
            .map(|item| (item.message_ref, item))
            .collect();
        previous
            .follow_ups
            .iter()
            .filter(|item| item.is_published_market_reply())
            .any(|item| {
                next.get(&item.message_ref).is_none_or(|next| {
                    item.chart_drawings
                        .iter()
                        .filter(|draw| !draw.removed)
                        .any(|draw| !next.chart_drawings.contains(draw))
                })
            })
    }

    fn apply_read(&mut self, result: Result<WatchSnapshot, WatchReadError>, at: Timestamp) -> bool {
        let delay;
        let mut lost_publication = false;
        self.read = match result {
            Ok(snapshot) => {
                lost_publication = self.has_lost_publication(&snapshot);
                let revalidated = std::mem::take(&mut self.drawing_adoption_pending);
                if lost_publication || revalidated {
                    self.invalidate_read();
                }
                self.failures = 0;
                delay = if snapshot.paginated { 30 } else { 8 };
                self.update_snapshot(snapshot, at);
                ReadState::Idle
            }
            Err(error) => {
                if matches!(
                    error,
                    WatchReadError::Inaccessible(_) | WatchReadError::Unavailable(_)
                ) {
                    self.clear_snapshot();
                    delay = 30;
                } else {
                    if let Some((_, snapshot)) = &mut self.last {
                        let episodes = snapshot.episodes.len();
                        if episodes > 0 {
                            let end = self.scroll.item_count();
                            snapshot.episodes.clear();
                            self.scroll.splice(end - episodes..end, 0);
                        }
                        let count = snapshot.execution_notifications.len();
                        if count > 0 {
                            snapshot.execution_notifications.clear();
                            self.scroll.splice(0..count, 0);
                        }
                    }
                    self.failures = (self.failures + 1).min(4);
                    let retry = 3 << (self.failures - 1);
                    delay = if self
                        .last
                        .as_ref()
                        .is_some_and(|(_, snapshot)| snapshot.paginated)
                    {
                        retry.max(15)
                    } else {
                        retry
                    };
                }
                ReadState::Failed(error)
            }
        };
        self.next_read = Some(Instant::now() + Duration::from_secs(delay));
        lost_publication
    }

    window_replay_fixture!(
        inspect,
        pub(super) fn inspect_expanded_watches_for_replay(&self) -> Vec<Uuid> {
            self.expanded
                .iter()
                .filter_map(|id| match id {
                    RecordId::Watch(id) => Some(*id),
                    _ => None,
                })
                .collect()
        }
    );

    pub(super) fn open_workspace_watch(
        &mut self,
        snapshot: WatchSnapshot,
        target: crate::api::workspace_action::WatchTarget,
    ) -> Option<bool> {
        let id = RecordId::Watch(target.watch_ref);
        let item_ix = record_ids(&snapshot).position(|record| record == id)?;
        if !snapshot.watches.iter().any(|watch| {
            watch.watch_ref == target.watch_ref && watch.revision == target.expected_revision
        }) || self.last.as_ref().is_some_and(|(_, last)| {
            last.watches.iter().any(|watch| {
                watch.watch_ref == target.watch_ref && watch.revision > target.expected_revision
            })
        }) {
            return None;
        }
        self.activate();
        self.today_source = None;
        let lost_publication = self.apply_read(Ok(snapshot), Timestamp::now());
        self.expanded.insert(id);
        self.scroll.remeasure_items(item_ix..item_ix + 1);
        self.scroll.scroll_to(ListOffset {
            item_ix,
            offset_in_item: px(0.),
        });
        Some(lost_publication)
    }

    pub(super) fn open_today_source(
        &mut self,
        snapshot: WatchSnapshot,
        watch_ref: Uuid,
        sample: Option<WatchSample>,
    ) -> bool {
        let item_ix = record_ids(&snapshot).position(|id| id == RecordId::Watch(watch_ref));
        self.today_source = snapshot
            .watches
            .iter()
            .find(|watch| watch.watch_ref == watch_ref)
            .map(|watch| TodaySource {
                watch_ref,
                revision: watch.revision,
                sample,
            });
        self.open = true;
        let lost_publication = self.apply_read(Ok(snapshot), Timestamp::now());
        if let Some(item_ix) = item_ix {
            self.scroll.scroll_to(ListOffset {
                item_ix,
                offset_in_item: px(0.),
            });
        }
        lost_publication
    }

    window_replay_fixture!(
        inspect,
        #[cfg(feature = "progress-replay")]
        pub(super) fn replay_today_source(&self) -> Option<serde_json::Value> {
            let source = self.today_source.as_ref()?;
            let snapshot = &self.last.as_ref()?.1;
            let watch = snapshot
                .watches
                .iter()
                .find(|watch| source.matches(watch))?;
            Some(serde_json::json!({
                "watch_ref": watch.watch_ref,
                "revision": watch.revision,
                "sample": source.sample,
                "purpose": watch.purpose,
                "condition": watch.condition,
                "detail": watch.detail,
                "checked_slot_ms": watch.checked_slot_ms,
            }))
        }
    );

    fn update_snapshot(&mut self, snapshot: WatchSnapshot, at: Timestamp) {
        self.today_source = self
            .today_source
            .take()
            .filter(|source| snapshot.watches.iter().any(|watch| source.matches(watch)));
        self.controls.reconcile(&snapshot);
        // A new follow-up can displace the control that was just refused.
        let stale_row = self
            .controls
            .stale_target
            .take()
            .filter(|_| self.open)
            .and_then(|id| record_ids(&snapshot).position(|record| record == RecordId::Watch(id)));
        self.expanded = record_ids(&snapshot)
            .filter(|key| self.expanded.contains(key))
            .collect();
        if let Some((synced_at, last)) = &mut self.last
            && *last == snapshot
        {
            *synced_at = at;
            if let Some(item_ix) = stale_row {
                self.scroll.scroll_to(ListOffset {
                    item_ix,
                    offset_in_item: px(0.),
                });
            }
            return;
        }
        let mut top = self.scroll.logical_scroll_top();
        let anchor = self.last.as_ref().and_then(|(_, last)| {
            let show_new_execution = top.item_ix == 0
                && top.offset_in_item == px(0.)
                && last.execution_notifications.first() != snapshot.execution_notifications.first();
            (!show_new_execution)
                .then(|| record_ids(last).nth(top.item_ix))
                .flatten()
        });
        let count = snapshot.execution_notifications.len()
            + snapshot.follow_ups.len()
            + snapshot.watches.len()
            + snapshot.episodes.len();
        self.scroll.reset(count);
        if let Some(item_ix) = stale_row {
            self.scroll.scroll_to(ListOffset {
                item_ix,
                offset_in_item: px(0.),
            });
        } else if let Some(id) = anchor
            && let Some(row) = record_ids(&snapshot).position(|record| record == id)
        {
            top.item_ix = row;
            self.scroll.scroll_to(top);
        }
        self.inbox.update_publications(&snapshot);
        self.drawings = build_watch_drawings(&snapshot);
        self.last = Some((at, snapshot));
    }

    fn get_market_reply_row(&self, message: Uuid) -> Option<usize> {
        let (_, snapshot) = self.last.as_ref()?;
        snapshot
            .follow_ups
            .iter()
            .position(|reply| reply.message_ref == message && reply.delivery == "sent")
            .map(|row| row + snapshot.execution_notifications.len())
    }

    #[cfg(test)]
    fn latest_market_reply(&self) -> Option<&FollowUp> {
        self.last
            .as_ref()?
            .1
            .follow_ups
            .iter()
            .find(|item| item.is_published_market_reply())
    }

    pub(super) fn control_notice(&self) -> Option<(String, bool)> {
        self.controls.notice.clone()
    }

    fn read_notice(&self, online: bool) -> Option<(String, bool)> {
        if !online {
            return Some(("离线示例".into(), false));
        }
        let last_sync = self
            .last
            .as_ref()
            .map(|(at, _)| format!("上次同步 {}", format_time(*at)));
        match &self.read {
            ReadState::Idle => None,
            ReadState::Loading => Some((
                last_sync.map_or_else(
                    || "正在读取跟进…".into(),
                    |last_sync| format!("正在刷新 · {last_sync}"),
                ),
                false,
            )),
            ReadState::Failed(WatchReadError::Inaccessible(error)) => {
                Some((format!("会话不可访问 · {error}"), true))
            }
            ReadState::Failed(WatchReadError::Unavailable(error)) => {
                Some((format!("跟进暂不可用 · {error}"), true))
            }
            ReadState::Failed(WatchReadError::Failed(error)) => Some((
                last_sync.map_or_else(
                    || format!("读取失败 · {error}"),
                    |last_sync| format!("刷新失败 · {last_sync}\n{error}"),
                ),
                true,
            )),
        }
    }

    fn toggle_record_details(&mut self, id: RecordId, row: usize) {
        if !self.expanded.remove(&id) {
            self.expanded.insert(id);
        }
        self.scroll.remeasure_items(row..row + 1);
    }
}

impl Desktop {
    pub(super) fn close_watch_if_open(&mut self, cx: &mut Context<Self>) -> bool {
        let panel = &mut self.sessions[self.current].watch;
        if !panel.open || self.workspace.is_chart_focused() {
            return false;
        }
        panel.open = false;
        self.take_over_workspace(cx);
        cx.notify();
        true
    }

    pub(super) fn poll_watch(&mut self, cx: &mut Context<Self>) {
        self.read_watch(self.current, false, cx);
        self.poll_background_watch(cx);
    }

    pub(super) fn refresh_watch(&mut self, cx: &mut Context<Self>) {
        self.read_watch(self.current, true, cx);
    }

    pub(super) fn revalidate_watch_sources(&mut self, index: usize, cx: &mut Context<Self>) {
        // A read started before the dialogue update can still carry the old grant.
        self.sessions[index].watch.require_drawing_revalidation();
        if self.current == index {
            self.read_watch(index, false, cx);
        }
    }

    fn read_watch(&mut self, index: usize, manual: bool, cx: &mut Context<Self>) {
        let foreground = index == self.current;
        let session = &mut self.sessions[index];
        if session.is_personal() {
            return;
        }
        if session.navigation_activity.dialogue_only {
            if manual || session.watch.open {
                session.watch.read = ReadState::Failed(WatchReadError::Unavailable(
                    "此话题当前仅同步对话，尚无交易历史读取权限".into(),
                ));
            }
            return;
        }
        let Some((client, session_ref)) = session.remote.clone() else {
            return;
        };
        let Some(generation) = session.watch.begin_read(Instant::now(), manual) else {
            return;
        };
        let access_generation = session.result_poll.access_generation;
        let open = session.watch.open;
        if manual && foreground {
            self.refresh_follow_up_rows(index, cx);
        }
        if open {
            cx.notify();
        }
        let task =
            cx.background_spawn(async move { client.get_watch_snapshot(session_ref, foreground) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let Some(session) = app.sessions.get_mut(index) else {
                    return;
                };
                if !session.watch.complete_read(generation)
                    || foreground != (app.current == index)
                    || session.result_poll.access_generation != access_generation
                    || !session
                        .remote
                        .as_ref()
                        .is_some_and(|(_, id)| *id == session_ref)
                {
                    return;
                }
                if matches!(result, Err(WatchReadError::Unavailable(_))) {
                    app.reload_history_if_overlapping(index, cx);
                }
                let inaccessible = matches!(result, Err(WatchReadError::Inaccessible(_)));
                if inaccessible {
                    if foreground {
                        app.close_watch_candles(cx);
                    }
                    let session = &mut app.sessions[index];
                    session.revoke_conversation_access();
                    session.history_error = Some("当前无权读取会话".into());
                }
                let session = &mut app.sessions[index];
                let changed = match &result {
                    Ok(next) => {
                        !matches!(session.watch.read, ReadState::Idle)
                            || session.watch.last.as_ref().is_none_or(|(_, prev)| {
                                prev.follow_ups != next.follow_ups || prev.watches != next.watches
                            })
                    }
                    Err(WatchReadError::Failed(_)) => {
                        !matches!(session.watch.read, ReadState::Failed(_))
                    }
                    Err(_) => true,
                };
                let lost_publication = if !foreground && let Ok(snapshot) = result {
                    session.watch.record_background_snapshot(snapshot);
                    false
                } else {
                    session.watch.apply_read(result, Timestamp::now())
                };
                if lost_publication {
                    app.revalidate_dialogue_after_watch_loss(index, cx);
                }
                if foreground && changed {
                    app.refresh_agent_layer(cx);
                }
                if inaccessible || (foreground && changed) {
                    app.refresh_follow_up_rows(index, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn open_watch_reply(&mut self, index: usize, message: Uuid, cx: &mut Context<Self>) {
        if self.current != index {
            return;
        }
        let Some(session) = self.sessions.get_mut(index) else {
            return;
        };
        let panel = &mut session.watch;
        if let Some(row) = panel.get_market_reply_row(message) {
            panel.open = true;
            panel.scroll.scroll_to(ListOffset {
                item_ix: row,
                offset_in_item: px(0.),
            });
            self.mark_follow_up_read(index, Some(message), cx);
            cx.notify();
        }
    }

    pub(super) fn watch_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let p = Palette::get(cx);
        let index = self.current;
        let session = &self.sessions[index];
        let panel = &session.watch;
        if !panel.open {
            return None;
        }
        let loading = panel.reading;
        let mut head = row()
            .group("watch-header")
            .flex_shrink_0()
            .px(px(16.))
            .py(px(8.))
            .gap(px(4.))
            .child(
                div()
                    .flex_1()
                    .text_size(px(18.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("跟进"),
            );
        if panel.unread_count() > 0 {
            head = head.child(
                button(p, "read-follow-ups", false)
                    .child("全部已读")
                    .on_click(
                        cx.listener(move |app, _, _, cx| app.mark_follow_up_read(index, None, cx)),
                    ),
            );
        }
        if session.remote.is_some() {
            head = head.child(
                button(p, "refresh-watch", false)
                    .when(!loading && matches!(panel.read, ReadState::Idle), |b| {
                        b.opacity(0.)
                            .group_hover("watch-header", |s| s.opacity(1.))
                            .focus(|s| s.opacity(1.))
                    })
                    .role(Role::Button)
                    .aria_label("刷新跟进")
                    .child(if loading { "刷新中…" } else { "刷新" })
                    .on_click(cx.listener(|app, _, _, cx| app.refresh_watch(cx))),
            );
        }
        head = head.child(
            button(p, "close-watch", false)
                .role(Role::Button)
                .aria_label("关闭跟进")
                .aria_keyshortcuts("Escape")
                .desktop_tip(Tooltip::with_meta("关闭跟进", "Esc"))
                .child("关闭")
                .on_click(cx.listener(|app, _, _, cx| {
                    app.close_watch_if_open(cx);
                })),
        );
        let sections = panel
            .last
            .as_ref()
            .filter(|(_, snapshot)| !snapshot.watches.is_empty() || !snapshot.episodes.is_empty())
            .map(|(_, snapshot)| {
                let jumps = [
                    (
                        "watch-observations",
                        "观察",
                        snapshot
                            .watches
                            .first()
                            .map(|watch| RecordId::Watch(watch.watch_ref)),
                    ),
                    (
                        "watch-episodes",
                        "轮次复盘",
                        snapshot
                            .episodes
                            .first()
                            .map(|episode| RecordId::Episode(episode.episode_ref)),
                    ),
                ];
                row()
                    .px(px(12.))
                    .pt(px(4.))
                    .gap(px(4.))
                    .children(jumps.into_iter().filter_map(|(id, label, key)| {
                        let item_ix = record_ids(snapshot).position(|entry| Some(entry) == key)?;
                        let scroll = panel.scroll.clone();
                        Some(
                            button(p, id, false)
                                .text_color(rgb(p.accent))
                                .child(label)
                                .on_click(cx.listener(move |_, _, _, cx| {
                                    scroll.scroll_to(ListOffset {
                                        item_ix,
                                        offset_in_item: px(0.),
                                    });
                                    cx.notify();
                                })),
                        )
                    }))
            });
        let mut body = div()
            .id("watch-panel")
            .size_full()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(rgb(p.background))
            .text_color(rgb(p.text))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|app, _, window, cx| {
                    app.take_over_workspace(cx);
                    window.prevent_default();
                }),
            )
            .child(head)
            .children(sections)
            .when_some(
                panel.read_notice(session.remote.is_some()),
                |panel, (text, warning)| {
                    panel.child(
                        div()
                            .id("watch-notice")
                            .role(if warning { Role::Alert } else { Role::Status })
                            .text_size(px(14.))
                            .when(loading && !warning, |notice| {
                                notice.child(loading_label("watch-loading", text.clone(), p))
                            })
                            .when(!loading || warning, |notice| notice.child(text))
                            .flex_shrink_0()
                            .mx(px(16.))
                            .mt(px(12.))
                            .mb(px(8.))
                            .px(px(12.))
                            .py(px(8.))
                            .rounded(px(8.))
                            .bg(rgb(if warning { p.warning_fill } else { p.subtle }))
                            .when(warning, |notice| notice.text_color(rgb(p.warning))),
                    )
                },
            )
            .when_some(panel.control_notice(), |panel, (text, warning)| {
                panel.child(
                    div()
                        .id("watch-control-notice")
                        .role(if warning { Role::Alert } else { Role::Status })
                        .mx(px(16.))
                        .mt(px(8.))
                        .px(px(8.))
                        .py(px(8.))
                        .rounded(px(8.))
                        .flex_shrink_0()
                        .text_size(px(14.))
                        .text_color(rgb(if warning { p.warning } else { p.accent }))
                        .bg(rgb(if warning {
                            p.warning_fill
                        } else {
                            p.accent_fill
                        }))
                        .child(text),
                )
            });
        if panel.last.is_some() {
            if panel.scroll.item_count() == 0 {
                body = body.child(
                    div()
                        .px(px(16.))
                        .py(px(24.))
                        .text_size(px(14.))
                        .text_color(rgb(p.muted))
                        .child("暂无跟进记录"),
                );
            } else {
                let desktop = cx.entity();
                body = body.child(
                    list(panel.scroll.clone(), move |row, _, cx| {
                        let panel = &desktop.read(cx).sessions[index].watch;
                        render_record(panel, row, index, &desktop, cx).into_any_element()
                    })
                    .flex_1()
                    .min_h_0()
                    .min_w_0(),
                );
            }
        }
        Some(body.into_any_element())
    }
}

fn market_reply_title(text: &str, summary: &str) -> String {
    let title = "Watch 行情跟进";
    let last = text.trim_end().lines().next_back().unwrap_or_default();
    let (line, _) = super::strong_text::format_strong_text(last.to_owned().into());
    let question = line.rsplit(['。', '！', '!']).next().unwrap_or_default();
    let question = question.rsplit(". ").next().unwrap_or_default().trim();
    if question.ends_with(['？', '?']) && question != summary {
        format!("{title} · {question}")
    } else {
        title.to_owned()
    }
}

// Existing receipts retain the original units in the full text. Shorten only the
// generated summary line, without rewriting user text or the analysis below it.
fn reclaim_summary(text: &str) -> Option<String> {
    let line = text
        .lines()
        .next()?
        .strip_prefix("Core 已验收盘扫回（UTC）")?;
    let (time, rule) = line.split_once(" · Hyperliquid 主网永续 ")?;
    let (condition, values) = rule.split_once(" · 开 ")?;
    let (market, criteria) = condition.split_once(" · 开盘 ")?;
    let (_, price) = criteria.split_once(' ')?;
    let (price, _) = price.split_once('，')?;
    let (_, close) = values.split_once("、收 ")?;
    if [price, close]
        .iter()
        .any(|v| v.is_empty() || !v.bytes().all(|c| c == b'.' || c.is_ascii_digit()))
    {
        return None;
    }
    Some(format!("{market} {price} · 收盘 {close} · {time}"))
}

fn market_reply_summary(text: &str) -> String {
    if let Some(summary) = reclaim_summary(text) {
        return summary;
    }
    let analysis = text
        .lines()
        .find(|line| {
            let plain = line.trim().trim_start_matches(['#', '*', '-', ' ']);
            !plain.is_empty()
                && !plain.starts_with("Core 已验收盘（UTC）")
                && plain.trim_end_matches('*').trim_end() != "模型分析"
        })
        .unwrap_or(text);
    let (plain, _) = super::strong_text::format_strong_text(analysis.to_owned().into());
    let plain = plain.trim().trim_start_matches(['#', '-', ' ']);
    let end = plain
        .char_indices()
        .find_map(|(offset, ch)| {
            (matches!(ch, '。' | '！' | '？')
                || (matches!(ch, '.' | '!' | '?')
                    && plain[offset + ch.len_utf8()..].starts_with(char::is_whitespace)))
            .then_some(offset + ch.len_utf8())
        })
        .unwrap_or(plain.len());
    plain[..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn record_ids(snapshot: &WatchSnapshot) -> impl Iterator<Item = RecordId> {
    snapshot
        .execution_notifications
        .iter()
        .map(|notice| RecordId::Execution(notice.message_ref))
        .chain(
            snapshot
                .follow_ups
                .iter()
                .map(|reply| RecordId::Reminder(reply.message_ref)),
        )
        .chain(
            snapshot
                .watches
                .iter()
                .map(|watch| RecordId::Watch(watch.watch_ref)),
        )
        .chain(
            snapshot
                .episodes
                .iter()
                .map(|episode| RecordId::Episode(episode.episode_ref)),
        )
}

fn build_watch_drawings(snapshot: &WatchSnapshot) -> Vec<SourcedDrawing> {
    let mut latest = HashMap::new();
    // Newest published source wins when the same revision appears twice.
    for reply in snapshot
        .follow_ups
        .iter()
        .filter(|reply| reply.is_published_market_reply())
    {
        for drawing in &reply.chart_drawings {
            let entry = latest
                .entry((drawing.chart_key(), drawing.drawing_ref))
                .or_insert((reply, drawing));
            if drawing.revision > entry.1.revision {
                *entry = (reply, drawing);
            }
        }
    }
    let mut drawings: Vec<_> = latest
        .into_values()
        .filter_map(|(reply, drawing)| {
            (!drawing.removed).then_some((
                reply,
                SourcedDrawing {
                    snapshot: drawing.clone(),
                    seq: i64::try_from(reply.seq).ok()?,
                    event: reply.message_ref,
                },
            ))
        })
        .collect();
    drawings.sort_unstable_by_key(|(reply, _)| {
        std::cmp::Reverse((reply.queued_at_ms, reply.seq, reply.message_ref))
    });
    drawings.into_iter().map(|(_, drawing)| drawing).collect()
}

fn bell(color: u32) -> Svg {
    svg().data(BELL).size(px(18.)).text_color(rgb(color))
}

fn metadata(p: &'static Palette, text: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(14.))
        .line_height(px(20.))
        .text_color(rgb(p.muted))
        .child(text.into())
}

fn record_text(text: String) -> Div {
    div().text_size(px(14.)).line_height(px(20.)).child(text)
}

fn render_record(
    panel: &WatchPanel,
    row_index: usize,
    session: usize,
    desktop: &Entity<Desktop>,
    cx: &App,
) -> Div {
    let p = Palette::get(cx);
    let Some((_, snapshot)) = &panel.last else {
        return div();
    };
    if let Some(notice) = snapshot.execution_notifications.get(row_index) {
        return execution::render_notification(p, notice, row_index == 0);
    }
    let watch_row = row_index - snapshot.execution_notifications.len();
    let follow_ups = snapshot.follow_ups.len();
    if let Some(episode_row) = watch_row.checked_sub(follow_ups + snapshot.watches.len()) {
        return snapshot
            .episodes
            .get(episode_row)
            .map_or_else(div, |episode| {
                recap::render_episode(panel, episode, row_index, session, desktop, p, cx)
            });
    }
    let unread = snapshot
        .follow_ups
        .get(watch_row)
        .map(|item| item.message_ref)
        .filter(|id| panel.inbox.is_unread(*id));
    let read_target = desktop.clone();
    let (id, content, details) = if let Some(item) = snapshot.follow_ups.get(watch_row) {
        let id = RecordId::Reminder(item.message_ref);
        let mut seen = HashSet::new();
        let actions = row()
            .flex_wrap()
            .gap(px(4.))
            .children(panel.close_chart_button(item, session, desktop, p))
            .children(
                item.event
                    .checks
                    .iter()
                    .filter(|check| {
                        check.disposition.as_deref() == Some("triggered")
                            && check.sample.status == "current"
                    })
                    .filter_map(|check| {
                        snapshot
                            .watches
                            .iter()
                            .find(|w| w.watch_ref == check.watch_ref)
                    })
                    .filter_map(|watch| {
                        chart_origin::line_button(
                            p,
                            watch,
                            session,
                            desktop,
                            Some(item.message_ref),
                        )
                    }),
            )
            .children(
                desktop
                    .read(cx)
                    .watch_drawing_links(session, item.message_ref, desktop, p),
            )
            .children(
                item.event
                    .sources
                    .iter()
                    .enumerate()
                    .filter(|(_, source)| seen.insert((source.event_ref, source.seq)))
                    .map(|(n, source)| {
                        super::evidence::source_button(
                            p,
                            format!("reminder-source-{}-{n}", item.message_ref),
                            "查看观察原话",
                            *source,
                            session,
                            desktop,
                        )
                    }),
            )
            .children(unread.map(|id| {
                button(p, format!("watch-read-{id}"), false)
                    .text_color(rgb(p.accent))
                    .child("标为已读")
                    .on_click(move |_, _, cx| {
                        read_target
                            .update(cx, |app, cx| app.mark_follow_up_read(session, Some(id), cx))
                    })
            }));
        (
            id,
            render_follow_up(p, item, snapshot, &panel.scroll, actions, desktop),
            panel
                .expanded
                .contains(&id)
                .then(|| follow_up_details(item)),
        )
    } else {
        let Some(watch) = snapshot.watches.get(watch_row - follow_ups) else {
            return div();
        };
        let id = RecordId::Watch(watch.watch_ref);
        let owner = &desktop.read(cx).sessions[session];
        let can_control = owner.ready
            && owner.remote.is_some()
            && !owner.is_personal()
            && !owner.navigation_activity.dialogue_only;
        (
            id,
            render_watch(
                p,
                watch,
                panel
                    .today_source
                    .as_ref()
                    .filter(|source| source.matches(watch)),
            )
            .child(
                row()
                    .flex_wrap()
                    .gap(px(4.))
                    .children(chart_origin::line_button(p, watch, session, desktop, None))
                    .when(can_control, |row| {
                        row.children(control::watch_control_button(
                            panel, p, watch, session, desktop,
                        ))
                    })
                    .children(watch.origin.map(|source| {
                        super::evidence::source_button(
                            p,
                            format!("watch-source-{}", watch.watch_ref),
                            if watch.trigger.as_deref() == Some("channel_close") {
                                "查看通道原图"
                            } else {
                                "查看观察原话"
                            },
                            source,
                            session,
                            desktop,
                        )
                    }))
                    .children(
                        watch
                            .episode_ref
                            .filter(|reference| {
                                snapshot
                                    .episodes
                                    .iter()
                                    .any(|episode| episode.episode_ref == *reference)
                            })
                            .map(|reference| {
                                recap::episode_link(p, watch.watch_ref, reference, session, desktop)
                            }),
                    ),
            ),
            panel.expanded.contains(&id).then(|| {
                let mut ids = vec![format!(
                    "Watch {} · 修订 {}",
                    watch.watch_ref, watch.revision
                )];
                for (label, id) in [
                    ("触碰", watch.touch_ref),
                    ("收盘", watch.close_ref),
                    ("检查", watch.record_ref),
                ] {
                    if let Some(id) = id {
                        ids.push(format!("{label} {id}"));
                    }
                }
                ids
            }),
        )
    };
    let expanded = details.is_some();
    let desktop = desktop.clone();
    let group = SharedString::from(format!("watch-record-{row_index}"));
    let toggle = button(p, ("watch-details", row_index), false)
        .when(!expanded, |b| {
            b.opacity(0.)
                .group_hover(group.clone(), |s| s.opacity(1.))
                .focus(|s| s.opacity(1.))
        })
        .role(Role::Button)
        .aria_expanded(expanded)
        .pl(px(0.))
        .child(if expanded { "▾" } else { "▸" })
        .child("技术标识")
        .on_click(move |_, _, cx| {
            desktop.update(cx, |app, cx| {
                app.sessions[session]
                    .watch
                    .toggle_record_details(id, row_index);
                cx.notify();
            });
        });
    let rail = || div().absolute().left(px(20.)).w(px(1.)).bg(rgb(p.border));
    let first = watch_row == 0 || watch_row == follow_ups;
    let last = watch_row + 1 == follow_ups || watch_row + 1 == follow_ups + snapshot.watches.len();
    let entry = div()
        .group(group)
        .relative()
        .w_full()
        .pl(px(36.))
        .pr(px(16.))
        .py(px(12.))
        .when(!first, |entry| entry.child(rail().top(px(0.)).h(px(20.))))
        .when(!last, |entry| {
            entry.child(rail().top(px(20.)).bottom(px(0.)))
        })
        .child(
            div()
                .absolute()
                .left(px(16.))
                .top(px(16.))
                .size(px(8.))
                .rounded_full()
                .bg(rgb(if unread.is_some() { p.accent } else { p.muted })),
        )
        .child(content)
        .child(row().mt(px(4.)).child(toggle))
        .when_some(details, |entry, ids| {
            entry.child(
                div()
                    .mt(px(4.))
                    .children(ids.into_iter().map(|text| metadata(p, text))),
            )
        });
    div()
        .w_full()
        .when(watch_row == follow_ups, |record| {
            record.child(
                metadata(p, "观察与复议")
                    .px(px(16.))
                    .pt(px(16.))
                    .text_size(px(16.))
                    .text_color(rgb(p.text))
                    .font_weight(FontWeight::SEMIBOLD),
            )
        })
        .child(entry)
}

fn record_heading(p: &'static Palette, source: String, status: &str, warning: bool) -> Div {
    row()
        .justify_between()
        .flex_wrap()
        .gap_x(px(8.))
        .child(
            div()
                .min_w_0()
                .text_size(px(16.))
                .line_height(px(20.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(source),
        )
        .child(
            metadata(p, status.to_owned())
                .when(warning, |s| {
                    s.px(px(8.)).rounded(px(8.)).bg(rgb(p.warning_fill))
                })
                .text_color(rgb(if warning { p.warning } else { p.muted })),
        )
}

fn watch_source(watch: &Watch) -> String {
    if let Some(exchange) = &watch.exchange {
        return match watch.network.as_deref() {
            Some(network) if !network.is_empty() => format!("{exchange} {network}"),
            _ => exchange.clone(),
        };
    }
    match (watch.kind.as_str(), watch.trigger.as_deref()) {
        ("discussion_timer", _) => "定时复议",
        (_, Some("review")) => "计划复查",
        (_, Some("mark_replay")) => "Backpack 合成回放",
        (
            _,
            Some(
                "candle_close"
                | "candle_close_all"
                | "cross_interval_close"
                | "candle_reclaim"
                | "price_cross"
                | "chart_retest"
                | "channel_close"
                | "candle_close_streak",
            ),
        ) => "Hyperliquid MAINNET",
        _ => "Watch",
    }
    .into()
}

struct Reading<'a> {
    sample: &'a MarketSample,
    outcomes: Vec<(&'a str, usize)>,
}

// Group only identical, timestamped observations within this reminder.
// The original checks remain available for navigation and technical details.
fn group_market_checks(checks: &[MarketCheck]) -> Vec<Reading<'_>> {
    let mut rows: Vec<Reading<'_>> = Vec::new();
    for check in checks {
        let Some(outcome) = check.stage.as_deref().or(check.disposition.as_deref()) else {
            continue;
        };
        let sample = &check.sample;
        if sample.source_time_ms.is_some()
            && sample.status == "current"
            && let Some(row) = rows.iter_mut().find(|row| row.sample == sample)
        {
            if let Some((_, count)) = row.outcomes.iter_mut().find(|(key, _)| *key == outcome) {
                *count += 1;
            } else {
                row.outcomes.push((outcome, 1));
            }
        } else {
            rows.push(Reading {
                sample,
                outcomes: vec![(outcome, 1)],
            });
        }
    }
    rows
}

fn outcome_label(outcome: &str, count: usize) -> String {
    let label = match outcome {
        "waiting" => "等待触碰",
        "touched" => "已触碰，待收盘",
        "confirmed" => "收盘确认，待回踩",
        "interrupted" => "采样中断，条件未知",
        "invalidated" => "已失效",
        "retested" => "回踩触发",
        "triggered" => "触发",
        "baseline" => "建立基线",
        "no_crossing" => "未穿越",
        "cooldown" => "冷却中",
        _ => "结果未知",
    };
    if count > 1 {
        format!("{count} 条{label}")
    } else {
        label.to_owned()
    }
}

fn sample_label(sample: &MarketSample, slot_ms: Option<i64>) -> String {
    if sample.kind.as_deref() == Some("cross_interval_close") {
        let Some((a, b)) = sample.cross_interval_closes(slot_ms) else {
            return "跨周期 · 缺少同一时点的收盘数据".into();
        };
        return format!(
            "{} 同一收盘 · {} {}、{} {}",
            a.instrument,
            a.interval.as_deref().unwrap_or_default(),
            a.close,
            b.interval.as_deref().unwrap_or_default(),
            b.close
        );
    }
    if sample.kind.as_deref() == Some("candle_close_all") {
        let leg = |symbol: &str| sample.legs.iter().find(|v| v.instrument == symbol);
        if sample.status == "current"
            && sample.legs.len() == 2
            && let (Some(interval), Some(end), Some(btc), Some(eth)) = (
                &sample.interval,
                sample.source_time_ms,
                leg("BTC"),
                leg("ETH"),
            )
            && slot_ms.is_none_or(|slot| slot == end)
            && [btc, eth]
                .iter()
                .all(|v| v.close_time_ms == end && !v.close.is_empty())
        {
            return format!("{interval} 同一收盘 · BTC {}、ETH {}", btc.close, eth.close);
        }
        return "BTC 与 ETH · 缺少同一时点的收盘数据".into();
    }
    let evidence = if let (Some(interval), Some(close)) = (&sample.interval, &sample.close) {
        if sample.kind.as_deref() == Some("candle_close_streak")
            && let Some(count) = sample.count
        {
            format!("{interval} 连续 {count} 根 · 最后一根收盘 {close}")
        } else if sample.kind.as_deref() == Some("candle_reclaim") {
            format!("{interval} 收盘扫回 · 收盘 {close}")
        } else {
            format!("{interval} 收盘 {close}")
        }
    } else if let Some(price) = &sample.price {
        format!("买一价 {price}")
    } else {
        match sample.reason.as_deref() {
            Some("missed_slot") => "错过采样".into(),
            Some("source_unavailable" | "request_failed") => "行情来源不可用".into(),
            _ => "未取得可核验样本".into(),
        }
    };
    let name = sample.instrument.as_deref().unwrap_or("行情检查");
    format!("{name} · {evidence}")
}

fn render_follow_up(
    p: &'static Palette,
    item: &FollowUp,
    snapshot: &WatchSnapshot,
    scroll: &ListState,
    actions: Div,
    desktop: &Entity<Desktop>,
) -> Div {
    let event = &item.event;
    let watch = event
        .watch_ref
        .and_then(|id| snapshot.watches.iter().find(|watch| watch.watch_ref == id));
    let source = if let Some(watch) = watch {
        watch_source(watch)
    } else {
        match event.kind.as_str() {
            "market_observation" => "Hyperliquid MAINNET",
            "discussion_timer" => "定时复议",
            "evidence" => "证据跟进",
            _ => "Watch",
        }
        .into()
    };
    let (delivery, warning) = delivery_status(&item.delivery);
    let semantic = match item.semantic_status.as_str() {
        "pending" => "待处理",
        "processed" => "已处理",
        "ignored" => "已忽略",
        raw => raw,
    };
    let (planned, actual) = follow_up_times(item);
    div()
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(record_heading(p, source, delivery, warning))
        .child(actions)
        .child(
            row()
                .justify_between()
                .flex_wrap()
                .gap_x(px(8.))
                .child(metadata(
                    p,
                    planned.as_deref().unwrap_or(&actual).to_owned(),
                ))
                .child(metadata(p, semantic.to_owned())),
        )
        .when(planned.is_some(), |entry| entry.child(metadata(p, actual)))
        .children(group_market_checks(&event.checks).into_iter().map(
            |Reading { sample, outcomes }| {
                let disposition = outcomes
                    .into_iter()
                    .map(|(key, count)| outcome_label(key, count))
                    .collect::<Vec<_>>()
                    .join("、");
                let evidence = sample_label(sample, event.slot_ms);
                let time = sample
                    .source_time_ms
                    .map(|at| {
                        if sample.kind.as_deref() == Some("best_bid") {
                            format!("· 交易所 {}", format_quote_time(at))
                        } else {
                            format_ms(at)
                        }
                    })
                    .unwrap_or_default();
                metadata(
                    p,
                    format!("{evidence} · {disposition} {time}")
                        .trim_end()
                        .to_owned(),
                )
            },
        ))
        .child(
            div()
                .mt(px(4.))
                .text_size(px(14.))
                .line_height(px(20.))
                .min_w_0()
                .child(if item.is_published_market_reply() {
                    super::markdown_view::MarkdownText {
                        id: format!("watch-body-{}", item.message_ref).into(),
                        document: super::markdown::Document::parse(&item.text).into(),
                        scroll: scroll.clone(),
                        find: Default::default(),
                        reply: true,
                        origin: (desktop.downgrade(), item.message_ref),
                        watch: true,
                    }
                    .into_any_element()
                } else {
                    super::selection::MessageText {
                        id: format!("watch-body-{}", item.message_ref).into(),
                        text: item.text.clone().into(),
                        scroll: scroll.clone(),
                        bold: false,
                    }
                    .into_any_element()
                }),
        )
}

fn delivery_status(status: &str) -> (&str, bool) {
    match status {
        "sent" => ("已发布", false),
        "cancelled" => ("已取消投递", false),
        "queued" => ("待投递", false),
        "sending" => ("投递中", false),
        "response_lost" => ("投递结果未知", true),
        "dead_letter" => ("投递失败", true),
        raw => (raw, false),
    }
}

fn follow_up_times(item: &FollowUp) -> (Option<String>, String) {
    let event = &item.event;
    let planned = event.slot_ms.or(event.due_at_ms);
    let sample_time = || {
        event
            .checks
            .iter()
            .filter(|check| check.sample.status == "current")
            .filter_map(|check| check.sample.observed_at_ms)
            .max()
    };
    // A live crossing has a minute bucket for indexing, not a planned fire time.
    if event.kind == "market_observation"
        && !event.checks.is_empty()
        && event
            .checks
            .iter()
            .all(|check| check.observation_mode.as_deref() == Some("live_bbo"))
    {
        let actual = match sample_time() {
            Some(at) => format!("实时买一 · Core 收到 {}", format_quote_time(at)),
            None => format!("实时买一 · 记录 {}", format_quote_time(item.received_at_ms)),
        };
        return (None, actual);
    }
    let (label, actual) = if let Some(at) = event.observed_at_ms {
        ("观察", at)
    } else if let Some(at) = event.acquired_at_ms {
        ("取得", at)
    } else if let Some(at) = sample_time() {
        ("观察", at)
    } else {
        ("记录", item.received_at_ms)
    };
    (
        planned.map(|at| format!("计划 {}", format_ms(at))),
        format!("{label} {}", format_ms(actual)),
    )
}

fn follow_up_details(item: &FollowUp) -> Vec<String> {
    let mut ids = vec![
        format!("提醒 {}", item.message_ref),
        format!("输入 {}", item.input_ref),
    ];
    if let Some(id) = item.event.watch_ref {
        ids.push(format!("Watch {id}"));
    }
    ids.extend(
        item.event
            .checks
            .iter()
            .filter(|check| Some(check.watch_ref) != item.event.watch_ref)
            .map(|check| format!("Watch {}", check.watch_ref)),
    );
    ids.extend(
        item.event
            .checks
            .iter()
            .filter_map(|check| check.record_ref.map(|id| format!("检查 {id}"))),
    );
    ids
}

fn watch_status(watch: &Watch) -> (&str, bool) {
    match (watch.status.as_str(), watch.stage.as_deref()) {
        ("completed", Some("invalidated")) => ("条件已失效", false),
        ("completed", Some("retested")) => ("已回踩", false),
        (_, Some("paused")) => ("用户已暂停", false),
        (_, Some("expired")) => ("已到期", false),
        ("active", Some("interrupted")) => ("采样中断", true),
        ("active", _) if watch.capability_status.as_deref() == Some("available") => {
            ("监测中", false)
        }
        ("active", _) if watch.control.is_some() && watch.checked_slot_ms.is_some() => {
            ("采样中断", true)
        }
        ("active", Some("unsampled")) | ("active", _) if watch.control.is_some() => (
            match watch.trigger.as_deref() {
                Some("price_cross" | "chart_retest") => "等待新基线",
                _ => "等待新采样",
            },
            false,
        ),
        ("active", Some("unsampled")) => ("暂无采样", false),
        ("active", _) => ("已登记 · 监测受限", true),
        ("pending", _) => ("等待注册", false),
        ("interrupted", _) => ("观察不可用", true),
        ("completed", _) => ("已完成", false),
        ("cancelled", _) => ("已取消", false),
        ("superseded", _) => ("已替换", false),
        (raw, _) => (raw, false),
    }
}

fn render_watch(p: &'static Palette, watch: &Watch, today_source: Option<&TodaySource>) -> Div {
    let source = watch_source(watch);
    let (status, warning) = watch_status(watch);
    let capability = match watch.capability_status.as_deref() {
        Some("degraded") if !warning => None,
        Some("degraded") => Some("行情能力受限"),
        Some("unavailable") => Some("数据不可用"),
        _ => None,
    };
    div()
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(record_heading(p, source, status, warning))
        .when_some(today_source, |entry, source| {
            let label = source.sample.as_ref().map_or_else(
                || "今日来源".into(),
                |sample| {
                    format!(
                        "今日触发样本 · {} · {}",
                        sample.price,
                        format_ms(sample.as_of_ms)
                    )
                },
            );
            entry.child(metadata(p, label).text_color(rgb(p.accent)))
        })
        .when_some(watch.due_at_ms, |entry, at| {
            entry.child(metadata(p, format!("下次计划 {}", format_ms(at))))
        })
        .when_some(capability, |entry, capability| {
            entry.child(metadata(p, capability).text_color(rgb(p.warning)))
        })
        .when_some(watch.purpose.clone(), |entry, purpose| {
            entry.child(record_text(purpose))
        })
        .when_some(watch.condition.clone(), |entry, condition| {
            entry.child(metadata(p, format!("观察条件 · {condition}")))
        })
        .when_some(watch.checked_slot_ms, |entry, at| {
            entry.child(metadata(p, format!("最近检查时段 · {}", format_ms(at))))
        })
        .when_some(watch.detail.clone(), |entry, detail| {
            entry.child(metadata(p, detail))
        })
}

fn format_quote_time(at: i64) -> String {
    Timestamp::from_millisecond(at)
        .map(|ts| ts.strftime("%Y-%m-%d %H:%M:%S%.3f UTC").to_string())
        .unwrap_or_else(|_| format!("{at} ms (UTC)"))
}

fn format_ms(at: i64) -> String {
    Timestamp::from_millisecond(at)
        .map(format_time)
        .unwrap_or_else(|_| format!("{at} ms (UTC)"))
}

fn format_time(at: Timestamp) -> String {
    at.strftime("%Y-%m-%d %H:%M:%S UTC").to_string()
}

#[cfg(test)]
mod tests {
    use super::{
        FollowUp, RecordId, Timestamp, Uuid, WatchPanel, WatchReadError, WatchSnapshot,
        delivery_status, follow_up_details, follow_up_times,
    };
    use serde_json::json;

    #[test]
    fn completed_watch_shows_the_market_outcome_without_implying_delivery() {
        for (state, stage, label) in [
            ("completed", Some("invalidated"), "条件已失效"),
            ("completed", Some("retested"), "已回踩"),
            ("completed", None, "已完成"),
            ("cancelled", Some("invalidated"), "已取消"),
        ] {
            let watch = serde_json::from_value(json!({
                "watch_ref": Uuid::new_v4(), "revision": 1, "kind": "observation",
                "status": state, "stage": stage, "trigger": "chart_retest"
            }))
            .unwrap();
            assert_eq!(super::watch_status(&watch), (label, false));
        }
    }

    #[test]
    fn workspace_watch_expands_and_scrolls_only_to_the_exact_revision() {
        let mut panel = WatchPanel::default();
        let target = crate::api::workspace_action::WatchTarget {
            watch_ref: Uuid::new_v4(),
            expected_revision: 2,
        };
        let page = |revision| {
            let mut page = WatchSnapshot::default();
            for reference in [Uuid::new_v4(), target.watch_ref, Uuid::new_v4()] {
                page.watches.push(serde_json::from_value(json!({
                    "watch_ref":reference,"revision":revision,"kind":"observation","status":"completed"
                })).unwrap());
            }
            page
        };
        assert_eq!(panel.open_workspace_watch(page(3), target), None);
        assert!(panel.expanded.is_empty());
        assert_eq!(panel.open_workspace_watch(page(2), target), Some(false));
        assert_eq!(panel.expanded, [RecordId::Watch(target.watch_ref)].into());
        assert_eq!(panel.scroll.logical_scroll_top().item_ix, 1);
        panel.apply_read(Ok(page(3)), Timestamp::now());
        assert_eq!(panel.open_workspace_watch(page(2), target), None);
        panel.revoke_access();
        assert!(panel.expanded.is_empty());
    }

    #[test]
    fn active_line_summary_requires_current_origin() {
        let event = Uuid::new_v4();
        let mut panel = WatchPanel::default();
        let mut page = WatchSnapshot::default();
        for status in ["active", "completed", "cancelled"] {
            page.watches.push(serde_json::from_value(json!({
                "watch_ref":Uuid::new_v4(),"revision":2,"kind":"observation","status":status,
                "origin":{"event_ref":event,"seq":4},"chart_line":{"annotation_index":1,
                    "instrument":"BTC","interval":"15m","as_of_ms":900000,"start_ms":0,"price":"101","direction":"up"}
            })).unwrap());
        }
        for stage in [None, Some("paused"), Some("expired")] {
            page.watches.push(serde_json::from_value(json!({
                "watch_ref":Uuid::new_v4(),"revision":2,"kind":"observation","status":"active",
                "origin":{"event_ref":event,"seq":4}, "trigger":"candle_close_all", "stage":stage
            })).unwrap());
        }
        panel.apply_read(Ok(page), Timestamp::now());
        assert_eq!(panel.active_observation_count(event, 4), 2);
        assert_eq!(panel.active_observation_count(event, 5), 0);
        assert_eq!(panel.active_observation_count(Uuid::new_v4(), 4), 0);
        panel.remove_dialogue_sources(&[event].into());
        assert_eq!(panel.active_observation_count(event, 4), 0);
    }

    #[test]
    fn reclaim_inbox_keeps_the_price_at_trigger_without_repeating_cooldown_or_ohlc() {
        let text = "Core 已验收盘扫回（UTC）2026-12-27T11:30:00.000Z · Hyperliquid 主网永续 BTC 15m 同根跌破收回 · 开盘 ≥ 49720，最低 < 49720，收盘 ≥ 49720 · 冷却 1800000 ms · 开 49756.0、高 49829.0、低 49708.0、收 49730.0\n\n模型分析\n其他价格 50000";
        let expected = "BTC 15m 同根跌破收回 49720 · 收盘 49730.0 · 2026-12-27T11:30:00.000Z";
        assert_eq!(super::market_reply_summary(text), expected);
        assert_eq!(
            super::market_reply_summary(&text.replace("1800000 ms", "30 分钟")),
            expected
        );
        assert!(super::reclaim_summary("普通提醒 · 开 100、收 110").is_none());
        assert!(super::reclaim_summary(&text.replace("49730.0", "未知")).is_none());
    }

    #[test]
    fn cross_interval_closes_require_two_distinct_periods_at_one_cutoff() {
        let mut sample: crate::api::watch::MarketSample = serde_json::from_value(json!({
            "kind":"cross_interval_close", "status":"current", "instrument":"BTC",
            "source_time_ms":3600000, "interval":"1h", "close":"101.00",
            "legs":[{"instrument":"BTC","interval":"1h","close":"101.00","close_time_ms":3600000},
                    {"instrument":"BTC","interval":"15m","close":"101.00","close_time_ms":3600000}]
        }))
        .unwrap();
        assert_eq!(
            super::sample_label(&sample, None),
            "BTC 同一收盘 · 1h 101.00、15m 101.00"
        );
        assert!(super::sample_label(&sample, Some(7_200_000)).contains("缺少"));
        assert_eq!(
            super::sample_label(&sample, Some(3_600_000)),
            super::sample_label(&sample, None)
        );
        sample.legs[1].close_time_ms -= 900000;
        assert!(super::sample_label(&sample, None).contains("缺少"));
        sample.legs[1].close_time_ms += 900000;
        sample.legs[1].interval = Some("1h".into());
        assert!(super::sample_label(&sample, None).contains("缺少"));
        sample.legs[1].interval = Some("15m".into());
        sample.legs[1].instrument = "ETH".into();
        assert!(super::sample_label(&sample, None).contains("缺少"));
        sample.legs.pop();
        assert!(super::sample_label(&sample, None).contains("缺少"));
    }

    #[test]
    fn paired_closes_require_distinct_instruments_and_the_same_boundary() {
        let mut sample: crate::api::watch::MarketSample = serde_json::from_value(json!({
            "kind":"candle_close_all", "status":"current", "interval":"15m", "source_time_ms":1798368300000_i64,
            "legs":[{"instrument":"ETH","close":"1592.0","close_time_ms":1798368300000_i64},
                    {"instrument":"BTC","close":"49770.0","close_time_ms":1798368300000_i64}]
        })).unwrap();
        assert_eq!(
            super::sample_label(&sample, None),
            "15m 同一收盘 · BTC 49770.0、ETH 1592.0"
        );
        assert!(super::sample_label(&sample, Some(1798369200000)).contains("缺少"));
        sample.legs[0].close_time_ms -= 900000;
        assert!(super::sample_label(&sample, None).contains("缺少"));
        sample.legs[0].close_time_ms += 900000;
        sample.legs[0].instrument = "BTC".into();
        assert!(super::sample_label(&sample, None).contains("缺少"));
        sample.legs.pop();
        assert!(super::sample_label(&sample, None).contains("缺少"));
    }

    #[test]
    fn groups_identical_samples_and_keeps_each_outcome() {
        let check = |outcome: &str, at: Option<i64>| {
            serde_json::from_value(json!({
                "watch_ref": Uuid::new_v4(), "disposition": outcome,
                "sample": {"status": if at.is_some() { "current" } else { "unknown" },
                    "instrument":"BTC", "price":"49173.0", "source_time_ms":at}
            }))
            .unwrap()
        };
        let mut checks: [crate::api::watch::MarketCheck; 7] = [
            check("no_crossing", Some(10)),
            check("triggered", Some(10)),
            check("no_crossing", Some(10)),
            check("no_crossing", Some(11)),
            check("unknown", None),
            check("unknown", None),
            check("triggered", Some(10)),
        ];
        checks[6].sample.price = Some("49174.0".into());
        let rows = super::group_market_checks(&checks);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0].outcomes, [("no_crossing", 2), ("triggered", 1)]);
        assert_eq!(rows[4].sample.price.as_deref(), Some("49174.0"));
    }

    #[test]
    fn revalidates_without_accepting_a_late_snapshot_or_clearing_an_outage() {
        let mut panel = WatchPanel::default();
        let now = std::time::Instant::now();
        let at = Timestamp::from_second(100).unwrap();
        panel.apply_read(Ok(WatchSnapshot::default()), at);
        panel.apply_read(Err(WatchReadError::Failed("offline".into())), at);
        let old = panel.begin_read(now, true).unwrap();
        panel.invalidate_read();
        let new = panel.begin_read(now, false).unwrap();
        assert!(!panel.complete_read(old));
        assert!(panel.reading);
        assert!(panel.failures > 0);
        assert!(panel.last.is_some());
        assert!(panel.complete_read(new));
    }

    #[test]
    fn keeps_last_sync_during_outage_and_clears_when_access_is_lost() {
        let mut a = WatchPanel::default();
        let b = WatchPanel::default();
        let synced = Timestamp::from_second(100).unwrap();
        let later = Timestamp::from_second(200).unwrap();
        a.apply_read(Ok(WatchSnapshot::default()), synced);
        let id = RecordId::Reminder(Uuid::from_u128(1));
        a.expanded.insert(id);
        a.apply_read(Err(WatchReadError::Failed("unreachable".into())), later);
        assert_eq!(a.last.as_ref().unwrap().0, synced);
        assert!(a.expanded.contains(&id));
        assert_eq!(
            a.read_notice(true),
            Some((
                "刷新失败 · 上次同步 1970-01-01 00:01:40 UTC\nunreachable".into(),
                true
            ))
        );
        assert!(b.last.is_none());
        assert!(b.expanded.is_empty());
        a.revoke_access();
        assert!(a.last.is_none());
        assert!(a.expanded.is_empty());
        assert_eq!(
            a.read_notice(true),
            Some(("会话不可访问 · 访问权限已变更".into(), true))
        );
        a.apply_read(Ok(WatchSnapshot::default()), later);
        a.apply_read(Err(WatchReadError::Inaccessible("HTTP 403".into())), later);
        assert!(a.last.is_none());
    }

    #[test]
    fn clears_execution_without_counting_it_as_watch_activity() {
        let mut panel = WatchPanel::default();
        let now = Timestamp::from_second(100).unwrap();
        let message = Uuid::new_v4();
        let snapshot = |with_execution: bool| {
            WatchSnapshot {
            follow_ups: vec![serde_json::from_value(json!({
                "input_ref": Uuid::new_v4(), "message_ref": message, "seq": 1,
                "received_at_ms": 1, "queued_at_ms": 2, "semantic_status": "processed",
                "delivery": "sent", "text": "Watch", "event": {"kind": "market_observation"}
            })).unwrap()],
            execution_notifications: with_execution.then(|| serde_json::from_value(json!({
                "message_ref":Uuid::new_v4(), "item_ref":Uuid::new_v4(), "created_at_ms":3,
                "kind":"manual_review", "network":"TESTNET", "acceptance":"unknown", "text":"需要人工复核"
            })).unwrap()).into_iter().collect(),
            ..Default::default()
        }
        };
        panel.apply_read(Ok(snapshot(false)), now);
        let unread = panel.unread_count();
        panel.apply_read(Ok(snapshot(true)), now);
        assert_eq!(panel.scroll.item_count(), 2);
        assert_eq!(panel.unread_count(), unread);
        assert_eq!(panel.get_market_reply_row(message), Some(1));

        panel.apply_read(Ok(snapshot(false)), now);
        assert_eq!(panel.scroll.item_count(), 1);
        assert_eq!(panel.get_market_reply_row(message), Some(0));
        panel.apply_read(Ok(snapshot(true)), now);
        panel.apply_read(Err(WatchReadError::Failed("offline".into())), now);
        assert_eq!(panel.scroll.item_count(), 1);
        assert_eq!(panel.unread_count(), unread);

        panel.apply_read(Ok(snapshot(true)), now);
        panel.revoke_access();
        assert_eq!(panel.scroll.item_count(), 0);
        panel.activate();
        panel.apply_read(Ok(snapshot(true)), now);
        panel.deactivate();
        assert!(panel.last.is_none());
        assert_eq!(panel.scroll.item_count(), 0);
    }

    #[test]
    fn live_bid_has_precise_receive_time_and_no_scheduled_fire() {
        let mut item: FollowUp = serde_json::from_value(json!({
            "input_ref": Uuid::from_u128(2), "message_ref": Uuid::from_u128(3), "seq": 1,
            "received_at_ms": 1798404853184_i64, "queued_at_ms": 1798404853200_i64,
            "semantic_status": "processed", "delivery": "sent", "text": "已触发",
            "event": {"kind":"market_observation", "slot_ms":1798404840000_i64,
                "checks":[{"watch_ref":Uuid::from_u128(1), "observation_mode":"live_bbo",
                    "sample":{"kind":"best_bid", "status":"current", "source_time_ms":1798404852770_i64,
                              "observed_at_ms":1798404853183_i64}}]}
        })).unwrap();
        assert_eq!(
            follow_up_times(&item),
            (
                None,
                "实时买一 · Core 收到 2026-12-27 20:54:13.183 UTC".into()
            )
        );
        assert_eq!(
            super::format_quote_time(1798404852770),
            "2026-12-27 20:54:12.770 UTC"
        );
        item.event.checks[0].sample.observed_at_ms = None;
        assert_eq!(
            follow_up_times(&item),
            (None, "实时买一 · 记录 2026-12-27 20:54:13.184 UTC".into())
        );
        item.event.checks[0].observation_mode = None;
        assert_eq!(
            follow_up_times(&item).0.as_deref(),
            Some("计划 2026-12-27 20:54:00 UTC")
        );
    }

    #[test]
    fn follow_up_preserves_planned_time_actual_evidence_and_identifiers() {
        let watch = Uuid::from_u128(1);
        let other_watch = Uuid::from_u128(2);
        let message = Uuid::from_u128(3);
        let input = Uuid::from_u128(4);
        let mut item: FollowUp = serde_json::from_value(json!({
            "input_ref": input, "message_ref": message, "seq": 1,
            "received_at_ms": 3000, "queued_at_ms": 3000,
            "semantic_status": "processed", "delivery": "sent", "text": "原文\n下一行",
            "event": { "kind": "market_observation", "slot_ms": 1000, "watch_ref": watch,
                "checks": [
                    { "watch_ref": watch, "sample": { "status": "current", "observed_at_ms": 2000 } },
                    { "watch_ref": other_watch, "sample": { "status": "stale", "observed_at_ms": 4000 } },
                ],
            },
        })).unwrap();
        assert_eq!(
            follow_up_times(&item),
            (
                Some("计划 1970-01-01 00:00:01 UTC".into()),
                "观察 1970-01-01 00:00:02 UTC".into(),
            )
        );
        assert_eq!(
            follow_up_details(&item),
            [
                format!("提醒 {message}"),
                format!("输入 {input}"),
                format!("Watch {watch}"),
                format!("Watch {other_watch}"),
            ]
        );
        item.event.slot_ms = None;
        item.event.due_at_ms = Some(1000);
        item.event.checks.clear();
        assert_eq!(
            follow_up_times(&item),
            (
                Some("计划 1970-01-01 00:00:01 UTC".into()),
                "记录 1970-01-01 00:00:03 UTC".into(),
            )
        );
    }

    #[test]
    fn refresh_preserves_details_only_for_the_same_record() {
        let mut panel = WatchPanel::default();
        let id = Uuid::from_u128(6);
        let first = RecordId::Watch(id);
        let same_uuid_different_kind = RecordId::Reminder(id);
        let fresh = || WatchSnapshot {
            watches: vec![
                serde_json::from_value(json!({
                    "watch_ref":id, "revision":1, "kind":"discussion_timer", "status":"active"
                }))
                .unwrap(),
            ],
            ..WatchSnapshot::default()
        };
        let now = Timestamp::from_second(100).unwrap();
        panel.apply_read(Ok(fresh()), now);
        panel.toggle_record_details(first, 0);
        panel.expanded.insert(same_uuid_different_kind);
        panel.apply_read(Ok(fresh()), now);
        assert_eq!(panel.expanded, [first].into_iter().collect());
        panel.apply_read(Ok(WatchSnapshot::default()), now);
        assert!(panel.expanded.is_empty());
    }

    #[test]
    fn background_reads_do_not_overlap_or_restore_an_inactive_session() {
        let mut panel = WatchPanel::default();
        let now = super::Instant::now();
        let original = panel.begin_read(now, false).unwrap();
        assert!(panel.begin_read(now, true).is_none());
        panel.deactivate();
        assert!(!panel.complete_read(original));
        let next = panel.begin_read(now, false).unwrap();
        assert!(panel.complete_read(next));
        panel.apply_read(Ok(WatchSnapshot::default()), Timestamp::now());
        assert!(panel.begin_read(now, false).is_none());
        assert!(panel.begin_read(now, true).is_some());
    }

    #[test]
    fn latest_watch_graph_keeps_its_labels_and_disappears_on_revocation() {
        let mut panel = WatchPanel::default();
        let id = Uuid::new_v4();
        let entry = |seq: i64, removed: bool| -> FollowUp {
            serde_json::from_value(json!({
                "input_ref": Uuid::new_v4(), "message_ref": Uuid::new_v4(), "seq": seq,
                "received_at_ms": seq, "queued_at_ms": seq, "semantic_status": "processed",
                "delivery": "sent", "text": "Core 已验收盘（UTC）\n\n模型分析\n**SOL** 收于 61.421。还要看哪里？",
                "event": {"kind":"market_observation", "sources": [
                    {"event_ref": Uuid::from_u128(seq as u128), "seq": seq}
                ]},
                "chart_drawings": [{"instrument":"SOL", "interval":"15m", "as_of_ms":1798249500000_i64,
                    "drawing_ref":id, "revision":seq, "removed":removed, "label":"收盘价",
                    "annotation":{"kind":"horizontal_line", "start_ms":1798248600000_i64, "price":"61.421"}}]
            })).unwrap()
        };
        let latest = entry(2, false);
        let message = latest.message_ref;
        let snapshot = WatchSnapshot {
            follow_ups: vec![latest, entry(1, false)],
            ..Default::default()
        };
        panel.apply_read(Ok(snapshot), Timestamp::now());
        assert_eq!(panel.chart_drawings().count(), 1);
        let draw = panel.chart_drawings().next().unwrap();
        assert_eq!(
            (draw.event, draw.seq, draw.snapshot.revision),
            (message, 2, 2)
        );
        assert_eq!(
            super::market_reply_summary(&panel.latest_market_reply().unwrap().text),
            "SOL 收于 61.421。"
        );
        panel.apply_read(
            Err(WatchReadError::Failed("offline".into())),
            Timestamp::now(),
        );
        assert_eq!(panel.chart_drawings().count(), 1);
        assert!(panel.chart_drawings_are_stale());
        assert!(panel.can_adopt_drawings());
        panel.remove_dialogue_sources(&[Uuid::from_u128(2)].into());
        assert_eq!(
            panel
                .chart_drawings()
                .map(|draw| draw.seq)
                .collect::<Vec<_>>(),
            [1]
        );
        panel.apply_read(Ok(WatchSnapshot::default()), Timestamp::now());
        assert!(panel.latest_market_reply().is_none());
        assert_eq!(panel.chart_drawings().count(), 0);
        assert!(!panel.chart_drawings_are_stale());

        let readable = || WatchSnapshot {
            follow_ups: vec![entry(2, false)],
            ..Default::default()
        };
        panel.apply_read(Ok(readable()), Timestamp::now());
        assert_eq!(panel.chart_drawings().count(), 1);
        assert!(!panel.chart_drawings_are_stale());
        panel.deactivate();
        panel.activate();
        assert!(panel.latest_market_reply().is_none());
        assert_eq!(panel.chart_drawings().count(), 0);
        panel.apply_read(Ok(readable()), Timestamp::now());
        panel.revoke_access();
        assert!(panel.latest_market_reply().is_none());
        assert_eq!(panel.chart_drawings().count(), 0);

        let snapshot = WatchSnapshot {
            follow_ups: vec![entry(3, true), entry(2, false)],
            ..Default::default()
        };
        panel.apply_read(Ok(snapshot), Timestamp::now());
        assert_eq!(panel.chart_drawings().count(), 0);
    }

    #[test]
    fn account_source_loss_revalidates_both_read_orders_without_cross_revoking() {
        use crate::{
            annotation::Instrument,
            api::{ChartContext, ChartKey, Interval, ResultProtocol, ResultRead},
            desktop::{
                agent_drawings::build_watch_layer_hint,
                conversation::{Conversation, Message},
            },
        };

        let watch_id = Uuid::from_u128(10);
        let watch_drawing = Uuid::from_u128(11);
        let dependent = Uuid::from_u128(12);
        let independent = Uuid::from_u128(13);
        let timestamp = 1_798_249_500_000_i64;
        let now = Timestamp::now();
        let drawing = |id, price| {
            json!({
                "instrument":"ETH", "interval":"15m", "as_of_ms":timestamp,
                "drawing_ref":id, "revision":1, "removed":false, "label":"来源标线",
                "annotation":{"kind":"horizontal_line", "start_ms":timestamp-900_000, "price":price}
            })
        };
        let follow_up = || WatchSnapshot {
            follow_ups: vec![
                serde_json::from_value(json!({
                    "input_ref": Uuid::from_u128(9), "message_ref": watch_id, "seq": 4,
                    "received_at_ms": timestamp, "queued_at_ms": timestamp,
                    "semantic_status": "processed", "delivery": "sent", "text": "旧行情跟进",
                    "event": {"kind":"market_observation"},
                    "chart_drawings":[drawing(watch_drawing, "3465.5")]
                }))
                .unwrap(),
            ],
            ..Default::default()
        };
        let result =
            |text, drawings| json!({"state":"reply", "text":text, "chart_drawings":drawings});
        let old_reply = || result("依赖账户原答", json!([drawing(dependent, "3476.5")]));
        let row = |seq, value, observation| {
            Message::from_history(
                serde_json::from_value(json!({
                    "session_ref":Uuid::nil(), "event_ref":Uuid::from_u128(seq), "seq":seq,
                    "request_id":format!("request-{seq}"), "text":"用户原问", "result":value
                }))
                .unwrap(),
                observation,
            )
        };
        let viewport = ChartContext::new(
            ChartKey::new(Instrument::Eth, Interval::M15),
            timestamp,
            (timestamp - 900_000, timestamp + 900_000),
        )
        .unwrap();
        let assert_watch = |panel: &WatchPanel, readable| {
            assert_eq!(
                panel.shows_published_reply(watch_id, "旧行情跟进"),
                readable
            );
            assert_eq!(panel.get_market_reply_row(watch_id).is_some(), readable);
            assert_eq!(
                build_watch_layer_hint(
                    panel.chart_drawings().filter(|draw| draw.event == watch_id),
                    &viewport,
                    None,
                )
                .is_some(),
                readable
            );
        };

        for history_first in [true, false] {
            let mut panel = WatchPanel::default();
            panel.open = true;
            assert!(!panel.apply_read(Ok(follow_up()), now));
            let old_watch = panel.begin_read(super::Instant::now(), true).unwrap();
            let mut conversation = Conversation::default();
            conversation.merge(row(5, old_reply(), 1));
            conversation.merge(row(
                6,
                result("独立原答", json!([drawing(independent, "3470.5")])),
                1,
            ));
            let hide_dependent = |conversation: &mut Conversation| {
                conversation.merge(row(
                    5,
                    result("当前无法查看这条回复。请重新查询。", json!([])),
                    3,
                ));
                assert!(conversation.messages[0].has_hidden_reply());
                assert_eq!(conversation.messages[0].text.as_deref(), Some("用户原问"));
                assert!(conversation.source_loss_revision > 0);
                assert!(
                    !conversation.update_result(
                        "request-5",
                        Uuid::from_u128(5),
                        ResultRead::Found(Box::new(
                            serde_json::from_value({
                                let mut late = old_reply();
                                late["schema_version"] = json!(1);
                                late["kind"] = json!("result");
                                late["event_ref"] = json!(Uuid::from_u128(5));
                                late
                            })
                            .unwrap()
                        )),
                        ResultProtocol::Progress,
                        2
                    )
                );
                conversation.merge(row(5, old_reply(), 2));
                assert!(conversation.messages[0].has_hidden_reply());
            };
            if history_first {
                hide_dependent(&mut conversation);
                panel.require_drawing_revalidation();
                assert!(!panel.complete_read(old_watch));
                assert_watch(&panel, true);
                assert!(!panel.can_adopt_drawings());
                let retry = panel.begin_read(super::Instant::now(), false).unwrap();
                assert!(panel.complete_read(retry));
                assert!(!panel.apply_read(Err(WatchReadError::Failed("offline".into())), now));
                assert_watch(&panel, true);
                assert!(!panel.can_adopt_drawings());
                let mut refreshed = follow_up();
                let independent_watch = Uuid::from_u128(14);
                refreshed.follow_ups[0].message_ref = independent_watch;
                refreshed.follow_ups[0].chart_drawings[0].drawing_ref = Uuid::from_u128(15);
                let fresh = panel.begin_read(super::Instant::now(), true).unwrap();
                assert!(panel.complete_read(fresh));
                assert!(panel.apply_read(Ok(refreshed), now));
                assert!(panel.can_adopt_drawings());
                assert_eq!(
                    panel.chart_drawings().next().unwrap().event,
                    independent_watch
                );
                assert!(!panel.complete_read(old_watch));
                assert!(!panel.complete_read(retry));
            } else {
                assert!(panel.complete_read(old_watch));
                assert!(panel.apply_read(Ok(WatchSnapshot::default()), now));
                assert_watch(&panel, false);
                assert!(!panel.complete_read(old_watch));
                assert!(!conversation.messages[0].has_hidden_reply());
                assert_eq!(conversation.oldest_readable_reply_seq(), Some(5));
                hide_dependent(&mut conversation);
            }
            assert_watch(&panel, false);
            assert_eq!(
                conversation
                    .chart_drawings()
                    .map(|draw| draw.snapshot.drawing_ref)
                    .collect::<Vec<_>>(),
                [independent]
            );
        }
    }

    #[test]
    fn card_quotes_the_closing_question_without_repeating_the_summary() {
        let title = |body| super::market_reply_title(body, &super::market_reply_summary(body));
        assert_eq!(
            title("SOL 收于 61.159。\n\n已标线。**接下来你想看什么？**"),
            "Watch 行情跟进 · 接下来你想看什么？"
        );
        assert_eq!(
            title("Down 0.237%. Watch 61.159?"),
            "Watch 行情跟进 · Watch 61.159?"
        );
        assert_eq!(title("你想看什么？"), "Watch 行情跟进");
        assert_eq!(title("已标线。"), "Watch 行情跟进");
    }

    #[test]
    fn distinguishes_api_publication_from_delivery_failures() {
        assert_eq!(delivery_status("sent"), ("已发布", false));
        assert_eq!(delivery_status("response_lost"), ("投递结果未知", true));
        assert_eq!(delivery_status("dead_letter"), ("投递失败", true));
    }
}
