use super::*;
use std::cmp::Reverse;

mod archive;
mod create;
mod resize;
mod store;
mod toolbar;
mod view;

use store::{NavigationState, NavigationStore, SessionMetadata};

actions!(
    desktop_navigation,
    [
        SearchSessions,
        ReturnToConversation,
        CloseNavigation,
        LocateSession,
        SwitchRecentSession,
        NavigationHelp,
        FirstResult,
        LastResult,
        PreviousPage,
        NextPage,
        PreviousSession,
        NextSession,
        ToggleFavorite,
        TogglePin,
        RenameSession
    ]
);

pub(crate) fn bind_navigation_keys(cx: &mut App) {
    toolbar::bind_keys(cx);
    cx.bind_keys([KeyBinding::new(
        "cmd-alt-f",
        dock::ToggleDockFill,
        Some("HrafnDesktop"),
    )]);
    cx.bind_keys([
        KeyBinding::new("cmd-j", LocateSession, Some("HrafnDesktop")),
        KeyBinding::new("cmd-shift-j", dock::OpenBrowser, Some("HrafnDesktop")),
        KeyBinding::new("ctrl-tab", SwitchRecentSession, Some("HrafnDesktop")),
        KeyBinding::new("cmd-/", NavigationHelp, Some("HrafnDesktop")),
        KeyBinding::new("cmd-up", FirstResult, Some("SessionSearch > ElyInput")),
        KeyBinding::new("cmd-down", LastResult, Some("SessionSearch > ElyInput")),
        KeyBinding::new("pageup", PreviousPage, Some("SessionSearch > ElyInput")),
        KeyBinding::new("pagedown", NextPage, Some("SessionSearch > ElyInput")),
        KeyBinding::new("cmd-d", ToggleFavorite, Some("HrafnDesktop")),
        KeyBinding::new("cmd-shift-p", TogglePin, Some("HrafnDesktop")),
        KeyBinding::new("cmd-shift-r", RenameSession, Some("HrafnDesktop")),
        KeyBinding::new("cmd-k", SearchSessions, Some("HrafnDesktop")),
        KeyBinding::new("cmd-l", ReturnToConversation, Some("HrafnDesktop")),
        KeyBinding::new("escape", CloseNavigation, Some("SessionNavigation")),
        KeyBinding::new(
            "escape",
            CloseNavigation,
            Some("SessionNavigation > ElyInput"),
        ),
        KeyBinding::new("up", PreviousSession, Some("SessionSearch > ElyInput")),
        KeyBinding::new("down", NextSession, Some("SessionSearch > ElyInput")),
    ]);
}

#[derive(Default, PartialEq, Clone)]
enum Filter {
    #[default]
    All,
    Favorites,
    Unread,
    Running,
    Awaiting,
    Pinned,
    Ungrouped,
    Group(String),
}

