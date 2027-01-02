use super::*;
use crate::api::studies::analysis::{Analysis, Command, Phase};
use crate::api::studies::{StudyLink, analysis::PersonalSource};
use ely_core::primitives::FocusScope;
use gpui::prelude::FluentBuilder;
use serde_json::Value;

mod evidence;
#[cfg(all(test, feature = "replay-gpu"))]
mod switch_tests;

#[derive(Clone, Copy, PartialEq)]
enum Preview {
    Result,
    Code,
    Report,
}

use hrafn_client::conversation::resource::{AnalysisResult, PendingStart, ResourceRead};

struct Delegation {
    target: usize,
    generation: u64,
    personal: Uuid,
    session: Uuid,
    citation: Option<(Uuid, StudyLink)>,
    study: Option<Study>,
}

pub(super) struct Workspace {
    delegation: Option<Delegation>,
    task: Uuid,
    revision: u64,
    previous_focus: Option<FocusHandle>,
    field: Entity<TextInput>,
    run: Option<Analysis>,
    history: Option<Uuid>,
    preview: Preview,
    evidence: Option<evidence::Source>,
    maximized: bool,
    request: Option<Uuid>,
    writing: bool,
    pending_start: Option<PendingStart>,
    feedback: Option<&'static str>,
    loaded: bool,
    notice: Option<&'static str>,
    next: Option<Instant>,
}

impl Workspace {
    fn new(task: Uuid, revision: u64, window: &mut Window, cx: &mut Context<Desktop>) -> Self {
        let field = cx.new(|cx| {
            TextInput::new(window, cx)
                .multi_line(2, 5)
                .placeholder("输入研究问题，例如：按首日涨跌分组，比较七天收益")
        });
        Self {
            delegation: None,
            task,
            revision,
            previous_focus: window.focused(cx),
            field,
            run: None,
            history: None,
            preview: Preview::Result,
            evidence: None,
            maximized: false,
            request: None,
            writing: false,
            pending_start: None,
            feedback: None,
            loaded: false,
            notice: None,
            next: Some(Instant::now()),
        }
    }

    pub(super) fn question_focus(&self, cx: &App) -> Option<FocusHandle> {
        self.history
            .is_none()
            .then(|| self.field.read(cx).focus().clone())
    }

    pub(super) fn can_export(&self, study: &Study, run: Option<Uuid>) -> bool {
        self.matches(study)
            && !self.writing
            && self.loaded
            && self.notice.is_none()
            && match (&self.run, run) {
                (Some(current), Some(id)) => {
                    current.status == Phase::Completed
                        && current.revision == study.revision
                        && current.run_ref == id
                        && current.code.is_some()
                        && current.result.is_some()
                }
                (None, None) => self.delegation.is_some(),
                _ => false,
            }
    }

    pub(super) fn export_source(&self) -> Option<(Uuid, Option<Uuid>)> {
        self.delegation
            .as_ref()
            .map(|d| (d.personal, d.citation.as_ref().map(|(id, _)| *id)))
    }

    pub(super) fn matches(&self, study: &Study) -> bool {
        study.task_ref == self.task
            && study.revision == self.revision
            && study.status == Status::Completed
    }
}

fn get_phase_label(phase: Phase) -> &'static str {
    match phase {
        Phase::Queued => "等待执行",
        Phase::Generating => "生成代码中",
        Phase::Running => "分析中",
        Phase::Completed => "分析完成",
        Phase::Cancelled => "已取消",
        Phase::Failed => "分析失败",
    }
}

impl Desktop {
    pub(in crate::desktop) fn open_personal_analysis(
        &mut self,
        index: usize,
        source: PersonalStudy,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.current != index {
            return;
        }
        let (session, task, revision, citation) = match source {
            PersonalStudy::Citation { event, link } => (
                link.session_ref,
                link.task_ref,
                link.revision,
                Some((event, link)),
            ),
            PersonalStudy::Today {
                session,
                task,
                revision,
            } => (session, task, revision, None),
        };
        self.sessions[index].studies.link_read = None;
        cx.notify();
        let target = match self.personal_study_target(
            index,
            session,
            task,
            revision,
            citation.as_ref().map(|(id, l)| (*id, l)),
        ) {
            Ok(target) => target,
            Err(reason) => {
                self.sessions[index].studies.link_notice = Some(reason);
                return;
            }
        };
        if let Some(w) = &self.sessions[index].studies.analysis
            && w.task == task
            && w.revision == revision
            && w.delegation
                .as_ref()
                .is_some_and(|d| d.session == session && d.citation == citation)
            && self.analysis_remote(index).is_some()
        {
            if w.history.is_none() {
                window.focus(&w.field.read(cx).focus().clone(), cx);
            }
            return;
        }
        let mut w = Workspace::new(task, revision, window, cx);
        w.delegation = Some(Delegation {
            target,
            generation: self.sessions[target].result_poll.access_generation,
            personal: self.sessions[index].remote.as_ref().unwrap().1,
            session,
            citation,
            study: None,
        });
        window.focus(&w.field.read(cx).focus().clone(), cx);
        self.sessions[index].studies.link_notice = None;
        self.sessions[index].studies.analysis = Some(w);
        self.poll_study_analysis(index, cx);
    }

