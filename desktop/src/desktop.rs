use crate::{
    annotation::{Annotation, Instrument},
    api::{ChartContext, ChartKey, Client, DialogueReference, Discussion, Interval, SessionSource},
    chart::Chart,
    palette::Palette,
};
use ely_core::forms::{InputEvent, TextInput};
use gpui::*;
use serde_json::json;
use std::collections::HashMap;
use uuid::Uuid;

mod activity;
mod agent_drawings;
pub(crate) mod appearance;
mod attachment;
mod browser;
mod chart_fills;
mod chart_pair;
mod chart_state;
mod chrome;
mod companions;
mod continuity;
mod conversation;
mod conversation_actions;
mod decision_review;
mod dialogue_reference;
mod dock;
mod evidence;
mod find;
mod generation_stop;
mod layout;
mod markdown;
mod markdown_view;
mod memory;
mod memory_source;
mod motion;
mod navigation;
mod online;
mod order_proposals;
mod overview;
mod plans;
mod progress;
// rustfmt cannot discover modules declared inside macros.
#[cfg(rustfmt)]
pub(crate) mod replay;
progress_replay!({
    pub(crate) mod replay;
});
mod research_skills;
mod resources;
mod result_poll;
mod selection;
mod settings;
mod state;
pub(crate) use state::state_root;
mod strong_text;
mod studies;
mod text_recovery;
mod timeline;
mod today;
pub(crate) mod tooltip;
mod trade_replay;
mod watch;
mod workspace;
mod workspace_follow;
mod workspace_sync;

use continuity::Continuity;
use conversation::{Conversation, Message};
pub(crate) use navigation::bind_navigation_keys;
use workspace::{Layout, Pane, Workspace};

enum SnapshotOrigin {
    Message(Uuid),
    Agent(usize),
    Linked(usize, HistoryLink),
    Watch(agent_drawings::DrawingKey),
}

enum HistoryLink {
    Watch(
        Uuid,
        crate::api::DialogueSource,
        crate::api::watch::SubmittedLine,
    ),
    Study(Uuid, u64),
}

struct HistoryChart {
    link: Option<HistoryLink>,
    watch_source: Option<agent_drawings::DrawingKey>,
    source: Option<(Uuid, u64)>,
    source_chart: Option<ChartKey>,
    message_event: Option<Uuid>,
    live_key: Option<ChartKey>,
    request: Uuid,
    mark: Option<Annotation>,
    as_of_ms: i64,
    window_cutoff_ms: i64,
    submitted_viewport: Option<(i64, i64)>,
    retry: Option<(Discussion, Option<Annotation>)>,
    chart: Option<Entity<Chart>>,
    error: Option<String>,
    watch_close: Option<watch::CloseView>,
}

