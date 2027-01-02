use crate::desktop::tooltip::{Tooltip, TooltipExt};
mod accounts;
mod study_compare;

#[cfg(test)]
mod workspace_source_tests {
    use super::{Message, MessageResource, Uuid};

    #[test]
    fn workspace_source_requires_the_current_successful_fetch() {
        use serde_json::json;
        let call = Uuid::from_u128(5);
        let url = "https://example.org/report";
        let mut wire = json!({
            "session_ref": Uuid::from_u128(1), "event_ref": Uuid::from_u128(2), "seq": 7,
            "request_id": "report", "text": "research", "result": {"state":"reply", "text":"report"},
            "evidence": {"reply_ref": Uuid::from_u128(3), "web_sources": [{
                "tool_call_ref": call, "tool_name":"web_fetch", "label":"核对公开来源原文",
                "status":"succeeded", "started_at_ms":1, "finished_at_ms":2,
                "receipt":{"source":"fed", "feed_url":"https://example.org/feed", "retrieved_at_ms":2,
                    "observed_after_cutoff":false, "characters_read":3,
                    "item":{"title":"report", "url":url, "publication":"unknown", "latest_update":"unknown"},
                    "coverage":{"start":0,"end":3,"total":3,"unit":"utf16_code_units","ranges":[[0,3]],"complete":true}}
            }]}
        });
        let read = |wire: &serde_json::Value| {
            Message::from_history(serde_json::from_value(wire.clone()).unwrap(), 1)
        };
        let message = read(&wire);
        assert_eq!(
            MessageResource::Web(call).get_source_url(&message),
            Some(url)
        );
        let browser = MessageResource::Browser(call);
        assert_eq!(browser.get_source_url(&message), Some(url));
        assert_eq!(
            MessageResource::Browser(Uuid::from_u128(6)).get_source_url(&message),
            None
        );
        wire["evidence"]["web_sources"][0]["status"] = json!("failed");
        assert_eq!(browser.get_source_url(&read(&wire)), None);
        wire["evidence"]["web_sources"][0]["status"] = json!("succeeded");
        wire["evidence"]["reply_ref"] = json!(null);
        assert_eq!(browser.get_source_url(&read(&wire)), None);
    }
}

use super::{
    layout::{button, row},
    *,
};
use crate::api::{
    DialoguePart, DialogueReference, DialogueSource, MessageState,
    studies::{Status, Study, StudyLink, export::Target},
    web_sources::WebSourceReceipt,
};
use gpui::prelude::FluentBuilder;

pub(super) use accounts::Accounts;
pub(super) use study_compare::StudyComparison;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct StudyExport {
    target: Target,
    link: StudyLink,
    name: String,
}