impl Filter {
    fn label(&self) -> &str {
        match self {
            Self::All => "全部",
            Self::Favorites => "收藏",
            Self::Unread => "未读",
            Self::Running => "运行中",
            Self::Awaiting => "待确认",
            Self::Pinned => "置顶",
            Self::Ungrouped => "未分组",
            Self::Group(name) => name,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct PersonalMainChange {
    archive: uuid::Uuid,
    restore: Option<uuid::Uuid>,
}

pub(super) struct Navigation {
    filter: Filter,
    creating_group: bool,
    pending_personal: Option<uuid::Uuid>,
    personal_change_pending: bool,
    personal_change_error: Option<String>,
    revoked: std::collections::HashSet<usize>,
    store: Option<NavigationStore>,
    data: NavigationState,
    error: Option<&'static str>,
    query: Entity<TextInput>,
    observed_query: String,
    rename_field: Entity<TextInput>,
    searching: bool,
    toolbar_feedback: toolbar::ToolbarFeedback,
    archived: bool,
    notices: archive::ArchiveNotices,
    cursor: Option<usize>,
    recent: Vec<usize>,
    expanded_sections: std::collections::HashSet<String>,
    history: toolbar::History,
    creation: create::Creation,
    creation_group: Option<String>,
    reveal_current: std::cell::Cell<bool>,
    show_help: bool,
    scroll: ScrollHandle,
    results_scroll: ScrollHandle,
    pub(super) resize_origin: Option<Pixels>,
    return_focus: Option<FocusHandle>,
    renaming: Option<usize>,
    rename_focus: Option<FocusHandle>,
}

impl Navigation {
    pub(super) fn has_overlay(&self) -> bool {
        self.searching || self.renaming.is_some()
    }

    pub(super) fn new(window: &mut Window, cx: &mut Context<Desktop>) -> Self {
        let (store, data, error) =
            match state::state_root().and_then(|root| NavigationStore::open(&root)) {
                Ok((store, data)) => (Some(store), data, None),
                Err(_) => (
                    None,
                    NavigationState::default(),
                    Some("无法读取本机会话设置"),
                ),
            };
        cx.observe_window_activation(window, |app, window, cx| {
            if !window.is_window_active() {
                app.navigation.toolbar_feedback.suspend();
                cx.notify();
            }
        })
        .detach();
        let query = cx.new(|cx| {
            TextInput::new(window, cx)
                .label("搜索会话")
                .placeholder("搜索会话")
        });
        let rename_field = cx.new(|cx| {
            TextInput::new(window, cx)
                .label("名称")
                .placeholder("输入名称")
        });
        cx.observe(&query, |app, query, cx| {
            let query = query.read(cx).text();
            if query != app.navigation.observed_query {
                app.navigation.observed_query = query.to_owned();
                if app.navigation.searching {
                    app.navigation.cursor = None;
                    app.navigation
                        .results_scroll
                        .set_offset(point(px(0.), px(0.)));
                }
                cx.notify();
            }
        })
        .detach();
        cx.subscribe_in(&query, window, |app, _, event: &InputEvent, window, cx| {
            if *event == InputEvent::Submit {
                app.open_search_result(window, cx);
            }
        })
        .detach();
        cx.subscribe_in(
            &rename_field,
            window,
            |app, _, event: &InputEvent, window, cx| {
                if *event == InputEvent::Submit {
                    app.save_session_name(window, cx);
                }
            },
        )
        .detach();
        Self {
            store,
            data,
            error,
            query,
            filter: Filter::All,
            creating_group: false,
            pending_personal: None,
            notices: archive::ArchiveNotices::default(),
            personal_change_pending: false,
            personal_change_error: None,
            revoked: Default::default(),
            observed_query: String::new(),
            rename_field,
            searching: false,
            toolbar_feedback: Default::default(),
            archived: false,
            cursor: None,
            recent: Vec::new(),
            expanded_sections: Default::default(),
            history: Default::default(),
            creation: Default::default(),
            creation_group: None,
            reveal_current: std::cell::Cell::new(true),
            show_help: false,
            scroll: ScrollHandle::new(),
            results_scroll: ScrollHandle::new(),
            resize_origin: None,
            return_focus: None,
            renaming: None,
            rename_focus: None,
        }
    }

    pub(super) fn record_session_switch(&mut self, previous: usize) {
        self.history.visit(previous);
        self.remember_session(previous);
    }

    fn remember_session(&mut self, previous: usize) {
        self.recent.retain(|&i| i != previous);
        self.recent.push(previous);
        self.reveal_current.set(true);
    }

    pub(super) fn was_focused(&self, focus: &FocusHandle) -> bool {
        self.return_focus.as_ref() == Some(focus)
    }

    fn update_session(&mut self, id: &str, update: impl FnOnce(&mut SessionMetadata)) -> bool {
        self.update(|data| update(data.sessions.entry(id.to_owned()).or_default()))
    }

    fn update(&mut self, update: impl FnOnce(&mut NavigationState)) -> bool {
        let Some(store) = &self.store else {
            return false;
        };
        match store.update(update) {
            Ok(data) => {
                self.data = data;
                self.error = None;
                true
            }
            Err(_) => {
                self.error = Some("未能保存本机会话设置，请重试");
                false
            }
        }
    }
}

impl Desktop {
    pub(super) fn restore_dock_preferences(&mut self) {
        self.dock_auto_hide = self.navigation.data.dock_auto_hide;
        self.workspace_follow.enabled = !self.navigation.data.workspace_follow_disabled;
    }

    pub(super) fn save_dock_preferences(&mut self) {
        let follow = self.workspace_following();
        let hide = self.dock_auto_hide;
        self.navigation.update(|data| {
            data.dock_auto_hide = hide;
            data.workspace_follow_disabled = !follow;
        });
    }

    pub(super) fn restore_export_records(&mut self, index: usize) {
        if let Some(entry) = self.navigation_metadata(index) {
            self.sessions[index].resource_exports = entry.study_exports.clone();
        }
    }

    pub(super) fn save_export_record(&mut self, index: usize, export: resources::StudyExport) {
        let key = self.navigation_key(index).into_owned();
        self.navigation.update_session(&key, |entry| {
            entry
                .study_exports
                .retain(|item| !item.same_source(&export));
            entry.study_exports.push(export);
        });
    }

    pub(super) fn get_pinned_dock(&self, index: usize) -> Option<&str> {
        self.navigation_metadata(index)?.pinned_dock.as_deref()
    }

    pub(super) fn save_pinned_dock(&mut self, tab: Option<&str>) {
        let key = self.navigation_key(self.current).into_owned();
        if self.get_pinned_dock(self.current) != tab {
            self.navigation
                .update_session(&key, |entry| entry.pinned_dock = tab.map(str::to_owned));
        }
    }

    pub(super) fn record_active_session(&mut self) {
        self.navigation.pending_personal = None;
        if self.is_session_archived(self.current) {
            return;
        }
        let session = &self.sessions[self.current];
        if let Some((client, id)) = &session.remote {
            let discovery = self.discovery.is_some();
            let saved = if discovery {
                &self.navigation.data.last_open
            } else {
                &self.navigation.data.configured_open
            };
            if saved.get(&client.port) != Some(id) {
                self.navigation.update(|data| {
                    let saved = if discovery {
                        &mut data.last_open
                    } else {
                        &mut data.configured_open
                    };
                    saved.insert(client.port, *id);
                });
            }
        } else if self.discovery.is_none() && self.sessions.iter().all(|s| s.remote.is_none()) {
            self.navigation
                .update(|data| data.offline_open = Some(session.navigation_id.clone()));
        }
    }

    pub(super) fn get_initial_session(&mut self) -> usize {
        let mut visible = self
            .sessions
            .iter()
            .enumerate()
            .filter(|(i, _)| !self.is_session_archived(*i));
        let fallback = visible.clone().next().map_or(0, |(i, _)| i);
        if self.discovery.is_some() {
            return fallback;
        }
        if let Some((client, _)) = &self.sessions[0].remote {
            if let Some(&saved) = self.navigation.data.configured_open.get(&client.port) {
                if let Some((index, _)) =
                    visible.find(|(_, s)| s.remote.as_ref().is_some_and(|(_, id)| *id == saved))
                {
                    return index;
                }
                // Personal is advertised asynchronously, even with a configured trading list.
                self.navigation.pending_personal = Some(saved);
            }
            return fallback;
        }
        visible
            .find(|(_, s)| Some(&s.navigation_id) == self.navigation.data.offline_open.as_ref())
            .map_or(fallback, |(i, _)| i)
    }

    pub(super) fn restore_configured_personal(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(saved) = self.navigation.pending_personal.take()
            && let Some(index) = self.personal
            && (self.sessions[index]
                .remote
                .as_ref()
                .is_some_and(|(_, id)| *id == saved)
                || self.sessions.iter().enumerate().any(|(archived, session)| {
                    self.is_shared_personal_archive(archived)
                        && session.remote.as_ref().is_some_and(|(_, id)| *id == saved)
                }))
            && !self.is_session_navigation_open()
            && !self.sessions[self.current]
                .field
                .read(cx)
                .focus()
                .is_focused(window)
        {
            self.activate_session(index, window, cx);
        }
    }

    pub(super) fn get_startup_session(&self, port: u16) -> Option<usize> {
        let saved = self.navigation.data.last_open.get(&port);
        if self.sessions.iter().enumerate().any(|(index, session)| {
            self.is_shared_personal_archive(index)
                && session
                    .remote
                    .as_ref()
                    .is_some_and(|(client, id)| client.port == port && saved == Some(id))
        }) {
            return self.personal;
        }
        let visible = self.list_navigation_sessions(false, "");
        // Only restore identities returned in the initial discovery. Never reopen by title or list position.
        let mut fallback = None;
        for index in visible.into_iter().chain(self.personal) {
            if let Some((client, id)) = &self.sessions[index].remote
                && client.port == port
            {
                fallback.get_or_insert(index);
                if saved == Some(id) {
                    return Some(index);
                }
            }
        }
        fallback
    }

    fn navigation_key(&self, index: usize) -> std::borrow::Cow<'_, str> {
        let session = &self.sessions[index];
        if let Some((client, id)) = &session.remote
            && client.personal
        {
            return format!("general:{}:{id}", client.port).into();
        }
        session.navigation_id.as_str().into()
    }

    fn navigation_metadata(&self, index: usize) -> Option<&SessionMetadata> {
        self.navigation.data.get(&self.navigation_key(index))
    }

    pub(super) fn get_title_marks(&self) -> (Option<&str>, bool, bool) {
        if self.is_navigation_revoked(self.current) {
            return (None, false, false);
        }
        self.navigation_metadata(self.current)
            .map_or((None, false, false), |entry| {
                (entry.group.as_deref(), entry.favorite, entry.pinned)
            })
    }

    pub(super) fn navigation_title(&self, index: usize) -> &str {
        if self.is_navigation_revoked(index) {
            return "会话不可用";
        }
        self.navigation_metadata(index)
            .and_then(|entry| entry.name.as_deref())
            .unwrap_or_else(|| self.get_default_navigation_title(index))
    }

    fn get_default_navigation_title(&self, index: usize) -> &str {
        let session = &self.sessions[index];
        if let Some((client, id)) = &session.remote
            && client.personal
            && (session.name == "个人助手"
                || session
                    .name
                    .strip_prefix("个人助手 · ")
                    .is_some_and(|suffix| {
                        suffix.len() == 8 && u32::from_str_radix(suffix, 16) == Ok(id.as_fields().0)
                    }))
        {
            return session
                .personal_archive_title
                .as_deref()
                .unwrap_or("主会话");
        }
        &session.name
    }

    pub(super) fn is_session_navigation_open(&self) -> bool {
        self.navigation.searching || self.navigation.renaming.is_some()
    }

    pub(super) fn is_shared_personal_archive(&self, index: usize) -> bool {
        self.personal.is_some()
            && self.personal != Some(index)
            && !self.is_navigation_revoked(index)
            && self.sessions[index]
                .remote
                .as_ref()
                .is_some_and(|(client, _)| client.personal_conversations)
    }

    pub(super) fn is_session_archived(&self, index: usize) -> bool {
        if self.sessions[index].is_personal() {
            self.is_shared_personal_archive(index)
        } else {
            self.navigation_metadata(index)
                .is_some_and(|entry| entry.archived)
        }
    }

    pub(super) fn get_navigation_unread_count(&self, index: usize) -> usize {
        let session = &self.sessions[index];
        if session.is_personal() {
            let read = self
                .navigation_metadata(index)
                .and_then(|entry| entry.personal_read_seq);
            usize::from(session.navigation_activity.latest_message_seq > read)
        } else {
            session.watch.current_unread_count()
        }
    }

    pub(super) fn mark_personal_conversation_read(&mut self, index: usize, seq: i64) {
        if self
            .navigation_metadata(index)
            .and_then(|entry| entry.personal_read_seq)
            < Some(seq)
        {
            let key = self.navigation_key(index).into_owned();
            self.navigation.update_session(&key, |entry| {
                entry.personal_read_seq = entry.personal_read_seq.max(Some(seq))
            });
        }
    }

    fn get_personal_main_change(&self, index: usize) -> Option<(&Client, PersonalMainChange)> {
        let main = self.personal?;
        let (client, archive) = self.sessions[main].remote.as_ref()?;
        if !client.personal_conversations
            || self.is_navigation_revoked(main)
            || self.is_navigation_revoked(index)
        {
            return None;
        }
        let restore = if index == main {
            None
        } else {
            let (source, restore) = self.sessions[index].remote.as_ref()?;
            if !source.personal
                || source.port != client.port
                || !self.is_shared_personal_archive(index)
            {
                return None;
            }
            Some(*restore)
        };
        Some((
            client,
            PersonalMainChange {
                archive: *archive,
                restore,
            },
        ))
    }

    fn change_personal_main(
        &mut self,
        index: usize,
        change: PersonalMainChange,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some((client, current_change)) = self.get_personal_main_change(index) else {
            return false;
        };
        if self.navigation.personal_change_pending || change != current_change {
            return false;
        }
        let client = client.clone();
        let PersonalMainChange { archive, restore } = change;
        let origin = self.current;
        let session = &self.sessions[index];
        // An unopened card has no local transcript yet. Ask Core before deciding
        // that the existing main conversation can be reused.
        let unused = restore.is_none()
            && session.conversation.messages.is_empty()
            && session.navigation_activity.latest_message_seq.is_none()
            && !session.navigation_activity.running
            && !session.navigation_activity.awaiting_confirmation
            && !self
                .navigation_metadata(index)
                .is_some_and(|m| m.favorite || m.name.is_some())
            && self.get_default_navigation_title(index) == "主会话"
            && session.field.read(cx).committed().trim().is_empty()
            && matches!(session.attachment, attachment::Attachment::Empty)
            && session.continuity.draft().is_none_or(|s| {
                s.data.pending.is_empty()
                    && s.data.draft.text.trim().is_empty()
                    && s.data.draft.reply_to.is_none()
                    && s.data.draft.discussion.is_none()
            });
        self.navigation.personal_change_pending = true;
        self.navigation.personal_change_error = None;
        let task = cx.background_spawn(async move {
            if unused {
                let page = client
                    .get_session_messages(archive, None)
                    .map_err(|_| "无法确认主对话历史，请稍后重试".to_owned())?;
                if page.messages.is_empty() && page.next_before.is_none() {
                    return Ok(());
                }
            }
            client.change_personal_main(archive, restore)
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                app.navigation.personal_change_pending = false;
                if result.is_ok()
                    && app.current == origin
                    && app
                        .get_personal_main_change(index)
                        .is_some_and(|(_, active)| active == change)
                {
                    app.navigation.archived = false;
                    // A refreshed directory follows the old main to its successor.
                    // Picking an entry in History never reaches this mutation path.
                    if app.current != index {
                        app.open_navigation_session(index, window, cx);
                    }
                }
                app.navigation.personal_change_error = result.err();
                app.refresh_navigation_sessions(window, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
        true
    }

    pub(super) fn is_navigation_revoked(&self, index: usize) -> bool {
        self.navigation.revoked.contains(&index)
    }

    pub(super) fn update_navigation_access(
        &mut self,
        index: usize,
        allowed: bool,
        cx: &mut Context<Self>,
    ) {
        if allowed {
            if self.navigation.revoked.remove(&index) {
                self.sessions[index].watch.activate();
                self.navigation.reveal_current.set(true);
            }
        } else if self.navigation.revoked.insert(index) {
            let session = &mut self.sessions[index];
            session.invalidate_history_sources();
            session.revoke_conversation_access();
            session.navigation_activity = Default::default();
            session.personal_archive_title = None;
            self.navigation.cursor = self.navigation.cursor.filter(|&i| i != index);
            self.navigation.recent.retain(|&i| i != index);
            self.navigation.history.remove(index);
            self.invalidate_timeline(index, cx);
        }
    }

    pub(super) fn relocate_revoked_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .navigation
            .renaming
            .is_some_and(|i| self.is_navigation_revoked(i))
        {
            self.close_session_rename(window, cx);
        }
        if self.is_navigation_revoked(self.current) {
            let personal = self.personal.filter(|&i| !self.is_navigation_revoked(i));
            let fallback = personal
                .filter(|_| self.sessions[self.current].is_personal())
                .or_else(|| {
                    // After losing Personal access, prefer an authorized Session on that Core.
                    // Ordinary Session removal still respects the user's pinned order.
                    let current = &self.sessions[self.current];
                    if !current.is_personal() {
                        return None;
                    }
                    let port = current.remote.as_ref()?.0.port;
                    self.list_navigation_sessions(false, "")
                        .into_iter()
                        .find(|&index| {
                            self.sessions[index]
                                .remote
                                .as_ref()
                                .is_some_and(|(client, _)| client.port == port)
                        })
                })
                .or(personal)
                .or_else(|| self.list_navigation_sessions(false, "").first().copied())
                .or_else(|| self.sessions.iter().position(|s| s.remote.is_none()));
            if let Some(index) = fallback {
                self.open_navigation_session(index, window, cx);
            }
        }
        if let Filter::Group(group) = &self.navigation.filter
            && !self.list_session_groups().contains(group)
        {
            self.apply_session_filter(Filter::All, cx);
        }
    }

    fn list_session_groups(&self) -> std::collections::BTreeSet<String> {
        (0..self.sessions.len())
            .filter(|&index| {
                !self.is_navigation_revoked(index)
                    && (!self.sessions[index].is_personal() || self.personal == Some(index))
            })
            .filter_map(|index| self.navigation_metadata(index)?.group.clone())
            .collect()
    }

    pub(super) fn list_navigation_sessions(&self, archived: bool, query: &str) -> Vec<usize> {
        let query = find::fold(query);
        let query = query.trim();
        let terms: Vec<_> = query.split_whitespace().collect();
        // Keep explicit ID lookup separate from the words in a title or group.
        let lookup_id = query.starts_with("session:")
            || query.starts_with("offline:")
            || uuid::Uuid::try_parse(query).is_ok();
        let mut ordered: Vec<_> = self
            .sessions
            .iter()
            .enumerate()
            .filter_map(|(index, session)| {
                if self.is_navigation_revoked(index)
                    || (session.is_personal()
                        && if archived {
                            !self.is_shared_personal_archive(index)
                        } else {
                            self.personal != Some(index) || terms.is_empty()
                        })
                {
                    return None;
                }
                let entry = self.navigation_metadata(index);
                if self.is_session_archived(index) != archived {
                    return None;
                }
                let matches_id = lookup_id && session.navigation_id.contains(query);
                if !terms.is_empty() && !matches_id {
                    let title = find::fold(self.navigation_title(index));
                    let original = find::fold(&session.name);
                    let group = entry.and_then(|e| e.group.as_deref()).map(find::fold);
                    if !terms.iter().all(|term| {
                        title.contains(term)
                            || original.contains(term)
                            || (session.is_personal() && "personal 个人助手".contains(term))
                            || group.as_ref().is_some_and(|g| g.contains(term))
                    }) {
                        return None;
                    }
                }
                let activity = session
                    .navigation_activity
                    .latest_activity_ms
                    .max(session.watch.latest_activity_ms())
                    .max(entry.and_then(|entry| entry.latest_activity_ms));
                Some((
                    !entry.is_some_and(|entry| entry.pinned),
                    Reverse(activity),
                    session.remote.is_none(),
                    index,
                ))
            })
            .collect();
        ordered.sort_unstable();
        ordered.into_iter().map(|(_, _, _, index)| index).collect()
    }

    pub(super) fn record_navigation_activity(&mut self, index: usize, now: i64) {
        self.sessions[index].navigation_activity.latest_activity_ms = Some(now);
        let key = self.navigation_key(index).into_owned();
        self.navigation
            .update_session(&key, |entry| entry.latest_activity_ms = Some(now));
    }

    fn visible_navigation_sessions(&self, cx: &App) -> Vec<usize> {
        self.build_navigation_sections(self.navigation.searching, cx)
            .visible_sessions()
            .collect()
    }

    fn matching_navigation_sessions(&self, picker: bool, cx: &App) -> Vec<usize> {
        let query = if picker {
            self.navigation.query.read(cx).text()
        } else {
            ""
        };
        let mut rows = self.list_navigation_sessions(self.navigation.archived, query);
        if !self.uses_grouped_sidebar(picker)
            && query.trim().is_empty()
            && !self.navigation.archived
            && let Some(index) = self.personal.filter(|&i| !self.is_navigation_revoked(i))
        {
            rows.insert(0, index);
        }
        rows.retain(|&index| self.matches_session_filter(index));
        rows
    }

    fn uses_grouped_sidebar(&self, picker: bool) -> bool {
        !picker && !self.navigation.archived && self.navigation.filter == Filter::All
    }

    fn matches_session_filter(&self, index: usize) -> bool {
        let entry = self.navigation_metadata(index);
        let group = entry.and_then(|e| e.group.as_ref());
        let session = &self.sessions[index];
        match &self.navigation.filter {
            Filter::All => true,
            Filter::Favorites => entry.is_some_and(|e| e.favorite),
            Filter::Pinned => entry.is_some_and(|e| e.pinned),
            Filter::Unread => self.get_navigation_unread_count(index) > 0,
            Filter::Running => session.navigation_activity.running,
            Filter::Awaiting => session.navigation_activity.awaiting_confirmation,
            Filter::Ungrouped => group.is_none(),
            Filter::Group(name) => group == Some(name),
        }
    }

    fn apply_session_filter(&mut self, filter: Filter, cx: &mut Context<Self>) {
        self.navigation.filter = filter;
        self.navigation.cursor = None;
        self.navigation.scroll.set_offset(point(px(0.), px(0.)));
        cx.notify();
    }

    fn toggle_archive_list(&mut self, cx: &mut Context<Self>) {
        self.navigation.archived = !self.navigation.archived;
        self.navigation.filter = Filter::All;
        self.navigation.cursor = None;
        self.navigation.scroll.set_offset(point(px(0.), px(0.)));
        cx.notify();
    }

    pub(super) fn open_session_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_navigate_sessions(cx) {
            return;
        }
        if !self.navigation.searching {
            self.cancel_session_creation_selection();
            self.navigation.return_focus = window.focused(cx);
            self.navigation
                .results_scroll
                .set_offset(point(px(0.), px(0.)));
            self.navigation.searching = true;
        }
        let target = self.navigation.query.read(cx).focus().clone();
        window.focus(&target, cx);
        cx.notify();
    }

    pub(super) fn close_session_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.navigation.searching {
            return;
        }
        self.navigation.searching = false;
        self.navigation.show_help = false;
        self.navigation.cursor = None;
        self.navigation
            .query
            .update(cx, |input, cx| input.set_text("", cx));
        let previous = self.navigation.return_focus.take();
        if self.navigation.query.read(cx).focus().is_focused(window) {
            window.focus(previous.as_ref().unwrap_or(&self.focus), cx);
        }
        cx.notify();
    }

    fn can_navigate_sessions(&self, cx: &App) -> bool {
        self.navigation.renaming.is_none()
            && !self.navigation.query.read(cx).edits().1
            && !self.sessions[self.current].field.read(cx).edits().1
    }

    fn locate_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_navigate_sessions(cx) {
            return;
        }
        self.open_session_search(window, cx);
        self.navigation.archived = self.is_session_archived(self.current);
        if !self.visible_navigation_sessions(cx).contains(&self.current) {
            self.navigation
                .query
                .update(cx, |input, cx| input.set_text("", cx));
            self.navigation.observed_query.clear();
            if !self.visible_navigation_sessions(cx).contains(&self.current) {
                self.navigation.filter = Filter::All;
            }
        }
        self.navigation.cursor = Some(self.current);
        self.navigation.reveal_current.set(true);
    }

    fn is_recent_session_available(&self, index: usize) -> bool {
        index != self.current
            && !self.is_navigation_revoked(index)
            && !self.is_session_archived(index)
            && (!self.sessions[index].is_personal() || self.personal == Some(index))
    }

    fn switch_recent_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_navigate_sessions(cx) {
            return;
        }
        if let Some(&index) = self
            .navigation
            .recent
            .iter()
            .rev()
            .find(|&&index| self.is_recent_session_available(index))
        {
            self.open_navigation_session(index, window, cx);
        }
    }

