use super::{
    state::{PendingSend, SessionState, StateStore, state_root},
    *,
};
use crate::api::{Receipt, SendOutcome};
use std::collections::{HashMap, HashSet};

pub(super) enum Continuity {
    Offline(Option<Box<StoredDraft>>),
    Unloaded,
    Loading,
    Unavailable(String),
    Ready(Box<StoredDraft>),
}

impl Continuity {
    #[cfg(all(test, feature = "replay-gpu"))]
    pub fn open_online_for_tests(root: &std::path::Path, port: u16, session: Uuid) -> Self {
        let (store, data) = StateStore::open(root, port, session).unwrap();
        Self::Ready(Box::new(StoredDraft::new(store, data)))
    }

    pub fn open_offline(key: &str) -> (Self, Option<String>) {
        match StateStore::open_offline(key) {
            Ok((store, data)) => (
                Self::Offline(Some(Box::new(StoredDraft::new(store, data)))),
                None,
            ),
            Err(error) => (
                Self::Offline(None),
                Some(format!("无法读取本地草稿 · {error}")),
            ),
        }
    }

    pub fn has_draft_edits(&self) -> bool {
        self.draft().is_some_and(|draft| draft.generation != 0)
    }

    pub fn draft(&self) -> Option<&StoredDraft> {
        match self {
            Self::Offline(draft) => draft.as_deref(),
            _ => self.online(),
        }
    }

    fn draft_mut(&mut self) -> Option<&mut StoredDraft> {
        match self {
            Self::Offline(draft) => draft.as_deref_mut(),
            _ => self.online_mut(),
        }
    }

    pub fn online(&self) -> Option<&StoredDraft> {
        match self {
            Self::Ready(state) => Some(state),
            _ => None,
        }
    }

    fn online_mut(&mut self) -> Option<&mut StoredDraft> {
        match self {
            Self::Ready(state) => Some(state),
            _ => None,
        }
    }

    pub(super) fn clear_revoked_references(&mut self) {
        let Some(state) = self.online_mut() else {
            return;
        };
        let mut changed = state.data.draft.clear_references_on_revocation();
        changed |= state.data.update_http_quotes(Vec::new());
        changed |= state.data.chart_workspace.clear_draft_attachments();
        changed |= !state.data.workspace_receipts.is_empty();
        state.data.workspace_receipts.clear();
        if !changed {
            return;
        }
        // Serialize with any older background save before allowing a reopen.
        state.generation += 1;
        state.saving_error = state
            .store
            .save(state.generation, &state.data)
            .err()
            .map(|e| format!("本地草稿保存失败 · {e}"));
    }

    pub fn can_edit(&self) -> bool {
        matches!(self, Self::Offline(_) | Self::Ready(_))
    }
}

pub(super) struct StoredDraft {
    pub data: SessionState,
    pub saving_error: Option<String>,
    pub sending: HashSet<Uuid>,
    pub send_errors: HashMap<Uuid, String>,
    store: StateStore,
    generation: u64,
    saving: bool,
    checking_receipts: bool,
    next_receipt: usize,
}

impl Drop for StoredDraft {
    fn drop(&mut self) {
        // Direct GPUI window removal can release the view before on_app_quit.
        // The store serializes with any in-flight write and skips saved generations.
        if self.store.save(self.generation, &self.data).is_err() {
            eprintln!("退出时未能保存最后一次草稿修改");
        }
    }
}

impl StoredDraft {
    fn new(store: StateStore, data: SessionState) -> Self {
        Self {
            data,
            saving_error: None,
            sending: HashSet::new(),
            send_errors: HashMap::new(),
            store,
            generation: 0,
            saving: false,
            checking_receipts: false,
            next_receipt: 0,
        }
    }
}

