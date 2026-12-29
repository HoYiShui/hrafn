use super::*;
use crate::api::studies::{PersonalBinding, StudyLink};

const MISSING: &str = "研究来源已变化或无权访问，请重新选择";

pub(super) struct Control {
    id: Uuid,
    binding: PersonalBinding,
    link: StudyLink,
    target: usize,
    generation: u64,
    personal_epoch: Option<Uuid>,
    study: Option<Study>,
    draft: Option<Draft>,
    request: Option<Uuid>,
    writing: bool,
    next: Instant,
    unavailable: bool,
    notice: Option<&'static str>,
}

struct Draft {
    instruments: Vec<String>,
    volume: bool,
    days: Entity<TextInput>,
}

#[derive(Clone, Copy)]
enum Action {
    Edit,
    Save,
    Discard,
    Instrument(Instrument),
    Volume,
    Cancel,
    Retry,
}

impl Desktop {
    pub(super) fn open_personal_study(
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
        let target = self.personal_study_target(
            index,
            link.session_ref,
            link.task_ref,
            link.revision,
            Some((event, &link)),
        );
        let state = &mut self.sessions[index].studies;
        state.control = None;
        state.link_read = None;
        state.link_notice = None;
        cx.notify();
        let target = match target {
            Ok(target) => target,
            Err(reason) => {
                state.link_notice = Some(reason);
                return;
            }
        };
        let control = Control {
            id: Uuid::new_v4(),
            binding: PersonalBinding {
                personal_ref: self.sessions[index].remote.as_ref().unwrap().1,
                source_ref: event,
            },
            link,
            target,
            generation: self.sessions[target].result_poll.access_generation,
            personal_epoch: self.sessions[index].memory_binding_epoch,
            study: None,
            draft: None,
            request: None,
            writing: false,
            next: Instant::now(),
            unavailable: false,
            notice: None,
        };
        let source = &mut self.sessions[index];
        source.studies.analysis = None;
        source.today.open = false;
        source.studies.control = Some(control);
        window.focus(&self.focus, cx);
        self.workspace.return_to_chat(window.viewport_size().width);
        self.request_personal_study(index, None, cx);
    }

    fn personal_study_client(&self, index: usize, c: &Control) -> Option<&Client> {
        let target = self
            .personal_study_target(
                index,
                c.link.session_ref,
                c.link.task_ref,
                c.link.revision,
                Some((c.binding.source_ref, &c.link)),
            )
            .ok()?;
        let (client, personal) = self.sessions[index].remote.as_ref()?;
        (target == c.target
            && self.sessions[target].result_poll.access_generation == c.generation
            && self.sessions[index].memory_binding_epoch == c.personal_epoch
            && *personal == c.binding.personal_ref)
            .then_some(client)
    }

    fn discard_personal_study(&mut self, index: usize, cx: &mut Context<Self>) {
        let state = &mut self.sessions[index].studies;
        state.control = None;
        state.link_notice = Some(MISSING);
        cx.notify();
    }

    // An epoch belongs to one Core process. Only a fresh authorized GET may
    // repopulate a panel after reconnect. Never carry a write across epochs.
    fn reset_disconnected_study(&mut self, index: usize) -> bool {
        let session = &mut self.sessions[index];
        let Some(c) = session.studies.control.as_mut() else {
            return false;
        };
        let offline = session.history_error.is_some();
        if !offline && c.personal_epoch == session.memory_binding_epoch {
            return false;
        }
        c.id = Uuid::new_v4();
        c.personal_epoch = session.memory_binding_epoch;
        c.request = None;
        c.writing = false;
        c.draft = None;
        c.study = None;
        c.unavailable = true;
        c.notice = None;
        c.next = Instant::now();
        true
    }

    pub(super) fn poll_personal_study(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.reset_disconnected_study(index) {
            cx.notify();
            if self.sessions[index].history_error.is_some() {
                return;
            }
        }
        let Some(c) = &self.sessions[index].studies.control else {
            return;
        };
        if self.personal_study_client(index, c).is_none() {
            self.discard_personal_study(index, cx);
        } else if c.request.is_none() && Instant::now() >= c.next {
            self.request_personal_study(index, None, cx);
        }
    }