    fn toggle_navigation_help(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_navigate_sessions(cx) {
            self.navigation.show_help = !self.navigation.show_help;
            if let Some(index) = self.navigation.cursor {
                self.reveal_navigation_row(index, cx);
            }
            self.open_session_search(window, cx);
        }
    }

    fn move_search_page(&mut self, direction: isize, cx: &mut Context<Self>) {
        let scroll = &self.navigation.results_scroll;
        let page = scroll
            .bottom_item()
            .saturating_sub(scroll.top_item())
            .max(1);
        self.move_search_cursor(direction * page as isize, cx);
    }

    fn move_search_cursor(&mut self, direction: isize, cx: &mut Context<Self>) {
        if self.navigation.query.read(cx).edits().1 {
            return;
        }
        let visible = self.visible_navigation_sessions(cx);
        if visible.is_empty() {
            return;
        }
        let cursor = self
            .navigation
            .cursor
            .and_then(|index| visible.iter().position(|&row| row == index));
        let next = if direction == isize::MIN {
            0
        } else if direction == isize::MAX {
            visible.len() - 1
        } else {
            cursor
                .unwrap_or(0)
                .saturating_add_signed(direction)
                .min(visible.len() - 1)
        };
        self.navigation.cursor = Some(visible[next]);
        self.reveal_navigation_row(visible[next], cx);
        cx.notify();
    }