    pub(in crate::desktop) fn open_exported_analysis_if_visible(
        &mut self,
        index: usize,
        export: crate::api::studies::export::Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(run) = export.run else { return };
        if self.get_visible_export(index, export).is_none() {
            return;
        }
        let state = &self.sessions[index].studies;
        if state.analysis.is_some() || state.pending.contains_key(&export.task) || state.offline {
            return;
        }
        let mut w = Workspace::new(export.task, export.revision, window, cx);
        w.history = Some(run);
        if let Some((personal, event)) = export.personal {
            let citation = match event {
                Some(event) => {
                    let Some(link) = self.get_export_citation(index, export, event) else {
                        return;
                    };
                    Some((event, link.clone()))
                }
                None => None,
            };
            let Ok(target) = self.personal_study_target(
                index,
                export.session,
                export.task,
                export.revision,
                citation.as_ref().map(|(id, link)| (*id, link)),
            ) else {
                return;
            };
            w.delegation = Some(Delegation {
                target,
                generation: self.sessions[target].result_poll.access_generation,
                personal,
                session: export.session,
                citation,
                study: None,
            });
        } else if self.study_remote(index).map(|(_, id)| *id) != Some(export.session)
            || !state.items.iter().any(|study| w.matches(study))
        {
            return;
        }
        let state = &mut self.sessions[index].studies;
        state.link_read = None;
        state.link_notice = None;
        state.analysis = Some(w);
        self.poll_study_analysis(index, cx);
        cx.notify();
    }

    pub(super) fn analysis_remote(&self, index: usize) -> Option<&(Client, Uuid)> {
        let w = self.sessions[index].studies.analysis.as_ref()?;
        let Some(d) = &w.delegation else {
            return self.study_remote(index);
        };
        let target = self
            .personal_study_target(
                index,
                d.session,
                w.task,
                w.revision,
                d.citation.as_ref().map(|(id, l)| (*id, l)),
            )
            .ok()?;
        if target != d.target
            || self.sessions[target].result_poll.access_generation != d.generation
            || self.sessions[index].remote.as_ref()?.1 != d.personal
        {
            return None;
        }
        self.sessions[target].remote.as_ref()
    }

    pub(super) fn discard_personal_analysis(&mut self, index: usize, cx: &mut Context<Self>) {
        let source = &mut self.sessions[index];
        if let Some(workspace) = source.studies.analysis.take()
            && let Some(d) = workspace.delegation
            && d.citation.is_none()
        {
            source
                .today
                .forget_study(d.session, workspace.task, workspace.revision);
        }
        source.studies.link_notice = Some("研究来源已变化或无权访问，请重新选择");
        cx.notify();
    }

    pub(in crate::desktop) fn analysis_button(
        index: usize,
        study: &Study,
        desktop: &Entity<Self>,
        p: &'static Palette,
        prefix: &str,
    ) -> Stateful<Div> {
        let (task, revision) = (study.task_ref, study.revision);
        let desktop = desktop.clone();
        button(p, format!("{prefix}-{task}"), true)
            .child("自定义分析")
            .on_click(move |_, window, cx| {
                desktop.update(cx, |app, cx| {
                    app.open_study_analysis(index, task, revision, window, cx);
                })
            })
    }

    fn open_study_analysis(
        &mut self,
        index: usize,
        task: Uuid,
        revision: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.study_remote(index).is_none() {
            return;
        }
        let state = &mut self.sessions[index].studies;
        if let Some(w) = &state.analysis
            && w.task == task
            && w.revision == revision
        {
            if w.history.is_none() {
                window.focus(&w.field.read(cx).focus().clone(), cx);
            }
            return;
        }
        let workspace = Workspace::new(task, revision, window, cx);
        let field = workspace.field.clone();
        if state.offline
            || state.pending.contains_key(&task)
            || !state.items.iter().any(|s| workspace.matches(s))
        {
            return;
        }
        state.analysis = Some(workspace);
        window.focus(&field.read(cx).focus().clone(), cx);
        self.poll_study_analysis(index, cx);
        cx.notify();
    }