// A discussion has one candle cutoff. Editing text or removing an attachment
// keeps the saved snapshot. New or edited drawings belong to the current chart.
fn draft_cutoff(saved: Option<&Discussion>, current: i64, marks: &[Annotation]) -> i64 {
    let Some(saved) = saved else { return current };
    let mut remaining = saved.annotations.iter();
    if marks.iter().all(|mark| remaining.any(|old| old == mark)) {
        saved.as_of_ms
    } else {
        current
    }
}

impl Session {
    fn saved_workspace_layout(&self, key: ChartKey) -> Option<workspace::WorkspaceLayout> {
        if self.remote.is_none() {
            return self.offline_layouts.get(&key).copied();
        }
        self.continuity
            .online()?
            .data
            .chart_workspace
            .charts
            .get(&key)?
            .layout
    }

    pub(super) fn draft_discussion(&self, cx: &App) -> Option<Discussion> {
        if self.is_personal() {
            return None;
        }
        let saved = self
            .continuity
            .online()
            .and_then(|draft| draft.data.draft.discussion.as_ref());
        let Some(chart) = self.draft_chart(cx) else {
            return saved
                .filter(|draft| {
                    draft
                        .supported_key()
                        .is_none_or(|key| !self.market.has_restored_chart(key))
                })
                .cloned();
        };
        let chart = chart.read(cx);
        let marks = chart.drawings.snapshot();
        (!marks.is_empty()).then(|| {
            let key = chart.market_key().expect("known chart market and interval");
            let cutoff = chart.drawings.draft_as_of_ms.unwrap_or_else(|| {
                draft_cutoff(
                    saved.filter(|d| d.supported_key() == Some(key)),
                    chart.as_of_ms,
                    &marks,
                )
            });
            let mut discussion = Discussion::new(key, cutoff, marks);
            discussion.record_adjustments(&chart.drawings);
            discussion
        })
    }

    fn capture_draft(&mut self, cx: &App) -> bool {
        let discussion = self
            .continuity
            .online()
            .and_then(|_| self.draft_discussion(cx));
        let Some(state) = self.continuity.draft_mut() else {
            return false;
        };
        let text = self.field.read(cx).committed().to_owned();
        if !state.data.draft.replace(text, discussion) {
            return false;
        }
        state.generation += 1;
        true
    }

    fn capture_live_chart(&mut self, cx: &App) -> bool {
        let companion = self.companion_chart(cx).cloned();
        let draft_chart = self.draft_chart(cx).cloned();
        let (Some(state), Some(chart)) = (self.continuity.online_mut(), &self.chart) else {
            return false;
        };
        let chart = chart.read(cx);
        let Some(key) = chart.market_key() else {
            return false;
        };
        let workspace = &mut state.data.chart_workspace;
        let selection_changed = workspace.active_key() != Some(key);
        workspace.active_instrument = key.instrument;
        workspace.active_interval_ms = Some(key.interval.ms());
        let mut changed = selection_changed || workspace.pair != self.market.pair;
        if self.workspace_sync.known != state.data.workspace_ids && self.ready {
            state
                .data
                .workspace_ids
                .clone_from(&self.workspace_sync.known);
            changed = true;
        }
        workspace.pair = self.market.pair;
        for chart in std::iter::once(chart).chain(
            companion
                .iter()
                .chain(draft_chart.iter())
                .map(|chart| chart.read(cx)),
        ) {
            let Some(key) = chart.market_key() else {
                continue;
            };
            let saved = workspace.charts.entry(key).or_default();
            let hidden = self.agent_layer.hidden.contains(&key);
            changed |= saved.agent_hidden != hidden;
            saved.agent_hidden = hidden;
            changed |= saved.update(chart);
        }
        if changed {
            state.generation += 1;
        }
        changed
    }
}