    fn open_search_result(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(index) = self.navigation_target(cx) {
            self.open_navigation_session(index, window, cx);
        }
    }

    pub(super) fn open_navigation_session(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.navigate_to_session(index, None, window, cx);
    }

    fn navigate_to_session(
        &mut self,
        index: usize,
        traversal: Option<toolbar::Direction>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let keep_collapsed =
            !self.workspace.sidebar_visible() && !self.workspace.is_chart_focused();
        let keyboard = self.navigation.query.read(cx).focus().is_focused(window)
            || self.sessions[self.current]
                .field
                .read(cx)
                .focus()
                .is_focused(window);
        if let Some(direction) = traversal {
            self.navigation
                .history
                .traverse(direction, self.current, index);
            self.navigation.remember_session(self.current);
            self.activate_session(index, window, cx);
        } else {
            self.select_session(index, window, cx);
        }
        if keyboard
            && (self.focus.is_focused(window)
                || self.navigation.query.read(cx).focus().is_focused(window))
            && self.workspace.is_composer_visible()
            && self.workspace.layout(window.viewport_size().width) != Layout::Single(Pane::Chart)
        {
            window.focus(&self.sessions[index].field.read(cx).focus().clone(), cx);
        }
        if keep_collapsed && self.workspace.sidebar_visible() {
            self.workspace.toggle_sidebar();
        }
        self.close_session_search(window, cx);
        self.navigation.archived = self.is_session_archived(self.current);
        if !self.matches_session_filter(self.current) {
            self.navigation.filter = Filter::All;
        }
        self.navigation.reveal_current.set(true);
        cx.notify();
    }

