use super::*;
use crate::api::{CandleHistory, HistoryError, Interval, SessionPage};
use std::{collections::HashMap, time::Duration};

#[path = "market_refresh.rs"]
mod market_refresh;
use market_refresh::{MarketReads, MarketStream};

#[derive(Default)]
pub(super) struct Market {
    interval: Interval,
    request: Option<MarketRequest>,
    waiting_for_draft: bool,
    charts: HashMap<Interval, CachedChart>,
    reads: MarketReads,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct MarketRequest {
    interval: Interval,
    id: Uuid,
    access_generation: u64,
}

struct CachedChart {
    entity: Entity<Chart>,
    warmup_warning: Option<String>,
    restored: bool,
    stream: MarketStream,
}

impl Session {
    pub(super) fn market_preview(&self) -> Option<&Entity<Chart>> {
        if !self.continuity.can_edit() {
            self.market
                .charts
                .get(&self.market.interval)
                .map(|c| &c.entity)
        } else {
            None
        }
    }

    fn saved_market_draft(&self) -> Option<&Discussion> {
        self.continuity
            .online()?
            .data
            .draft
            .discussion
            .as_ref()
            .filter(|draft| !draft.annotations.is_empty())
    }

    fn has_attachments_for_other_interval(&self, interval: Interval, cx: &App) -> bool {
        if let Some(chart) = &self.chart {
            let chart = chart.read(cx);
            return chart.interval_ms != interval.ms() && !chart.drawings.attached.is_empty();
        }
        self.saved_market_draft()
            .is_some_and(|draft| draft.supported_interval() != Some(interval))
    }

    fn is_loading_market_draft(&self) -> bool {
        matches!(self.continuity, Continuity::Unloaded | Continuity::Loading)
    }

