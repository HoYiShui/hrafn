mod accounts;

use super::{
    layout::{button, row},
    *,
};
use crate::api::{
    DialoguePart, DialogueReference, DialogueSource, MessageState,
    studies::{Status, Study, StudyLink, export::Target},
    web_sources::WebSourceReceipt,
};

pub(super) use accounts::Accounts;

pub(super) struct StudyExport {
    target: Target,
    link: StudyLink,
    name: String,
}

#[derive(Clone, Copy)]
enum MessageResource {
    Reply,
    File,
    Chart,
    Web(Uuid),
}

impl MessageResource {
    fn is_visible(self, message: &Message) -> bool {
        match self {
            Self::Reply => {
                matches!(&message.state, MessageState::Reply { text, .. } if !text.trim().is_empty())
                    && !message.has_hidden_reply()
            }
            Self::File => message.attachment.is_some(),
            Self::Chart => message.discussion.is_some(),
            Self::Web(id) => {
                !message.has_hidden_reply()
                    && message.web_sources().iter().any(|call| {
                        call.tool.tool_call_ref == id
                            && !matches!(call.receipt, WebSourceReceipt::Failed { .. })
                    })
            }
        }
    }
}

impl Desktop {
    fn has_resource_access(&self, index: usize) -> bool {
        let session = &self.sessions[index];
        session.remote.is_some()
            && session.ready
            && session.history_error.is_none()
            && !self.is_navigation_revoked(index)
    }

    pub(super) fn research_panel(&self, cx: &Context<Self>) -> Div {
        let index = self.current;
        let session = &self.sessions[index];
        let p = Palette::get(cx);
        let mut list = panel(p);
        if !self.has_resource_access(index) {
            return list.child(note(p, "研究暂不可用"));
        }
        let mut found = false;
        if session.studies.offline {
            list = list.child(note(p, "选区研究暂不可用"));
        } else {
            for study in &session.studies.items {
                found = true;
                list = list.child(self.render_study_resource(index, study, "research", cx));
            }
        }
        if self.personal == Some(index) && !session.studies.offline {
            for message in session.conversation.messages.iter().rev() {
                if !message.has_hidden_reply() && !message.study_links.is_empty() {
                    found = true;
                    list = list.children(self.study_links(index, message, &cx.entity(), p));
                }
            }
            list = list.children(session.studies.link_notice.map(|notice| note(p, notice)));
        }
        for message in session.conversation.messages.iter().rev() {
            let Some(identity) = &message.identity else {
                continue;
            };
            if !MessageResource::Reply.is_visible(message) {
                continue;
            }
            let source = DialogueSource {
                event_ref: identity.event_ref,
                seq: identity.seq,
            };
            // Group continuations within a reply. The same publication may be read
            // at another cutoff in a later reply and must retain its own link.
            let mut documents = std::collections::HashSet::new();
            for call in message.web_sources() {
                let WebSourceReceipt::Fetch {
                    item, observation, ..
                } = &call.receipt
                else {
                    continue;
                };
                if !documents.insert(&item.url) {
                    continue;
                }
                found = true;
                let label = if observation.observed_after_cutoff {
                    format!("{} · 截止后读取", observation.source)
                } else {
                    format!("{} · 网页原文", observation.source)
                };
                list = list.child(self.render_message_resource(
                    source,
                    MessageResource::Web(call.tool.tool_call_ref),
                    "research-web",
                    label,
                    &item.title,
                    cx,
                ));
            }
        }
        if !found && !session.studies.offline {
            list = list.child(note(p, "当前会话暂无研究"));
        }
        list
    }

    pub(super) fn accounts_panel(&self, cx: &Context<Self>) -> Div {
        self.render_accounts(cx)
    }

    pub(super) fn refresh_accounts(&mut self, cx: &mut Context<Self>) {
        self.accounts.opened = true;
        self.poll_accounts(cx);
    }

    pub(super) fn outputs_panel(&self, cx: &Context<Self>) -> Div {
        self.render_resources(false, cx)
    }

