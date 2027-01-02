use super::*;
use crate::api::{ResultProtocol, ResultRead};
use std::time::{Duration, Instant};

const PROGRESS_INTERVAL: Duration = Duration::from_millis(90);
const LEGACY_INTERVAL: Duration = Duration::from_secs(2);
const LEGACY_PROBE_INTERVAL: Duration = Duration::from_secs(12);
const RESULT_BATCH: usize = 8;

#[derive(Default)]
pub(super) struct ResultPoll {
    loading: bool,
    pub generation: u64,
    pub access_generation: u64,
    from: usize,
    protocol: ResultProtocol,
    legacy_probe: Option<Instant>,
    next_read: Option<Instant>,
    waiting_since: Option<Instant>,
    pub disconnected: bool,
}

impl ResultPoll {
    pub fn cancel(&mut self) {
        // Keep the in-flight slot occupied until the transport actually returns.
        self.generation += 1;
        self.next_read = None;
        self.waiting_since = None;
    }

    fn schedule_read(&mut self, now: Instant, pending_unchanged: bool) {
        // A stalled model or an expired worker lease can keep the same two
        // pending messages visible for minutes. Resume full speed on any delta.
        let waiting = if pending_unchanged {
            now.duration_since(*self.waiting_since.get_or_insert(now))
        } else {
            self.waiting_since = None;
            Duration::ZERO
        };
        self.next_read = if self.protocol == ResultProtocol::Legacy {
            self.legacy_probe.get_or_insert(now + LEGACY_PROBE_INTERVAL);
            Some(now + LEGACY_INTERVAL)
        } else if self.disconnected {
            Some(now + Duration::from_secs(1))
        } else if waiting >= Duration::from_secs(15) {
            Some(now + Duration::from_millis(750))
        } else if waiting >= Duration::from_secs(5) {
            Some(now + Duration::from_millis(300))
        } else {
            None
        };
    }
}

impl Session {
    pub(super) fn revoke_conversation_access(&mut self) {
        self.workspace_authority.revoke();
        self.result_poll.cancel();
        self.result_poll.access_generation += 1;
        self.result_poll.disconnected = false;
        self.generation_stop = Default::default();
        self.text_recovery = Default::default();
        let reading_reference = self.conversation.reference.is_loading();
        self.conversation.clear();
        if reading_reference {
            self.conversation.reference = dialogue_reference::ReferenceNavigation::Notice(
                dialogue_reference::REFERENCE_ACCESS_LOST,
            );
        }
        self.find.revoke_access();
        self.message_actions = Default::default();
        self.agent_layer.clear_source();
        self.watch.revoke_access();
        self.companions.revoke_access();
        self.studies = Default::default();
        self.resource_exports.clear();
        self.overview = None;
        self.memory = None;
        self.today = Default::default();
        self.history_chart = None;
        self.chart = None;
        let pair = self.market.pair;
        self.market = Default::default();
        self.market.pair = pair;
        self.market_loading = false;
        self.market_error = None;
        self.ready = false;
    }
}

