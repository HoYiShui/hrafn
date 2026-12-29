use super::{
    layout::{button, row},
    *,
};
use crate::api::{
    MessageState,
    companions::{CompanionFailure, DelegatedStudies, SideChatPage},
    studies::{
        Status,
        analysis::{Analysis, Phase},
    },
};
use gpui::prelude::FluentBuilder;
use std::time::{Duration, Instant};

type StudyTarget = (Uuid, Uuid, u64);
const REFRESH_INTERVAL: Duration = Duration::from_secs(2);

struct Feed<T> {
    value: Option<Result<T, CompanionFailure>>,
    read: Option<Uuid>,
    next: Instant,
}

impl<T> Default for Feed<T> {
    fn default() -> Self {
        Self {
            value: None,
            read: None,
            next: Instant::now(),
        }
    }
}

impl<T> Feed<T> {
    fn should_refresh(&self) -> bool {
        self.read.is_none() && self.next <= Instant::now()
    }

    fn finish_read(&mut self, request: Uuid, value: Result<T, CompanionFailure>) -> bool {
        if self.read != Some(request) {
            return false;
        }
        self.value = Some(value);
        self.read = None;
        self.next = Instant::now() + REFRESH_INTERVAL;
        true
    }
}

struct AgentSnapshot {
    list: DelegatedStudies,
    analysis: Option<(StudyTarget, Result<Option<Analysis>, CompanionFailure>)>,
}

pub(super) struct Companions {
    field: Entity<TextInput>,
    chat: Feed<SideChatPage>,
    scroll: ScrollHandle,
    cursors: Vec<i64>,
    post: Option<(Uuid, String)>,
    sending: bool,
    send_error: Option<CompanionFailure>,
    agents: Feed<AgentSnapshot>,
    expanded: Option<StudyTarget>,
}

impl Companions {
    pub(super) fn new(index: usize, window: &mut Window, cx: &mut Context<Desktop>) -> Self {
        let field = cx.new(|cx| {
            TextInput::new(window, cx)
                .multi_line(2, 5)
                .label("旁聊消息")
                .placeholder("就原会话继续提问")
        });
        cx.observe(&field, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&field, window, move |app, _, event: &InputEvent, _, cx| {
            if *event == InputEvent::Submit {
                app.send_side_chat(index, cx);
            }
        })
        .detach();
        Self {
            field,
            chat: Feed::default(),
            scroll: ScrollHandle::new(),
            cursors: Vec::new(),
            post: None,
            sending: false,
            send_error: None,
            agents: Feed::default(),
            expanded: None,
        }
    }

    pub(super) fn revoke_access(&mut self) {
        self.chat = Feed::default();
        self.cursors.clear();
        self.sending = false;
        self.agents = Feed::default();
        self.expanded = None;
    }
}

fn panel(p: &'static Palette) -> Div {
    div()
        .size_full()
        .min_h_0()
        .flex()
        .flex_col()
        .gap(px(8.))
        .p(px(12.))
        .text_color(rgb(p.text))
}

fn failure(error: CompanionFailure) -> &'static str {
    match error {
        CompanionFailure::Denied => "当前无权读取此会话",
        CompanionFailure::Rejected => "Core 拒绝了请求",
        CompanionFailure::Unavailable => "暂时无法连接 Core",
    }
}

fn status(p: &'static Palette, text: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(13.))
        .text_color(rgb(p.muted))
        .child(text.into())
}

impl Desktop {
    fn companion_remote(&self, index: usize) -> Option<(Client, Uuid)> {
        if index != self.current || self.is_navigation_revoked(index) {
            return None;
        }
        self.sessions.get(index)?.remote.clone()
    }