    pub(super) fn resources_panel(&self, cx: &Context<Self>) -> Div {
        self.render_resources(true, cx)
    }

    fn render_resources(&self, include_sources: bool, cx: &Context<Self>) -> Div {
        let index = self.current;
        let p = Palette::get(cx);
        let mut list = panel(p);
        if !self.has_resource_access(index) {
            return list.child(note(p, "会话资料暂不可用"));
        }
        let session = &self.sessions[index];
        let name = if include_sources {
            "resources"
        } else {
            "outputs"
        };
        let mut found = false;
        for export in session
            .resource_exports
            .iter()
            .rev()
            .filter(|export| self.is_resource_export_visible(index, export))
        {
            found = true;
            let target = export.target;
            let key = target.run.unwrap_or(target.task);
            list = list.child(
                card(p)
                    .child(note(
                        p,
                        if target.run.is_some() {
                            "分析导出"
                        } else {
                            "研究导出"
                        },
                    ))
                    .child(div().truncate().child(export.name.clone()))
                    .child(
                        row().child(
                            button(p, format!("{name}-export-{key}-{}", target.revision), false)
                                .child("回到原研究")
                                .on_click(cx.listener(move |app, _, window, cx| {
                                    app.open_resource_export(index, target, window, cx)
                                })),
                        ),
                    ),
            );
        }
        if !session.studies.offline {
            for study in session
                .studies
                .items
                .iter()
                .filter(|study| study.status == Status::Completed)
            {
                found = true;
                list = list.child(self.render_study_resource(index, study, name, cx));
            }
        }
        for message in session.conversation.messages.iter().rev() {
            let Some(identity) = &message.identity else {
                continue;
            };
            let source = DialogueSource {
                event_ref: identity.event_ref,
                seq: identity.seq,
            };
            if MessageResource::Reply.is_visible(message)
                && let Some(document) = message.reply_document()
            {
                found = true;
                let title = document
                    .text
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .unwrap_or_default();
                list = list.child(self.render_message_resource(
                    source,
                    MessageResource::Reply,
                    name,
                    "会话回复",
                    title,
                    cx,
                ));
            }
            if !include_sources {
                continue;
            }
            if let Some(file) = &message.attachment {
                found = true;
                list = list.child(self.render_message_resource(
                    source,
                    MessageResource::File,
                    name,
                    "附件",
                    &file.name,
                    cx,
                ));
            }
            if let Some(chart) = &message.discussion {
                found = true;
                list = list.child(self.render_message_resource(
                    source,
                    MessageResource::Chart,
                    name,
                    "图表附件",
                    &format!("{} · {} 条标注", chart.instrument, chart.annotations.len()),
                    cx,
                ));
            }
            if !message.has_hidden_reply() {
                for call in message.web_sources().iter().rev() {
                    let (kind, title) = match &call.receipt {
                        WebSourceReceipt::Fetch { item, .. } => ("网页原文", item.title.as_str()),
                        WebSourceReceipt::Search { observation, .. } => {
                            ("网页来源", observation.source.as_str())
                        }
                        WebSourceReceipt::Failed { .. } => continue,
                    };
                    found = true;
                    list = list.child(self.render_message_resource(
                        source,
                        MessageResource::Web(call.tool.tool_call_ref),
                        name,
                        kind,
                        title,
                        cx,
                    ));
                }
            }
        }
        if !found {
            list = list.child(note(
                p,
                if include_sources {
                    "当前会话暂无产物和来源"
                } else {
                    "当前会话暂无产物"
                },
            ));
        }
        list
    }

    pub(super) fn record_resource_export(
        &mut self,
        index: usize,
        target: Target,
        study: &Study,
        name: String,
    ) {
        let exports = &mut self.sessions[index].resource_exports;
        exports.retain(|item| item.target != target);
        exports.push(StudyExport {
            target,
            name,
            link: StudyLink {
                session_ref: target.session,
                task_ref: target.task,
                revision: target.revision,
                instruments: study.instruments.clone(),
                interval: study.interval.clone(),
                start_ms: study.start_ms,
                end_ms: study.end_ms,
            },
        });
    }