impl Desktop {
    pub(super) fn load_draft(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let Some((client, session)) = &s.remote else {
            return;
        };
        if !matches!(
            s.continuity,
            Continuity::Unloaded | Continuity::Unavailable(_)
        ) {
            return;
        }
        let access_generation = s.result_poll.access_generation;
        s.continuity = Continuity::Loading;
        let (port, session) = (client.port, *session);
        let personal = client.personal;
        let subject = client.workspace_subject();
        let task = cx.background_spawn(async move {
            state_root().and_then(|root| {
                let root = if personal {
                    root.join("personal")
                } else {
                    root
                };
                let (store, mut state) = StateStore::open(&root, port, session)?;
                if personal {
                    return Ok((store, state));
                }
                if state
                    .workspace_subject
                    .as_ref()
                    .is_some_and(|id| id != &subject)
                {
                    return StateStore::open(&root.join(&subject), port, session);
                }
                state.workspace_subject = Some(subject);
                Ok((store, state))
            })
        });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                match result {
                    Ok((store, state)) => {
                        s.conversation
                            .unavailable_drawings
                            .extend(state.unavailable_drawings.iter().copied());
                        let text = state.draft.text.clone();
                        s.watch.restore_read_follow_ups(&state.read_follow_ups);
                        s.market.pair = state.chart_workspace.pair.filter(|pair| {
                            state
                                .chart_workspace
                                .active_key()
                                .is_some_and(|key| pair.other(key.interval).is_some())
                        });
                        s.continuity = Continuity::Ready(Box::new(StoredDraft::new(store, state)));
                        if access_generation != s.result_poll.access_generation
                            || (!s.ready && s.result_poll.access_generation != 0)
                        {
                            s.continuity.clear_revoked_references();
                        }
                        s.field.update(cx, |field, cx| {
                            field.set_text(text, cx);
                            field.set_disabled(false, cx);
                        });
                        if app.current == index {
                            app.restore_workspace(index, cx);
                        }
                        app.save_unavailable_drawings(index, cx);
                        app.reconcile_history_receipts(index, cx);
                        app.check_pending_receipts(index, cx);
                    }
                    Err(error) => {
                        s.continuity =
                            Continuity::Unavailable(format!("无法读取本地草稿 · {error}"));
                    }
                }
                app.resume_market_after_draft(index, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn sync_draft(&mut self, index: usize, cx: &mut Context<Self>) {
        self.sync_workspace_drawings(index, cx);
        let session = &mut self.sessions[index];
        session.clear_resolved_market_notice(cx);
        let draft_changed = session.capture_draft(cx);
        let chart_changed = session.capture_live_chart(cx);
        let owner = session
            .draft_discussion(cx)
            .and_then(|draft| draft.supported_key());
        session.market.update_attachment_scope(owner, cx);
        if draft_changed || chart_changed {
            self.save_draft(index, cx);
        }
    }

    pub(super) fn sync_workspace(&mut self, cx: &mut Context<Self>) {
        if self.capture_workspace(cx) {
            self.save_draft(self.current, cx);
        }
    }

    fn capture_workspace(&mut self, cx: &App) -> bool {
        let Some(session) = self.sessions.get_mut(self.current) else {
            return false;
        };
        if session.history_chart.is_some() {
            return false;
        }
        let Some(key) = session
            .chart
            .as_ref()
            .and_then(|chart| chart.read(cx).market_key())
        else {
            return false;
        };
        let layout = self.workspace.preferences();
        if session.remote.is_none() {
            session.offline_layouts.insert(key, layout);
            return false;
        }
        let Some(state) = session.continuity.online_mut() else {
            return false;
        };
        if session.market.pair.is_some() {
            if state.data.chart_workspace.layout == layout {
                return false;
            }
            state.data.chart_workspace.layout = layout;
            state.generation += 1;
            return true;
        }
        let saved = state.data.chart_workspace.charts.entry(key).or_default();
        if saved.layout == Some(layout) {
            return false;
        }
        saved.layout = Some(layout);
        state.generation += 1;
        true
    }

    pub(super) fn restore_workspace(&mut self, index: usize, cx: &App) {
        let session = &self.sessions[index];
        let key = session
            .chart
            .as_ref()
            .and_then(|chart| chart.read(cx).market_key())
            .or_else(|| {
                session
                    .saved_market_draft()
                    .and_then(Discussion::supported_key)
            })
            .or_else(|| session.saved_chart_key());
        let layout = key
            .filter(|_| session.market.pair.is_none())
            .and_then(|key| session.saved_workspace_layout(key))
            .or_else(|| {
                session
                    .continuity
                    .online()
                    .map(|state| state.data.chart_workspace.layout)
            })
            .unwrap_or_default();
        self.workspace.restore_preferences(layout);
    }

    pub(super) fn restore_market_workspace(&mut self, index: usize, key: ChartKey) {
        if let Some(layout) = self.sessions[index].saved_workspace_layout(key) {
            self.workspace.restore_preferences(layout);
        }
    }

    pub(super) fn detach_draft_mark(
        &mut self,
        index: usize,
        attachment: usize,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.sessions[index];
        if let Some(chart) = s.draft_chart(cx) {
            chart.update(cx, |chart, cx| {
                if let Some(&mark) = chart.drawings.attached.get(attachment) {
                    chart.drawings.detach(mark);
                    cx.notify();
                }
            });
        } else if let Some(state) = s.continuity.online_mut()
            && let Some(mut discussion) = state.data.draft.discussion.clone()
            && attachment < discussion.annotations.len()
        {
            discussion.remove_annotation(attachment);
            if let Some(key) = discussion.supported_key()
                && let Some(chart) = state.data.chart_workspace.charts.get_mut(&key)
            {
                chart.detach(attachment);
            }
            let discussion = (!discussion.annotations.is_empty()).then_some(discussion);
            state
                .data
                .draft
                .replace(state.data.draft.text.clone(), discussion);
            state.generation += 1;
            self.save_draft(index, cx);
            cx.notify();
        }
    }

    pub(super) fn save_unavailable_drawings(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        if let Some(state) = s.continuity.online_mut()
            && state.data.unavailable_drawings != s.conversation.unavailable_drawings
        {
            state
                .data
                .unavailable_drawings
                .clone_from(&s.conversation.unavailable_drawings);
            state.generation += 1;
            self.save_draft(index, cx);
        }
    }

    pub(super) fn save_read_follow_ups(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        if let Some(state) = s.continuity.online_mut() {
            state
                .data
                .read_follow_ups
                .clone_from(s.watch.read_follow_ups());
            state.generation += 1;
            self.save_draft(index, cx);
        }
    }

    pub(super) fn record_offline_input(
        &mut self,
        index: usize,
        prompt: String,
        cx: &mut Context<Self>,
    ) {
        let session = &mut self.sessions[index];
        let Some(state) = session.continuity.draft_mut() else {
            return;
        };
        let history = &mut state.data.offline_input_history;
        if history.last() != Some(&prompt) {
            history.push(prompt);
            let overflow = history.len().saturating_sub(layout::INPUT_HISTORY_LIMIT);
            history.drain(..overflow);
            state.generation += 1;
        }
        session.capture_draft(cx);
        self.save_draft(index, cx);
    }

    pub(super) fn persist_stash_draft(
        &mut self,
        index: usize,
        text: String,
        cx: &mut Context<Self>,
    ) -> std::io::Result<()> {
        let s = &mut self.sessions[index];
        let discussion = s.continuity.online().and_then(|_| s.draft_discussion(cx));
        let state = s
            .continuity
            .draft_mut()
            .ok_or_else(|| std::io::Error::other("本地草稿尚未就绪"))?;
        let mut data = state.data.clone();
        data.draft.replace(text.clone(), discussion);
        let generation = state.generation + 1;
        state.store.save(generation, &data)?;
        state.data = data;
        state.generation = generation;
        state.saving_error = None;
        s.field.update(cx, |field, cx| field.set_text(text, cx));
        s.input_history = None;
        Ok(())
    }

    fn save_draft(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(state) = self.sessions[index].continuity.draft_mut() else {
            return;
        };
        if state.saving || state.generation == 0 {
            return;
        }
        state.saving = true;
        let store = state.store.clone();
        let data = state.data.clone();
        let generation = state.generation;
        let task = cx.background_spawn(async move { store.save(generation, &data) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let state = app.sessions[index]
                    .continuity
                    .draft_mut()
                    .expect("loaded draft");
                state.saving = false;
                state.saving_error = result.err().map(|e| format!("本地草稿保存失败 · {e}"));
                if state.generation != generation {
                    app.save_draft(index, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn flush_drafts(&mut self, cx: &App) {
        self.capture_workspace(cx);
        for session in &mut self.sessions {
            session.capture_draft(cx);
            session.capture_live_chart(cx);
            if let Some(state) = session.continuity.draft() {
                let _ = state.store.save(state.generation, &state.data);
            }
        }
    }

    pub(super) fn update_http_quotes(
        &mut self,
        index: usize,
        quotes: Vec<crate::api::DialogueReference>,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let session = &mut self.sessions[index];
        session.capture_draft(cx);
        if let Some(state) = session.continuity.online_mut()
            && state.data.update_http_quotes(quotes)
        {
            state.generation += 1;
            self.save_draft(index, cx);
            cx.notify();
        }
    }

    pub(super) fn set_draft_reference(
        &mut self,
        index: usize,
        target: Option<crate::api::DialogueReference>,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let session = &mut self.sessions[index];
        if session.draft_reference() == target {
            return;
        }
        session.capture_draft(cx);
        session.capture_live_chart(cx);
        let Some(state) = session.continuity.online_mut() else {
            return;
        };
        state.data.draft.set_reply_to(target);
        state.generation += 1;
        self.save_draft(index, cx);
        cx.notify();
    }

    pub(super) fn queue_submission(&mut self, index: usize, body: String, cx: &mut Context<Self>) {
        self.sync_draft(index, cx);
        let s = &mut self.sessions[index];
        let Some(state) = s.continuity.online_mut() else {
            return;
        };
        let Some(pending) = state.data.queue_submission(body) else {
            return;
        };
        state.generation += 1;
        if let Some(ids) = s.workspace_attachment_ids(&pending, cx)
            && let Some(state) = s.continuity.online_mut()
        {
            state
                .data
                .workspace_attachments
                .insert(pending.request_id, ids);
        }
        s.composer_size.reset();
        s.attachment = Default::default();
        s.error = None;
        s.conversation.scroll.set_follow_mode(FollowMode::Tail);
        self.workspace.select_pane(Pane::Chat);
        self.submit_pending(index, pending, Submission::New, cx);
    }

    pub(super) fn queue_discussion_submission(
        &mut self,
        index: usize,
        body: String,
        cx: &mut Context<Self>,
    ) -> Option<Uuid> {
        let s = &mut self.sessions[index];
        let state = s.continuity.online_mut()?;
        if let Some(pending) = state
            .data
            .pending
            .iter()
            .find(|pending| pending.body == body)
        {
            return Some(pending.request_id);
        }
        let pending = state.data.queue_discussion_submission(body);
        let request = pending.request_id;
        state.generation += 1;
        s.conversation.scroll.set_follow_mode(FollowMode::Tail);
        self.submit_pending(index, pending, Submission::New, cx);
        Some(request)
    }

    pub(super) fn retry_submission(&mut self, index: usize, request: Uuid, cx: &mut Context<Self>) {
        if !self.sessions[index].ready {
            return;
        }
        if let Some(pending) = self.sessions[index]
            .continuity
            .online()
            .and_then(|state| state.data.pending.iter().find(|p| p.request_id == request))
            .cloned()
        {
            self.submit_pending(index, pending, Submission::Retry, cx);
        }
    }

    fn submit_pending(
        &mut self,
        index: usize,
        pending: PendingSend,
        submission: Submission,
        cx: &mut Context<Self>,
    ) {
        let new_submission = matches!(submission, Submission::New);
        let can_follow = new_submission && self.can_start_workspace_submission(index);
        let s = &mut self.sessions[index];
        let Some((client, session)) = s.remote.clone() else {
            return;
        };
        let Some(state) = s.continuity.online_mut() else {
            return;
        };
        let request = pending.request_id;
        let access_generation = s.result_poll.access_generation;
        if !state.sending.insert(request) {
            return;
        }
        if new_submission {
            s.workspace_authority.revoke();
            if can_follow {
                s.workspace_authority.start_submission(session, request);
            }
        }
        state.send_errors.remove(&request);
        // A retry can become ambiguous if the process closes after posting it.
        if state.data.set_rejection(request, None) {
            state.generation += 1;
        }
        let store = state.store.clone();
        let data = state.data.clone();
        let generation = state.generation;
        let task = cx.background_spawn(async move {
            store.save(generation, &data)?;
            drop(store);
            Ok::<_, std::io::Error>(match submission {
                Submission::New => client.send(session, request, &pending.body),
                Submission::Retry => client.retry_submission(session, request, &pending.body),
            })
        });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                let state = s.continuity.online_mut().expect("loaded draft");
                state.sending.remove(&request);
                // A late network response must not update a newly authorized session.
                // Local persistence errors still belong to the draft on this device.
                if response.is_ok() && s.result_poll.access_generation != access_generation {
                    cx.notify();
                    return;
                }
                if !matches!(&response, Ok(SendOutcome::Accepted(_))) {
                    s.workspace_authority.revoke_submission_if_current(request);
                }
                match response {
                    Ok(SendOutcome::Accepted(mut receipt)) => {
                        if new_submission {
                            s.workspace_authority.bind_receipt_if_current(
                                session,
                                request,
                                &mut receipt,
                            );
                        }
                        app.record_receipt(index, request, receipt, cx);
                        // History can reconcile the draft before the POST returns.
                        if new_submission {
                            app.poll_results(index, cx);
                        }
                    }
                    Ok(SendOutcome::Rejected(error)) => {
                        if state.data.set_rejection(request, Some(error)) {
                            state.generation += 1;
                            app.save_draft(index, cx);
                        }
                    }
                    Ok(SendOutcome::Unconfirmed(error)) => {
                        if state
                            .data
                            .pending
                            .iter()
                            .any(|pending| pending.request_id == request)
                        {
                            state.send_errors.insert(request, error);
                        }
                    }
                    Err(error) => {
                        state.saving_error = Some(format!("待发送请求保存失败 · {error}"))
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn check_pending_receipts(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let Some((client, session)) = s.remote.clone() else {
            return;
        };
        let Some(state) = s.continuity.online_mut() else {
            return;
        };
        if (client.personal && !client.personal_conversations && self.personal != Some(index))
            || (s.result_poll.access_generation > 0 && !s.ready)
            || state.checking_receipts
            || state.data.pending.is_empty()
        {
            return;
        }
        let requests = hrafn_client::conversation::submission::list_receipt_queries(
            session,
            &state.data.pending,
            &state.sending,
            &mut state.next_receipt,
        );
        if requests.is_empty() {
            return;
        }
        state.checking_receipts = true;
        let access_generation = s.result_poll.access_generation;
        let task = cx.background_spawn(async move {
            let mut receipts = Vec::new();
            for query in requests {
                let request = query.request;
                match client.get_receipt(query.session, request) {
                    Ok(Some(receipt)) => receipts.push((request, receipt)),
                    Ok(None) => (),
                    Err(_) => break,
                }
            }
            receipts
        });
        cx.spawn(async move |this, cx| {
            let receipts = task.await;
            let _ = this.update(cx, |app, cx| {
                let state = app.sessions[index]
                    .continuity
                    .online_mut()
                    .expect("loaded draft");
                state.checking_receipts = false;
                if app.sessions[index].result_poll.access_generation != access_generation {
                    return;
                }
                for (request, receipt) in receipts {
                    app.record_receipt(index, request, receipt, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn reconcile_history_receipts(&mut self, index: usize, cx: &mut Context<Self>) {
        self.refresh_workspace(index, cx);
        let s = &self.sessions[index];
        let Some(state) = s.continuity.online() else {
            return;
        };
        let confirmed: Vec<_> = state
            .data
            .pending
            .iter()
            .filter(|pending| s.conversation.contains_submission(pending))
            .map(|pending| pending.request_id)
            .collect();
        for request in confirmed {
            let event = self.sessions[index]
                .conversation
                .messages
                .iter()
                .rev()
                .filter_map(|row| row.http_identity())
                .find(|id| id.request_id == request.to_string())
                .map(|id| id.event_ref);
            if let Some(event) = event {
                self.take_confirmed_submission(index, request, event, cx);
            }
        }
    }

    fn take_confirmed_submission(
        &mut self,
        index: usize,
        request: Uuid,
        event: Uuid,
        cx: &mut Context<Self>,
    ) -> Option<PendingSend> {
        self.sync_draft(index, cx);
        let s = &mut self.sessions[index];
        let composing = s.field.read(cx).edits().1;
        let draft_chart = s.draft_chart(cx).cloned();
        let state = s.continuity.online_mut()?;
        let (pending, clear_draft) = state.data.reconcile_receipt(request, composing)?;
        state.generation += 1;
        state.send_errors.remove(&request);
        let ids = state.data.workspace_attachments.remove(&request);
        if let Some(ids) = &ids
            && let Some(sent) = pending.message().discussion
            && ids.len() == sent.annotations.len()
        {
            for (i, &id) in ids.iter().enumerate() {
                state.data.workspace_receipts.insert(
                    id,
                    super::state::WorkspaceReceipt {
                        submitted: hrafn_client::workspace::Submitted {
                            event_ref: event,
                            annotation_index: i as u32,
                        },
                        annotation: Some(sent.annotations[i]),
                    },
                );
            }
        }
        if clear_draft {
            s.field.update(cx, |f, cx| f.set_text("", cx));
            if let Some(chart) = draft_chart {
                chart.update(cx, |chart, cx| {
                    chart.drawings.clear_attachments();
                    cx.notify();
                });
                s.capture_live_chart(cx);
            }
        }
        if let Some(ids) = ids {
            self.link_workspace_attachments(index, event, &pending, ids, cx);
        }
        self.save_draft(index, cx);
        Some(pending)
    }

    pub(super) fn clear_workspace_receipts(
        &mut self,
        index: usize,
        ids: &[Uuid],
        cx: &mut Context<Self>,
    ) {
        if let Some(state) = self.sessions[index].continuity.online_mut() {
            for id in ids {
                state.data.workspace_receipts.remove(id);
            }
            state.generation += 1;
            self.save_draft(index, cx);
        }
    }

    fn record_receipt(
        &mut self,
        index: usize,
        request: Uuid,
        receipt: Receipt,
        cx: &mut Context<Self>,
    ) {
        let Some(pending) = self.take_confirmed_submission(index, request, receipt.event_ref, cx)
        else {
            return;
        };
        let message = pending.message();
        if message.discussion.as_ref().is_some_and(|discussion| {
            discussion
                .annotations
                .iter()
                .any(|mark| matches!(mark, Annotation::Rectangle { .. }))
        }) {
            self.poll_studies(index, true, cx);
        }
        let viewport = message.discussion.as_ref().and_then(|discussion| {
            message
                .chart_context
                .as_ref()?
                .get_viewport_for_discussion(discussion)
        });
        let mut row = Message::from_receipt(
            request,
            receipt,
            message.text,
            message.discussion,
            message.discussion_only,
        );
        row.reply_to = message.reply_to;
        row.attachment = message.attachment;
        row.submitted_viewport = viewport;
        self.sessions[index].conversation.merge(row);
        self.invalidate_timeline(index, cx);
        self.poll_results(index, cx);
        cx.notify();
    }
}

#[derive(Clone, Copy)]
enum Submission {
    New,
    Retry,
}

#[cfg(test)]
mod tests {
    use super::{Annotation, Discussion, draft_cutoff};
    use crate::annotation::Direction;
    use crate::annotation::Price;

    #[test]
    fn revocation_preserves_typed_citations_and_rejects_an_older_save_on_reopen() {
        use super::{Continuity, StateStore, StoredDraft, Uuid};
        use crate::api::{DialoguePart, DialogueReference};
        let root = tempfile::tempdir().unwrap();
        let session = Uuid::new_v4();
        let (store, mut data) = StateStore::open(root.path(), 8000, session).unwrap();
        let target = DialogueReference {
            event_ref: Uuid::new_v4(),
            part: DialoguePart::Reply,
        };
        let typed = format!(
            "手输\n> 原图引用 {}\n> 引用Hrafn 的历史回答（仅作上下文）",
            target.event_ref
        );
        data.draft
            .replace(typed.clone(), Some(Discussion::btc(25, vec![])));
        data.draft.set_reply_to(Some(target));
        data.update_http_quotes(vec![target]);
        let earlier = data.clone();
        let mut draft = StoredDraft::new(store.clone(), data);
        draft.generation = 1;
        draft.saving = true;
        let mut continuity = Continuity::Ready(Box::new(draft));
        continuity.clear_revoked_references();
        let cleaned = continuity.online().unwrap().data.clone();
        assert_eq!(cleaned.draft.text, typed);
        assert_eq!(cleaned.draft.reply_to, None);
        assert!(cleaned.draft.discussion.is_none());
        assert!(cleaned.http_quotes.is_empty());
        assert!(cleaned.draft.revision > earlier.draft.revision);
        continuity.clear_revoked_references();
        assert_eq!(continuity.online().unwrap().data, cleaned);
        store.save(1, &earlier).unwrap();
        drop(continuity);
        drop(store);
        assert_eq!(
            StateStore::open(root.path(), 8000, session).unwrap().1,
            cleaned
        );
    }

    #[test]
    fn releasing_view_flushes_last_edit_even_if_a_previous_write_is_pending() {
        use super::{StateStore, StoredDraft, Uuid};
        let session = Uuid::new_v4();
        let root = std::env::temp_dir().join(format!("hrafn-flush-{session}"));
        let (store, data) = StateStore::open(&root, 8000, session).unwrap();
        let mut draft = StoredDraft::new(store.clone(), data);
        draft.data.draft.replace("止".into(), None);
        draft.generation = 1;
        draft.saving = true;
        let earlier = draft.data.clone();
        draft.data.draft.replace("止损".into(), None);
        draft.generation += 1;
        drop(draft);
        store.save(1, &earlier).unwrap();
        drop(store);
        let (store, recovered) = StateStore::open(&root, 8000, session).unwrap();
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(recovered.draft.text, "止损");
    }

    #[test]
    fn restored_marks_keep_cutoff_until_a_drawing_is_added_or_edited() {
        let position = crate::annotation::Position {
            direction: Direction::Long,
            start_ms: 10,
            end_ms: 20,
            entry: Price::from_dollars(90),
            take_profit: Price::from_dollars(100),
            stop_loss: Price::from_dollars(85),
        };
        let old = Annotation::Position(position);
        let other = Annotation::Horizontal {
            start_ms: 10,
            price: Price::from_dollars(92),
        };
        let later = Annotation::Position(crate::annotation::Position {
            end_ms: 35,
            ..position
        });
        let saved = Discussion::btc(25, vec![old, other]);
        assert_eq!(draft_cutoff(Some(&saved), 40, &[old, other]), 25);
        assert_eq!(draft_cutoff(Some(&saved), 40, &[other]), 25);
        assert_eq!(draft_cutoff(Some(&saved), 40, &[old, other, later]), 40);
        assert_eq!(draft_cutoff(Some(&saved), 40, &[later, other]), 40);
        assert_eq!(draft_cutoff(Some(&saved), 40, &[old, old]), 40);
    }
}