    pub(in crate::desktop) fn close_study_analysis(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(w) = self.sessions[self.current].studies.analysis.take() {
            window.focus(w.previous_focus.as_ref().unwrap_or(&self.focus), cx);
            cx.notify();
        }
    }

    pub(super) fn poll_study_analysis(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.sessions[index]
            .studies
            .analysis
            .as_ref()
            .is_some_and(|w| w.delegation.is_some())
            && self.analysis_remote(index).is_none()
        {
            self.discard_personal_analysis(index, cx);
            return;
        }
        if self.sessions[index]
            .studies
            .analysis
            .as_ref()
            .is_some_and(|w| w.next.is_some_and(|t| Instant::now() >= t))
        {
            self.request_study_analysis(index, None, cx);
        }
    }

    fn open_analysis_version(
        &mut self,
        index: usize,
        history: Option<Uuid>,
        cx: &mut Context<Self>,
    ) {
        let Some(w) = &mut self.sessions[index].studies.analysis else {
            return;
        };
        if w.writing || !w.loaded {
            return;
        }
        w.request = None;
        w.history = history;
        w.run = None;
        w.evidence = None;
        w.loaded = false;
        w.feedback = None;
        w.next = Some(Instant::now());
        self.request_study_analysis(index, None, cx);
        cx.notify();
    }

    fn request_study_analysis(
        &mut self,
        index: usize,
        mut command: Option<Command>,
        cx: &mut Context<Self>,
    ) {
        let Some((client, session)) = self.analysis_remote(index).cloned() else {
            return;
        };
        let state = &mut self.sessions[index].studies;
        let Some(w) = &mut state.analysis else { return };
        let writing = command.is_some();
        // A write supersedes an in-flight poll. Its old token can no longer publish.
        if state.offline
            || w.writing
            || (!writing && w.request.is_some())
            || (w.delegation.is_none() && !state.items.iter().any(|s| w.matches(s)))
            || (writing && (!w.loaded || w.notice.is_some() || w.history.is_some()))
        {
            return;
        }
        // A failed transport may still commit. Reuse the same id when retrying
        // the same question against the same run, until a read resolves it.
        if let Some(Command::Start {
            run_ref, question, ..
        }) = &mut command
        {
            let previous = w.run.as_ref().map(|r| r.run_ref);
            *run_ref = PendingStart::start(&mut w.pending_start, previous, question, *run_ref);
        }
        let personal = w.delegation.as_ref().map(|d| PersonalSource {
            personal_ref: d.personal,
            source_ref: d
                .citation
                .as_ref()
                .map_or_else(|| "today".into(), |(event, _)| event.to_string()),
            expected_run_ref: w.run.as_ref().map(|r| r.run_ref),
        });
        let (task, revision, history) = (w.task, w.revision, w.history);
        let token = Uuid::new_v4();
        let read = ResourceRead {
            scope: (task, revision, history),
            request: token,
        };
        w.request = Some(token);
        w.writing = writing;
        w.next = None;
        if writing {
            w.notice = None;
            w.feedback = None;
            cx.notify();
        }
        let load = cx.background_spawn(async move {
            client.request_study_analysis(session, task, revision, command, personal, history)
        });
        cx.spawn(async move |this, cx| {
            let response = load.await;
            let _ =
                this.update(cx, |app, cx| {
                    if app.analysis_remote(index).map(|r| r.1) != Some(session) {
                        return;
                    }
                    let state = &mut app.sessions[index].studies;
                    let Some(w) = state.analysis.as_mut().filter(|w| {
                        read.is_current(Some((w.task, w.revision, w.history)), w.request)
                    }) else {
                        return;
                    };
                    w.request = None;
                    w.writing = false;
                    match response {
                        Ok((study, run)) => {
                            if let Some(d) = &mut w.delegation {
                                if !writing {
                                    let Some(study) = study.filter(|s| {
                                        d.citation.as_ref().is_none_or(|(_, link)| {
                                            link.instruments == s.instruments
                                                && link.interval == s.interval
                                                && link.start_ms == s.start_ms
                                                && link.end_ms == s.end_ms
                                        })
                                    }) else {
                                        app.discard_personal_analysis(index, cx);
                                        return;
                                    };
                                    d.study = Some(study);
                                }
                                w.next = Some(Instant::now() + Duration::from_secs(3));
                            }
                            if run.as_ref().is_some_and(|r| r.status.is_active()) {
                                w.next = Some(Instant::now() + Duration::from_millis(500));
                            }
                            w.loaded = true;
                            if history.is_none()
                                && let Some(result) = PendingStart::reconcile(
                                    &mut w.pending_start,
                                    run.as_ref().map(|r| r.run_ref),
                                )
                            {
                                w.feedback = match result {
                                    AnalysisResult::Found => None,
                                    AnalysisResult::Changed => {
                                        Some("当前分析已变化，请核对问题后再提交")
                                    }
                                    AnalysisResult::Unconfirmed => {
                                        Some("尚未查到这次提交，请检查后台分析是否可用后重试")
                                    }
                                };
                            }
                            if w.run != run {
                                w.evidence = None;
                            }
                            w.run = run;
                            w.notice = None;
                            if writing {
                                w.preview = Preview::Result;
                            } else if w.preview == Preview::Report && w.evidence.is_none() {
                                app.request_analysis_evidence(index, cx);
                            }
                        }
                        Err(Failure::Denied) if w.delegation.is_some() => {
                            app.discard_personal_analysis(index, cx)
                        }
                        Err(Failure::Denied) => {
                            *state = Default::default();
                            app.refresh_study_rows(index, cx);
                        }
                        Err(error) => {
                            if writing && matches!(error, Failure::Conflict) {
                                w.pending_start = None;
                                w.feedback = Some("本次更改未确认，请核对当前分析后再操作");
                            }
                            w.notice = Some(match error {
                                Failure::Conflict => "研究版本或分析已更新，正在重新读取…",
                                _ if writing => "提交尚未确认，正在核对最新状态…",
                                _ => "暂时无法读取分析，正在重连…",
                            });
                            w.next = Some(Instant::now() + Duration::from_secs(2));
                        }
                    }
                    cx.notify();
                });
        })
        .detach();
    }