    fn get_export_citation(&self, index: usize, target: Target, event: Uuid) -> Option<&StudyLink> {
        let session = &self.sessions[index];
        let message =
            session.conversation.messages.iter().find(|message| {
                message.id() == event && MessageResource::Reply.is_visible(message)
            })?;
        message.study_links.iter().find(|link| {
            link.session_ref == target.session
                && link.task_ref == target.task
                && link.revision <= target.revision
        })
    }

    fn is_resource_export_visible(&self, index: usize, export: &StudyExport) -> bool {
        let session = &self.sessions[index];
        let target = export.target;
        if !self.has_resource_access(index)
            || target.generation != session.result_poll.access_generation
        {
            return false;
        }
        if let Some((personal, event)) = target.personal {
            let citation = match event {
                Some(event) => {
                    let Some(link) = self.get_export_citation(index, target, event) else {
                        return false;
                    };
                    Some((event, link))
                }
                None => None,
            };
            return session
                .remote
                .as_ref()
                .is_some_and(|(_, id)| *id == personal)
                && self
                    .personal_study_target(
                        index,
                        target.session,
                        target.task,
                        target.revision,
                        citation,
                    )
                    .is_ok();
        }
        !session.studies.offline
            && session
                .remote
                .as_ref()
                .is_some_and(|(_, id)| *id == target.session)
            && session.studies.items.iter().any(|study| {
                study.task_ref == target.task
                    && study.revision == target.revision
                    && study.status == Status::Completed
            })
    }

    fn open_resource_export(
        &mut self,
        index: usize,
        target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let Some(export) = self.sessions[index]
            .resource_exports
            .iter()
            .find(|item| item.target == target && self.is_resource_export_visible(index, item))
        else {
            return;
        };
        if let Some((_, event)) = target.personal {
            let link = event
                .and_then(|event| self.get_export_citation(index, target, event))
                .unwrap_or(&export.link)
                .clone();
            self.open_study_link(index, event, link, false, window, cx);
        } else {
            self.open_resource_study(index, target.task, target.revision, window, cx);
        }
    }

    fn render_study_resource(
        &self,
        index: usize,
        study: &Study,
        panel_id: &'static str,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let id = study.task_ref;
        let revision = study.revision;
        let completed = study.status == Status::Completed;
        card(p)
            .child(div().font_weight(FontWeight::MEDIUM).child(format!(
                "{} · {}",
                study.instruments.join(" / "),
                study.interval
            )))
            .child(note(p, format!("{} · 第 {revision} 版", study.progress())))
            .child(
                row().flex_wrap().child(
                    button(p, format!("{panel_id}-study-{id}"), false)
                        .child(if completed {
                            "查看完整报告"
                        } else {
                            "回到原问题"
                        })
                        .on_click(cx.listener(move |app, _, window, cx| {
                            app.open_resource_study(index, id, revision, window, cx)
                        })),
                ),
            )
    }

    fn open_resource_study(
        &mut self,
        index: usize,
        id: Uuid,
        revision: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index || !self.has_resource_access(index) {
            return;
        }
        let state = &mut self.sessions[index].studies;
        if state.offline
            || !state
                .items
                .iter()
                .any(|study| study.task_ref == id && study.revision == revision)
        {
            return;
        }
        state.selected = Some(id);
        state.target = Some(id);
        state.expanded.insert(id);
        let conversation = &mut self.sessions[index].conversation;
        conversation.source_jump = None;
        conversation.reference = Default::default();
        self.workspace.return_to_chat(window.viewport_size().width);
        self.refresh_study_rows(index, cx);
        self.reveal_study(index, cx);
    }

