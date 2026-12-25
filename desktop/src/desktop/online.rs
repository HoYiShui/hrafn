use super::*;
use crate::api::{HistoryError, MessageState, SessionPage};
use std::time::Duration;

const RESULT_BATCH: usize = 8;

impl Desktop {
    pub(super) fn discover_sessions(&mut self, window: &Window, cx: &mut Context<Self>) {
        let Some(client) = self.discovery.clone() else {
            return;
        };
        if self.discovery_loading {
            return;
        }
        self.discovery_loading = true;
        self.discovery_error = None;
        let reader = client.clone();
        let task = cx.background_spawn(async move { reader.list_sessions() });
        cx.spawn_in(window, async move |this, cx| {
            let response = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                app.discovery_loading = false;
                match response {
                    Ok(sessions) => {
                        let first = app.sessions.len();
                        for item in sessions {
                            if !app.sessions.iter().any(|s| {
                                s.remote
                                    .as_ref()
                                    .is_some_and(|(_, id)| *id == item.session_ref)
                            }) {
                                app.add_session(
                                    item.name,
                                    Some((client.clone(), item.session_ref)),
                                    window,
                                    cx,
                                );
                            }
                        }
                        let current = &app.sessions[app.current];
                        if app.current == 0
                            && first == 2
                            && app.sessions.len() > first
                            && !current.field.read(cx).focus().is_focused(window)
                            && current.field.read(cx).committed().is_empty()
                            && current.conversation.messages.is_empty()
                            && current
                                .chart
                                .as_ref()
                                .is_some_and(|c| c.read(cx).drawings.marks.is_empty())
                        {
                            app.select_session(first, window, cx);
                        }
                    }
                    Err(error) => app.discovery_error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn start_refresh(&self, window: &Window, cx: &mut Context<Self>) {
        if self.discovery.is_none() && !self.sessions.iter().any(|s| s.remote.is_some()) {
            return;
        }
        cx.spawn_in(window, async move |this, cx| {
            let mut tick = 0;
            loop {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                tick += 1;
                if this
                    .update_in(cx, |app, window, cx| {
                        if tick % 3 == 0 {
                            if app.discovery_error.is_some() {
                                app.discover_sessions(window, cx);
                            }
                            app.load_history(app.current, None, cx);
                        }
                        for index in 0..app.sessions.len() {
                            app.check_pending_receipts(index, cx);
                            app.poll_results(index, cx);
                        }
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
        self.load_draft(index, cx);
        self.load_history(index, None, cx);
        self.load_market(index, cx);
        self.poll_results(index, cx);
    }

    pub(super) fn load_market(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let Some((client, _)) = s.remote.clone() else {
            return;
        };
        if s.market_loading || s.chart.is_some() {
            return;
        }
        s.market_loading = true;
        let task = cx.background_spawn(async move { client.candles(None) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.market_loading = false;
                match response {
                    Ok((bars, cutoff)) => {
                        let mut chart = Chart::new(bars, cutoff);
                        s.restore_draft_marks(&mut chart);
                        s.chart = Some(Self::create_chart(chart, Some(index), cx));
                        s.market_error = None;
                    }
                    Err(error) => s.market_error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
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
        if s.history_loading {
            return;
        }
        s.history_loading = true;
        let known = s.conversation.newest_history_seq;
        let observation = s.conversation.begin_read();
        let task =
            cx.background_spawn(async move { get_history_pages(&client, id, before, known) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.history_loading = false;
                match response {
                    Ok(pages) => {
                        let latest = &pages[0];
                        s.name.clone_from(&latest.name);
                        let reconnecting = s.history_error.take().is_some();
                        if before.is_some() || known.is_none() {
                            s.conversation.next_before = latest.next_before;
                        }
                        if before.is_none() {
                            s.ready = true;
                            s.conversation.newest_history_seq =
                                latest.messages.last().map(|m| m.seq).or(known);
                        }
                        for page in pages.into_iter().rev() {
                            for message in page.messages {
                                s.conversation
                                    .merge(Message::from_history(message, observation));
                            }
                        }
                        if reconnecting && app.current == index {
                            app.refresh_visible_results(index, cx);
                        }
                        app.poll_results(index, cx);
                    }
                    Err(error) => {
                        s.history_error = Some(error.message);
                        if error.inaccessible {
                            s.ready = false;
                            s.conversation.clear();
                            s.history_chart = None;
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn poll_results(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let messages = &s.conversation.messages;
        if s.results_loading || messages.is_empty() {
            return;
        }
        let mut requests = Vec::new();
        for offset in 0..messages.len() {
            let row = (s.poll_from + offset) % messages.len();
            let m = &messages[row];
            if m.state.is_pending()
                && let Some(id) = &m.identity
            {
                requests.push((id.request_id.clone(), id.event_ref, false));
                if requests.len() == RESULT_BATCH {
                    s.poll_from = row + 1;
                    break;
                }
            }
        }
        self.query_results(index, requests, cx);
    }

    fn refresh_visible_results(&mut self, index: usize, cx: &mut Context<Self>) {
        let conversation = &self.sessions[index].conversation;
        let start = conversation.scroll.logical_scroll_top().item_ix;
        let requests = conversation
            .messages
            .iter()
            .skip(start)
            .take(RESULT_BATCH)
            .filter(|m| !m.state.is_pending())
            .filter_map(|m| m.identity.as_ref())
            .map(|id| (id.request_id.clone(), id.event_ref, true))
            .collect();
        self.query_results(index, requests, cx);
    }

    fn query_results(
        &mut self,
        index: usize,
        requests: Vec<(String, Uuid, bool)>,
        cx: &mut Context<Self>,
    ) {
        let s = &mut self.sessions[index];
        let Some((client, session)) = s.remote.clone() else {
            return;
        };
        if s.results_loading || requests.is_empty() {
            return;
        }
        s.results_loading = true;
        let observation = s.conversation.begin_read();
        let task = cx.background_spawn(async move {
            let mut results = Vec::new();
            for (request, event, recheck_terminal) in requests {
                match client.get_result(session, &request) {
                    Ok(Some(result)) if result.event_ref == event => {
                        results.push((request, event, result.state));
                    }
                    Ok(None) if recheck_terminal => {
                        results.push((request, event, MessageState::Unavailable));
                    }
                    Ok(_) => (),
                    Err(_) => break,
                }
            }
            results
        });
        cx.spawn(async move |this, cx| {
            let results = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.results_loading = false;
                for (request, event, state) in results {
                    s.conversation
                        .update_result(&request, event, state, observation);
                }
                cx.notify();
            });
        })
        .detach();
    }
}

fn get_history_pages(
    client: &Client,
    session: Uuid,
    before: Option<i64>,
    known: Option<i64>,
) -> Result<Vec<SessionPage>, HistoryError> {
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