    fn set_session_archived(
        &mut self,
        index: usize,
        archived: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let session = &self.sessions[index];
        if session.is_personal()
            || self.is_navigation_revoked(index)
            || self.is_session_archived(index) == archived
            || (archived
                && (session.navigation_activity.running
                    || session
                        .conversation
                        .messages
                        .iter()
                        .any(|m| m.state.is_pending())))
        {
            return;
        }
        if self
            .navigation
            .update_session(&session.navigation_id, |entry| entry.archived = archived)
        {
            self.update_archive_notices(index, archived, cx);
            self.invalidate_source(window, cx);
            if archived && index == self.current {
                if let Some(next) = self
                    .visible_navigation_sessions(cx)
                    .first()
                    .copied()
                    .or_else(|| self.list_navigation_sessions(false, "").first().copied())
                    .or(self.personal)
                {
                    self.open_navigation_session(next, window, cx);
                }
            } else if !archived && self.list_navigation_sessions(true, "").is_empty() {
                self.navigation.archived = false;
            }
            if archived {
                self.navigation.history.remove(index);
            }
        }
        cx.notify();
    }

    fn edit_navigation_name(
        &mut self,
        index: usize,
        creating_group: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_navigation_revoked(index) {
            return;
        }
        self.cancel_session_creation_selection();
        self.navigation.renaming = Some(index);
        self.navigation.rename_focus = window.focused(cx);
        self.navigation.creating_group = creating_group;
        let title = if creating_group {
            String::new()
        } else {
            self.navigation_title(index).to_owned()
        };
        let focus = self.navigation.rename_field.update(cx, |input, cx| {
            input.set_text(&title, cx);
            input.select(0..title.len(), cx);
            input.focus().clone()
        });
        window.focus(&focus, cx);
        cx.notify();
    }