impl StudyExport {
    pub(super) fn same_source(&self, other: &Self) -> bool {
        Target {
            generation: 0,
            ..self.target
        } == Target {
            generation: 0,
            ..other.target
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum MessageResource {
    Reply,
    File,
    Chart,
    Web(Uuid),
    Browser(Uuid),
}

impl MessageResource {
    fn get_source_url(self, message: &Message) -> Option<&str> {
        let (Self::Web(id) | Self::Browser(id)) = self else {
            return None;
        };
        if !Self::Reply.is_visible(message) {
            return None;
        }
        message
            .web_sources()
            .iter()
            .find_map(|call| match &call.receipt {
                WebSourceReceipt::Fetch {
                    item,
                    coverage: Some(_),
                    ..
                } if call.tool.tool_call_ref == id
                    && call.tool.status == crate::api::ToolStatus::Succeeded
                    && (item.url.starts_with("https://") || item.url.starts_with("http://")) =>
                {
                    Some(item.url.as_str())
                }
                _ => None,
            })
    }

    fn is_visible(self, message: &Message) -> bool {
        match self {
            Self::Reply => {
                matches!(&message.state, MessageState::Reply { text, .. } if !text.trim().is_empty())
                    && !message.has_hidden_reply()
            }
            Self::File => message.attachment.is_some(),
            Self::Chart => message.discussion.is_some(),
            Self::Browser(_) => self.get_source_url(message).is_some(),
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
        let mut list = panel(p).flex_shrink_0();
        if !self.has_resource_access(index) {
            return list.child(note(p, "研究暂不可用"));
        }
        let mut found = false;
        let studies_unavailable = session.studies.offline || session.result_poll.disconnected;
        if studies_unavailable {
            list = list.child(note(p, "选区研究暂不可用"));
        } else {
            if self.has_study_comparison_access(index)
                && session
                    .studies
                    .items
                    .iter()
                    .any(|study| study.status == Status::Completed)
            {
                list = list.child(self.render_study_comparison(index, cx));
            }
            for study in &session.studies.items {
                found = true;
                list = list.child(self.render_study_resource(index, study, "research", cx));
            }
        }
        if self.personal == Some(index) && !studies_unavailable {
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
        if !found && !studies_unavailable {
            list = list.child(note(p, "当前会话暂无研究"));
        }
        div().w_full().min_h_0().flex_1().child(
            div()
                .id(format!("research-resources-{index}"))
                .size_full()
                .overflow_y_scroll()
                .child(list),
        )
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
            let (suffix, origin) = match target.personal {
                Some((_, Some(event))) => (format!("-citation-{event}"), " · 对话引用"),
                Some((_, None)) => ("-today".to_owned(), " · Today"),
                None => (String::new(), ""),
            };
            let kind = if target.run.is_some() {
                "分析"
            } else {
                "研究"
            };
            let title = format!(
                "{} · {} · 第 {} 版",
                export.link.instruments.join(" / "),
                export.link.interval,
                target.revision
            );
            list = list.child(
                card(p)
                    .child(
                        div()
                            .id(SharedString::from(format!(
                                "{name}-folder-{key}-{}{suffix}",
                                target.revision
                            )))
                            .font_weight(FontWeight::MEDIUM)
                            .child(title)
                            .desktop_tip(Tooltip::text(export.name.clone())),
                    )
                    .child(note(
                        p,
                        format!("{kind}导出 · {}{origin}", &key.simple().to_string()[..8]),
                    ))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(6.))
                            .children(target.run.map(|run| {
                                button(
                                    p,
                                    format!("{name}-analysis-{run}-{}{suffix}", target.revision),
                                    false,
                                )
                                .child("查看导出时的分析")
                                .on_click(cx.listener(
                                    move |app, _, window, cx| {
                                        app.open_exported_analysis_if_visible(
                                            index, target, window, cx,
                                        )
                                    },
                                ))
                            }))
                            .child(
                                button(
                                    p,
                                    format!("{name}-export-{key}-{}{suffix}", target.revision),
                                    false,
                                )
                                .child("回到原研究")
                                .on_click(cx.listener(
                                    move |app, _, window, cx| {
                                        app.open_resource_export(index, target, window, cx)
                                    },
                                )),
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
        let export = StudyExport {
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
        };
        let exports = &mut self.sessions[index].resource_exports;
        exports.retain(|item| item.target != target);
        exports.push(export.clone());
        self.save_export_record(index, export);
    }

    pub(super) fn get_export_citation(
        &self,
        index: usize,
        target: Target,
        event: Uuid,
    ) -> Option<&StudyLink> {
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

    pub(super) fn get_visible_export(&self, index: usize, target: Target) -> Option<&StudyExport> {
        if self.current != index {
            return None;
        }
        self.sessions[index]
            .resource_exports
            .iter()
            .find(|item| item.target == target && self.is_resource_export_visible(index, item))
    }

    fn open_resource_export(
        &mut self,
        index: usize,
        target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(export) = self.get_visible_export(index, target) else {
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
            .when(panel_id == "research" && completed, |card| {
                card.child(note(p, study_compare::study_range(study)))
            })
            .child(
                row()
                    .flex_wrap()
                    .gap(px(4.))
                    .child(
                        button(p, format!("{panel_id}-study-{id}"), false)
                            .child(if completed {
                                "查看完整报告"
                            } else {
                                "回到原问题"
                            })
                            .on_click(cx.listener(move |app, _, window, cx| {
                                app.open_resource_study(index, id, revision, window, cx)
                            })),
                    )
                    .when(panel_id == "research", |actions| {
                        actions.children(self.render_study_compare_actions(index, study, cx))
                    }),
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
            MessageResource::Web(call) | MessageResource::Browser(call) => call.to_string(),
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
        self.take_over_workspace(cx);
        self.load_message_resource(index, source, kind, None, window, cx);
    }

    pub(super) fn load_message_resource(
        &mut self,
        index: usize,
        source: DialogueSource,
        kind: MessageResource,
        workspace: Option<workspace_follow::WorkspaceBinding>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index || !self.has_resource_access(index) {
            if let Some(binding) = workspace {
                self.consume_workspace_action_if_current(index, &binding, window);
            }
            return;
        }
        let Some(before) = source.seq.checked_add(1) else {
            return;
        };
        let session = &mut self.sessions[index];
        if workspace.is_none()
            && !session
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
                if let Some(binding) = &workspace
                    && !app.consume_workspace_action_if_current(index, binding, window)
                {
                    return;
                }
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
                let original = Message::from_history(original, observation);
                let fresh_url = workspace
                    .as_ref()
                    .and_then(|_| kind.get_source_url(&original))
                    .map(str::to_owned);
                let source_loss = session.conversation.source_loss_revision;
                session.conversation.merge(original);
                if source_loss != session.conversation.source_loss_revision {
                    app.revalidate_watch_sources(index, cx);
                    app.refresh_agent_layer(cx);
                    cx.notify();
                }
                app.invalidate_timeline(index, cx);
                if workspace.is_some() {
                    let Some(url) = fresh_url else { return };
                    let current =
                        app.sessions[index]
                            .conversation
                            .messages
                            .iter()
                            .find(|message| {
                                message.http_identity().is_some_and(|id| {
                                    id.event_ref == source.event_ref && id.seq == source.seq
                                })
                            });
                    if current.and_then(|message| kind.get_source_url(message))
                        != Some(url.as_str())
                    {
                        return;
                    }
                    if matches!(kind, MessageResource::Browser(_)) {
                        app.open_workspace_dock(dock::Tab::Browser, window, cx);
                        app.open_browser_url(url, window, cx);
                        return;
                    }
                }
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
