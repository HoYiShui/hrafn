use super::*;
use crate::api::{
    MessageOrigin, SessionPage,
    memory::{Origin, Record},
};

const UNAVAILABLE: &str = "原话已失效或暂时无法访问";

#[derive(Default)]
pub(super) struct Navigation {
    request: Option<Uuid>,
    checking: bool,
    pub open: Option<Open>,
    pub notice: Option<&'static str>,
}

pub(super) struct Open {
    source: Record,
    personal: usize,
    offset: ListOffset,
}

#[derive(Clone)]
struct Target {
    index: usize,
    client: Client,
    id: Uuid,
    access: u64,
    history: u64,
    epoch: Option<Uuid>,
}

impl Target {
    fn current(&self, app: &Desktop) -> bool {
        let session = &app.sessions[self.index];
        !app.is_session_archived(self.index)
            && session.result_poll.access_generation == self.access
            && session.history_generation == self.history
            && session.memory_binding_epoch == self.epoch
            && if self.client.personal {
                app.personal == Some(self.index)
            } else {
                app.overview_sessions.contains(&self.id)
            }
    }
}

fn read_source(
    personal: &Target,
    targets: &[Target],
    event: Uuid,
) -> Option<(Target, Record, Vec<SessionPage>)> {
    let source = personal.client.memory_source(event)?;
    let target = targets.iter().find(|t| match source.session_ref {
        None => t.index == personal.index,
        Some(id) => !t.client.personal && t.id == id,
    })?;
    let list = personal.client.list_sessions().ok()?;
    if list.personal?.session_ref != personal.id
        || (!target.client.personal && !list.sessions.iter().any(|s| s.session_ref == target.id))
    {
        return None;
    }
    let mut pages: Vec<SessionPage> = Vec::new();
    let mut before = None;
    loop {
        let page = target.client.get_session_messages(target.id, before).ok()?;
        if pages
            .first()
            .is_some_and(|p| p.binding_epoch != page.binding_epoch)
        {
            return None;
        }
        let found = page.messages.iter().find(|m| m.event_ref == event);
        if let Some(m) = found {
            if m.text.as_ref() != Some(&source.text)
                || !matches!(
                    (&source.origin, m.origin),
                    (Origin::Http, MessageOrigin::Http)
                        | (Origin::Telegram, MessageOrigin::Telegram)
                )
            {
                return None;
            }
            pages.push(page);
            // A grant or the original input may have changed while paging backwards.
            if personal.client.memory_source(event)? != source {
                return None;
            }
            return Some((target.clone(), source, pages));
        }
        before = Some(page.next_before?);
        pages.push(page);
    }
}

impl Desktop {
    pub(super) fn open_memory_source(
        &mut self,
        event: Uuid,
        message: Uuid,
        document: std::rc::Rc<markdown::Document>,
        reply: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let index = self.current;
        if self.personal != Some(index) {
            return;
        }
        let Some((client, _)) = &self.sessions[index].remote else {
            return;
        };
        let targets: Vec<_> = self
            .sessions
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                let (remote, id) = s.remote.as_ref()?;
                let target = Target {
                    index: i,
                    client: remote.clone(),
                    id: *id,
                    access: s.result_poll.access_generation,
                    history: s.history_generation,
                    epoch: s.memory_binding_epoch,
                };
                (remote.port == client.port && target.current(self)).then_some(target)
            })
            .collect();
        let Some(personal) = targets.iter().find(|t| t.index == index).cloned() else {
            return;
        };
        let token = Uuid::new_v4();
        self.source.request = Some(token);
        self.source.notice = Some("正在核对原话…");
        cx.notify();
        let reader = personal.clone();
        let task = cx.background_spawn(async move { read_source(&reader, &targets, event) });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                if app.current != index || app.source.request != Some(token) {
                    return;
                }
                let unchanged = app.sessions[index]
                    .conversation
                    .messages
                    .iter()
                    .find(|m| m.id() == message)
                    .and_then(|m| {
                        if reply {
                            m.reply_document()
                        } else {
                            m.question_document()
                        }
                    })
                    .is_some_and(|current| std::rc::Rc::ptr_eq(&current, &document));
                let Some((target, source, pages)) =
                    result.filter(|(t, _, _)| unchanged && t.current(app) && personal.current(app))
                else {
                    app.invalidate_source(window, cx);
                    return;
                };
                let offset = app.sessions[index].conversation.scroll.logical_scroll_top();
                let conversation = &mut app.sessions[target.index].conversation;
                let observation = conversation.begin_read();
                if conversation.newest_history_seq.is_none()
                    || conversation.next_before.is_some_and(|cursor| {
                        pages.last().is_some_and(|p| p.next_before < Some(cursor))
                    })
                {
                    conversation.next_before = pages.last().and_then(|p| p.next_before);
                }
                conversation.newest_history_seq = pages[0].messages.last().map(|m| m.seq);
                for page in pages.into_iter().rev() {
                    for message in page.messages {
                        conversation.merge(Message::from_history(message, observation));
                    }
                }
                if !conversation.messages.iter().any(|m| {
                    m.id() == event
                        && m.text.as_ref() == Some(&source.text)
                        && m.is_telegram() == (source.origin == Origin::Telegram)
                }) {
                    app.invalidate_source(window, cx);
                    return;
                }
                conversation.source_jump = None;
                conversation.memory_source = Some(event);
                app.select_session(target.index, window, cx);
                app.workspace.return_to_chat(window.viewport_size().width);
                app.source = Navigation {
                    request: Some(token),
                    open: Some(Open {
                        personal: index,
                        source,
                        offset,
                    }),
                    ..Default::default()
                };
                app.jump_question(event, cx);
            });
        })
        .detach();
    }

    pub(super) fn back_from_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.source.open.take() else {
            return;
        };
        self.source = Default::default();
        if self.personal == Some(open.personal) && !self.is_session_archived(open.personal) {
            if self.current == open.personal {
                self.sessions[self.current]
                    .find
                    .clear_question_target(open.source.event_ref);
                self.sessions[self.current].conversation.memory_source = None;
                self.invalidate_timeline(self.current, cx);
                self.sessions[self.current]
                    .conversation
                    .scroll
                    .scroll_to(open.offset);
            }
            self.select_session(open.personal, window, cx);
            self.workspace.return_to_chat(window.viewport_size().width);
        }
        cx.notify();
    }

    pub(super) fn invalidate_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.source.request.is_none() {
            return;
        }
        if self.source.open.is_some() {
            self.sessions[self.current].invalidate_history_sources();
            self.invalidate_timeline(self.current, cx);
            self.back_from_source(window, cx);
        }
        self.source = Navigation {
            notice: Some(UNAVAILABLE),
            ..Default::default()
        };
        cx.notify();
    }

    pub(super) fn check_memory_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = &self.source.open else {
            return;
        };
        if self.source.checking {
            return;
        }
        let token = self.source.request;
        let event = open.source.event_ref;
        let Some((client, _)) = self.sessions[open.personal].remote.clone() else {
            return;
        };
        self.source.checking = true;
        let task = cx.background_spawn(async move { client.memory_source(event) });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                if app.source.request != token {
                    return;
                }
                app.source.checking = false;
                if app.source.open.as_ref().map(|o| &o.source) != result.as_ref()
                    || app.sessions[app.current].conversation.memory_source != Some(event)
                {
                    app.invalidate_source(window, cx);
                }
            });
        })
        .detach();
    }
}
