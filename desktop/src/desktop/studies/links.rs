use super::*;
use crate::api::{MessageState, SessionPage, studies::StudyLink};

const UNAVAILABLE: &str = "暂时无法读取原研究，请稍后重试";
const MISSING: &str = "原研究已失效或无权访问";

impl StudyLink {
    fn read_source(
        &self,
        client: &Client,
        personal: Uuid,
    ) -> Result<(Vec<Study>, Vec<SessionPage>), &'static str> {
        let list = client.list_sessions().map_err(|_| UNAVAILABLE)?;
        if !list.market_studies
            || list.personal.is_none_or(|s| s.session_ref != personal)
            || !list
                .sessions
                .iter()
                .any(|s| s.session_ref == self.session_ref)
        {
            return Err(MISSING);
        }
        let studies = client.list_studies(self.session_ref).map_err(|e| match e {
            Failure::Denied => MISSING,
            _ => UNAVAILABLE,
        })?;
        if !studies.iter().any(|s| {
            s.task_ref == self.task_ref
                && self.revision > 0
                && s.revision >= self.revision
                && s.interval == self.interval
                && s.start_ms == self.start_ms
                && s.end_ms == self.end_ms
        }) {
            return Err(MISSING);
        }
        // Keep Personal visible until the exact question is readable, even on an older page.
        let mut pages: Vec<SessionPage> = Vec::new();
        let mut before = None;
        loop {
            let page = client
                .get_session_messages(self.session_ref, before)
                .map_err(|e| if e.inaccessible { MISSING } else { UNAVAILABLE })?;
            if pages
                .first()
                .is_some_and(|p| p.binding_epoch != page.binding_epoch)
            {
                return Err(UNAVAILABLE);
            }
            let found = page.messages.iter().any(|m| m.event_ref == self.task_ref);
            before = page.next_before;
            pages.push(page);
            if found {
                return Ok((studies, pages));
            }
            if before.is_none() {
                return Err("找不到这项研究的原问题");
            }
        }
    }
}

impl Desktop {
    pub(in crate::desktop) fn study_links(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        if self.personal != Some(index)
            || message.study_links.is_empty()
            || !matches!(message.state, MessageState::Reply { .. })
        {
            return None;
        }
        let event = message.id();
        let mut links = div().flex().flex_col().gap(px(5.)).mt(px(6.)).w_full();
        for (n, link) in message.study_links.iter().enumerate() {
            let desktop = desktop.clone();
            let link = link.clone();
            let time = |ms, format: &str| {
                jiff::Timestamp::from_millisecond(ms)
                    .map(|t| t.strftime(format).to_string())
                    .unwrap_or_default()
            };
            let start = time(link.start_ms, "%Y-%m-%d %H:%M");
            let same_day =
                link.start_ms.div_euclid(86_400_000) == link.end_ms.div_euclid(86_400_000);
            let end = time(
                link.end_ms,
                if same_day { "%H:%M" } else { "%Y-%m-%d %H:%M" },
            );
            let label = format!(
                "{} · {} · {start} – {end} UTC",
                link.instruments.join("/"),
                link.interval
            );
            links = links.child(
                row()
                    .gap(px(8.))
                    .flex_wrap()
                    .text_size(px(12.))
                    .text_color(rgb(p.muted))
                    .child(
                        button(p, format!("study-open-{event}-{n}"), true)
                            .h(px(28.))
                            .child("回到原研究")
                            .on_click(move |_, window, cx| {
                                desktop.update(cx, |app, cx| {
                                    app.open_study_link(index, event, link.clone(), window, cx)
                                })
                            }),
                    )
                    .child(label),
            );
        }
        Some(links)
    }

    fn study_destination(
        &self,
        index: usize,
        event: Uuid,
        link: &StudyLink,
    ) -> Result<usize, &'static str> {
        let source = &self.sessions[index];
        let (client, _) = source.remote.as_ref().ok_or(MISSING)?;
        if self.personal != Some(index)
            || !client.personal
            || !source.ready
            || self.study_port != Some(client.port)
            || !source.conversation.messages.iter().any(|m| {
                m.id() == event
                    && matches!(m.state, MessageState::Reply { .. })
                    && m.study_links.contains(link)
            })
        {
            return Err(MISSING);
        }
        let target = self
            .sessions
            .iter()
            .position(|s| {
                s.remote.as_ref().is_some_and(|(other, id)| {
                    *id == link.session_ref && !other.personal && client.shares_connection(other)
                })
            })
            .ok_or("原交易会话未连接或无权访问")?;
        if self.is_session_archived(target) {
            return Err("原交易会话已归档，请先在侧栏恢复会话");
        }
        Ok(target)
    }

    fn open_study_link(
        &mut self,
        index: usize,
        event: Uuid,
        link: StudyLink,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let target = self.study_destination(index, event, &link);
        let state = &mut self.sessions[index].studies;
        state.link_read = None;
        cx.notify();
        let target = match target {
            Err(reason) => {
                state.link_notice = Some(reason);
                return;
            }
            Ok(target) => target,
        };
        let token = Uuid::new_v4();
        state.link_read = Some(token);
        state.link_notice = Some("正在查找原研究…");
        let personal = self.sessions[index].remote.as_ref().unwrap().1;
        let (client, _) = self.sessions[target].remote.clone().unwrap();
        let generation = self.sessions[target].result_poll.access_generation;
        let task = cx.background_spawn(async move {
            let result = link.read_source(&client, personal);
            (link, result)
        });
        cx.spawn_in(window, async move |this, cx| {
            let (link, result) = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                if app.current != index || app.sessions[index].studies.link_read != Some(token) {
                    return;
                }
                app.sessions[index].studies.link_read = None;
                let result = app
                    .study_destination(index, event, &link)
                    .and_then(|current| {
                        if current != target
                            || app.sessions[target].result_poll.access_generation != generation
                        {
                            Err(MISSING)
                        } else {
                            result
                        }
                    });
                let (items, pages) = match result {
                    Ok(data) => data,
                    Err(reason) => {
                        app.sessions[index].studies.link_notice = Some(reason);
                        cx.notify();
                        return;
                    }
                };
                let session = &mut app.sessions[target];
                let conversation = &mut session.conversation;
                let observation = conversation.begin_read();
                if conversation.newest_history_seq.is_none() {
                    conversation.next_before = pages.last().and_then(|p| p.next_before);
                    conversation.newest_history_seq = pages[0].messages.last().map(|m| m.seq);
                }
                for page in pages.into_iter().rev() {
                    for message in page.messages {
                        conversation.merge(Message::from_history(message, observation));
                    }
                }
                let id = link.task_ref;
                if !conversation.messages.iter().any(|m| m.id() == id) {
                    app.sessions[index].studies.link_notice = Some(MISSING);
                    cx.notify();
                    return;
                }
                conversation.source_jump = None;
                session.studies.items = items;
                session.studies.selected = Some(id);
                session.studies.cited = Some((id, link.revision));
                session.studies.target = Some(id);
                app.select_session(target, window, cx);
                app.workspace.return_to_chat(window.viewport_size().width);
                app.refresh_study_rows(target, cx);
                app.reveal_study(target, cx);
            });
        })
        .detach();
    }
}
