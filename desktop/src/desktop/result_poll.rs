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
    generation: u64,
    pub access_generation: u64,
    from: usize,
    protocol: ResultProtocol,
    legacy_probe: Option<Instant>,
    next_legacy_read: Option<Instant>,
    pub disconnected: bool,
}

impl ResultPoll {
    pub fn cancel(&mut self) {
        // Keep the in-flight slot occupied until the transport actually returns.
        self.generation += 1;
    }
}

impl Session {
    pub(super) fn revoke_conversation_access(&mut self) {
        self.result_poll.cancel();
        self.result_poll.access_generation += 1;
        self.result_poll.disconnected = false;
        self.conversation.clear();
        self.watch.revoke_access();
        self.history_chart = None;
        self.ready = false;
    }
}

impl Desktop {
    pub(super) fn start_result_refresh(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(PROGRESS_INTERVAL).await;
                if this
                    .update(cx, |app, cx| app.poll_results(app.current, cx))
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
        if poll.loading || poll.next_legacy_read.is_some_and(|next| now < next) {
            return;
        }
        let messages = &s.conversation.messages;
        let mut requests = Vec::new();
        'batch: for pending in [true, false] {
            for offset in 0..messages.len() {
                let row = (poll.from + offset) % messages.len();
                let message = &messages[row];
                if message.state.is_pending() == pending
                    && (pending || !message.result_checked)
                    && let Some(id) = &message.identity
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
                let Ok(read) = client.get_session_result(session, &request, &mut protocol) else {
                    disconnected = true;
                    break;
                };
                let inaccessible = matches!(read, ResultRead::Inaccessible);
                reads.push((request, event, read));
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
                if protocol == ResultProtocol::Legacy {
                    let now = Instant::now();
                    poll.next_legacy_read = Some(now + LEGACY_INTERVAL);
                    poll.legacy_probe.get_or_insert(now + LEGACY_PROBE_INTERVAL);
                } else {
                    poll.next_legacy_read = None;
                }
                let connection_changed = poll.disconnected != disconnected;
                let mut content_changed = false;
                if poll.disconnected && !disconnected {
                    s.conversation.recheck_visible_results();
                }
                poll.disconnected = disconnected;
                for (request, event, read) in reads {
                    if matches!(read, ResultRead::Inaccessible) {
                        s.revoke_conversation_access();
                        s.history_error = Some("当前无权读取会话".into());
                        app.invalidate_timeline(index, cx);
                        cx.notify();
                        return;
                    }
                    content_changed |=
                        s.conversation
                            .update_result(&request, event, read, protocol, observation);
                }
                if content_changed {
                    app.mark_timeline_content_changed(index, cx);
                } else if connection_changed {
                    app.invalidate_timeline(index, cx);
                }
            });
        })
        .detach();
    }
}
