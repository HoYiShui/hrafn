mod analysis;
mod control;
mod export;
mod links;
mod samples;

use super::{
    layout::{button, row},
    *,
};
use crate::api::studies::{Change, Failure, Status, Study};
use std::time::{Duration, Instant};

pub(super) enum PersonalStudy {
    Citation {
        event: Uuid,
        link: crate::api::studies::StudyLink,
    },
    Today {
        session: Uuid,
        task: Uuid,
        revision: u64,
    },
}

#[derive(Default)]
pub(super) struct Studies {
    pub items: Vec<Study>,
    pub pending: HashMap<Uuid, Uuid>,
    pub offline: bool,
    pub(super) comparison: resources::StudyComparison,
    pub notice: Option<(Uuid, &'static str)>,
    pub target: Option<Uuid>,
    pub expanded: std::collections::HashSet<Uuid>,
    pub selected: Option<Uuid>,
    pub cited: Option<(Uuid, u64)>,
    pub link_notice: Option<&'static str>,
    export: Option<export::Save>,
    analysis: Option<analysis::Workspace>,
    control: Option<control::Control>,
    replay: Option<samples::Replay>,
    replay_return_focus: Option<FocusHandle>,
    link_read: Option<Uuid>,
    read: Option<Uuid>,
    next: Option<Instant>,
}

impl Studies {
    pub(super) fn analysis_open(&self) -> bool {
        self.analysis.is_some()
    }
}

impl Study {
    fn can_fold_report(&self) -> bool {
        self.status == Status::Completed
            && !self.summary.is_empty()
            && (!self.highlights.is_empty()
                || self.summary.chars().count() > 400
                || self.summary.lines().count() > 10)
    }

    fn active(&self) -> bool {
        matches!(self.status, Status::Queued | Status::Running)
    }

    fn can_retry(&self) -> bool {
        matches!(self.status, Status::Failed | Status::Cancelled)
    }

    pub(super) fn progress(&self) -> String {
        let label = match self.status {
            Status::Queued => "排队中",
            Status::Running => "研究中",
            Status::Completed => "研究完成",
            Status::Failed => "研究失败",
            Status::Cancelled => "已取消",
        };
        if self.active() && self.total_pages > 0 {
            format!("{label} · {}/{} 步", self.completed_pages, self.total_pages)
        } else {
            label.to_owned()
        }
    }
}

impl Session {
    pub(super) fn reset_studies_for_session_switch(&mut self) {
        let mut comparison = Default::default();
        if self.ready
            && self.history_error.is_none()
            && !self.result_poll.disconnected
            && !self.studies.offline
        {
            comparison = std::mem::take(&mut self.studies.comparison);
            comparison.suspend_for_session_switch();
        }
        self.studies = Studies {
            comparison,
            ..Studies::default()
        };
    }

    fn close_comparison_chart(&mut self, request: Option<Uuid>) {
        if self
            .history_chart
            .as_ref()
            .is_some_and(|chart| Some(chart.request) == request)
        {
            self.history_chart = None;
        }
    }
}

impl Desktop {
    pub(super) fn set_study_port(&mut self, port: Option<u16>, cx: &mut Context<Self>) {
        if self.study_port == port {
            return;
        }
        self.study_port = port;
        self.sessions[self.current].studies = Default::default();
        self.invalidate_timeline(self.current, cx);
        self.poll_studies(self.current, true, cx);
    }

    fn study_remote(&self, index: usize) -> Option<&(Client, Uuid)> {
        let s = &self.sessions[index];
        s.remote.as_ref().filter(|(client, _)| {
            index == self.current
                && s.ready
                && !client.personal
                && self.study_port == Some(client.port)
        })
    }