enum SessionOrigin {
    Offline(&'static str),
    Online(Client, Uuid),
}

struct Session {
    name: String,
    navigation_id: String,
    dock: dock::Dock,
    navigation_activity: crate::api::SessionActivity,
    personal_archive_title: Option<String>,
    remote: Option<(Client, Uuid)>,
    watch: watch::WatchPanel,
    studies: studies::Studies,
    resource_exports: Vec<resources::StudyExport>,
    companions: companions::Companions,
    overview: Option<overview::Overview>,
    memory: Option<memory::Panel>,
    memory_binding_epoch: Option<Uuid>,
    today: today::Today,
    field: Entity<TextInput>,
    browser: browser::SessionBrowser,
    composer_size: layout::ComposerSize,
    input_history: Option<(layout::InputHistoryItem, u64)>,
    attachment: attachment::Attachment,
    find: find::ConversationFind,
    message_actions: conversation_actions::ConversationActions,
    chart: Option<Entity<Chart>>,
    history_chart: Option<HistoryChart>,
    conversation: Conversation,
    agent_layer: agent_drawings::AgentLayer,
    timeline: Entity<timeline::Timeline>,
    resume_composer_focus: bool,
    ready: bool,
    history_loading: bool,
    history_generation: u64,
    history_recheck: online::HistoryRecheck,
    history_reply_floor: Option<i64>,
    history_error: Option<String>,
    market: online::Market,
    offline_layouts: HashMap<ChartKey, workspace::WorkspaceLayout>,
    market_loading: bool,
    market_error: Option<String>,
    continuity: Continuity,
    result_poll: result_poll::ResultPoll,
    workspace_authority: workspace_follow::WorkspaceAuthority,
    workspace_sync: workspace_sync::WorkspaceSync,
    generation_stop: generation_stop::GenerationStop,
    text_recovery: text_recovery::TextRecoveryUi,
    error: Option<String>,
}

pub struct Desktop {
    sessions: Vec<Session>,
    personal: Option<usize>,
    source: memory_source::Navigation,
    overview_sessions: std::collections::HashSet<Uuid>,
    accounts: resources::Accounts,
    resource_read: Option<Uuid>,
    current: usize,
    focus: FocusHandle,
    prompt_stash: layout::PromptStash,
    settings_page: Option<settings::SettingsPage>,
    workspace: Workspace,
    dock_auto_hide: bool,
    workspace_follow: workspace_follow::WorkspaceFollow,
    decision_review: Option<decision_review::Review>,
    plans: Option<plans::Panel>,
    research_skill: Option<research_skills::Panel>,
    order_proposal: Option<order_proposals::Panel>,
    trade_replay: Option<trade_replay::TradeReplay>,
    fill_reads: chart_fills::FillReads,
    discovery: Option<Client>,
    navigation: navigation::Navigation,
    initial_discovery: bool,
    discovery_loading: bool,
    refresh_after_main_change: bool,
    discovery_error: Option<String>,
    watch_layer_port: Option<u16>,
    study_port: Option<u16>,
}

const MAX_ATTACHED: usize = 8;
const ATTACHMENT_LIMIT: &str = "每条消息最多附加 8 个标注";

fn build_request(
    text: &str,
    discussion: Option<&Discussion>,
    chart_context: Option<&ChartContext>,
    reply_to: Option<DialogueReference>,
) -> Result<serde_json::Value, String> {
    if text.encode_utf16().count() > attachment::LIMIT || text.contains('\0') {
        return Err("消息不能超过 4096 个 UTF-16 单元或含空字符".into());
    }
    let mut value = json!({"text":text});
    if let Some(discussion) = discussion {
        if discussion.annotations.len() > MAX_ATTACHED {
            return Err(ATTACHMENT_LIMIT.into());
        }
        value["discussion"] = json!(discussion);
    }
    if let Some(context) = chart_context {
        value["chart_context"] = json!(context);
    }
    if let Some(target) = reply_to {
        value["reply_to"] = json!(target);
    }
    Ok(value)
}

fn build_steer_request(text: &str, target: Uuid) -> Result<String, String> {
    let mut body = build_request(text, None, None, None)?;
    body["steer_event_ref"] = json!(target);
    Ok(body.to_string())
}

impl Desktop {
    fn empty(window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self {
            sessions: vec![],
            personal: None,
            source: Default::default(),
            overview_sessions: Default::default(),
            accounts: Default::default(),
            resource_read: None,
            current: 0,
            focus: cx.focus_handle(),
            prompt_stash: Default::default(),
            settings_page: None,
            workspace: Workspace::default(),
            dock_auto_hide: false,
            workspace_follow: workspace_follow::WorkspaceFollow::new(window),
            decision_review: None,
            plans: None,
            research_skill: None,
            order_proposal: None,
            trade_replay: None,
            fill_reads: chart_fills::FillReads::default(),
            discovery: None,
            navigation: navigation::Navigation::new(window, cx),
            initial_discovery: false,
            discovery_loading: false,
            refresh_after_main_change: false,
            discovery_error: None,
            watch_layer_port: None,
            study_port: None,
        }
    }

    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut app = Self::empty(window, cx);
        app.prompt_stash = layout::PromptStash::load();
        app.restore_sidebar_width();
        app.restore_dock_preferences();
        app.observe_workspace_activation(window, cx);
        cx.observe_window_appearance(window, |_, window, cx| {
            appearance::sync_system_appearance(window, cx);
        })
        .detach();
        let mut config_error = None;
        match Client::from_env() {
            Ok(Some((client, SessionSource::Configured(sessions)))) => {
                for id in sessions {
                    app.add_session(
                        format!("会话 {}", &id.to_string()[..8]),
                        SessionOrigin::Online(client.clone(), id),
                        window,
                        cx,
                    );
                }
            }
            Ok(Some((client, SessionSource::Discover))) => {
                app.discovery = Some(client);
                app.initial_discovery = true;
            }
            Ok(None) => (),
            Err(error) => config_error = Some(error),
        }
        app.add_session(
            "BTC 复盘".into(),
            SessionOrigin::Offline("btc-review"),
            window,
            cx,
        );
        app.add_session(
            "趋势讨论".into(),
            SessionOrigin::Offline("trend-discussion"),
            window,
            cx,
        );
        app.current = app.get_initial_session();
        window.focus(&app.focus, cx);
        if config_error.is_some() {
            app.sessions[app.current].error = config_error;
        }
        app.refresh_navigation_sessions(window, cx);
        app.load_session(app.current, cx);
        app.show_pinned_dock(window, cx);
        app.start_refresh(window, cx);
        let desktop = cx.weak_entity();
        window.on_window_should_close(cx, move |_, cx| {
            let _ = desktop.update(cx, |app, cx| app.flush_drafts(cx));
            true
        });
        cx.on_app_quit(|app, cx| {
            app.flush_drafts(cx);
            std::future::ready(())
        })
        .detach();
        app
    }