    pub(super) fn side_chat_panel(&self, _window: &mut Window, cx: &mut Context<Self>) -> Div {
        let p = Palette::get(cx);
        let index = self.current;
        let view = panel(p).child(div().font_weight(FontWeight::SEMIBOLD).child("旁聊"));
        if self.companion_remote(index).is_none() {
            return view.child(status(p, "此会话无法打开旁聊"));
        }
        let state = &self.sessions[index].companions;
        if state.chat.should_refresh() {
            let handle = cx.weak_entity();
            cx.defer(move |cx| {
                let _ = handle.update(cx, |app, cx| app.refresh_side_chat(index, cx));
            });
        }
        let mut messages = div()
            .id("side-chat-messages")
            .track_scroll(&state.scroll)
            .overflow_y_scroll()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .gap(px(12.));
        match &state.chat.value {
            Some(Ok(page)) => {
                if page.messages.is_empty() {
                    messages = messages.child(status(
                        p,
                        "先问一个问题。旁聊会参考原会话中当前可读的近期对话。",
                    ));
                }
                if let Some(before) = page.next_before {
                    messages = messages.child(
                        button(p, "side-chat-older", false)
                            .child("较早消息")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.change_side_chat_page(index, Some(before), cx)
                            })),
                    );
                }
                for message in page.messages.iter().rev() {
                    let answer = match &message.result {
                        MessageState::Reply { text, .. } => text.clone(),
                        MessageState::Received | MessageState::Pending => "正在回答…".into(),
                        MessageState::Failed { notice } | MessageState::Stopped { notice, .. } => {
                            notice.clone().unwrap_or_else(|| "未能完成回答".into())
                        }
                        MessageState::NoReply => "没有回复".into(),
                        _ => "当前无法查看这条回复".into(),
                    };
                    messages = messages.child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .flex_col()
                            .gap(px(4.))
                            .child(status(p, "你"))
                            .child(div().child(message.text.clone()))
                            .child(status(p, "Hrafn"))
                            .child(div().child(answer)),
                    );
                }
                if !state.cursors.is_empty() {
                    messages = messages.child(
                        button(p, "side-chat-newer", false)
                            .child("较新消息")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.change_side_chat_page(index, None, cx)
                            })),
                    );
                }
            }
            Some(Err(error)) => messages = messages.child(status(p, failure(*error))),
            None => messages = messages.child(status(p, "正在读取旁聊…")),
        }
        let denied = matches!(state.chat.value, Some(Err(CompanionFailure::Denied)));
        let can_send = !state.sending
            && !denied
            && (state.post.is_some() || !state.field.read(cx).text().trim().is_empty());
        view.child(messages)
            .when_some(state.send_error, |view, error| {
                view.child(status(
                    p,
                    match error {
                        CompanionFailure::Unavailable => "发送结果待确认，重试会沿用此条请求",
                        _ => failure(error),
                    },
                ))
            })
            .child(state.field.clone())
            .child(row().justify_end().child(if can_send {
                button(p, "side-chat-send", true)
                    .child(if state.post.is_some() {
                        "重试发送"
                    } else {
                        "发送"
                    })
                    .on_click(cx.listener(move |app, _, _, cx| app.send_side_chat(index, cx)))
            } else {
                button(p, "side-chat-send", false).child(if state.sending {
                    "发送中…"
                } else {
                    "发送"
                })
            }))
    }

    fn change_side_chat_page(&mut self, index: usize, older: Option<i64>, cx: &mut Context<Self>) {
        if self.companion_remote(index).is_none() {
            return;
        }
        let state = &mut self.sessions[index].companions;
        if let Some(before) = older {
            state.cursors.push(before);
        } else {
            state.cursors.pop();
        }
        state.chat = Feed::default();
        self.refresh_side_chat(index, cx);
        cx.notify();
    }

    fn refresh_side_chat(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some((client, parent)) = self.companion_remote(index) else {
            return;
        };
        let state = &mut self.sessions[index].companions;
        if !state.chat.should_refresh() {
            return;
        }
        let before = state.cursors.last().copied();
        let request = Uuid::new_v4();
        state.chat.read = Some(request);
        let task =
            cx.background_spawn(async move { client.list_side_chat_messages(parent, before) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            if this
                .update(cx, |app, cx| {
                    let state = &mut app.sessions[index].companions;
                    if state.chat.read != Some(request) {
                        return false;
                    }
                    let latest = before
                        .is_none()
                        .then(|| result.as_ref().ok()?.messages.first())
                        .flatten();
                    let follow = latest.is_some_and(|latest| {
                        state
                            .chat
                            .value
                            .as_ref()
                            .and_then(|value| value.as_ref().ok())
                            .and_then(|page| page.messages.first())
                            .is_none_or(|prior| {
                                prior.seq != latest.seq
                                    || (prior.result.is_pending() && !latest.result.is_pending())
                            })
                    });
                    if let Some((id, _)) = &state.post
                        && !state.sending
                        && result.as_ref().is_ok_and(|page| {
                            page.messages
                                .iter()
                                .any(|message| message.request_id == id.to_string())
                        })
                    {
                        state.confirm_side_chat_post(cx);
                    }
                    if follow {
                        state.scroll.scroll_to_bottom();
                    }
                    state.chat.finish_read(request, result);
                    cx.notify();
                    true
                })
                .unwrap_or(false)
            {
                cx.background_executor().timer(REFRESH_INTERVAL).await;
                let _ = this.update(cx, |_, cx| cx.notify());
            }
        })
        .detach();
    }

    fn send_side_chat(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some((client, parent)) = self.companion_remote(index) else {
            return;
        };
        let state = &mut self.sessions[index].companions;
        if state.sending || matches!(state.chat.value, Some(Err(CompanionFailure::Denied))) {
            return;
        }
        let text = state.field.read(cx).text();
        if state.post.is_none() {
            if text.trim().is_empty() {
                return;
            }
            if text.encode_utf16().count() > super::attachment::LIMIT || text.contains('\0') {
                state.send_error = Some(CompanionFailure::Rejected);
                cx.notify();
                return;
            }
            state.post = Some((Uuid::new_v4(), text.to_owned()));
        }
        let (request, text) = state.post.clone().expect("side chat request");
        state.sending = true;
        state.send_error = None;
        cx.notify();
        let task = cx
            .background_spawn(async move { client.send_side_chat_message(parent, request, &text) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let state = &mut app.sessions[index].companions;
                if !state.sending || state.post.as_ref().map(|(id, _)| *id) != Some(request) {
                    return;
                }
                state.sending = false;
                match result {
                    Ok(()) => state.confirm_side_chat_post(cx),
                    Err(error) => {
                        state.send_error = Some(error);
                        if !matches!(error, CompanionFailure::Unavailable) {
                            state.post = None;
                        }
                    }
                }
                state.cursors.clear();
                state.chat = Feed::default();
                app.refresh_side_chat(index, cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn agents_panel(&self, _window: &mut Window, cx: &mut Context<Self>) -> Div {
        let p = Palette::get(cx);
        let index = self.current;
        let view = panel(p).child(div().font_weight(FontWeight::SEMIBOLD).child("子 Agent"));
        if self.companion_remote(index).is_none() {
            return view.child(status(p, "此会话无法读取委派研究"));
        }
        let state = &self.sessions[index].companions;
        if state.agents.should_refresh() {
            let handle = cx.weak_entity();
            cx.defer(move |cx| {
                let _ = handle.update(cx, |app, cx| app.refresh_agents(index, cx));
            });
        }
        let mut list = div()
            .id("agent-study-list")
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(8.));
        match &state.agents.value {
            None => list = list.child(status(p, "正在读取委派研究…")),
            Some(Err(error)) => list = list.child(status(p, failure(*error))),
            Some(Ok(snapshot)) => {
                if snapshot.list.studies.is_empty() {
                    list = list.child(status(p, "当前没有可读的委派研究任务"));
                }
                let local = &self.sessions[index];
                let mut synchronizing = false;
                for item in &snapshot.list.studies {
                    // A delayed analysis read can include the list from an older revision.
                    let study = if local.is_personal() {
                        &item.study
                    } else if let Some(current) = local.studies.items.iter().find(|s| {
                        !local.studies.offline
                            && local
                                .remote
                                .as_ref()
                                .is_some_and(|(_, id)| *id == item.session_ref)
                            && s.task_ref == item.study.task_ref
                            && s.revision >= item.study.revision
                    }) {
                        current
                    } else {
                        synchronizing = true;
                        continue;
                    };
                    let target = (item.session_ref, study.task_ref, study.revision);
                    let expanded = state.expanded == Some(target);
                    let phase = match study.status {
                        Status::Queued => "排队中",
                        Status::Running => "运行中",
                        Status::Completed => "已完成",
                        Status::Failed => "失败",
                        Status::Cancelled => "已取消",
                    };
                    let mut card = div()
                        .flex()
                        .flex_col()
                        .flex_shrink_0()
                        .gap(px(4.))
                        .p(px(8.))
                        .rounded(px(8.))
                        .bg(rgb(p.hover))
                        .child(format!(
                            "{} · {} 市场研究",
                            study.instruments.join(" / "),
                            study.interval
                        ))
                        .child(status(
                            p,
                            format!(
                                "{phase} · 第 {} 版 · 已取样 {}/{} 页",
                                study.revision, study.completed_pages, study.total_pages
                            ),
                        ))
                        .child(
                            button(p, format!("agent-study-{}", study.task_ref), expanded)
                                .child(if expanded {
                                    "收起详情"
                                } else {
                                    "查看详情"
                                })
                                .on_click(cx.listener(move |app, _, _, cx| {
                                    let companions = &mut app.sessions[index].companions;
                                    companions.expanded = (!expanded).then_some(target);
                                    companions.agents.read = None;
                                    companions.agents.next = Instant::now();
                                    app.refresh_agents(index, cx);
                                    cx.notify();
                                })),
                        );
                    if expanded {
                        if !study.summary.is_empty() {
                            card = card.child(div().child(study.summary.clone()));
                        }
                        for highlight in &study.highlights {
                            card = card.child(status(
                                p,
                                format!(
                                    "{} · {} 个样本 · 24 小时中位数 {}% · 7 天中位数 {}%",
                                    highlight.instrument,
                                    highlight.samples,
                                    highlight.median_24h_pct,
                                    highlight.median_7d_pct
                                ),
                            ));
                        }
                        if let Some((source, analysis)) = &snapshot.analysis
                            && *source == target
                        {
                            card = match analysis {
                                Ok(analysis) => {
                                    let available =
                                        !local.is_personal() && study.status == Status::Completed;
                                    card.when(available, |card| {
                                        card.child(Self::analysis_button(
                                            index,
                                            study,
                                            &cx.entity(),
                                            p,
                                            "study-agent",
                                        ))
                                    })
                                    .when_some(analysis.as_ref(), |card, run| {
                                        card.child(analysis_details(p, run))
                                    })
                                }
                                Err(error) => card.child(status(p, failure(*error))),
                            };
                        }
                    }
                    list = list.child(card);
                }
                if synchronizing {
                    let message = if local.studies.offline {
                        "暂时无法读取最新研究"
                    } else {
                        "正在同步研究进度…"
                    };
                    list = list.child(status(p, message));
                }
                if !snapshot.list.more.is_empty() {
                    list = list.child(status(
                        p,
                        "个人视图显示近期任务，可在对应交易会话中查看完整列表",
                    ));
                }
            }
        }
        view.child(list)
    }

    fn refresh_agents(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some((client, parent)) = self.companion_remote(index) else {
            return;
        };
        let state = &mut self.sessions[index].companions;
        if !state.agents.should_refresh() {
            return;
        }
        let selected = state.expanded;
        let request = Uuid::new_v4();
        state.agents.read = Some(request);
        let task = cx.background_spawn(async move {
            let list = client.list_delegated_studies(parent)?;
            let analysis = selected
                .filter(|&(session, task, revision)| {
                    list.studies.iter().any(|item| {
                        item.session_ref == session
                            && item.study.task_ref == task
                            && item.study.revision == revision
                            && item.study.status == Status::Completed
                    })
                })
                .map(|target @ (session, task, revision)| {
                    let analysis = client
                        .request_study_analysis(session, task, revision, None, None, None)
                        .map(|(_, analysis)| analysis)
                        .map_err(|error| match error {
                            crate::api::studies::Failure::Denied => CompanionFailure::Denied,
                            _ => CompanionFailure::Unavailable,
                        });
                    (target, analysis)
                });
            Ok(AgentSnapshot { list, analysis })
        });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            if this
                .update(cx, |app, cx| {
                    if app.sessions[index]
                        .companions
                        .agents
                        .finish_read(request, result)
                    {
                        cx.notify();
                        true
                    } else {
                        false
                    }
                })
                .unwrap_or(false)
            {
                cx.background_executor().timer(REFRESH_INTERVAL).await;
                let _ = this.update(cx, |_, cx| cx.notify());
            }
        })
        .detach();
    }
}

impl Companions {
    fn confirm_side_chat_post(&mut self, cx: &mut Context<Desktop>) {
        if let Some((_, text)) = self.post.take()
            && self.field.read(cx).text() == text
        {
            self.field.update(cx, |field, cx| field.set_text("", cx));
        }
        self.send_error = None;
    }
}

fn analysis_details(p: &'static Palette, analysis: &Analysis) -> Div {
    let phase = match analysis.status {
        Phase::Queued => "排队中",
        Phase::Generating => "生成脚本中",
        Phase::Running => "运行中",
        Phase::Completed => "已完成",
        Phase::Cancelled => "已取消",
        Phase::Failed => "失败",
    };
    div()
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(status(p, format!("样本分析 · {phase}")))
        .child(div().child(analysis.question.clone()))
        .when_some(analysis.error.clone(), |view, error| {
            view.child(status(p, error))
        })
        .when_some(
            analysis
                .result
                .as_ref()
                .and_then(|result| serde_json::to_string_pretty(result).ok()),
            |view, result| view.child(div().child(result)),
        )
}