    fn close_session_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.navigation.renaming = None;
        let previous = self
            .navigation
            .rename_focus
            .take()
            .unwrap_or_else(|| self.focus.clone());
        window.focus(&previous, cx);
        cx.notify();
    }

    fn save_session_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(index) = self
            .navigation
            .renaming
            .filter(|&i| !self.is_navigation_revoked(i))
        else {
            return;
        };
        let input = self.navigation.rename_field.read(cx);
        if input.edits().1 {
            return;
        }
        let name = input.committed().trim();
        let saved = if self.navigation.creating_group {
            !name.is_empty() && self.move_session_to_group(index, Some(name.to_owned()), cx)
        } else {
            let name = (!name.is_empty()
                && name != self.sessions[index].name
                && name != self.get_default_navigation_title(index))
            .then(|| name.to_owned());
            let id = self.navigation_key(index).into_owned();
            self.navigation
                .update_session(&id, |entry| entry.name = name)
        };
        if saved {
            self.close_session_rename(window, cx);
        } else {
            cx.notify();
        }
    }

    fn move_session_to_group(
        &mut self,
        index: usize,
        group: Option<String>,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.is_navigation_revoked(index) {
            return false;
        }
        let id = self.navigation_key(index).into_owned();
        let moved = self
            .navigation
            .update_session(&id, |entry| entry.group = group);
        if moved {
            if (self.current == index && !self.matches_session_filter(index))
                || matches!(&self.navigation.filter, Filter::Group(name) if !self.list_session_groups().contains(name))
            {
                self.apply_session_filter(Filter::All, cx);
            }
            if self.current == index {
                self.navigation.reveal_current.set(true);
            }
        }
        cx.notify();
        moved
    }

    pub(super) fn navigate_to_conversation(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some() {
            self.close_session_rename(window, cx);
        }
        self.close_session_search(window, cx);
        self.return_to_chat(window, cx);
    }

    fn navigation_target(&self, cx: &App) -> Option<usize> {
        if self.navigation.renaming.is_some() {
            return None;
        }
        if !self.navigation.searching {
            return Some(self.current);
        }
        let visible = self.visible_navigation_sessions(cx);
        self.navigation
            .cursor
            .filter(|i| visible.contains(i))
            .or(visible.first().copied())
    }

    pub(super) fn toggle_favorite(&mut self, index: usize, cx: &mut Context<Self>) {
        let id = self.navigation_key(index).into_owned();
        self.navigation
            .update_session(&id, |entry| entry.favorite = !entry.favorite);
        cx.notify();
    }

    fn reveal_navigation_row(&self, index: usize, cx: &App) {
        let sections = self.build_navigation_sections(self.navigation.searching, cx);
        if let Some(row) = sections.scroll_item(index) {
            let scroll = if self.navigation.searching {
                &self.navigation.results_scroll
            } else {
                &self.navigation.scroll
            };
            sections.reveal_row(row, scroll);
        }
    }

    pub(super) fn toggle_pin(&mut self, index: usize, cx: &mut Context<Self>) {
        if !self.sessions[index].is_personal() {
            self.navigation
                .update_session(&self.sessions[index].navigation_id, |entry| {
                    entry.pinned = !entry.pinned
                });
            if self.navigation.cursor.unwrap_or(self.current) == index {
                self.reveal_navigation_row(index, cx);
            }
            cx.notify();
        }
    }

    pub(super) fn navigation_actions(&self, root: Div, cx: &Context<Self>) -> Div {
        self.toolbar_actions(root, cx)
            .key_context("HrafnDesktop")
            .on_action(
                cx.listener(|app, _: &LocateSession, window, cx| app.locate_session(window, cx)),
            )
            .on_action(cx.listener(|app, _: &SwitchRecentSession, window, cx| {
                app.switch_recent_session(window, cx)
            }))
            .on_action(cx.listener(|app, _: &NavigationHelp, window, cx| {
                app.toggle_navigation_help(window, cx)
            }))
            .on_action(cx.listener(|app, _: &ToggleFavorite, _, cx| {
                if let Some(index) = app.navigation_target(cx) {
                    app.toggle_favorite(index, cx);
                }
            }))
            .on_action(cx.listener(|app, _: &TogglePin, _, cx| {
                if let Some(index) = app.navigation_target(cx) {
                    app.toggle_pin(index, cx);
                }
            }))
            .on_action(cx.listener(|app, _: &RenameSession, window, cx| {
                if let Some(index) = app.navigation_target(cx) {
                    app.edit_navigation_name(index, false, window, cx);
                }
            }))
            .on_action(cx.listener(|app, _: &SearchSessions, window, cx| {
                if !app.can_navigate_sessions(cx) {
                    return;
                }
                if app.navigation.searching {
                    app.close_session_search(window, cx);
                } else {
                    app.open_session_search(window, cx);
                }
            }))
            .on_action(cx.listener(|app, _: &ReturnToConversation, window, cx| {
                app.navigate_to_conversation(window, cx)
            }))
    }

    fn dismiss_navigation(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some() {
            self.close_session_rename(window, cx);
        } else {
            self.close_session_search(window, cx);
        }
    }
}

window_replay_fixture!(Desktop, navigation);