    pub(in crate::desktop) fn study_snapshot(
        &self,
        index: usize,
        task: Uuid,
        start: i64,
        end: i64,
    ) -> Option<(usize, Discussion, usize)> {
        let session = &self.sessions[index];
        let (row, message) = session
            .conversation
            .messages
            .iter()
            .enumerate()
            .find(|(_, m)| m.id() == task)?;
        let discussion = message.discussion.as_ref()?;
        let mark = discussion.annotations.iter().position(|a| {
            matches!(*a,
            Annotation::Rectangle { start_ms, end_ms, .. }
                if start_ms.min(end_ms) == start && start_ms.max(end_ms) == end)
        })?;
        Some((row, discussion.clone(), mark))
    }

    pub(in crate::desktop) fn analysis_maximized(&self) -> bool {
        self.sessions[self.current]
            .studies
            .analysis
            .as_ref()
            .is_some_and(|w| w.maximized)
    }

    pub(in crate::desktop) fn render_study_analysis(
        &self,
        wide: bool,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let index = self.current;
        let session = &self.sessions[index];
        let state = &session.studies;
        let w = state.analysis.as_ref()?;
        let docked = wide && !w.maximized;
        let p = Palette::get(cx);
        let (owner, study) = if let Some(d) = &w.delegation {
            self.analysis_remote(index)?;
            let Some(study) = &d.study else {
                return Some(
                    div()
                        .size_full()
                        .bg(rgb(p.background))
                        .text_color(rgb(p.text))
                        .p(px(60.))
                        .child(w.notice.unwrap_or("正在核对研究来源…"))
                        .child(
                            button(p, "study-analysis-back", false)
                                .child("返回对话")
                                .on_click(cx.listener(|app, _, window, cx| {
                                    app.close_study_analysis(window, cx)
                                })),
                        )
                        .into_any_element(),
                );
            };
            (d.target, study)
        } else {
            (index, state.items.iter().find(|s| w.matches(s))?)
        };
        let revision = study.revision;
        let (task, start, end) = (study.task_ref, study.start_ms, study.end_ms);
        let time = |ms| {
            jiff::Timestamp::from_millisecond(ms)
                .map(|v| v.strftime("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_else(|_| format!("{ms} ms"))
        };
        let source = format!(
            "{} · {} · {} · {} 至 {} UTC · 回看 {} 天{} · 第 {} 版",
            self.navigation_title(owner),
            study.instruments.join(" / "),
            study.interval,
            time(study.start_ms),
            time(study.end_ms),
            study.lookback_days,
            if study.include_volume {
                " · 含成交量"
            } else {
                ""
            },
            study.revision
        );
        let mut body = div()
            .size_full()
            .flex()
            .flex_col()
            .gap(px(8.))
            .px(px(if docked { 16. } else { 24. }))
            .pb(px(20.))
            .bg(rgb(p.background))
            .text_color(rgb(p.text))
            .text_size(px(14.))
            .line_height(px(20.))
            .font_family("Geist")
            .child(
                row()
                    .pl(px(if docked { 0. } else { 72. }))
                    .h(px(if docked { 40. } else { 56. }))
                    .flex_shrink_0()
                    .justify_between()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(18.))
                            .line_height(px(24.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(if docked {
                                if w.delegation.is_some() {
                                    "委派研究"
                                } else {
                                    "自定义分析"
                                }
                            } else if w.delegation.is_some() {
                                "原会话后台分析"
                            } else {
                                "选区研究  /  自定义分析"
                            }),
                    )
                    .children(wide.then(|| {
                        button(p, "study-analysis-size", false)
                            .child(if docked { "最大化" } else { "还原" })
                            .on_click(cx.listener(move |app, _, _, cx| {
                                if let Some(w) = &mut app.sessions[index].studies.analysis {
                                    w.maximized = !w.maximized;
                                    cx.notify();
                                }
                            }))
                    }))
                    .children(w.delegation.as_ref().map(|d| {
                        let event = d.citation.as_ref().map(|(event, _)| *event);
                        let link = StudyLink {
                            session_ref: d.session,
                            task_ref: task,
                            revision: w.revision,
                            instruments: study.instruments.clone(),
                            interval: study.interval.clone(),
                            start_ms: start,
                            end_ms: end,
                        };
                        button(p, "study-analysis-chart", false)
                            .child("回到原图")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                app.close_study_analysis(window, cx);
                                app.open_study_link(index, event, link.clone(), true, window, cx);
                            }))
                    }))
                    .child(
                        button(p, "study-analysis-back", false)
                            .child(if w.delegation.is_some() {
                                "返回对话"
                            } else if self.study_snapshot(index, task, start, end).is_some() {
                                "返回原图"
                            } else {
                                "返回研究卡"
                            })
                            .on_click(cx.listener(move |app, _, window, cx| {
                                let snapshot = app.study_snapshot(index, task, start, end);
                                app.close_study_analysis(window, cx);
                                if let Some((row, discussion, mark)) = snapshot {
                                    app.open_sourced_snapshot(
                                        app.current,
                                        crate::desktop::SnapshotOrigin::Linked(
                                            row,
                                            crate::desktop::HistoryLink::Study(task, revision),
                                        ),
                                        discussion,
                                        mark,
                                        window,
                                        cx,
                                    );
                                }
                            })),
                    ),
            )
            .child(
                div()
                    .id("study-analysis-source")
                    .max_h(px(66.))
                    .overflow_y_scroll()
                    .text_color(rgb(p.muted))
                    .child(source),
            )
            .children(w.history.is_none().then(|| w.field.clone()));
        let mut actions = row().flex_wrap().gap(px(8.));
        if study.status != Status::Completed {
            actions = actions.child(study.progress());
        } else if state.offline || w.notice.is_some() || w.writing || !w.loaded {
            actions = actions.child(if state.offline {
                "研究离线 · 正在重连"
            } else if w.writing {
                "正在提交…"
            } else {
                w.notice.unwrap_or("正在读取分析…")
            });
        } else if w.history.is_some() {
            actions =
                actions.child("历史分析 · 只读").child(
                    button(p, "study-analysis-latest", true)
                        .child("回到最新分析")
                        .on_click(cx.listener(move |app, _, _, cx| {
                            app.open_analysis_version(index, None, cx)
                        })),
                );
        } else {
            let expected_run_ref = w.run.as_ref().map(|r| r.run_ref);
            let field = w.field.clone();
            actions = actions.child(
                button(p, "study-analysis-start", true)
                    .child(if w.run.as_ref().is_some_and(|r| r.status.is_active()) {
                        "取消当前并提交新分析"
                    } else if w.run.is_some() {
                        "提交新分析（保留历史）"
                    } else {
                        "开始分析"
                    })
                    .on_click(cx.listener(move |app, _, window, cx| {
                        if app.current != index
                            || !app.sessions[index]
                                .studies
                                .analysis
                                .as_ref()
                                .is_some_and(|w| w.field == field)
                        {
                            return;
                        }
                        let input = field.read(cx);
                        let question = input.committed().trim().to_owned();
                        if input.edits().1 || question.is_empty() {
                            window.focus(&input.focus().clone(), cx);
                            return;
                        }
                        if let Some(w) = &mut app.sessions[index].studies.analysis
                            && let Some(run) = &w.run
                            && run.question == question
                        {
                            w.feedback = Some(if run.status.is_active() {
                                "相同问题正在分析中，未重复提交"
                            } else {
                                "问题没有变化。如需再算一次，请点「重新运行」"
                            });
                            cx.notify();
                            return;
                        }
                        if question.encode_utf16().count() > 4096 || question.contains('\0') {
                            window.focus(&input.focus().clone(), cx);
                            if let Some(w) = &mut app.sessions[index].studies.analysis {
                                w.feedback = Some("问题最多 4096 个 UTF-16 单元，不能包含空字符");
                            }
                            cx.notify();
                            return;
                        }
                        app.request_study_analysis(
                            index,
                            Some(Command::Start {
                                run_ref: Uuid::new_v4(),
                                question,
                                expected_run_ref,
                            }),
                            cx,
                        );
                    })),
            );
            if let Some(run) = &w.run {
                let field = w.field.clone();
                let question = run.question.clone();
                actions = actions.child(
                    button(p, "study-analysis-edit", false)
                        .child("调整 / 追加问题")
                        .on_click(cx.listener(move |_, _, window, cx| {
                            field.update(cx, |input, cx| input.set_text(question.clone(), cx));
                            window.focus(&field.read(cx).focus().clone(), cx);
                        })),
                );
                let run_ref = run.run_ref;
                if run.status.is_active() {
                    actions = actions.child(
                        button(p, "study-analysis-cancel", false)
                            .text_color(rgb(p.negative))
                            .child("取消分析")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.request_study_analysis(
                                    index,
                                    Some(Command::Cancel { run_ref }),
                                    cx,
                                )
                            })),
                    );
                } else {
                    let question = run.question.clone();
                    actions = actions.child(
                        button(p, "study-analysis-rerun", false)
                            .child("重新运行")
                            .on_click(cx.listener(move |app, _, _, cx| {
                                app.request_study_analysis(
                                    index,
                                    Some(Command::Start {
                                        run_ref: Uuid::new_v4(),
                                        question: question.clone(),
                                        expected_run_ref,
                                    }),
                                    cx,
                                )
                            })),
                    );
                }
            }
        }
        if !w.writing
            && w.notice.is_none()
            && let Some(id) = w.run.as_ref().and_then(|r| r.previous_run_ref)
        {
            actions = actions.child(
                button(p, "study-analysis-previous", false)
                    .child("上一次分析")
                    .on_click(cx.listener(move |app, _, _, cx| {
                        app.open_analysis_version(index, Some(id), cx)
                    })),
            );
        }
        body = body.child(actions);
        if let Some(feedback) = w.feedback {
            body = body.child(div().text_color(rgb(p.negative)).child(feedback));
        }
        let run = w.run.as_ref();
        if let Some(run) = run {
            body = body.child(
                div()
                    .id("analysis-question")
                    .max_h(px(76.))
                    .overflow_y_scroll()
                    .child(format!(
                        "{}  ·  {}  ·  {}",
                        get_phase_label(run.status),
                        run.run_ref,
                        run.question
                    )),
            );
            if let Some(error) = &run.error {
                body = body.child(div().text_color(rgb(p.negative)).child(error.clone()));
            }
        }
        let run_id = run.map(|r| r.run_ref);
        if w.can_export(study, run_id) {
            body = body.child(self.study_export_controls(index, study, run_id, &cx.entity(), p));
        }
        let mut tabs = row().flex_wrap().gap(px(4.));
        for (tab, id, label) in [
            (Preview::Result, "study-analysis-result", "结果"),
            (Preview::Code, "study-analysis-code", "代码"),
            (Preview::Report, "study-analysis-report", "研究依据"),
        ] {
            tabs = tabs.child(
                button(p, id, w.preview == tab)
                    .child(label)
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if let Some(w) = &mut app.sessions[index].studies.analysis {
                            w.preview = tab;
                            if tab == Preview::Report {
                                app.request_analysis_evidence(index, cx);
                            }
                            cx.notify();
                        }
                    })),
            );
        }
        let preview = match w.preview {
            Preview::Code => div().font_family("Menlo").child(
                run.and_then(|r| r.code.clone())
                    .unwrap_or_else(|| "暂无代码".into()),
            ),
            Preview::Report => self.render_analysis_evidence(index, w, study, p, cx),
            Preview::Result => run
                .and_then(|r| r.result.as_ref())
                .map(|v| render_result(analysis_output(v), p))
                .unwrap_or_else(|| div().text_color(rgb(p.muted)).child("暂无分析结果")),
        };
        body = body.child(tabs).child(
            div()
                .id(("analysis-preview", w.preview as usize))
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .when(w.preview == Preview::Result, |view| {
                    view.restrict_scroll_to_axis()
                })
                .py(px(8.))
                .child(preview),
        );
        Some(
            div()
                .size_full()
                .on_key_down(cx.listener(|app, event: &KeyDownEvent, window, cx| {
                    if event.keystroke.key == "escape" {
                        app.close_study_analysis(window, cx);
                        cx.stop_propagation();
                    }
                }))
                .child(if docked {
                    body.into_any_element()
                } else {
                    FocusScope::new(&self.focus)
                        .root()
                        .size_full()
                        .child(body)
                        .into_any_element()
                })
                .into_any_element(),
        )
    }
}