    fn activate_market_chart(&mut self, interval: Interval, cx: &mut Context<Desktop>) {
        self.market_loading = false;
        if self.has_attachments_for_other_interval(interval, cx) {
            self.market_error = Some(SWITCH_WITH_ATTACHMENTS.into());
            return;
        }
        let cached = self.market.charts.get_mut(&interval).expect("cached chart");
        self.market_error.clone_from(&cached.warmup_warning);
        if self.ready && self.continuity.can_edit() {
            let entity = cached.entity.clone();
            let restore = !std::mem::replace(&mut cached.restored, true);
            self.chart = Some(entity.clone());
            entity.update(cx, |chart, cx| {
                if restore {
                    self.restore_live_chart(chart);
                }
                cx.notify();
            });
        }
    }
}

const SWITCH_WITH_ATTACHMENTS: &str = "请先发送草稿或解除标注附件，再切换周期";

impl Session {
    pub(super) fn clear_resolved_market_notice(&mut self, cx: &App) {
        if self.market_error.as_deref() == Some(SWITCH_WITH_ATTACHMENTS)
            && self.draft_discussion(cx).is_none()
        {
            self.market_error = self
                .market
                .charts
                .get(&self.market.interval)
                .and_then(|cached| cached.warmup_warning.clone());
        }
    }
}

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
        self.start_result_refresh(cx);
        self.start_market_refresh(cx);
        cx.spawn_in(window, async move |this, cx| {
            let mut tick = 0;
            loop {
                cx.background_executor().timer(Duration::from_secs(2)).await;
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
        self.sessions[index].market.reads.invalidate();
        self.load_draft(index, cx);
        self.load_history(index, None, cx);
        self.load_market(index, cx);
        self.refresh_market(cx);
        self.poll_results(index, cx);
    }

    pub(super) fn load_market(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        if !s.ready || s.remote.is_none() || s.chart.is_some() {
            return;
        }
        let interval = s
            .saved_market_draft()
            .and_then(Discussion::supported_interval)
            .or_else(|| s.saved_chart_interval())
            .unwrap_or(s.market.interval);
        self.load_market_interval(index, interval, cx);
    }

    pub(super) fn resume_market_after_draft(&mut self, index: usize, cx: &mut Context<Self>) {
        let market = &mut self.sessions[index].market;
        if std::mem::take(&mut market.waiting_for_draft)
            || market.request.is_some()
            || !market.charts.is_empty()
        {
            // A retry can have a read-only chart cached at a different interval.
            self.load_market(index, cx);
        }
    }

    pub(super) fn switch_interval(&mut self, interval: Interval, cx: &mut Context<Self>) {
        let index = self.current;
        let s = &mut self.sessions[index];
        if s.remote.is_none() {
            return;
        }
        if s.has_attachments_for_other_interval(interval, cx) {
            s.market_error = Some(SWITCH_WITH_ATTACHMENTS.into());
            cx.notify();
            return;
        }
        self.cancel_chart_interaction(cx);
        self.sessions[index].history_chart = None;
        self.load_market_interval(index, interval, cx);
    }

    fn load_market_interval(&mut self, index: usize, interval: Interval, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let Some((client, _)) = s.remote.clone().filter(|_| s.ready) else {
            return;
        };
        if s.has_attachments_for_other_interval(interval, cx) {
            s.market_loading = false;
            s.market_error = Some(SWITCH_WITH_ATTACHMENTS.into());
            cx.notify();
            return;
        }
        if s.market.interval != interval {
            s.market.reads.invalidate();
            s.market.interval = interval;
        }
        if s.is_loading_market_draft() {
            // Wait for persisted attachments to establish the interval before creating a live chart.
            s.market.request = None;
            s.market.waiting_for_draft = true;
            s.market_loading = true;
            cx.notify();
            return;
        }
        if s.market.charts.contains_key(&interval) {
            s.market.request = None;
            s.activate_market_chart(interval, cx);
            if self.current == index {
                self.refresh_market(cx);
            }
            cx.notify();
            return;
        }
        let access_generation = s.result_poll.access_generation;
        if s.market.request.is_some_and(|request| {
            request.interval == interval && request.access_generation == access_generation
        }) {
            return;
        }
        let request = MarketRequest {
            interval,
            id: Uuid::new_v4(),
            access_generation,
        };
        s.market.request = Some(request);
        s.market_loading = true;
        s.market_error = None;
        let task =
            cx.background_spawn(async move { client.candle_history_with_cursor(interval, None) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                if s.market.request != Some(request) {
                    return;
                }
                s.market.request = None;
                s.market_loading = false;
                if s.result_poll.access_generation != access_generation {
                    cx.notify();
                    return;
                }
                match response {
                    Ok((
                        CandleHistory {
                            bars,
                            as_of_ms,
                            warmup_warning,
                        },
                        older_before_ms,
                    )) => {
                        let mut chart = Chart::new(bars, as_of_ms);
                        chart.interval_ms = interval.ms();
                        let stream = MarketStream::new(older_before_ms, chart.last_closed_ms());
                        let entity = Self::create_chart(chart, Some(index), cx);
                        s.market.charts.insert(
                            interval,
                            CachedChart {
                                entity,
                                warmup_warning,
                                restored: false,
                                stream,
                            },
                        );
                        // Attachments may have been added to the still-visible chart during the read.
                        if !s.is_loading_market_draft() {
                            s.activate_market_chart(interval, cx);
                        }
                        if app.current == index {
                            app.refresh_market(cx);
                        }
                    }
                    Err(error) => {
                        s.market_error =
                            Some(format!("{} 行情加载失败 · {error}", interval.label()))
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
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
        let access_generation = s.result_poll.access_generation;
        let observation = s.conversation.begin_read();
        let task =
            cx.background_spawn(async move { get_history_pages(&client, id, before, known) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.history_loading = false;
                if s.result_poll.access_generation != access_generation {
                    return;
                }
                match response {
                    Ok(pages) => {
                        let was_ready = s.ready;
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
                            s.conversation.recheck_visible_results();
                        }
                        app.reconcile_history_receipts(index, cx);
                        if !was_ready {
                            app.load_market(index, cx);
                        }
                        app.poll_results(index, cx);
                    }
                    Err(error) => {
                        s.history_error = Some(error.message);
                        if error.inaccessible {
                            s.revoke_conversation_access();
                        }
                    }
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
