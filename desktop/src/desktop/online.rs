use super::*;
use crate::api::{SessionPage, SessionReadError};
use std::{collections::HashMap, time::Duration};

#[path = "market_refresh.rs"]
mod market_refresh;
mod workspace_interval;
use super::chart_pair::ChartPair;
use market_refresh::{MarketReads, MarketStream};

#[derive(Default)]
pub(super) struct Market {
    key: ChartKey,
    request: Option<MarketRequest>,
    waiting_for_draft: bool,
    preview: Option<ChartKey>,
    charts: HashMap<ChartKey, CachedChart>,
    pub(super) pair: Option<ChartPair>,
    companion_request: Option<MarketRequest>,
    companion_error: Option<(ChartKey, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct MarketRequest {
    key: ChartKey,
    id: Uuid,
    access_generation: u64,
}

#[derive(Clone, Copy)]
enum ChartActivation {
    RestoreLayout,
    PreserveLayout,
}

struct CachedChart {
    entity: Entity<Chart>,
    restored: bool,
    stream: MarketStream,
    reads: MarketReads,
}

impl Market {
    pub(super) fn offline(chart: &Entity<Chart>) -> Self {
        let mut market = Self::default();
        market.charts.insert(
            market.key,
            CachedChart {
                entity: chart.clone(),
                restored: true,
                stream: MarketStream::new(0, 0),
                reads: MarketReads::default(),
            },
        );
        market
    }

    pub(super) fn cached_chart(&self, key: ChartKey) -> Option<&Entity<Chart>> {
        self.charts.get(&key).map(|cached| &cached.entity)
    }

    pub(super) fn invalidate_reads(&mut self) {
        self.companion_request = None;
        self.companion_error = None;
        for cached in self.charts.values_mut() {
            cached.reads.invalidate();
        }
    }

    pub(super) fn companion_error(&self, key: ChartKey) -> Option<&str> {
        self.companion_error
            .as_ref()
            .filter(|(failed, _)| *failed == key)
            .map(|(_, error)| error.as_str())
    }

    pub(super) fn has_restored_chart(&self, key: ChartKey) -> bool {
        self.charts.get(&key).is_some_and(|chart| chart.restored)
    }

    pub(super) fn attached_chart(&self, cx: &App) -> Option<&Entity<Chart>> {
        self.charts
            .values()
            .find(|chart| chart.restored && !chart.entity.read(cx).drawings.attached.is_empty())
            .map(|chart| &chart.entity)
    }

    pub(super) fn update_attachment_scope(
        &self,
        owner: Option<ChartKey>,
        cx: &mut Context<Desktop>,
    ) {
        for (&key, cached) in &self.charts {
            let blocked = owner.is_some_and(|owner| owner != key);
            if cached.entity.read(cx).drawings.attachments_blocked != blocked {
                cached.entity.update(cx, |chart, cx| {
                    chart.drawings.attachments_blocked = blocked;
                    cx.notify();
                });
            }
        }
    }

    fn complete_request(&mut self, request: MarketRequest, access_generation: u64) -> bool {
        if self.request != Some(request)
            || self.key != request.key
            || request.access_generation != access_generation
        {
            return false;
        }
        self.request = None;
        true
    }
}

impl Session {
    pub(super) fn market_preview(&self) -> Option<&Entity<Chart>> {
        if !self.continuity.can_edit() {
            self.market.cached_chart(self.market.preview?)
        } else {
            None
        }
    }

    pub(super) fn saved_market_draft(&self) -> Option<&Discussion> {
        self.continuity
            .online()?
            .data
            .draft
            .discussion
            .as_ref()
            .filter(|draft| !draft.annotations.is_empty())
    }

    pub(super) fn selected_instrument(&self) -> Instrument {
        self.market.key.instrument
    }

    pub(super) fn selected_interval(&self) -> Interval {
        self.market.key.interval
    }

    fn has_attachments_for_other_chart(&self, key: ChartKey, cx: &App) -> bool {
        let owner = self
            .draft_discussion(cx)
            .and_then(|draft| draft.supported_key());
        owner.is_some_and(|owner| {
            owner != key && (self.market.pair.is_none() || owner.instrument != key.instrument)
        })
    }

    fn is_loading_market_draft(&self) -> bool {
        matches!(self.continuity, Continuity::Unloaded | Continuity::Loading)
    }

    pub(super) fn cancel_market_requests(&mut self, cx: &App) {
        self.market.invalidate_reads();
        if self.market.request.take().is_some() {
            self.market_loading = false;
            self.restore_active_market_key(cx);
        }
    }

    fn restore_active_market_key(&mut self, cx: &App) {
        if let Some(active) = self
            .chart
            .as_ref()
            .and_then(|chart| chart.read(cx).market_key())
            .or(self.market.preview)
        {
            self.market.key = active;
        }
    }

    fn activate_market_chart(&mut self, key: ChartKey, cx: &mut Context<Desktop>) -> bool {
        self.market_loading = false;
        if self.has_attachments_for_other_chart(key, cx) {
            self.restore_active_market_key(cx);
            self.market_error = Some(SWITCH_WITH_ATTACHMENTS.into());
            return false;
        }
        let previous = self
            .chart
            .as_ref()
            .and_then(|chart| chart.read(cx).market_key());
        if let Some(previous) = previous
            && let Some(pair) = &mut self.market.pair
        {
            if previous != key
                && (previous.instrument != key.instrument
                    || pair.other(previous.interval) != Some(key.interval))
            {
                for (&cached_key, cached) in &mut self.market.charts {
                    if cached_key == previous || cached_key.instrument != key.instrument {
                        cached.reads.invalidate();
                    }
                }
            }
            pair.replace(previous.interval, key.interval);
        }
        self.market.preview = Some(key);
        let cached = self.market.charts.get_mut(&key).expect("cached chart");
        self.market_error = None;
        if !self.ready || !self.continuity.can_edit() || self.chart.as_ref() == Some(&cached.entity)
        {
            return false;
        }
        let entity = cached.entity.clone();
        let restore = !std::mem::replace(&mut cached.restored, true);
        self.chart = Some(entity.clone());
        entity.update(cx, |chart, cx| {
            chart.can_edit_drawings = true;
            if restore {
                self.restore_live_chart(chart);
            }
            cx.notify();
        });
        true
    }
}

const SWITCH_WITH_ATTACHMENTS: &str = "请先发送含标注的草稿或移除标注附件，再切换标的或周期";

#[derive(Default)]
pub(super) struct HistoryRecheck {
    replaced_generation: Option<u64>,
}

impl HistoryRecheck {
    pub(super) fn start_if_loading(&mut self, loading: bool, generation: u64) -> bool {
        if !loading || self.replaced_generation.is_some() {
            return false;
        }
        self.replaced_generation = Some(generation);
        true
    }

    pub(super) fn can_send(&self, ready: bool) -> bool {
        ready && self.replaced_generation.is_none()
    }

    fn complete_read(
        &mut self,
        generation: u64,
        current: u64,
        response: Result<Vec<SessionPage>, SessionReadError>,
    ) -> Option<Result<Vec<SessionPage>, SessionReadError>> {
        // Only a real dialogue denial can supersede the pending replacement.
        let denied = self.replaced_generation == Some(generation)
            && response.as_ref().is_err_and(|error| error.inaccessible);
        if generation != current && !denied {
            return None;
        }
        // A transport failure settles neither access nor the pending recheck.
        // The next regular history read can still confirm or revoke access.
        if response.is_ok() || response.as_ref().is_err_and(|error| error.inaccessible) {
            self.replaced_generation = None;
        }
        Some(response)
    }
}

impl Session {
    pub(super) fn invalidate_history_sources_for_reconnect(&mut self) {
        self.workspace_authority.revoke();
        // Restore the open panel on reconnect using a fresh projection.
        let today_open = self.today.open;
        self.invalidate_history_sources();
        self.today.open = today_open;
    }

    pub(super) fn invalidate_history_sources(&mut self) {
        self.overview = None;
        self.memory = None;
        self.today = Default::default();
        self.invalidate_history_read();
        let conversation = &mut self.conversation;
        conversation.source_jump = None;
        conversation.reference = if conversation.reference.is_loading() {
            dialogue_reference::ReferenceNavigation::Notice(
                dialogue_reference::REFERENCE_READ_FAILED,
            )
        } else {
            dialogue_reference::ReferenceNavigation::Idle
        };
        // Keep a numeric boundary so reconnect can refill previously loaded pages.
        if let Some(seq) = conversation.oldest_source_seq() {
            conversation.newest_history_seq = Some(
                conversation
                    .newest_history_seq
                    .map_or(seq, |known| known.min(seq)),
            );
            let observation = conversation.begin_read();
            self.remove_unverified_sources(observation);
        }
    }

    fn invalidate_history_read(&mut self) {
        self.history_generation += 1;
        self.history_loading = false;
    }

    fn complete_history_read(
        &mut self,
        generation: u64,
        access_generation: u64,
        response: Result<Vec<SessionPage>, SessionReadError>,
    ) -> Option<Result<Vec<SessionPage>, SessionReadError>> {
        if self.history_generation == generation {
            self.history_loading = false;
        }
        if self.result_poll.access_generation != access_generation {
            return None;
        }
        self.history_recheck
            .complete_read(generation, self.history_generation, response)
    }

    fn remove_unverified_sources(&mut self, observation: u64) -> bool {
        let removed = self.conversation.remove_unverified_sources(observation);
        if removed.is_empty() {
            return false;
        }
        self.watch.remove_dialogue_sources(&removed);
        self.find.revoke_access();
        self.agent_layer.clear_source();
        self.prune_history();
        true
    }

    pub(super) fn clear_resolved_market_notice(&mut self, cx: &App) {
        if self.market_error.as_deref() == Some(SWITCH_WITH_ATTACHMENTS)
            && self.draft_discussion(cx).is_none()
        {
            self.market_error = None;
        }
    }
}

impl Desktop {
    pub(super) fn session_directory_client(&self) -> Option<&Client> {
        self.discovery.as_ref().or_else(|| {
            self.sessions
                .iter()
                .filter_map(|session| session.remote.as_ref().map(|(client, _)| client))
                .find(|client| !client.personal)
        })
    }

    pub(super) fn refresh_main_session(&mut self, window: &Window, cx: &mut Context<Self>) {
        if self.discovery_loading {
            self.refresh_after_main_change = true;
        } else {
            self.refresh_navigation_sessions(window, cx);
        }
    }

    pub(super) fn refresh_navigation_sessions(&mut self, window: &Window, cx: &mut Context<Self>) {
        let discovers = self.discovery.is_some();
        let Some(client) = self.session_directory_client().cloned() else {
            return;
        };
        if self.discovery_loading {
            return;
        }
        self.discovery_loading = true;
        let created = self.get_pending_created_session();
        let reader = client.clone();
        let task = cx.background_spawn(async move { reader.list_sessions() });
        cx.spawn_in(window, async move |this, cx| {
            let response = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                app.initial_discovery = false;
                app.discovery_loading = false;
                // A directory read started before archive/restore cannot verify the
                // current main conversation. A denial still takes effect immediately.
                if std::mem::take(&mut app.refresh_after_main_change)
                    && !matches!(&response, Err(error) if error.inaccessible)
                {
                    app.refresh_navigation_sessions(window, cx);
                    return;
                }
                app.watch_layer_port = None;
                let sessions = match response {
                    Ok(sessions) => {
                        app.discovery_error = None;
                        app.watch_layer_port = sessions.watch_layer.then_some(client.port);
                        app.set_study_port(sessions.market_studies.then_some(client.port), cx);
                        sessions
                    }
                    Err(error) => {
                        app.invalidate_source(window, cx);
                        let session = &mut app.sessions[app.current];
                        session.memory = None;
                        session.overview = None;
                        let today_open = session.today.open && !error.inaccessible;
                        session.today = Default::default();
                        session.today.open = today_open;
                        if discovers || error.inaccessible {
                            app.discovery_error = Some(error.message);
                        }
                        if error.inaccessible {
                            app.personal = None;
                            for index in 0..app.sessions.len() {
                                if app.sessions[index]
                                    .remote
                                    .as_ref()
                                    .is_some_and(|(source, _)| source.port == client.port)
                                {
                                    app.update_navigation_access(index, false, cx);
                                }
                            }
                            app.relocate_revoked_session(window, cx);
                        } else {
                            for session in &mut app.sessions {
                                session.navigation_activity.running = false;
                                session.navigation_activity.awaiting_confirmation = false;
                            }
                        }
                        app.finish_session_creation(created, None, window, cx);
                        cx.notify();
                        return;
                    }
                };
                // Session indices survive removal. Retire pending overview reads when
                // navigation loses a source, even if Personal itself remains available.
                let visible = sessions.sessions.iter().map(|s| s.session_ref).collect();
                if !app.overview_sessions.is_subset(&visible) {
                    app.invalidate_source(window, cx);
                    app.sessions[app.current].memory = None;
                    app.sessions[app.current].overview = None;
                    app.sessions[app.current].today = Default::default();
                }
                let previous_visible = std::mem::replace(&mut app.overview_sessions, visible);
                let first = app.sessions.len();
                let mut attached: HashMap<_, _> = app
                    .sessions
                    .iter()
                    .enumerate()
                    .filter_map(|(index, s)| {
                        let (source, id) = s.remote.as_ref()?;
                        (!source.personal && source.port == client.port).then_some((*id, index))
                    })
                    .collect();
                for (&id, &index) in &attached {
                    if app.overview_sessions.contains(&id) {
                        app.update_navigation_access(index, true, cx);
                    } else if discovers || previous_visible.contains(&id) {
                        // A previously advertised Session was withdrawn. Keep its index and local draft.
                        app.update_navigation_access(index, false, cx);
                    } else {
                        // Older Core versions can omit explicitly configured Sessions from navigation.
                        app.sessions[index].navigation_activity.running = false;
                        app.sessions[index]
                            .navigation_activity
                            .awaiting_confirmation = false;
                    }
                }
                for item in sessions.sessions {
                    let index = if let Some(&index) = attached.get(&item.session_ref) {
                        index
                    } else if discovers || created == Some(item.session_ref) {
                        let index = app.sessions.len();
                        app.add_session(
                            item.name.clone(),
                            SessionOrigin::Online(client.clone(), item.session_ref),
                            window,
                            cx,
                        );
                        attached.insert(item.session_ref, index);
                        index
                    } else {
                        continue;
                    };
                    let session = &mut app.sessions[index];
                    session.name = item.name;
                    if session.navigation_activity.dialogue_only != item.activity.dialogue_only {
                        session.watch.revoke_access();
                        session.watch.activate();
                    }
                    session.navigation_activity = item.activity;
                    if index == app.current && session.navigation_activity.dialogue_only {
                        // Invalidate pending responses before the next layout pass.
                        app.clear_fill_target(cx);
                    }
                }
                app.update_personal_navigation(
                    &client,
                    sessions.personal,
                    sessions.personal_archives,
                    window,
                    cx,
                );
                app.relocate_revoked_session(window, cx);
                app.restore_configured_personal(window, cx);
                app.poll_memory(window, cx);
                app.poll_today(window, cx);
                let current = &app.sessions[app.current];
                if discovers
                    && !app.is_session_creation_pending()
                    && app.current == 0
                    && first == 2
                    && !app.is_session_navigation_open()
                    && !current.field.read(cx).focus().is_focused(window)
                    && !current.continuity.has_draft_edits()
                    && current.conversation.messages.is_empty()
                    && current
                        .chart
                        .as_ref()
                        .is_some_and(|c| c.read(cx).drawings.marks.is_empty())
                    && let Some(index) = app.get_startup_session(client.port)
                {
                    app.activate_session(index, window, cx);
                }
                let visible = created
                    .filter(|session| app.overview_sessions.contains(session))
                    .and_then(|session| attached.get(&session).copied());
                app.finish_session_creation(created, visible, window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn update_personal_navigation(
        &mut self,
        client: &Client,
        main: Option<crate::api::SessionListing>,
        archives: Option<Vec<crate::api::SessionListing>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let shared = archives.is_some();
        let previous = self.personal;
        let previous_count = self.sessions.len();
        let mut main_index = None;
        let mut visible = std::collections::HashSet::new();
        let archives = archives.unwrap_or_default();
        let archive_count = archives.len();
        // Core lists archives newest first. Number from the oldest so new archives follow them.
        let numbered_archives = archives
            .into_iter()
            .enumerate()
            .map(|(index, item)| (Some(archive_count - index), item));
        for (archive_number, item) in main
            .into_iter()
            .map(|item| (None, item))
            .chain(numbered_archives)
        {
            let found = self.sessions.iter().position(|session| {
                session.remote.as_ref().is_some_and(|(source, id)| {
                    source.personal && source.port == client.port && *id == item.session_ref
                })
            });
            let index = found.unwrap_or_else(|| {
                let index = self.sessions.len();
                self.add_session(
                    item.name.clone(),
                    SessionOrigin::Online(client.personal_client(shared), item.session_ref),
                    window,
                    cx,
                );
                index
            });
            if !visible.insert(index) {
                continue;
            }
            self.update_navigation_access(index, true, cx);
            let session = &mut self.sessions[index];
            session.remote.as_mut().unwrap().0.personal_conversations = shared;
            session.name = item.name;
            session.navigation_activity = item.activity;
            session.personal_archive_title =
                archive_number.map(|number| format!("归档会话 {number}"));
            if archive_number.is_none() {
                main_index = Some(index);
            }
        }
        self.personal = main_index;
        for index in 0..previous_count {
            if !visible.contains(&index)
                && self.sessions[index]
                    .remote
                    .as_ref()
                    .is_some_and(|(source, _)| source.personal && source.port == client.port)
            {
                self.update_navigation_access(index, false, cx);
            }
        }
        if previous.is_some() && previous != main_index {
            self.invalidate_source(window, cx);
            if previous == Some(self.current)
                && let Some(index) = main_index
            {
                self.open_navigation_session(index, window, cx);
            } else if main_index == Some(self.current) {
                // The selected archive only becomes eligible for reopening once
                // the directory confirms it as the new main conversation.
                self.record_active_session();
            }
        }
    }

    pub(super) fn start_refresh(&self, window: &Window, cx: &mut Context<Self>) {
        if self.discovery.is_none() && !self.sessions.iter().any(|s| s.remote.is_some()) {
            return;
        }
        self.start_result_refresh(cx);
        self.start_market_refresh(cx);
        self.start_fill_refresh(cx);
        cx.spawn_in(window, async move |this, cx| {
            let mut tick = 0;
            loop {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                if this
                    .update_in(cx, |app, window, cx| {
                        if tick % 3 == 0 {
                            app.refresh_navigation_sessions(window, cx);
                            app.load_history(app.current, None, cx);
                        }
                        app.check_memory_source(window, cx);
                        app.poll_recall_source(window, cx);
                        app.poll_accounts(cx);
                        app.poll_watch(cx);
                        for index in 0..app.sessions.len() {
                            if !app.is_navigation_revoked(index) {
                                app.check_pending_receipts(index, cx);
                            }
                        }
                        tick = (tick + 1) % 3;
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }

    pub(super) fn load_session(&mut self, index: usize, cx: &mut Context<Self>) {
        self.sessions[index].market.invalidate_reads();
        self.load_draft(index, cx);
        self.load_history(index, None, cx);
        self.load_market(index, cx);
        self.load_companion_chart(index, cx);
        self.refresh_market(cx);
        self.poll_results(index, cx);
        self.poll_studies(index, true, cx);
        self.poll_watch(cx);
    }

    pub(super) fn load_market(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        if s.is_personal()
            || !s.ready
            || s.remote.is_none()
            || s.chart
                .as_ref()
                .is_some_and(|chart| chart.read(cx).market_key() == Some(s.market.key))
        {
            return;
        }
        let key = if s.chart.is_none() {
            s.market
                .pair
                .and_then(|_| s.saved_chart_key())
                .or_else(|| s.saved_market_draft().and_then(Discussion::supported_key))
                .or_else(|| s.saved_chart_key())
                .unwrap_or(s.market.key)
        } else {
            s.market.key
        };
        self.load_market_chart(index, key, cx);
    }

    pub(super) fn resume_market_after_draft(&mut self, index: usize, cx: &mut Context<Self>) {
        let market = &mut self.sessions[index].market;
        if std::mem::take(&mut market.waiting_for_draft)
            || market.request.is_some()
            || !market.charts.is_empty()
        {
            // A retry can have a read-only chart cached for a different market or interval.
            self.load_market(index, cx);
        }
    }

    pub(super) fn switch_instrument(&mut self, instrument: Instrument, cx: &mut Context<Self>) {
        let interval = self.sessions[self.current].selected_interval();
        self.switch_market_chart(ChartKey::new(instrument, interval), cx);
    }

    pub(super) fn switch_interval(&mut self, interval: Interval, cx: &mut Context<Self>) {
        let instrument = self.sessions[self.current].selected_instrument();
        self.switch_market_chart(ChartKey::new(instrument, interval), cx);
    }

    pub(super) fn switch_market_chart(&mut self, key: ChartKey, cx: &mut Context<Self>) -> bool {
        self.take_over_workspace(cx);
        let index = self.current;
        let s = &mut self.sessions[index];
        if s.has_attachments_for_other_chart(key, cx) {
            s.market_error = Some(SWITCH_WITH_ATTACHMENTS.into());
            cx.notify();
            return false;
        }
        s.agent_layer.cancel_reveal();
        self.cancel_chart_interaction(cx);
        self.clear_pair_pointer(cx);
        if self.sessions[index].history_chart.is_some() {
            self.restore_chart(cx);
        }
        self.load_market_chart(index, key, cx);
        true
    }

    fn activate_cached_market_chart(
        &mut self,
        index: usize,
        key: ChartKey,
        activation: ChartActivation,
        cx: &mut Context<Self>,
    ) {
        if self.current == index {
            self.sync_workspace(cx);
        }
        self.sync_draft(index, cx);
        let s = &mut self.sessions[index];
        if s.activate_market_chart(key, cx) {
            if matches!(activation, ChartActivation::RestoreLayout)
                && self.current == index
                && s.history_chart.is_none()
                && s.market.pair.is_none()
            {
                self.restore_market_workspace(index, key);
            }
            self.sync_draft(index, cx);
        }
        if self.current == index {
            self.load_companion_chart(index, cx);
            self.open_agent_reveal_if_ready(cx);
            self.refresh_market(cx);
        }
        cx.notify();
    }

    pub(super) fn load_market_chart(
        &mut self,
        index: usize,
        key: ChartKey,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.sessions[index];
        if s.is_personal() || !s.ready {
            return;
        }
        if s.has_attachments_for_other_chart(key, cx) {
            s.market_loading = false;
            s.market_error = Some(SWITCH_WITH_ATTACHMENTS.into());
            cx.notify();
            return;
        }
        if s.market.key != key {
            if s.market.pair.is_none() {
                s.market.invalidate_reads();
            }
            s.market.key = key;
        }
        if s.market
            .companion_request
            .is_some_and(|request| request.key == key)
        {
            s.market.companion_request = None;
        }
        let Some((client, _)) = s.remote.clone() else {
            s.market.charts.entry(key).or_insert_with(|| CachedChart {
                entity: Self::create_chart(Chart::market_example(key), Some(index), cx),
                restored: true,
                stream: MarketStream::new(0, 0),
                reads: MarketReads::default(),
            });
            self.activate_cached_market_chart(index, key, ChartActivation::RestoreLayout, cx);
            return;
        };
        if s.is_loading_market_draft() {
            // Wait for persisted attachments to establish the market and interval before creating a live chart.
            s.market.request = None;
            s.market.waiting_for_draft = true;
            s.market_loading = true;
            cx.notify();
            return;
        }
        if s.market.charts.contains_key(&key) {
            s.market.request = None;
            self.activate_cached_market_chart(index, key, ChartActivation::RestoreLayout, cx);
            return;
        }
        let access_generation = s.result_poll.access_generation;
        if s.market.request.is_some_and(|request| {
            request.key == key && request.access_generation == access_generation
        }) {
            return;
        }
        let request = MarketRequest {
            key,
            id: Uuid::new_v4(),
            access_generation,
        };
        s.market.request = Some(request);
        s.market_loading = true;
        s.market_error = None;
        let task = cx.background_spawn(async move { client.candle_history_with_cursor(key, None) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                if !s
                    .market
                    .complete_request(request, s.result_poll.access_generation)
                {
                    return;
                }
                s.market_loading = false;
                match response {
                    Ok(history) => {
                        s.market
                            .charts
                            .insert(key, CachedChart::from_history(index, key, history, cx));
                        // Attachments may have been added to the still-visible chart during the read.
                        if !s.is_loading_market_draft() {
                            app.activate_cached_market_chart(
                                index,
                                key,
                                ChartActivation::RestoreLayout,
                                cx,
                            );
                        }
                    }
                    Err(error) => {
                        s.restore_active_market_key(cx);
                        s.market_error = Some(format!(
                            "{} {} 行情加载失败 · {error}",
                            key.instrument.label(),
                            key.interval.label()
                        ));
                        if app.current == index {
                            app.refresh_market(cx);
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn load_companion_chart(&mut self, index: usize, cx: &mut Context<Self>) {
        let session = &mut self.sessions[index];
        let Some(key) = session.pair_key(cx) else {
            return;
        };
        if !session.ready
            || session.is_loading_market_draft()
            || session.market.charts.contains_key(&key)
        {
            return;
        }
        let market = &mut session.market;
        let access_generation = session.result_poll.access_generation;
        if [market.companion_request, market.request]
            .into_iter()
            .flatten()
            .any(|request| request.key == key && request.access_generation == access_generation)
        {
            return;
        }
        let Some((client, _)) = session.remote.clone() else {
            let chart = Chart::market_example(key);
            let entity = Self::create_chart(chart, Some(index), cx);
            market.charts.insert(
                key,
                CachedChart {
                    entity,
                    restored: true,
                    stream: MarketStream::new(0, 0),
                    reads: MarketReads::default(),
                },
            );
            self.sync_draft(index, cx);
            return;
        };
        let request = MarketRequest {
            key,
            id: Uuid::new_v4(),
            access_generation,
        };
        market.companion_request = Some(request);
        market.companion_error = None;
        let task = cx.background_spawn(async move { client.candle_history_with_cursor(key, None) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let session = &mut app.sessions[index];
                if session.market.companion_request != Some(request) {
                    return;
                }
                session.market.companion_request = None;
                if app.current != index
                    || !session.ready
                    || session.pair_key(cx) != Some(key)
                    || session.result_poll.access_generation != access_generation
                    || session.market.charts.contains_key(&key)
                {
                    return;
                }
                match result {
                    Ok((history, older_before_ms)) => {
                        let mut chart = Chart::from_candle_history(key, history);
                        let stream = MarketStream::new(older_before_ms, chart.last_closed_ms());
                        session.restore_live_chart(&mut chart);
                        if let Some(time) = session
                            .chart
                            .as_ref()
                            .and_then(|active| active.read(cx).located_time_ms)
                        {
                            chart.locate_linked_time(time);
                        }
                        let entity = Self::create_chart(chart, Some(index), cx);
                        session.market.charts.insert(
                            key,
                            CachedChart {
                                entity,
                                restored: true,
                                stream,
                                reads: MarketReads::default(),
                            },
                        );
                        app.sync_draft(index, cx);
                        app.refresh_replay_companion(index, cx);
                        app.refresh_market(cx);
                    }
                    Err(error) => session.market.companion_error = Some((key, error)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn reload_history_if_overlapping(&mut self, index: usize, cx: &mut Context<Self>) {
        let session = &mut self.sessions[index];
        // A missing watch is compatible with readable dialogue. Replace only the
        // overlapping request, and let that replacement finish across repeat 404s.
        if session
            .history_recheck
            .start_if_loading(session.history_loading, session.history_generation)
        {
            session.invalidate_history_read();
            self.load_history(index, None, cx);
        }
    }

    pub(super) fn revalidate_dialogue_after_watch_loss(
        &mut self,
        index: usize,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        session.agent_layer.dialogue_adoption_pending = true;
        session.invalidate_history_read();
        session.result_poll.cancel();
        // Watch absence cannot identify dependent replies. Let dialogue history
        // revalidate the already loaded replies, including older pages.
        session.history_reply_floor = session
            .history_reply_floor
            .into_iter()
            .chain(session.conversation.oldest_readable_reply_seq())
            .min();
        self.load_history(index, None, cx);
    }

    pub(super) fn load_history(
        &mut self,
        index: usize,
        before: Option<i64>,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.sessions[index];
        let Some((client, id)) = s.remote.clone() else {
            return;
        };
        if s.history_loading
            || (client.personal && !client.personal_conversations && self.personal != Some(index))
        {
            return;
        }
        s.history_loading = true;
        let personal_conversations = client.personal_conversations;
        let known = s.conversation.newest_history_seq;
        let access_generation = s.result_poll.access_generation;
        let observation = s.conversation.begin_read();
        let generation = s.history_generation;
        let oldest = s.conversation.oldest_source_seq();
        let reply_floor = s.history_reply_floor;
        let task = cx.background_spawn(async move {
            let floor = known.into_iter().chain(oldest).chain(reply_floor).min();
            let mut pages = get_history_pages(&client, id, before, floor)?;
            if let Some(cursor) = before.filter(|_| oldest.is_some()) {
                // Keep the requested page disjoint from the revalidated range.
                let mut refreshed = get_history_pages(&client, id, None, floor)?;
                for page in &mut refreshed {
                    page.messages.retain(|row| row.seq >= cursor);
                }
                pages.extend(refreshed);
            }
            // An older-page read and its refresh must have the same grant. The
            // normal failure path hides obsolete sources until the next read.
            if pages
                .iter()
                .any(|page| page.binding_epoch != pages[0].binding_epoch)
            {
                return Err(SessionReadError::from(
                    "个人绑定发生变化，正在重新读取会话".to_owned(),
                ));
            }
            Ok::<_, SessionReadError>(pages)
        });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                let Some(response) =
                    s.complete_history_read(generation, access_generation, response)
                else {
                    return;
                };
                match response {
                    Ok(pages) => {
                        let was_ready = s.ready;
                        let latest = &pages[0];
                        if s.memory_binding_epoch != latest.binding_epoch {
                            s.memory = None;
                            s.memory_binding_epoch = latest.binding_epoch;
                        }
                        if !personal_conversations {
                            s.name.clone_from(&latest.name);
                        }
                        let reconnecting = s.history_error.take().is_some();
                        let reference_read = s.conversation.reference.get_target_in_history(&pages);
                        let refreshed_cursor = pages.last().and_then(|page| page.next_before);
                        if before.is_some() || known.is_none() {
                            s.conversation.next_before = latest.next_before;
                        }
                        if before.is_none() {
                            s.history_reply_floor = None;
                            s.ready = true;
                            s.conversation.newest_history_seq =
                                latest.messages.last().map(|m| m.seq).or(known);
                            if s.agent_layer.dialogue_adoption_pending {
                                // Retire overlapping result and source reads before reopening adoption.
                                s.invalidate_history_read();
                                s.result_poll.cancel();
                            }
                            s.agent_layer
                                .confirm_dialogue_drawings(s.conversation.chart_drawings(), &pages);
                        }
                        let source_loss = s.conversation.source_loss_revision;
                        for page in pages.into_iter().rev() {
                            for message in page.messages {
                                s.conversation
                                    .merge(Message::from_history(message, observation));
                            }
                        }
                        let removed_source = s.remove_unverified_sources(observation);
                        let lost_source =
                            removed_source || source_loss != s.conversation.source_loss_revision;
                        // Rebinding can expose older rows after a previously exhausted page.
                        if before.is_none()
                            && (refreshed_cursor.is_none()
                                || refreshed_cursor
                                    == s.conversation
                                        .messages
                                        .first()
                                        .and_then(|m| m.identity.as_ref())
                                        .map(|id| id.seq))
                        {
                            s.conversation.next_before = refreshed_cursor;
                        }
                        if reconnecting && app.current == index {
                            s.conversation.recheck_visible_results();
                        }
                        if personal_conversations
                            && before.is_none()
                            && app.current == index
                            && let Some(seq) = s.conversation.newest_history_seq
                        {
                            app.mark_personal_conversation_read(index, seq);
                        }
                        if lost_source {
                            app.revalidate_watch_sources(index, cx);
                        }
                        app.save_unavailable_drawings(index, cx);
                        app.reconcile_history_receipts(index, cx);
                        if !was_ready {
                            app.load_market(index, cx);
                        }
                        app.poll_results(index, cx);
                        app.reveal_dialogue_reference(index, reference_read, cx);
                        app.reveal_dialogue_source(index, cx);
                        app.reveal_study(index, cx);
                        if !was_ready || reconnecting {
                            app.poll_studies(index, true, cx);
                        }
                    }
                    Err(error) => {
                        let reading_reference = s.conversation.reference.is_loading();
                        if error.inaccessible {
                            s.invalidate_history_sources();
                        } else {
                            s.invalidate_history_sources_for_reconnect();
                        }
                        s.history_error = Some(error.message);
                        if error.inaccessible {
                            s.revoke_conversation_access();
                            if reading_reference {
                                s.conversation.reference =
                                    dialogue_reference::ReferenceNavigation::Notice(
                                        dialogue_reference::REFERENCE_ACCESS_LOST,
                                    );
                            }
                        }
                    }
                }
                if app.current == index {
                    // Invalidate cached plots before GPUI draws the updated timeline.
                    app.refresh_agent_layer(cx);
                }
                app.invalidate_timeline(index, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

fn get_history_pages(
    client: &Client,
    session: Uuid,
    before: Option<i64>,
    known: Option<i64>,
) -> Result<Vec<SessionPage>, SessionReadError> {
    let mut pages = vec![client.get_session_messages(session, before)?];
    // D01 exposes a backward cursor. Cross any gap to the last observed history seq.
    if before.is_none()
        && let Some(known) = known
    {
        while let Some(cursor) = pages
            .last()
            .and_then(|page| page.next_before)
            .filter(|cursor| *cursor > known)
        {
            pages.push(client.get_session_messages(session, Some(cursor))?);
        }
    }
    Ok(pages)
}

#[cfg(test)]
mod tests {
    use super::{HistoryRecheck, Market, MarketRequest, SessionReadError};
    use crate::{
        annotation::Instrument,
        api::{ChartKey, Interval},
        desktop::conversation::{Conversation, Message},
    };
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn watch_unavailable_only_pauses_sending_during_an_overlapping_history_recheck() {
        let page = |seq, text| {
            Ok(vec![
                serde_json::from_value(json!({
                    "schema_version":1, "session_ref":Uuid::nil(), "name":"BTC",
                    "messages":[{
                        "session_ref":Uuid::nil(), "event_ref":Uuid::from_u128(seq), "seq":seq,
                        "request_id":format!("request-{seq}"), "text":text,
                        "result":{"state":"reply", "text":"回答"}
                    }]
                }))
                .unwrap(),
            ])
        };
        for order in [[7, 8], [8, 7]] {
            let mut check = HistoryRecheck::default();
            let mut conversation = Conversation::default();
            assert!(!check.start_if_loading(false, 7));
            assert!(check.can_send(true));
            assert!(!check.can_send(false));
            assert!(check.start_if_loading(true, 7));
            assert!(!check.can_send(true));
            assert!(!check.start_if_loading(true, 8));
            for generation in order {
                let response = if generation == 7 {
                    page(1, "已失权的私下追问")
                } else {
                    page(2, "新鲜消息")
                };
                if let Some(pages) = check.complete_read(generation, 8, response) {
                    for row in pages.unwrap().into_iter().flat_map(|page| page.messages) {
                        conversation.merge(Message::from_history(row, generation));
                    }
                }
                assert_eq!(check.can_send(true), !conversation.messages.is_empty());
                assert!(
                    conversation
                        .messages
                        .iter()
                        .all(|row| row.text.as_deref() == Some("新鲜消息"))
                );
            }
            assert_eq!(conversation.messages.len(), 1);
            assert!(check.can_send(true));
        }
    }

    #[test]
    fn history_recheck_remains_pending_after_transport_failure_until_a_fresh_read() {
        let mut check = HistoryRecheck::default();
        assert!(check.start_if_loading(true, 7));
        let failure = SessionReadError {
            message: "timeout".into(),
            inaccessible: false,
        };
        assert!(check.complete_read(8, 8, Err(failure)).is_some());
        assert!(!check.can_send(true));
        assert!(check.complete_read(7, 9, Ok(vec![])).is_none());
        assert!(check.complete_read(9, 9, Ok(vec![])).is_some());
        assert!(check.can_send(true));
    }

    #[test]
    fn watch_unavailable_preserves_dialogue_denials_from_either_request() {
        let denial = || {
            Err(SessionReadError {
                message: "404".into(),
                inaccessible: true,
            })
        };
        for denied in [7, 8] {
            let mut check = HistoryRecheck::default();
            assert!(check.start_if_loading(true, 7));
            assert!(check.complete_read(6, 8, denial()).is_none());
            assert!(
                matches!(check.complete_read(denied, 8, denial()), Some(Err(error)) if error.inaccessible)
            );
            // The denial invalidates history and revokes readiness.
            assert!(check.complete_read(8, 9, Ok(vec![])).is_none());
            assert!(!check.can_send(false));
        }
    }

    #[test]
    fn only_the_current_market_request_can_complete_after_switching_away_and_back() {
        let sol = ChartKey::new(Instrument::Sol, Interval::M15);
        let first = MarketRequest {
            key: sol,
            id: Uuid::from_u128(1),
            access_generation: 10,
        };
        let retry = MarketRequest {
            id: Uuid::from_u128(2),
            ..first
        };
        let mut market = Market {
            key: ChartKey::default(),
            request: Some(first),
            ..Market::default()
        };
        assert!(!market.complete_request(first, 10));
        market.key = sol;
        market.request = Some(retry);
        assert!(!market.complete_request(first, 10));
        assert!(!market.complete_request(retry, 11));
        assert!(market.complete_request(retry, 10));
        assert!(!market.complete_request(retry, 10));
    }
}