fn analysis_output(report: &Value) -> &Value {
    if report.get("source").is_some()
        && let Some(result) = report.get("result")
    {
        return result;
    }
    report
}

fn result_rows_key(result: &Value) -> &str {
    ["rows", "results", "结果", "统计结果", "table", "表格"]
        .into_iter()
        .find(|key| result.get(key).is_some_and(Value::is_array))
        .unwrap_or("rows")
}

fn render_result(result: &Value, p: &'static Palette) -> Div {
    let mut view = div().flex().flex_col().gap(px(8.));
    let key = result_rows_key(result);
    let rows = result.get(key).unwrap_or(result).as_array();
    if let Some(rows) = rows.filter(|rows| !rows.is_empty()) {
        let mut columns = Vec::new();
        if rows.iter().all(Value::is_object) {
            for row in rows {
                for key in row.as_object().unwrap().keys() {
                    if !columns.contains(key) {
                        columns.push(key.clone());
                        if columns.len().saturating_mul(rows.len()) > 4096 {
                            return view.child(serde_json::to_string_pretty(result).unwrap());
                        }
                    }
                }
            }
        } else if let Some(names) = result.get("columns").and_then(Value::as_array)
            && rows
                .iter()
                .all(|r| r.as_array().is_some_and(|a| a.len() == names.len()))
        {
            columns = names.iter().map(display_value).collect();
        }
        // Sparse objects can otherwise expand into millions of empty cells.
        // Keep the lossless JSON view for irregular results.
        if !columns.is_empty() && columns.len().saturating_mul(rows.len()) <= 4096 {
            if rows[0].is_object() {
                columns.sort_by_key(|key| column_label(key).0);
            }
            // GPUI measures the scroll range from the row bounds, not the nested cells.
            let width = columns.iter().map(|key| column_width(key)).sum::<f32>();
            let line = |header: bool, values: Vec<String>| {
                row().min_w(px(width)).flex_shrink_0().children(
                    values.into_iter().zip(&columns).map(|(v, key)| {
                        div()
                            .when(header, |cell| {
                                window_button_probe!(cell, format!("analysis-column-{key}"))
                            })
                            .flex_1()
                            .min_w(px(column_width(key)))
                            .px(px(4.))
                            .py(px(8.))
                            .child(v)
                    }),
                )
            };
            let table = div()
                .id("analysis-table")
                .w_full()
                .min_w_0()
                .overflow_x_scroll()
                .restrict_scroll_to_axis()
                .child(
                    line(
                        true,
                        columns
                            .iter()
                            .map(|k| column_label(k).1.to_owned())
                            .collect(),
                    )
                    .font_weight(FontWeight::SEMIBOLD)
                    .border_b_1()
                    .border_color(rgb(p.border)),
                )
                .children(rows.iter().map(|r| {
                    line(
                        false,
                        columns
                            .iter()
                            .enumerate()
                            .map(|(i, key)| {
                                let cell = if r.is_array() { r.get(i) } else { r.get(key) };
                                cell.map(|value| display_cell(key, value))
                                    .unwrap_or_default()
                            })
                            .collect(),
                    )
                }));
            view = view.child(table);
            if result.is_array() {
                return view;
            }
            let mut rest = result.clone();
            let fields = rest.as_object_mut().unwrap();
            fields.remove(key);
            if rows[0].is_array() {
                fields.remove("columns");
            }
            if fields.is_empty() {
                return view;
            }
            return view.child(serde_json::to_string_pretty(&rest).unwrap());
        }
    }
    view.child(
        result
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| serde_json::to_string_pretty(result).unwrap()),
    )
}