    pub(super) fn poll_studies(&mut self, index: usize, immediate: bool, cx: &mut Context<Self>) {
        self.poll_study_analysis(index, cx);
        self.poll_personal_study(index, cx);
        if !self.can_read_study_comparison(index) {
            let session = &mut self.sessions[index];
            session.close_comparison_chart(session.studies.comparison.snapshot);
            session.studies.comparison = Default::default();
        }
        let Some(remote) = self.study_remote(index) else {
            return;
        };
        let state = &self.sessions[index].studies;
        if state.read.is_some()
            || (!immediate && state.next.is_some_and(|next| Instant::now() < next))
        {
            return;
        }
        let (client, session) = remote.clone();
        let token = Uuid::new_v4();
        let history_generation = self.sessions[index].history_generation;
        self.sessions[index].studies.read = Some(token);
        let task = cx.background_spawn(async move { client.list_studies(session) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let can_compare = app.can_read_study_comparison(index)
                    && app.sessions[index].history_generation == history_generation;
                let s = &mut app.sessions[index];
                let state = &mut s.studies;
                if state.read != Some(token) {
                    return;
                }
                state.read = None;
                let lost_snapshot = result
                    .is_err()
                    .then_some(state.comparison.snapshot)
                    .flatten();
                let changed = match result {
                    Ok(items) => {
                        let changed = state.offline || state.items != items;
                        let comparison_available =
                            can_compare && !state.comparison.is_current(history_generation);
                        if can_compare {
                            state.comparison.apply_read(&items, history_generation);
                        }
                        state.offline = false;
                        if changed {
                            state.expanded.retain(|id| {
                                let previous = state.items.iter().find(|s| s.task_ref == *id);
                                items
                                    .iter()
                                    .any(|s| s.task_ref == *id && Some(s) == previous)
                            });
                            if state
                                .replay
                                .as_ref()
                                .is_some_and(|r| !items.iter().any(|item| r.matches(item)))
                            {
                                state.replay = None;
                            }
                            if state
                                .analysis
                                .as_ref()
                                .is_some_and(|w| !items.iter().any(|s| w.matches(s)))
                            {
                                state.analysis = None;
                            }
                            state.items = items;
                        }
                        changed || comparison_available
                    }
                    Err(Failure::Denied) => {
                        *state = Studies {
                            replay_return_focus: state.replay_return_focus.take(),
                            ..Default::default()
                        };
                        true
                    }
                    Err(_) => {
                        state.comparison = Default::default();
                        !std::mem::replace(&mut state.offline, true)
                    }
                };
                let busy = state.items.iter().any(Study::active)
                    || s.conversation
                        .messages
                        .iter()
                        .rev()
                        .take(8)
                        .any(|m| m.state.is_pending());
                let delay = if state.offline {
                    2000
                } else if busy {
                    450
                } else {
                    1500
                };
                state.next = Some(Instant::now() + Duration::from_millis(delay));
                if changed {
                    s.close_comparison_chart(lost_snapshot);
                    app.refresh_study_rows(index, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn refresh_study_rows(&self, index: usize, cx: &mut Context<Self>) {
        let conversation = &self.sessions[index].conversation;
        conversation
            .scroll
            .remeasure_items(0..conversation.messages.len());
        self.invalidate_timeline(index, cx);
        cx.notify();
    }

    fn submit_study_change(
        &mut self,
        index: usize,
        id: Uuid,
        revision: u64,
        action: &'static str,
        cx: &mut Context<Self>,
    ) {
        let Some((client, session)) = self.study_remote(index).cloned() else {
            return;
        };
        let state = &mut self.sessions[index].studies;
        if state.offline || state.pending.contains_key(&id) {
            return;
        }
        let Some(study) = state
            .items
            .iter()
            .find(|s| s.task_ref == id && s.revision == revision)
        else {
            return;
        };
        let change = match action {
            "cancel" if study.active() => Change::Cancel {
                expected_revision: revision,
            },
            "retry" if study.can_retry() => Change::Retry {
                expected_revision: revision,
            },
            "cancel" | "retry" => return,
            _ => Change::Extend {
                expected_revision: revision,
                instruments: if action == "volume" {
                    study.instruments.clone()
                } else {
                    vec![action.to_owned()]
                },
                include_volume: study.include_volume || action == "volume",
            },
        };
        let token = Uuid::new_v4();
        state.pending.insert(id, token);
        state.notice = None;
        self.refresh_study_rows(index, cx);
        let task =
            cx.background_spawn(async move { client.update_study(session, id, change, None) });
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let state = &mut app.sessions[index].studies;
                if state.pending.get(&id) != Some(&token) {
                    return;
                }
                state.pending.remove(&id);
                // A list started before this acknowledgement cannot supersede it.
                state.read = None;
                match response {
                    Ok(updated) => {
                        if let Some(item) = state
                            .items
                            .iter_mut()
                            .find(|s| s.task_ref == id && s.revision <= updated.revision)
                            && *item != updated
                        {
                            state.expanded.remove(&id);
                            *item = updated;
                            state.comparison.retain_current_selection(&state.items);
                        }
                    }
                    Err(Failure::Denied) => *state = Default::default(),
                    Err(Failure::Conflict) => {
                        state.comparison.invalidate_read();
                        state.notice = Some((id, "研究已变更，请核对最新进度后重试"))
                    }
                    Err(Failure::Unavailable) => {
                        state.comparison.invalidate_read();
                        state.notice = Some((id, "操作尚未确认，请核对最新进度"))
                    }
                }
                app.refresh_study_rows(index, cx);
                app.poll_studies(index, true, cx);
            });
        })
        .detach();
    }

    pub(super) fn reveal_study(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let Some(id) = s.studies.target else { return };
        if s.conversation.messages.iter().any(|m| m.id() == id) {
            s.studies.target = None;
            self.jump_question(id, cx);
        } else if !s.history_loading {
            if let Some(before) = s.conversation.next_before {
                self.load_history(index, Some(before), cx);
            } else {
                s.studies.target = None;
                s.studies.notice = Some((id, "暂时找不到原问题"));
            }
        }
    }

    pub(super) fn study_bar(&self, cx: &Context<Self>) -> Option<Div> {
        let index = self.current;
        let state = &self.sessions[index].studies;
        if state.control.is_some() {
            return self.personal_study_controls(index, cx);
        }
        let p = Palette::get(cx);
        let mut bar = row()
            .mx(px(16.))
            .my(px(4.))
            .flex_wrap()
            .min_w_0()
            .flex_shrink_0()
            .gap(px(4.))
            .text_size(px(14.))
            .text_color(rgb(p.muted));
        if let Some(notice) = state.link_notice {
            return Some(bar.child(notice));
        }
        if state.offline {
            return Some(bar.child("研究进度暂不可用 · 正在重连"));
        }
        let pos = state
            .items
            .iter()
            .position(|s| Some(s.task_ref) == state.selected)
            .unwrap_or(0);
        let study = state.items.get(pos)?;
        let id = study.task_ref;
        let count = state.items.len();
        let label = format!("{} · {}", study.instruments.join("/"), study.progress());
        bar = bar.child(div().flex_1().min_w(px(120.)).truncate().child(label));
        if count > 1 {
            let next = state.items[(pos + 1) % count].task_ref;
            bar = bar.child(
                button(p, "study-next", false)
                    .aria_label("下一项研究")
                    .child(format!("{}/{count} ›", pos + 1))
                    .on_click(cx.listener(move |app, _, _, cx| {
                        app.sessions[index].studies.selected = Some(next);
                        cx.notify();
                    })),
            );
        }
        if study.status == Status::Completed
            && !state.pending.contains_key(&id)
            && self.sessions[index]
                .conversation
                .messages
                .iter()
                .any(|m| m.id() == id)
        {
            bar = bar.child(Self::analysis_button(
                index,
                study,
                &cx.entity(),
                p,
                "study-open",
            ));
        }
        let missing = state.notice == Some((id, "暂时找不到原问题"));
        Some(
            bar.child(
                button(p, format!("study-locate-{id}"), false)
                    .child(if missing {
                        "重找原问题"
                    } else if state.target.is_some() {
                        "查找中…"
                    } else {
                        "回到原问题"
                    })
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if app.current != index {
                            return;
                        }
                        let s = &mut app.sessions[index];
                        s.studies.target = Some(id);
                        s.conversation.source_jump = None;
                        if missing {
                            s.studies.notice = None;
                            app.load_history(index, None, cx);
                        }
                        app.reveal_study(index, cx);
                        cx.notify();
                    })),
            ),
        )
    }

    pub(super) fn study_card(
        &self,
        index: usize,
        message: &Message,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Option<Div> {
        let state = &self.sessions[index].studies;
        let id = message.identity.as_ref()?.event_ref;
        let study = state.items.iter().find(|s| s.task_ref == id)?;
        let revision = study.revision;
        let mut card = div()
            .w_full()
            .min_w_0()
            .flex()
            .flex_col()
            .group("study-report")
            .gap(px(8.))
            .py(px(12.))
            .text_size(px(14.))
            .line_height(px(20.))
            .text_color(rgb(p.muted));
        let title = if state.offline {
            "选区研究 · 上次进度".to_owned()
        } else {
            format!("选区 · {}", study.progress())
        };
        let mut header = row().justify_between().gap(px(8.)).flex_wrap().child(
            div()
                .text_color(rgb(if study.status == Status::Failed {
                    p.negative
                } else {
                    p.text
                }))
                .text_size(px(18.))
                .line_height(px(24.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(title),
        );
        let foldable = study.can_fold_report();
        let expanded = state.expanded.contains(&id);
        let mut controls = row().flex_wrap().gap(px(4.));
        if foldable {
            let desktop = desktop.clone();
            controls = controls.child(
                button(p, format!("study-toggle-{id}"), false)
                    .text_color(rgb(p.accent))
                    .child(if expanded {
                        "收起完整报告"
                    } else {
                        "展开完整报告"
                    })
                    .on_click(move |_, _, cx| {
                        desktop.update(cx, |app, cx| {
                            if app.current != index {
                                return;
                            }
                            let state = &mut app.sessions[index].studies;
                            if !state.items.iter().any(|s| {
                                s.task_ref == id && s.revision == revision && s.can_fold_report()
                            }) {
                                return;
                            }
                            if !state.expanded.remove(&id) {
                                state.expanded.insert(id);
                            }
                            app.refresh_study_rows(index, cx);
                        });
                    }),
            );
        }
        if !study.summary.is_empty() && !state.offline {
            let desktop = desktop.clone();
            controls = controls.child(
                button(p, format!("study-copy-{id}"), false)
                    .opacity(0.)
                    .group_hover("study-report", |s| s.opacity(1.))
                    .focus(|s| s.opacity(1.))
                    .child(if foldable {
                        "复制报告"
                    } else {
                        "复制摘要"
                    })
                    .on_click(move |_, _, cx| {
                        let app = desktop.read(cx);
                        if app.current == index
                            && !app.sessions[index].studies.offline
                            && let Some(study) = app.sessions[index]
                                .studies
                                .items
                                .iter()
                                .find(|s| s.task_ref == id && s.revision == revision)
                        {
                            conversation_actions::copy_text(cx, study.summary.clone());
                        }
                    }),
            );
        }
        header = header.child(controls);
        card = card.child(header).child(format!(
            "{} · {} · 回看 {} 天{}",
            study.instruments.join(" / "),
            study.interval,
            study.lookback_days,
            if study.include_volume {
                " · 含成交量"
            } else {
                ""
            }
        ));
        if study.active() && study.total_pages > 0 {
            let fraction =
                study.completed_pages.min(study.total_pages) as f32 / study.total_pages as f32;
            card = card.child(
                div()
                    .w_full()
                    .h(px(4.))
                    .rounded_full()
                    .bg(rgb(p.border))
                    .child(
                        div()
                            .h_full()
                            .rounded_full()
                            .bg(rgb(p.accent))
                            .w(relative(fraction)),
                    ),
            );
        }
        if let Some((_, cited)) = state
            .cited
            .filter(|(task, rev)| *task == id && *rev != revision)
        {
            card = card.child(format!(
                "研究已更新 · 个人助手引用第 {cited} 版，当前为第 {revision} 版"
            ));
        }
        if let Some((_, notice)) = state.notice.filter(|(task, _)| *task == id) {
            card = card.child(notice);
        }
        if !state.offline && state.pending.contains_key(&id) {
            card = card.child("正在提交…");
        }
        if study.status == Status::Completed && !study.highlights.is_empty() {
            let metrics = |instrument: &str, samples: String, day: String, week: String| {
                row()
                    .w_full()
                    .child(div().w(px(40.)).child(instrument.to_owned()))
                    .child(div().w(px(40.)).text_right().child(samples))
                    .child(div().flex_1().text_right().child(day))
                    .child(div().flex_1().text_right().child(week))
            };
            let pct = |value: &str| format!("{}%", value.trim_end_matches('%'));
            card = card
                .child(metrics(
                    "标的",
                    "样本".into(),
                    "24小时中位数".into(),
                    "7天中位数".into(),
                ))
                .children(study.highlights.iter().map(|h| {
                    metrics(
                        &h.instrument,
                        h.samples.to_string(),
                        pct(&h.median_24h_pct),
                        pct(&h.median_7d_pct),
                    )
                    .text_color(rgb(p.text))
                }));
        }
        if !study.summary.is_empty() && (!foldable || expanded) {
            let report = div()
                .w_full()
                .text_color(rgb(p.text))
                .text_size(px(16.))
                .line_height(px(24.))
                .flex()
                .flex_col()
                .gap(px(4.))
                .children(study.summary.lines().map(|line| {
                    if line.trim().is_empty() {
                        div().flex_shrink_0().h(px(8.))
                    } else {
                        div()
                            .flex_shrink_0()
                            .w_full()
                            .min_w_0()
                            .child(line.to_owned())
                    }
                }));
            card = if foldable {
                card.child(
                    div()
                        .w_full()
                        .on_scroll(|_, _, cx| cx.stop_propagation())
                        .child(
                            report
                                .id(format!("study-report-{id}-{revision}"))
                                .max_h(px(192.))
                                .overflow_y_scroll(),
                        ),
                )
            } else {
                card.child(report)
            };
        }
        if !state.offline && !state.pending.contains_key(&id) {
            card = card.child(Self::study_actions(index, study, desktop, p));
            if study.status == Status::Completed {
                card = card.child(self.study_export_controls(index, study, None, desktop, p));
            }
        }
        Some(card)
    }

    fn study_actions(
        index: usize,
        study: &Study,
        desktop: &Entity<Self>,
        p: &'static Palette,
    ) -> Div {
        let id = study.task_ref;
        let revision = study.revision;
        let control = |action: &'static str, label: String| {
            let desktop = desktop.clone();
            button(p, format!("study-{action}-{id}"), false)
                .child(label)
                .on_click(move |_, _, cx| {
                    desktop.update(cx, |app, cx| {
                        app.submit_study_change(index, id, revision, action, cx)
                    });
                })
        };
        let mut actions = row().flex_wrap().gap(px(4.));
        if study.status == Status::Completed {
            actions = actions.child(Self::analysis_button(
                index,
                study,
                desktop,
                p,
                "study-analysis",
            ));
            let desktop = desktop.clone();
            actions = actions.child(
                button(p, format!("study-replay-{id}"), false)
                    .child("样本回放")
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(move |_, window, cx| {
                        desktop.update(cx, |app, cx| {
                            app.start_sample_replay(index, id, revision, window, cx)
                        });
                    }),
            );
        }
        if study.can_retry() {
            actions = actions.child(control("retry", "重新研究".into()).text_color(rgb(p.accent)));
        }
        for instrument in Instrument::ALL {
            let name = instrument.label();
            if !study.instruments.iter().any(|s| s == name) {
                actions = actions.child(control(name, format!("+ {name}")));
            }
        }
        if !study.include_volume {
            actions = actions.child(control("volume", "+ 成交量".into()));
        }
        if study.active() {
            actions =
                actions.child(control("cancel", "取消研究".into()).text_color(rgb(p.negative)));
        }
        actions
    }
}