    fn add_session(
        &mut self,
        name: String,
        origin: SessionOrigin,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let index = self.sessions.len();
        self.insert_session(name, origin, window, cx);
        self.restore_dock_pin(index);
        self.restore_export_records(index);
        self.load_draft(index, cx);
    }

    fn insert_session(
        &mut self,
        name: String,
        origin: SessionOrigin,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let index = self.sessions.len();
        let (navigation_id, remote, continuity, error) = match origin {
            SessionOrigin::Offline(key) => {
                let (continuity, error) = Continuity::open_offline(key);
                (format!("offline:{key}"), None, continuity, error)
            }
            SessionOrigin::Online(client, id) => (
                client.scope(id),
                Some((client, id)),
                Continuity::Unloaded,
                None,
            ),
        };
        let local = remote.is_none();
        let field = cx.new(|cx| {
            let mut field = TextInput::new(window, cx)
                .multi_line(layout::COMPOSER_ROWS.0, layout::COMPOSER_ROWS.1)
                .label("输入消息")
                .placeholder(if local {
                    "写下讨论内容"
                } else {
                    "输入消息"
                });
            field.set_disabled(!local, cx);
            if let Some(draft) = continuity.draft() {
                field.set_text(draft.data.draft.text.clone(), cx);
            }
            field
        });
        cx.observe(&field, move |app, field, cx| {
            app.prompt_stash
                .close_if_edited(index, field.read(cx).edits().0);
            app.sync_draft(index, cx);
            cx.notify();
        })
        .detach();
        let chart = local.then(|| Self::create_chart(Chart::example(), Some(index), cx));
        let market = chart
            .as_ref()
            .map_or_else(online::Market::default, online::Market::offline);
        let desktop = cx.weak_entity();
        let index = self.sessions.len();
        let timeline = cx.new(|_| timeline::Timeline::new(desktop, index));
        let find = find::ConversationFind::new(index, window, cx);
        let companions = companions::Companions::new(index, window, cx);
        self.sessions.push(Session {
            name,
            navigation_id,
            dock: Default::default(),
            navigation_activity: Default::default(),
            personal_archive_title: None,
            remote,
            watch: watch::WatchPanel::default(),
            studies: Default::default(),
            resource_exports: Vec::new(),
            companions,
            overview: None,
            memory: None,
            memory_binding_epoch: None,
            today: Default::default(),
            field,
            browser: Default::default(),
            composer_size: Default::default(),
            input_history: None,
            attachment: Default::default(),
            find,
            message_actions: conversation_actions::ConversationActions::default(),
            chart,
            history_chart: None,
            conversation: Conversation::default(),
            agent_layer: agent_drawings::AgentLayer::default(),
            timeline,
            resume_composer_focus: false,
            ready: local,
            history_loading: false,
            history_generation: 0,
            history_recheck: Default::default(),
            history_reply_floor: None,
            history_error: None,
            market,
            offline_layouts: HashMap::new(),
            market_loading: false,
            market_error: None,
            result_poll: result_poll::ResultPoll::default(),
            workspace_authority: Default::default(),
            workspace_sync: Default::default(),
            generation_stop: generation_stop::GenerationStop::default(),
            text_recovery: Default::default(),
            continuity,
            error,
        });
    }