fn column_label(key: &str) -> (u8, &str) {
    match key {
        "instrument" | "标的" => (0, "标的"),
        "原始总数_根" | "原始K线总数（根）" => (2, "K 线总数（根）"),
        "完整样本数_组" => (3, "完整样本（组）"),
        "尾部丢弃根数" => (4, "尾部丢弃（根）"),
        "interval" => (1, "周期"),
        "sample_bars" => (2, "样本根数"),
        "complete_groups" => (3, "完整组数"),
        "unused_tail_bars" => (4, "尾部余量（根）"),
        "group_size_bars" => (5, "每组根数"),
        "used_bars" => (6, "已用根数"),
        "group_horizon_hours" => (7, "每组时长（小时）"),
        "interval_discontinuities" => (8, "时间缺口数"),
        "excluded_discontinuous_bars" => (9, "不连续剔除（根）"),
        "excluded_discontinuous_groups" => (10, "不连续剔除（组）"),
        "start_open_time_ms_utc" => (11, "首根开盘（UTC）"),
        "end_close_time_ms_utc" => (12, "末根收盘（UTC）"),
        "sample_count" | "样本数" => (2, "样本数"),
        "up_count" | "上涨次数" => (3, "上涨次数"),
        "mean_return_pct" | "平均收益百分比" => (4, "平均收益（%）"),
        "forward_bars" | "后续根数" => (5, "后续 K 线数"),
        "duration_hours" | "后续时长_小时" => (6, "时长（小时）"),
        "duration_ms" | "forward_duration_ms" | "后续时长_毫秒" => (7, "时长（毫秒）"),
        "return_start" | "起算点" => (8, "收益起算点"),
        "return_end" | "终点" => (9, "收益截止点"),
        "baseline" => (10, "基准"),
        "target" => (11, "目标"),
        "return_unit" => (12, "收益单位"),
        "allow_overlap" => (13, "允许重叠"),
        _ => (14, key),
    }
}