    fn request_personal_study(
        &mut self,
        index: usize,
        change: Option<Change>,
        cx: &mut Context<Self>,
    ) {
        let Some(c) = &self.sessions[index].studies.control else {
            return;
        };
        let Some(client) = self.personal_study_client(index, c).cloned() else {
            return;
        };
        let (session, task, binding) = (c.link.session_ref, c.link.task_ref, c.binding);
        let token = Uuid::new_v4();
        let c = self.sessions[index].studies.control.as_mut().unwrap();
        c.request = Some(token);
        c.writing = change.is_some();
        if c.writing {
            c.notice = None;
            cx.notify();
        }
        let load = cx.background_spawn(async move {
            let notice = match change
                .map(|change| client.update_study(session, task, change, Some(binding)))
            {
                Some(Err(Failure::Denied)) => return Err(Failure::Denied),
                Some(Err(Failure::Conflict)) => Some("研究已变更，请核对最新参数后重试"),
                Some(Err(Failure::Unavailable)) => Some("提交尚未确认，请核对最新进度"),
                _ => None,
            };
            // The write acknowledgement does not establish current authorization or progress.
            client
                .read_personal_study(session, task, binding)
                .map(|study| (study, notice))
        });
        cx.spawn(async move |this, cx| {
            let result = load.await;
            let _ = this.update(cx, |app, cx| {
                let Some(c) = app.sessions[index]
                    .studies
                    .control
                    .as_ref()
                    .filter(|c| c.request == Some(token))
                else {
                    return;
                };
                if app.sessions[index].history_error.is_some()
                    || app.sessions[index].memory_binding_epoch != c.personal_epoch
                {
                    app.poll_personal_study(index, cx);
                    return;
                }
                if app.personal_study_client(index, c).is_none()
                    || matches!(result, Err(Failure::Denied))
                {
                    app.discard_personal_study(index, cx);
                    return;
                }
                let c = app.sessions[index].studies.control.as_mut().unwrap();
                c.request = None;
                let writing = std::mem::take(&mut c.writing);
                match result {
                    Ok((study, notice))
                        if study.revision >= c.link.revision
                            && study.interval == c.link.interval
                            && study.start_ms == c.link.start_ms
                            && study.end_ms == c.link.end_ms =>
                    {
                        if c.study
                            .as_ref()
                            .is_some_and(|previous| study.revision < previous.revision)
                        {
                            c.unavailable = true;
                            c.notice = Some("研究版本暂未同步，正在核对…");
                        } else {
                            if writing
                                || c.study
                                    .as_ref()
                                    .is_some_and(|previous| previous.revision != study.revision)
                            {
                                c.draft = None;
                            }
                            c.study = Some(study);
                            c.unavailable = false;
                            if writing {
                                c.notice = notice;
                            }
                        }
                    }
                    Ok(_) => {
                        app.discard_personal_study(index, cx);
                        return;
                    }
                    Err(_) => {
                        c.unavailable = true;
                        if writing {
                            c.notice = Some("提交尚未确认，请核对最新进度");
                        }
                    }
                }
                c.next =
                    Instant::now() + Duration::from_millis(if c.unavailable { 1500 } else { 650 });
                cx.notify();
            });
        })
        .detach();
    }

    fn personal_study_action(
        &mut self,
        index: usize,
        id: Uuid,
        revision: u64,
        action: Action,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(c) = &self.sessions[index].studies.control else {
            return;
        };
        if c.id != id
            || c.writing
            || c.unavailable
            || self.personal_study_client(index, c).is_none()
        {
            return;
        }
        let c = self.sessions[index].studies.control.as_mut().unwrap();
        let Some(study) = c.study.as_ref().filter(|s| s.revision == revision) else {
            return;
        };
        let change = match action {
            Action::Edit => {
                c.notice = None;
                let days = cx.new(|cx| {
                    let mut input = TextInput::new(window, cx);
                    input.set_text(study.lookback_days.to_string(), cx);
                    input
                });
                window.focus(&days.read(cx).focus().clone(), cx);
                c.draft = Some(Draft {
                    days,
                    instruments: study.instruments.clone(),
                    volume: study.include_volume,
                });
                None
            }
            Action::Discard => {
                c.draft = None;
                c.notice = None;
                None
            }
            Action::Instrument(instrument) => {
                let Some(draft) = &mut c.draft else { return };
                let name = instrument.label();
                if let Some(pos) = draft.instruments.iter().position(|s| s == name) {
                    draft.instruments.remove(pos);
                } else {
                    draft.instruments.push(name.to_owned());
                }
                None
            }
            Action::Volume => {
                let Some(draft) = &mut c.draft else { return };
                draft.volume = !draft.volume;
                None
            }
            Action::Save => {
                let Some(draft) = &c.draft else { return };
                let days = draft.days.read(cx).committed().trim().parse::<u16>();
                let Ok(days @ 7..=365) = days else {
                    c.notice = Some("回看天数请输入 7 至 365 的整数");
                    cx.notify();
                    return;
                };
                if draft.instruments.is_empty() {
                    c.notice = Some("至少选择一个研究标的");
                    cx.notify();
                    return;
                }
                Some(Change::Update {
                    expected_revision: revision,
                    instruments: draft.instruments.clone(),
                    include_volume: draft.volume,
                    lookback_days: days,
                })
            }
            Action::Cancel if study.active() => Some(Change::Cancel {
                expected_revision: revision,
            }),
            Action::Retry if study.can_retry() => Some(Change::Retry {
                expected_revision: revision,
            }),
            _ => return,
        };
        if change.is_some() {
            window.focus(&self.focus, cx);
            self.request_personal_study(index, change, cx);
        }
        cx.notify();
    }