    fn create_chart(
        chart: Chart,
        draft_session: Option<usize>,
        cx: &mut Context<Self>,
    ) -> Entity<Chart> {
        let entity = cx.new(|_| chart);
        cx.subscribe(
            &entity,
            |app, chart, event: &crate::chart::AgentMarkClicked, cx| {
                app.select_agent_mark(&chart, event.0, event.1, cx);
            },
        )
        .detach();
        cx.subscribe(
            &entity,
            |app, chart, _: &crate::chart::ChartActivated, cx| {
                app.activate_pair_chart(&chart, cx);
            },
        )
        .detach();
        cx.subscribe(
            &entity,
            |app, chart, event: &crate::chart::ChartPointer, cx| {
                app.sync_pair_pointer(&chart, event.0, cx);
            },
        )
        .detach();
        cx.observe(&entity, move |app, _, cx| {
            if let Some(index) = draft_session {
                app.sync_draft(index, cx);
            }
            cx.notify();
        })
        .detach();
        entity
    }

    fn cancel_chart_interaction(&self, cx: &mut Context<Self>) {
        let session = &self.sessions[self.current];
        if let Some(chart) = session.visible_chart() {
            chart.update(cx, |c, cx| {
                c.cancel();
                cx.notify();
            });
        }
    }

    fn select_session(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if index == self.current || self.is_navigation_revoked(index) {
            return;
        }
        if !self.is_navigation_revoked(self.current) {
            self.navigation.record_session_switch(self.current);
        }
        self.activate_session(index, window, cx);
    }

    fn activate_session(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        self.cancel_session_creation_selection();
        self.source = Default::default();
        self.cancel_chart_interaction(cx);
        self.sync_workspace(cx);
        self.close_watch_candles(cx);
        self.clear_pair_pointer(cx);
        let previous = &mut self.sessions[self.current];
        previous.cancel_market_requests(cx);
        self.trade_replay = None;
        previous.watch.deactivate();
        previous.conversation.reference = Default::default();
        self.decision_review = None;
        self.plans = None;
        self.order_proposal = None;
        self.research_skill = None;
        previous.reset_studies_for_session_switch();
        if previous.remote.is_some() {
            previous.invalidate_history_sources();
        }
        previous.prune_history();
        previous.agent_layer.clear_watch_source();
        previous.resume_composer_focus = previous.field.read(cx).focus().is_focused(window)
            || self.navigation.was_focused(previous.field.read(cx).focus());
        previous.find.resume_focus = previous.find.field.read(cx).focus().is_focused(window)
            || self
                .navigation
                .was_focused(previous.find.field.read(cx).focus());
        previous.message_actions.resume_draft_focus =
            previous.message_actions.draft_field().is_some_and(|field| {
                let focus = field.read(cx).focus();
                focus.is_focused(window) || self.navigation.was_focused(focus)
            });
        previous.result_poll.cancel();
        previous.text_recovery.clear_confirmation();
        previous.agent_layer.cancel_reveal();
        self.remeasure_text_recovery(self.current, cx);
        self.current = index;
        self.record_active_session();
        self.sessions[index].watch.activate();
        self.restore_workspace(index, cx);
        self.show_pinned_dock(window, cx);
        self.sessions[index].conversation.recheck_visible_results();
        let session = &self.sessions[index];
        let chat_visible =
            self.workspace.layout(window.viewport_size().width) != Layout::Single(Pane::Chart);
        let focus = if chat_visible && session.find.open && session.find.resume_focus {
            session.find.field.read(cx).focus()
        } else if chat_visible
            && session.message_actions.resume_draft_focus
            && let Some(field) = session.message_actions.draft_field()
        {
            field.read(cx).focus()
        } else if self.workspace.is_composer_visible() && session.resume_composer_focus {
            session.field.read(cx).focus()
        } else {
            &self.focus
        };
        window.focus(&focus.clone(), cx);
        self.load_session(index, cx);
        cx.notify();
    }

