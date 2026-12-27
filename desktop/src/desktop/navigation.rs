use super::*;
use std::cmp::Reverse;

mod store;
mod view;

use store::{NavigationState, NavigationStore, SessionMetadata};

actions!(
    desktop_navigation,
    [
        SearchSessions,
        ReturnToConversation,
        CloseNavigation,
        PreviousSession,
        NextSession
    ]
);

pub(crate) fn bind_navigation_keys(cx: &mut App) {
    cx.bind_keys([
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

pub(super) struct Navigation {
    store: Option<NavigationStore>,
    data: NavigationState,
    error: Option<&'static str>,
    query: Entity<TextInput>,
    observed_query: String,
    rename_field: Entity<TextInput>,
    searching: bool,
    archived: bool,
    cursor: Option<usize>,
    scroll: ScrollHandle,
    return_focus: Option<FocusHandle>,
    renaming: Option<usize>,
    rename_focus: Option<FocusHandle>,
}

impl Navigation {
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
        let query = cx.new(|cx| {
            TextInput::new(window, cx)
                .label("搜索会话")
                .placeholder("搜索会话")
        });
        let rename_field = cx.new(|cx| {
            TextInput::new(window, cx)
                .label("会话名称")
                .placeholder("会话名称")
        });
        cx.observe(&query, |app, query, cx| {
            let query = query.read(cx).text();
            if query != app.navigation.observed_query {
                app.navigation.observed_query = query.to_owned();
                app.navigation.cursor = None;
                app.navigation.scroll.set_offset(point(px(0.), px(0.)));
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
            observed_query: String::new(),
            rename_field,
            searching: false,
            archived: false,
            cursor: None,
            scroll: ScrollHandle::new(),
            return_focus: None,
            renaming: None,
            rename_focus: None,
        }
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
    pub(super) fn record_active_session(&mut self) {
        if self.discovery.is_some()
            && let Some((client, id)) = &self.sessions[self.current].remote
            && !self.is_session_archived(self.current)
            && self.navigation.data.last_open.get(&client.port) != Some(id)
        {
            self.navigation.update(|data| {
                data.last_open.insert(client.port, *id);
            });
        }
    }

    pub(super) fn get_startup_session(&self, port: u16) -> Option<usize> {
        let saved = self.navigation.data.last_open.get(&port);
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

    fn navigation_metadata(&self, index: usize) -> Option<&SessionMetadata> {
        self.navigation
            .data
            .get(&self.sessions[index].navigation_id)
    }

    pub(super) fn navigation_title(&self, index: usize) -> &str {
        self.navigation_metadata(index)
            .and_then(|entry| entry.name.as_deref())
            .unwrap_or(&self.sessions[index].name)
    }

    pub(super) fn is_session_navigation_open(&self) -> bool {
        self.navigation.searching || self.navigation.renaming.is_some()
    }

    pub(super) fn is_session_archived(&self, index: usize) -> bool {
        self.navigation_metadata(index)
            .is_some_and(|entry| entry.archived)
    }

    pub(super) fn list_navigation_sessions(&self, archived: bool, query: &str) -> Vec<usize> {
        let query = query.to_lowercase();
        let terms: Vec<_> = query.split_whitespace().collect();
        let mut ordered: Vec<_> = self
            .sessions
            .iter()
            .enumerate()
            .filter_map(|(index, session)| {
                if session.is_personal() {
                    return None;
                }
                let entry = self.navigation_metadata(index);
                if entry.is_some_and(|entry| entry.archived) != archived {
                    return None;
                }
                if !terms.is_empty() {
                    let title = self.navigation_title(index).to_lowercase();
                    let original = session.name.to_lowercase();
                    if !terms.iter().all(|term| {
                        title.contains(term)
                            || original.contains(term)
                            || session.navigation_id.contains(term)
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
        let session = &mut self.sessions[index];
        session.navigation_activity.latest_activity_ms = Some(now);
        self.navigation
            .update_session(&session.navigation_id, |entry| {
                entry.latest_activity_ms = Some(now)
            });
    }

    fn visible_navigation_sessions(&self, cx: &App) -> Vec<usize> {
        self.list_navigation_sessions(
            self.navigation.archived,
            self.navigation.query.read(cx).text(),
        )
    }

    fn toggle_archive_list(&mut self, cx: &mut Context<Self>) {
        self.navigation.archived = !self.navigation.archived;
        self.navigation.cursor = None;
        self.navigation.scroll.set_offset(point(px(0.), px(0.)));
        cx.notify();
    }

    pub(super) fn open_session_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some() {
            return;
        }
        if !self.navigation.searching {
            self.navigation.return_focus = window.focused(cx);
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

    fn move_search_cursor(&mut self, direction: isize, cx: &mut Context<Self>) {
        let visible = self.visible_navigation_sessions(cx);
        if visible.is_empty() {
            return;
        }
        let cursor = self
            .navigation
            .cursor
            .and_then(|index| visible.iter().position(|&row| row == index));
        let next = if let Some(cursor) = cursor {
            cursor
                .saturating_add_signed(direction)
                .min(visible.len() - 1)
        } else if direction > 0 {
            0
        } else {
            visible.len() - 1
        };
        self.navigation.cursor = Some(visible[next]);
        self.navigation.scroll.scroll_to_item(next);
        cx.notify();
    }

    fn open_search_result(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let visible = self.visible_navigation_sessions(cx);
        let selected = self
            .navigation
            .cursor
            .filter(|index| visible.contains(index))
            .or(visible.first().copied());
        if let Some(index) = selected {
            self.open_navigation_session(index, window, cx);
        }
    }

    fn open_navigation_session(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let keep_collapsed = self.navigation.searching
            && !self.workspace.sidebar_visible()
            && !self.workspace.is_chart_focused();
        self.select_session(index, window, cx);
        if keep_collapsed && self.workspace.sidebar_visible() {
            self.workspace.toggle_sidebar();
        }
        self.close_session_search(window, cx);
    }

    fn set_session_archived(
        &mut self,
        index: usize,
        archived: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let id = &self.sessions[index].navigation_id;
        if self
            .navigation
            .update_session(id, |entry| entry.archived = archived)
        {
            if archived && index == self.current {
                if let Some(next) = self.list_navigation_sessions(false, "").first().copied() {
                    self.open_navigation_session(next, window, cx);
                }
            } else if !archived && self.list_navigation_sessions(true, "").is_empty() {
                self.navigation.archived = false;
            }
        }
        cx.notify();
    }

    fn start_session_rename(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.navigation.renaming = Some(index);
        self.navigation.rename_focus = window.focused(cx);
        let title = self.navigation_title(index).to_owned();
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
        let Some(index) = self.navigation.renaming else {
            return;
        };
        let input = self.navigation.rename_field.read(cx);
        if input.edits().1 {
            return;
        }
        let name = input.committed().trim();
        let name = (!name.is_empty() && name != self.sessions[index].name).then(|| name.to_owned());
        if self
            .navigation
            .update_session(&self.sessions[index].navigation_id, |entry| {
                entry.name = name
            })
        {
            self.close_session_rename(window, cx);
        } else {
            cx.notify();
        }
    }

    pub(super) fn navigate_to_conversation(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some() {
            self.close_session_rename(window, cx);
        }
        self.close_session_search(window, cx);
        self.return_to_chat(window, cx);
    }

    pub(super) fn navigation_actions(&self, root: Div, cx: &Context<Self>) -> Div {
        root.key_context("HrafnDesktop")
            .on_action(cx.listener(|app, _: &SearchSessions, window, cx| {
                app.open_session_search(window, cx)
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