fn column_width(key: &str) -> f32 {
    match key {
        "instrument" | "标的" => 84.,
        "interval" => 60.,
        "sample_bars" | "complete_groups" | "group_size_bars" | "used_bars" => 88.,
        "start_open_time_ms_utc" | "end_close_time_ms_utc" => 220.,
        "group_horizon_hours" | "excluded_discontinuous_bars" | "excluded_discontinuous_groups" => {
            158.
        }
        _ => 120.,
    }
}

fn display_cell(key: &str, value: &Value) -> String {
    if matches!(key, "start_open_time_ms_utc" | "end_close_time_ms_utc")
        && let Some(ms) = value.as_i64()
        && let Ok(time) = jiff::Timestamp::from_millisecond(ms)
    {
        return time.strftime("%Y-%m-%d %H:%M:%S%.3f").to_string();
    }
    display_value(value)
}

fn display_value(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string())
}

#[cfg(test)]
mod report_tests {
    use super::{column_label, column_width, display_cell, display_value, result_rows_key};

    #[test]
    fn grouped_candles_fit_the_narrow_panel_and_keep_utc_milliseconds() {
        let mut keys = [
            "complete_groups",
            "end_close_time_ms_utc",
            "instrument",
            "interval",
            "sample_bars",
            "unused_tail_bars",
        ];
        keys.sort_by_key(|key| column_label(key).0);
        assert_eq!(
            keys.map(|key| column_label(key).1),
            [
                "标的",
                "周期",
                "样本根数",
                "完整组数",
                "尾部余量（根）",
                "末根收盘（UTC）"
            ]
        );
        assert!(keys[..5].iter().map(|key| column_width(key)).sum::<f32>() <= 460.);
        let t = serde_json::json!(1_798_372_800_072_i64);
        assert_eq!(display_cell(keys[5], &t), "2026-12-27 12:00:00.072");
        assert_eq!(display_cell("duration_ms", &t), "1798372800072");
        assert_eq!(
            display_cell(keys[5], &serde_json::json!(i64::MAX)),
            i64::MAX.to_string()
        );
    }

    #[test]
    fn study_reports_keep_original_keys_and_normalize_display_labels() {
        for (key, field) in [
            ("结果", "后续时长_毫秒"),
            ("results", "forward_duration_ms"),
        ] {
            let report = serde_json::json!({"rows": null, (key): [{(field): 86_400_000}]});
            let rows = result_rows_key(&report);
            assert_eq!(rows, key);
            assert_eq!(column_label(field), (7, "时长（毫秒）"));
            assert_eq!(display_value(&report[rows][0][field]), "86400000");
        }
        let table = serde_json::json!({"table":[{"标的":"BTC","原始K线总数（根）":"720"}]});
        assert_eq!(result_rows_key(&table), "table");
        assert_eq!(column_label("标的"), column_label("instrument"));
        assert_eq!(column_label("unknown_metric").1, "unknown_metric");
    }
}