    fn select_pane(&mut self, pane: Pane, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        self.cancel_chart_interaction(cx);
        self.clear_pair_pointer(cx);
        self.workspace.select_pane(pane);
        cx.notify();
    }

    fn open_snapshot(
        &mut self,
        index: usize,
        event: Uuid,
        discussion: Discussion,
        annotation_index: usize,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        self.open_sourced_snapshot(
            index,
            SnapshotOrigin::Message(event),
            discussion,
            annotation_index,
            window,
            cx,
        );
    }

    fn open_sourced_snapshot(
        &mut self,
        index: usize,
        origin: SnapshotOrigin,
        discussion: Discussion,
        annotation_index: usize,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        self.take_over_workspace(cx);
        self.cancel_chart_interaction(cx);
        self.clear_pair_pointer(cx);
        self.close_watch_candles(cx);
        let session = &mut self.sessions[index];
        let (row, watch_source, link, submitted_event) = match origin {
            SnapshotOrigin::Message(event) => {
                let Some(row) = session.conversation.messages.iter().position(|message| {
                    message.id() == event && message.discussion.as_ref() == Some(&discussion)
                }) else {
                    return;
                };
                (Some(row), None, None, Some(event))
            }
            SnapshotOrigin::Agent(row) => (Some(row), None, None, None),
            SnapshotOrigin::Linked(row, link) => {
                let event = match &link {
                    HistoryLink::Study(event, _) => Some(*event),
                    HistoryLink::Watch(..) => None,
                };
                (Some(row), None, Some(link), event)
            }
            SnapshotOrigin::Watch(key) => (None, Some(key), None, None),
        };
        let message = row.and_then(|row| session.conversation.messages.get(row));
        let submitted_viewport = message
            .filter(|message| {
                Some(message.id()) == submitted_event
                    && message.discussion.as_ref() == Some(&discussion)
            })
            .and_then(|message| message.submitted_viewport);
        let mark = discussion.annotations[annotation_index];
        let original = session
            .conversation
            .original_annotation(&discussion, annotation_index);
        let request = Uuid::new_v4();
        let key = discussion
            .supported_key()
            .filter(|key| mark.is_valid_for(key.instrument));
        let (chart, error) = match (key, session.remote.is_some()) {
            (None, _) => (None, Some("无法读取该市场或周期的历史行情".into())),
            (Some(_), true) => (None, None),
            (Some(key), false) => {
                match session.local_snapshot(key, discussion.as_of_ms, mark, cx) {
                    Ok(chart) => (Some(Self::create_chart(chart, None, cx)), None),
                    Err(error) => (None, Some(error)),
                }
            }
        };
        let live_key = session
            .history_chart
            .as_ref()
            .map(|snapshot| snapshot.live_key)
            .unwrap_or_else(|| session.chart.as_ref().and_then(|c| c.read(cx).market_key()));
        session.history_chart = Some(HistoryChart {
            watch_source,
            source: discussion
                .adjustments
                .iter()
                .find(|a| a.annotation_index == annotation_index)
                .map(|a| (a.drawing_ref, a.revision)),
            source_chart: None,
            link,
            message_event: message.map(Message::id),
            live_key,
            request,
            mark: Some(mark),
            as_of_ms: discussion.as_of_ms,
            window_cutoff_ms: discussion.as_of_ms,
            submitted_viewport,
            retry: None,
            chart,
            error,
            watch_close: None,
        });
        let width = window.viewport_size().width;
        // Keep the reader's logical top row when reflowing long history. Only the
        // live tail needs compensation to keep the clicked attachment visible.
        if let Some(row) = row
            && self.workspace.is_wide(width)
            && self.workspace.layout(width) == Layout::Single(Pane::Chat)
            && session.conversation.scroll.is_following_tail()
        {
            let scroll = session.conversation.scroll.clone();
            let top = scroll.bounds_for_item(row).map(|rect| rect.top());
            let desktop = cx.entity().downgrade();
            window.on_next_frame(move |window, _| {
                window.on_next_frame(move |_, cx| {
                    let _ = desktop.update(cx, |app, cx| {
                        if app.current != index
                            || !app.sessions[index]
                                .history_chart
                                .as_ref()
                                .is_some_and(|h| h.request == request)
                        {
                            return;
                        }
                        if let (Some(y), Some(bounds)) = (top, scroll.bounds_for_item(row)) {
                            scroll.scroll_by(bounds.top() - y);
                        } else {
                            scroll.scroll_to_reveal_item(row);
                        }
                        cx.notify();
                    });
                });
            });
        }
        session.dock.tab = dock::Tab::Chart;
        session.watch.open = false;
        self.workspace.show_history(width);
        cx.notify();
        if session.remote.is_some() && key.is_some() {
            self.load_snapshot(request, discussion, original, cx);
        }
    }