    window_replay_fixture!(
        inspect,
        pub(in crate::desktop) fn replay_personal_study(&self) -> Option<serde_json::Value> {
            let c = self.sessions[self.current].studies.control.as_ref()?;
            self.personal_study_client(self.current, c)?;
            let study = c.study.as_ref().filter(|_| !c.unavailable);
            Some(serde_json::json!({"study":study,"notice":c.notice,"writing":c.writing}))
        }
    );

    pub(super) fn personal_study_controls(&self, index: usize, cx: &Context<Self>) -> Option<Div> {
        let c = self.sessions[index].studies.control.as_ref()?;
        self.personal_study_client(index, c)?;
        let p = Palette::get(cx);
        let id = c.id;
        let close = button(p, "study-control-close", false)
            .child("关闭")
            .on_click(cx.listener(move |app, _, window, cx| {
                let state = &mut app.sessions[index].studies;
                if state.control.as_ref().is_some_and(|c| c.id == id) {
                    state.control = None;
                    window.focus(&app.focus, cx);
                    cx.notify();
                }
            }));
        let mut body = div()
            .mx(px(16.))
            .my(px(8.))
            .flex()
            .flex_col()
            .flex_shrink_0()
            .gap(px(8.))
            .text_size(px(14.))
            .line_height(px(20.))
            .text_color(rgb(p.text))
            .child(
                row()
                    .gap(px(8.))
                    .child(
                        div()
                            .flex_1()
                            .text_size(px(18.))
                            .line_height(px(24.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("管理原研究"),
                    )
                    .child(close),
            );
        if c.unavailable {
            return Some(body.child(c.notice.unwrap_or("暂时无法核对研究，正在重连…")));
        }
        let Some(study) = c.study.as_ref() else {
            return Some(body.child("正在读取原研究…"));
        };
        body = body.child(format!(
            "第 {} 版 · {} · {} · {} · 回看 {} 天{}",
            study.revision,
            study.progress(),
            study.instruments.join(" / "),
            study.interval,
            study.lookback_days,
            if study.include_volume {
                " · 含成交量"
            } else {
                ""
            },
        ));
        if let Some(notice) = c.notice {
            body = body.child(div().text_color(rgb(p.muted)).child(notice));
        }
        if c.writing {
            return Some(body.child("正在提交并核对…"));
        }
        let revision = study.revision;
        let control = |key: &'static str, label, selected, action| {
            button(p, format!("study-control-{key}"), selected)
                .child(label)
                .on_click(cx.listener(move |app, _, window, cx| {
                    app.personal_study_action(index, id, revision, action, window, cx);
                }))
        };
        let mut actions = row().flex_wrap().gap(px(4.));
        if let Some(draft) = &c.draft {
            for instrument in Instrument::ALL {
                let name = instrument.label();
                actions = actions.child(control(
                    name,
                    name,
                    draft.instruments.iter().any(|s| s == name),
                    Action::Instrument(instrument),
                ));
            }
            actions = actions
                .child(control("volume", "成交量", draft.volume, Action::Volume))
                .child(
                    row()
                        .gap(px(4.))
                        .child("回看天数")
                        .child(div().w(px(56.)).child(draft.days.clone())),
                )
                .child(control("save", "提交参数", true, Action::Save))
                .child(control("discard", "放弃修改", false, Action::Discard));
        } else {
            actions = actions.child(control("edit", "修改参数", true, Action::Edit));
            if study.active() {
                actions = actions.child(
                    control("cancel", "取消研究", false, Action::Cancel)
                        .text_color(rgb(p.negative)),
                );
            }
            if study.can_retry() {
                actions = actions.child(control("retry", "重新研究", false, Action::Retry));
            }
            actions = actions.child(
                button(p, "study-control-chart", false)
                    .child("回到原图选区")
                    .on_click(cx.listener(move |app, _, window, cx| {
                        let Some(c) = app.sessions[index]
                            .studies
                            .control
                            .as_ref()
                            .filter(|c| c.id == id)
                        else {
                            return;
                        };
                        if app.personal_study_client(index, c).is_some()
                            && !c.writing
                            && !c.unavailable
                        {
                            let (source, link) = (c.binding.source_ref, c.link.clone());
                            app.sessions[index].studies.control = None;
                            app.open_study_link(index, Some(source), link, true, window, cx);
                        }
                    })),
            );
        }
        Some(body.child(actions))
    }
}