impl Desktop {
    pub(super) fn start_result_refresh(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(PROGRESS_INTERVAL).await;
                if this
                    .update(cx, |app, cx| {
                        app.poll_results(app.current, cx);
                        app.poll_review_access(cx);
                        if app.sessions[app.current]
                            .overview
                            .as_mut()
                            .is_some_and(|panel| panel.expire())
                        {
                            cx.notify();
                        }
                        if app.study_port.is_some() {
                            app.poll_studies(app.current, false, cx);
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

    pub(super) fn poll_results(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.current != index {
            return;
        }
        let s = &mut self.sessions[index];
        let Some((client, session)) = s.remote.clone() else {
            return;
        };
        let poll = &mut s.result_poll;
        let now = Instant::now();
        if poll.loading || poll.next_read.is_some_and(|next| now < next) {
            return;
        }
        let messages = &s.conversation.messages;
        let workspace_target = s.workspace_authority.get_result_target(session);
        let mut requests: Vec<_> = workspace_target.iter().cloned().collect();
        'batch: for pending in [true, false] {
            for offset in 0..messages.len() {
                let row = (poll.from + offset) % messages.len();
                let message = &messages[row];
                if message.state.is_pending() == pending
                    && (pending || !message.result_checked)
                    && let Some(id) = message.http_identity()
                    && !workspace_target.as_ref().is_some_and(|(request, event)| {
                        *request == id.request_id && *event == id.event_ref
                    })
                {
                    requests.push((id.request_id.clone(), id.event_ref));
                    if requests.len() == RESULT_BATCH {
                        poll.from = row + 1;
                        break 'batch;
                    }
                }
            }
        }
        if requests.is_empty() {
            return;
        }
        if poll.legacy_probe.is_some_and(|probe| now >= probe) {
            poll.protocol = ResultProtocol::Unknown;
            poll.legacy_probe = None;
        }
        poll.loading = true;
        let generation = poll.generation;
        let mut protocol = poll.protocol;
        let observation = s.conversation.begin_read();
        let task = cx.background_spawn(async move {
            let mut reads = Vec::new();
            let mut disconnected = false;
            for (request, event) in requests {
                let workspace_read = workspace_target
                    .as_ref()
                    .is_some_and(|target| target.0 == request && target.1 == event);
                if workspace_read && protocol == ResultProtocol::Legacy {
                    protocol = ResultProtocol::Unknown;
                }
                let Ok(read) = client.get_session_result(session, &request, &mut protocol) else {
                    disconnected = true;
                    break;
                };
                let inaccessible = matches!(read, ResultRead::Inaccessible);
                reads.push((request, event, workspace_read, read));
                if inaccessible {
                    break;
                }
            }
            (reads, protocol, disconnected)
        });
        cx.spawn(async move |this, cx| {
            let (reads, protocol, disconnected) = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                let poll = &mut s.result_poll;
                poll.loading = false;
                if app.current != index || poll.generation != generation {
                    return;
                }
                poll.protocol = protocol;
                let connection_changed = poll.disconnected != disconnected;
                let mut content_changed = false;
                if poll.disconnected && !disconnected {
                    s.conversation.recheck_visible_results();
                }
                poll.disconnected = disconnected;
                if disconnected || connection_changed {
                    s.workspace_authority.revoke();
                }
                let source_loss = s.conversation.source_loss_revision;
                let mut workspace_action = None;
                for (request, event, workspace_read, read) in reads {
                    if matches!(read, ResultRead::Inaccessible) {
                        s.revoke_conversation_access();
                        s.history_error = Some("当前无权读取会话".into());
                        app.invalidate_timeline(index, cx);
                        cx.notify();
                        return;
                    }
                    if workspace_read
                        && s.conversation
                            .is_workspace_result_current(&request, event, observation)
                    {
                        workspace_action = s
                            .workspace_authority
                            .claim_action_if_current(session, &request, event, &read);
                    }
                    content_changed |=
                        s.conversation
                            .update_result(&request, event, read, protocol, observation);
                }
                let pending = s
                    .conversation
                    .messages
                    .iter()
                    .any(|m| m.http_identity().is_some() && m.state.is_pending());
                poll.schedule_read(
                    Instant::now(),
                    pending && !content_changed && !connection_changed,
                );
                if disconnected && connection_changed {
                    s.invalidate_history_sources_for_reconnect();
                    cx.notify();
                }
                if source_loss != s.conversation.source_loss_revision {
                    app.revalidate_watch_sources(index, cx);
                    app.refresh_agent_layer(cx);
                }
                if content_changed {
                    app.save_unavailable_drawings(index, cx);
                    app.mark_timeline_content_changed(index, cx);
                    cx.notify();
                } else if connection_changed {
                    app.invalidate_timeline(index, cx);
                }
                if let Some((binding, action)) = workspace_action {
                    app.schedule_workspace_action(index, binding, action, cx);
                }
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Duration, Instant, LEGACY_INTERVAL, LEGACY_PROBE_INTERVAL, ResultPoll, ResultProtocol,
    };

    #[test]
    fn slow_polling_stops_when_processing_begins_or_session_changes() {
        let mut poll = ResultPoll::default();
        let start = Instant::now();
        poll.schedule_read(start, true);
        assert!(poll.next_read.is_none());
        let later = start + Duration::from_secs(6);
        poll.schedule_read(later, true);
        assert_eq!(poll.next_read, Some(later + Duration::from_millis(300)));
        let stalled = start + Duration::from_secs(16);
        poll.schedule_read(stalled, true);
        assert_eq!(poll.next_read, Some(stalled + Duration::from_millis(750)));
        poll.schedule_read(stalled, false);
        assert!(poll.next_read.is_none());
        assert!(poll.waiting_since.is_none());
        poll.disconnected = true;
        poll.schedule_read(later, false);
        assert_eq!(poll.next_read, Some(later + Duration::from_secs(1)));
        poll.cancel();
        assert!(poll.next_read.is_none());
        poll.protocol = ResultProtocol::Legacy;
        poll.schedule_read(later, false);
        assert_eq!(poll.next_read, Some(later + LEGACY_INTERVAL));
        assert_eq!(poll.legacy_probe, Some(later + LEGACY_PROBE_INTERVAL));
    }
}