    fn retry_snapshot(&mut self, request: Uuid, cx: &mut Context<Self>) {
        let Some(snapshot) = self.sessions[self.current]
            .history_chart
            .as_mut()
            .filter(|snapshot| snapshot.request == request)
        else {
            return;
        };
        if let Some((discussion, original)) = snapshot.retry.take() {
            snapshot.error = None;
            self.load_snapshot(request, discussion, original, cx);
            cx.notify();
        }
    }

    fn load_snapshot(
        &mut self,
        request: Uuid,
        discussion: Discussion,
        original: Option<Annotation>,
        cx: &mut Context<Self>,
    ) {
        let index = self.current;
        let session = &self.sessions[index];
        let (Some((client, _)), Some(key), Some(snapshot)) = (
            session.remote.clone(),
            discussion.supported_key(),
            session
                .history_chart
                .as_ref()
                .filter(|s| s.request == request),
        ) else {
            return;
        };
        let Some(mark) = snapshot.mark else {
            return;
        };
        let viewport = snapshot.submitted_viewport;
        let task = cx.background_spawn(async move {
            let result = client.get_snapshot_candles(&discussion, mark, viewport);
            (result, discussion)
        });
        cx.spawn(async move |this, cx| {
            let (response, discussion) = task.await;
            let _ = this.update(cx, |app, cx| {
                let zone = app.sessions[index]
                    .chart
                    .as_ref()
                    .map(|chart| chart.read(cx).time_zone().clone());
                let Some(snapshot) = app.sessions[index]
                    .history_chart
                    .as_mut()
                    .filter(|s| s.request == request)
                else {
                    return;
                };
                match response {
                    Ok((history, viewport)) => {
                        snapshot.window_cutoff_ms = history.as_of_ms;
                        let mut chart = Chart::from_candle_history(key, history);
                        if let Some(zone) = zone {
                            chart.set_time_zone(zone);
                        }
                        chart.as_of_ms = snapshot.as_of_ms;
                        chart.history_original = original;
                        chart.locate_snapshot(mark, viewport);
                        snapshot.chart = Some(Self::create_chart(chart, None, cx));
                        snapshot.error = None;
                    }
                    Err(error) => {
                        snapshot.error = Some(error);
                        snapshot.retry = Some((discussion, original));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn restore_chart(&mut self, cx: &mut Context<Self>) {
        self.take_over_workspace(cx);
        if self.close_watch_candles(cx) {
            return;
        }
        let session = &mut self.sessions[self.current];
        if let Some(snapshot) = session.history_chart.take()
            && let Some(key) = session.chart.as_ref().and_then(|c| c.read(cx).market_key())
            && snapshot.live_key != Some(key)
        {
            self.restore_market_workspace(self.current, key);
        }
        cx.notify();
    }

    fn get_steer_target(&self, cx: &App) -> Option<Uuid> {
        let s = &self.sessions[self.current];
        let field = s.field.read(cx);
        let target = s.stoppable_input()?;
        (self.can_edit_visible_composer()
            && s.history_recheck.can_send(s.ready)
            && !field.edits().1
            && !field.committed().trim().is_empty()
            && matches!(s.attachment, attachment::Attachment::Empty)
            && s.draft_reference().is_none()
            && s.http_quotes().is_empty()
            && s.draft_discussion(cx).is_none())
        .then_some(target.event_ref)
    }

    fn send_steer(&mut self, index: usize, target: Uuid, cx: &mut Context<Self>) {
        if self.current != index {
            return;
        }
        let request = if self.get_steer_target(cx) == Some(target) {
            let text = self.sessions[index].field.read(cx).committed().trim();
            build_steer_request(text, target)
        } else {
            Err("当前回复已无法插话，草稿已保留".into())
        };
        match request {
            Ok(body) => self.queue_submission(index, body, cx),
            Err(error) => {
                self.sessions[index].error = Some(error);
                cx.notify();
            }
        }
    }

    fn send(&mut self, window: &Window, cx: &mut Context<Self>) {
        let index = self.current;
        if self.is_shared_personal_archive(index) {
            return;
        }
        let layout = self.workspace.layout(window.viewport_size().width);
        let s = &mut self.sessions[index];
        if !s.continuity.can_edit()
            || !s.history_recheck.can_send(s.ready)
            || s.field.read(cx).edits().1
        {
            return;
        }
        let mut discussion = s.draft_discussion(cx);
        if let Some(discussion) = &mut discussion {
            if s.workspace_source_changed(cx) {
                s.error = Some("标注原稿版本已变，草稿已保留。请重新选择原稿或移除该附件。".into());
                cx.notify();
                return;
            }
            s.conversation.remove_unavailable_adjustments(discussion);
        }
        let reply_to = s.draft_reference();
        if let Some(target) = reply_to
            && let Some(error) = if discussion.is_some() {
                s.get_quoted_discussion_block(target)
            } else {
                s.get_unavailable_reference_block(target)
            }
        {
            s.error = Some(error.into());
            cx.notify();
            return;
        }
        let mut text = s.field.read(cx).committed().trim().to_owned();
        let mut quoted_text = text.clone();
        if let Err(error) = s.append_http_quotes(&mut quoted_text) {
            s.error = Some(error.into());
            cx.notify();
            return;
        }
        if s.attachment.is_full() {
            if s.remote.is_none() || s.is_personal() || discussion.is_some() {
                return;
            }
            match s.attachment.full_request(&text, &quoted_text, reply_to) {
                Ok(body) => self.queue_submission(index, body, cx),
                Err(error) => {
                    s.error = Some(error);
                    cx.notify();
                }
            }
            return;
        }
        if !s.attachment.append_confirmed(&mut text) {
            return;
        }
        if !s.http_quotes().is_empty() {
            let original_len = s.field.read(cx).committed().trim().len();
            text.insert_str(original_len, &quoted_text[original_len..]);
        }
        if text.is_empty() {
            if discussion.is_none() {
                return;
            }
            text = "请分析图中标注，仅供讨论。".into();
        }
        let chart_context = s.get_chart_context(layout, discussion.as_ref(), cx);
        let mut body =
            match build_request(&text, discussion.as_ref(), chart_context.as_ref(), reply_to) {
                Ok(body) => body,
                Err(error) => {
                    s.error = Some(error);
                    cx.notify();
                    return;
                }
            };
        if let Some(viewport) = &chart_context
            && s.draft_chart(cx)
                .is_none_or(|chart| s.chart.as_ref() == Some(chart))
            && let Some((client, _)) = s.remote.as_ref()
            && self.watch_layer_port == Some(client.port)
            && let Some(layer) = s.watch_layer_hint(viewport, reply_to, cx)
        {
            body["watch_layer"] = layer;
        }
        if s.remote.is_some() {
            self.queue_submission(index, body.to_string(), cx);
        } else {
            let input = (discussion.is_none()
                && matches!(s.attachment, attachment::Attachment::Empty))
            .then(|| text.clone());
            s.attachment = Default::default();
            s.clear_local_draft(cx);
            s.composer_size.reset();
            s.input_history = None;
            s.conversation
                .insert_local(Message::local(text, discussion));
            if let Some(input) = input {
                self.record_offline_input(index, input, cx);
            }
            self.invalidate_timeline(index, cx);
            self.workspace.select_pane(Pane::Chat);
            let now = jiff::Timestamp::now().as_millisecond();
            self.record_navigation_activity(index, now);
            cx.notify();
        }
    }
}

impl Session {
    fn is_personal(&self) -> bool {
        self.remote
            .as_ref()
            .is_some_and(|(client, _)| client.personal)
    }

    fn get_chart_context(
        &self,
        layout: Layout,
        discussion: Option<&Discussion>,
        cx: &App,
    ) -> Option<ChartContext> {
        if self.is_personal()
            || self.remote.is_none()
            || self.history_chart.is_some()
            || self.studies.analysis_open()
            || layout == Layout::Single(Pane::Chat)
        {
            return None;
        }
        // A pending request leaves the previous chart visible. Bind the message to that chart.
        let chart = if discussion.is_some() {
            self.draft_chart(cx)?
        } else {
            self.chart.as_ref()?
        }
        .read(cx);
        let key = chart.market_key()?;
        // The latest candle may postdate the attachment, including for an unquoted draft.
        let as_of_ms = discussion.map_or(chart.as_of_ms, |d| d.as_of_ms);
        ChartContext::new(key, as_of_ms, chart.visible_range_ms())
    }

    fn visible_chart(&self) -> Option<&Entity<Chart>> {
        match &self.history_chart {
            Some(snapshot) => snapshot.chart.as_ref(),
            None => self.chart.as_ref().or_else(|| self.market_preview()),
        }
    }

    fn local_snapshot(
        &self,
        key: ChartKey,
        as_of_ms: i64,
        mark: Annotation,
        cx: &App,
    ) -> Result<Chart, String> {
        let current = self
            .market
            .cached_chart(key)
            .ok_or_else(|| "没有该标的和周期的本地示例行情".to_owned())?
            .read(cx);
        let bars: Vec<_> = current
            .bars
            .iter()
            .take_while(|bar| bar.time.as_millisecond() + key.interval.ms() <= as_of_ms)
            .cloned()
            .collect();
        if bars.is_empty() {
            return Err("该截止时间没有已收盘的本地 K 线".into());
        }
        let mut chart = Chart::new_market_chart(key, bars, as_of_ms);
        chart.set_time_zone(current.time_zone().clone());
        chart.locate(mark);
        Ok(chart)
    }

    fn clear_local_draft(&mut self, cx: &mut Context<Desktop>) {
        self.error = None;
        if let Some(chart) = self.draft_chart(cx) {
            chart.update(cx, |c, cx| {
                c.drawings.clear_attachments();
                c.cancel();
                cx.notify();
            });
        }
        self.field.update(cx, |f, cx| f.set_text("", cx));
    }
}

window_replay_fixture!(Desktop);

#[cfg(test)]
mod quoted_discussion_tests;

#[cfg(test)]
mod tests {
    use super::{ChartContext, ChartKey, Discussion, Interval, build_request};
    use crate::annotation::{Annotation, Direction, Instrument, Price};
    #[test]
    fn mark_is_a_structured_discussion_not_an_order() {
        let mark = Annotation::Position(crate::annotation::Position {
            direction: Direction::Short,
            start_ms: 1_770_000_000_000,
            end_ms: 1_770_003_600_000,
            entry: Price::from_dollars(94500),
            take_profit: Price::from_dollars(93100),
            stop_loss: Price::from_dollars(95200),
        });
        let discussion = Discussion::btc(1_770_003_600_000, vec![mark]);
        let body = build_request("分析", Some(&discussion), None, None).unwrap();
        let d = &body["discussion"];
        assert_eq!(d["venue"], "hyperliquid");
        assert_eq!(d["instrument"], "BTC");
        assert_eq!(d["interval"], "1h");
        assert_eq!(d["annotations"][0]["direction"], "short");
        assert_eq!(d["annotations"][0]["entry"], "94500");
        assert_eq!(d["annotations"][0]["take_profit"], "93100");
        assert_eq!(d["annotations"][0]["stop_loss"], "95200");
        let oversized = Discussion::btc(1, vec![mark; 9]);
        assert!(build_request("讨论", Some(&oversized), None, None).is_err());
        assert_eq!(
            build_request("你好", None, None, None).unwrap(),
            serde_json::json!({"text":"你好"})
        );
    }

    #[test]
    fn visible_chart_context_is_separate_from_user_attachments() {
        let chart = ChartContext::new(
            ChartKey::new(Instrument::Sol, Interval::M15),
            1_770_003_600_000,
            (1_770_000_000_000, 1_770_004_500_000),
        )
        .unwrap();
        let body = build_request("分析当前图", None, Some(&chart), None).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "text":"分析当前图", "chart_context": {
                    "instrument":"SOL", "interval":"15m", "as_of_ms":1_770_003_600_000_i64,
                    "visible_from_ms":1_770_000_000_000_i64, "visible_to_ms":1_770_004_500_000_i64,
                }
            })
        );
    }
}