    fn render_message_resource(
        &self,
        source: DialogueSource,
        kind: MessageResource,
        panel_id: &'static str,
        label: impl Into<SharedString>,
        title: &str,
        cx: &Context<Self>,
    ) -> Div {
        let p = Palette::get(cx);
        let index = self.current;
        let event = source.event_ref;
        let key = match kind {
            MessageResource::Reply => "reply".into(),
            MessageResource::File => "file".into(),
            MessageResource::Chart => "chart".into(),
            MessageResource::Web(call) => call.to_string(),
        };
        card(p)
            .child(note(p, label))
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .child(title.chars().take(160).collect::<String>()),
            )
            .child(
                row().child(
                    button(p, format!("{panel_id}-{event}-{key}"), false)
                        .child("查看原文")
                        .on_click(cx.listener(move |app, _, window, cx| {
                            app.open_message_resource(index, source, kind, window, cx)
                        })),
                ),
            )
    }

    fn open_message_resource(
        &mut self,
        index: usize,
        source: DialogueSource,
        kind: MessageResource,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index || !self.has_resource_access(index) {
            return;
        }
        let Some(before) = source.seq.checked_add(1) else {
            return;
        };
        let session = &mut self.sessions[index];
        if !session
            .conversation
            .messages
            .iter()
            .any(|message| message.id() == source.event_ref && kind.is_visible(message))
        {
            return;
        }
        let generation = session.history_generation;
        let observation = session.conversation.begin_read();
        let token = Uuid::new_v4();
        self.resource_read = Some(token);
        let (client, id) = session.remote.clone().unwrap();
        let task =
            cx.background_spawn(async move { client.get_session_messages(id, Some(before)) });
        cx.spawn_in(window, async move |this, cx| {
            let response = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                if app.resource_read != Some(token)
                    || app.current != index
                    || !app.has_resource_access(index)
                    || app.sessions[index].history_generation != generation
                {
                    return;
                }
                app.resource_read = None;
                let session = &mut app.sessions[index];
                let original = response
                    .ok()
                    .filter(|page| page.binding_epoch == session.memory_binding_epoch)
                    .and_then(|page| {
                        page.messages.into_iter().find(|message| {
                            message.event_ref == source.event_ref && message.seq == source.seq
                        })
                    });
                let Some(original) = original else {
                    session.invalidate_history_sources();
                    session.history_error = Some("原文当前无法读取，正在复核会话".into());
                    app.load_history(index, None, cx);
                    return;
                };
                session
                    .conversation
                    .merge(Message::from_history(original, observation));
                app.invalidate_timeline(index, cx);
                app.reveal_message_resource(index, source, kind, window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn reveal_message_resource(
        &mut self,
        index: usize,
        source: DialogueSource,
        kind: MessageResource,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let conversation = &mut self.sessions[index].conversation;
        let Some((row, message)) = conversation
            .messages
            .iter_mut()
            .enumerate()
            .find(|(_, message)| message.id() == source.event_ref && kind.is_visible(message))
        else {
            return;
        };
        if let MessageResource::Web(call) = kind {
            message.select_web_source(Some(call));
            conversation.scroll.remeasure_items(row..row + 1);
        }
        conversation.reference = Default::default();
        self.open_dialogue_source(index, source, None, window, cx);
        if matches!(kind, MessageResource::Reply) {
            self.sessions[index].conversation.reference =
                dialogue_reference::ReferenceNavigation::Revealed {
                    target: DialogueReference {
                        event_ref: source.event_ref,
                        part: DialoguePart::Reply,
                    },
                    offset_pending: true,
                };
        }
        self.invalidate_timeline(index, cx);
    }
}

fn panel(p: &Palette) -> Div {
    div()
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(8.))
        .p(px(12.))
        .text_color(rgb(p.text))
        .text_size(px(13.))
        .line_height(px(19.))
}

fn card(p: &Palette) -> Div {
    div()
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(4.))
        .p(px(8.))
        .rounded(px(8.))
        .border_1()
        .border_color(rgb(p.border))
        .bg(rgb(p.surface))
}

fn note(p: &Palette, text: impl Into<SharedString>) -> Div {
    div().min_w_0().text_color(rgb(p.muted)).child(text.into())
}
