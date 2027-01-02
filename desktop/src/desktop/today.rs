use super::{
    layout::{button, row},
    *,
};
use crate::api::today::{Brief, Change, Failure, Item, Settings};
use gpui::prelude::FluentBuilder;

#[derive(Default)]
pub(super) struct Today {
    pub open: bool,
    brief: Option<Brief>,
    pending: Option<Uuid>,
    writing: bool,
    refresh_after_write: bool,
    expanded: bool,
    error: Option<Failure>,
    message: Option<&'static str>,
    editor: Option<Editor>,
}

impl Today {
    window_replay_fixture!(
        inspect,
        #[cfg(feature = "progress-replay")]
        pub(super) fn replay_state(&self) -> serde_json::Value {
            serde_json::json!({
                "open": self.open,
                "loading": self.pending.is_some(),
                "message": self.message,
                "through": self.brief.as_ref().map(|brief| brief.through),
                "notices": self.brief.as_ref().map(|brief| brief.notices.iter()
                    .map(|notice| (notice.id, &notice.feedback, &notice.source_indices))
                    .collect::<Vec<_>>()),
                "controls": crate::window_replay::visible_controls("today-"),
            })
        }
    );
}

struct Editor {
    revision: u64,
    enabled: bool,
    proactive_supported: bool,
    proactive: Option<bool>,
    updates: Option<bool>,
    system: Option<bool>,
    quiet_important: Option<bool>,
    fields: [Entity<TextInput>; 6],
}

impl Editor {
    fn new(brief: &Brief, window: &mut Window, cx: &mut Context<Desktop>) -> Self {
        let s = &brief.settings;
        let fields = [
            &s.morning,
            &s.evening,
            &s.quiet_start,
            &s.quiet_end,
            &s.weekly_day.to_string(),
            &s.utc_offset.to_string(),
        ]
        .map(|text| {
            cx.new(|cx| {
                let mut input = TextInput::new(window, cx);
                input.set_text(text, cx);
                input
            })
        });
        Self {
            revision: brief.revision,
            enabled: s.enabled,
            proactive_supported: brief.proactive_supported,
            proactive: s.proactive,
            updates: s.updates,
            system: s.system,
            quiet_important: s.quiet_important,
            fields,
        }
    }

    fn settings(&self, cx: &App) -> Result<Settings, &'static str> {
        let [morning, evening, quiet_start, quiet_end, day, offset] = self
            .fields
            .each_ref()
            .map(|f| f.read(cx).committed().trim().to_owned());
        let settings = Settings {
            enabled: self.enabled,
            proactive: self.proactive,
            updates: self.updates,
            system: self.system,
            quiet_important: self.quiet_important,
            morning,
            evening,
            quiet_start,
            quiet_end,
            weekly_day: day.parse().map_err(|_| "周报日请填 1 至 7")?,
            utc_offset: offset.parse().map_err(|_| "UTC 偏移请填整数分钟")?,
        };
        if !(-720..=840).contains(&settings.utc_offset) {
            return Err("UTC 偏移范围为 -720 至 840 分钟");
        }
        if !settings.valid() {
            return Err("请使用 24 小时制 HH:mm，周报日为 1 至 7");
        }
        Ok(settings)
    }
}

fn local_time(ms: i64, offset: i32) -> String {
    ms.checked_add(i64::from(offset) * 60_000)
        .and_then(|t| jiff::Timestamp::from_millisecond(t).ok())
        .map(|t| t.strftime("%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "时间未知".into())
}

fn is_quiet(s: &Settings, now_ms: i64) -> bool {
    let minute = (now_ms.div_euclid(60_000) + i64::from(s.utc_offset)).rem_euclid(1440);
    let now = format!("{:02}:{:02}", minute / 60, minute % 60);
    if s.quiet_start > s.quiet_end {
        now >= s.quiet_start || now < s.quiet_end
    } else {
        now >= s.quiet_start && now < s.quiet_end
    }
}

fn should_notify(previous: Option<&Brief>, brief: &Brief) -> bool {
    let Some(old) = previous else { return false };
    old.revision == brief.revision
        && old.settings.is_active()
        && old.settings.system == Some(true)
        && brief.settings.is_active()
        && brief.settings.system == Some(true)
        && !is_quiet(&brief.settings, brief.now_ms)
        && brief.notices.iter().any(|notice| {
            notice.id > old.latest().max(brief.through)
                && notice.created_at_ms > old.now_ms
                && notice.created_at_ms <= brief.now_ms
                && notice.source_index.is_some_and(|i| i < brief.items.len())
        })
}

fn notify_today() {
    #[cfg(all(target_os = "macos", not(test), not(feature = "replay-gpu")))]
    std::thread::spawn(|| {
        let _ = std::process::Command::new("/usr/bin/osascript")
            .args([
                "-e",
                r#"display notification "请打开「今日」核对新消息" with title "Hrafn""#,
            ])
            .status();
    });
}

impl Today {
    pub(super) fn forget_study(&mut self, session: Uuid, task: Uuid, revision: u64) {
        let Some(brief) = self.brief.as_mut() else {
            return;
        };
        // Notices point into the item vector. Remove all references to this exact
        // revision and rebase the remaining indices without changing other tasks.
        if !brief.contains_study(session, task, revision) {
            return;
        }
        let mut indices = Vec::with_capacity(brief.items.len());
        let mut next = 0;
        brief.items.retain(|i| {
            let keep = !i.matches_study(session, task, revision);
            indices.push(keep.then_some(next));
            next += usize::from(keep);
            keep
        });
        brief.notices.retain_mut(|notice| {
            let Some(i) = notice.source_index else {
                return true;
            };
            notice.source_index = indices.get(i).copied().flatten();
            notice.source_index.is_some()
        });
        // A read issued before revocation cannot restore the old card. Let an
        // in-flight settings change finish, then fetch its current projection.
        if self.writing {
            self.refresh_after_write = true;
        } else {
            self.pending = None;
        }
    }
}

impl Item {
    fn matches_study(&self, session: Uuid, task: Uuid, revision: u64) -> bool {
        self.kind == "study"
            && self.session_ref == session
            && self.task_ref == Some(task)
            && self.revision == Some(revision)
    }
}

impl Brief {
    pub(super) fn contains_study(&self, session: Uuid, task: Uuid, revision: u64) -> bool {
        self.items
            .iter()
            .any(|i| i.matches_study(session, task, revision))
    }
}

impl Desktop {
    pub(super) fn has_today_study(&self, session: Uuid, task: Uuid, revision: u64) -> bool {
        self.sessions[self.current]
            .today
            .brief
            .as_ref()
            .is_some_and(|brief| brief.contains_study(session, task, revision))
    }

    pub(super) fn poll_today(&mut self, window: &Window, cx: &mut Context<Self>) {
        let today = &self.sessions[self.current].today;
        if today.editor.is_none()
            && today.pending.is_none()
            && !matches!(today.error, Some(Failure::Unsupported | Failure::Denied))
        {
            self.request_today(None, None, window, cx);
        }
    }

    fn request_today(
        &mut self,
        change: Option<Change>,
        source: Option<Item>,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let index = self.current;
        let s = &self.sessions[index];
        if self.personal != Some(index) || !s.ready || s.history_error.is_some() || s.today.writing
        {
            return;
        }
        let Some((client, personal)) = s.remote.clone() else {
            return;
        };
        let destination = source.as_ref().and_then(|item| {
            let target = self.overview_source(item.session_ref)?;
            let session = &self.sessions[target];
            Some((
                target,
                session.result_poll.access_generation,
                session.watch.read_generation(),
                session.remote.as_ref()?.0.clone(),
            ))
        });
        let today = &mut self.sessions[index].today;
        let token = Uuid::new_v4();
        today.pending = Some(token);
        today.writing = change.is_some();
        if today.writing || source.is_some() {
            today.message = None;
        }
        cx.notify();
        let undo_feedback = matches!(change, Some(Change::UndoFeedback { .. }));
        let task = cx.background_spawn(async move {
            let result = match change {
                Some(change) => client.update_today(change),
                None => client.get_today(),
            };
            let jump = destination.and_then(|(target, generation, watch_generation, reader)| {
                let item = source.as_ref()?;
                let brief = result.as_ref().ok()?;
                if !brief.items.iter().any(|i| {
                    i.kind == item.kind
                        && i.session_ref == item.session_ref
                        && i.task_ref == item.task_ref
                        && i.watch_ref == item.watch_ref
                        && i.revision == item.revision
                        && i.watch_revision == item.watch_revision
                        && (i.watch_ref.is_none() || i.detail == item.detail)
                }) {
                    return None;
                }
                let list = reader.list_sessions().ok()?;
                if list.personal?.session_ref != personal
                    || !list
                        .sessions
                        .iter()
                        .any(|s| s.session_ref == item.session_ref)
                {
                    return None;
                }
                let watch = if let Some(watch_ref) = item.watch_ref {
                    let snapshot = reader.get_watch_snapshot(item.session_ref, true).ok()?;
                    if !snapshot.watches.iter().any(|watch| {
                        watch.watch_ref == watch_ref
                            && item
                                .watch_revision
                                .is_none_or(|revision| watch.revision == revision)
                            && !matches!(watch.status.as_str(), "cancelled" | "superseded")
                    }) {
                        return None;
                    }
                    Some((snapshot, watch_ref))
                } else {
                    reader.get_session_messages(item.session_ref, None).ok()?;
                    None
                };
                Some((target, generation, watch_generation, watch))
            });
            (result, source, jump)
        });
        cx.spawn_in(window, async move |this, cx| {
            let (result, source, jump) = task.await;
            let _ = this.update_in(cx, |app, window, cx| {
                if app.current != index
                    || app.personal != Some(index)
                    || app.sessions[index].today.pending != Some(token)
                {
                    return;
                }
                let today = &mut app.sessions[index].today;
                today.pending = None;
                let wrote = std::mem::take(&mut today.writing);
                let refresh = std::mem::take(&mut today.refresh_after_write);
                cx.notify();
                let brief = match result {
                    Err(Failure::Conflict) if undo_feedback => {
                        today.error = None;
                        today.brief = None;
                        today.editor = None;
                        today.message = Some("反馈已变化，请核对当前状态");
                        app.request_today(None, None, window, cx);
                        return;
                    }
                    Err(error) => {
                        today.error = Some(error);
                        today.brief = None;
                        today.editor = None;
                        today.message = None;
                        return;
                    }
                    Ok(brief) => brief,
                };
                today.error = None;
                let saved = if undo_feedback {
                    "已撤销反馈"
                } else {
                    "已更新"
                };
                if refresh {
                    today.editor = None;
                    today.message = Some(saved);
                    app.request_today(None, None, window, cx);
                    return;
                }
                if !wrote && source.is_none() && should_notify(today.brief.as_ref(), &brief) {
                    notify_today();
                }
                today.brief = Some(brief);
                if wrote {
                    today.editor = None;
                    today.message = Some(saved);
                }
                let Some(item) = source else { return };
                let Some((target, _, _, watch)) =
                    jump.filter(|(i, generation, watch_generation, watch)| {
                        app.overview_source(item.session_ref) == Some(*i)
                            && !app.is_session_archived(*i)
                            && !app.is_navigation_revoked(*i)
                            && app.sessions[*i].result_poll.access_generation == *generation
                            && (watch.is_none()
                                || app.sessions[*i].watch.read_generation() == *watch_generation)
                    })
                else {
                    let today = &mut app.sessions[index].today;
                    today.brief = None;
                    today.error = Some(Failure::Unavailable);
                    today.message = Some("来源已变化或暂时无法访问，请刷新后重试");
                    return;
                };
                app.select_session(target, window, cx);
                app.workspace.return_to_chat(window.viewport_size().width);
                let panel = &mut app.sessions[target].watch;
                if let Some((snapshot, watch_ref)) = watch {
                    if panel.open_today_source(snapshot, watch_ref, item.watch_sample) {
                        app.revalidate_dialogue_after_watch_loss(target, cx);
                    }
                    app.refresh_agent_layer(cx);
                    app.refresh_follow_up_rows(target, cx);
                } else {
                    panel.open = item.kind == "watch";
                }
                if let Some(id) = item.task_ref {
                    let studies = &mut app.sessions[target].studies;
                    studies.selected = Some(id);
                    studies.cited = item.revision.map(|revision| (id, revision));
                    studies.target = Some(id);
                    app.reveal_study(target, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn today_button(&self, cx: &Context<Self>) -> Stateful<Div> {
        let index = self.current;
        let today = &self.sessions[index].today;
        let count = today.brief.as_ref().map_or(0, |b| b.unread());
        let label = if count == 0 {
            "今日".into()
        } else {
            format!("今日 · {count} 未读")
        };
        button(Palette::get(cx), "personal-today", count > 0)
            .child(label)
            .on_click(cx.listener(move |app, _, window, cx| {
                if app.current != index {
                    return;
                }
                let today = &mut app.sessions[index].today;
                today.open = true;
                today.brief = None;
                today.message = None;
                app.request_today(None, None, window, cx);
                cx.notify();
            }))
    }

    pub(super) fn today_panel(&self, body: Div, cx: &Context<Self>) -> Div {
        let index = self.current;
        let today = &self.sessions[index].today;
        let p = Palette::get(cx);
        let mut header = row()
            .gap(px(4.))
            .child(
                div()
                    .text_size(px(18.))
                    .line_height(px(24.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("今日"),
            )
            .child(div().flex_1());
        if today.writing {
            header = header.child("正在保存…");
        } else if today.editor.is_none() {
            header = header.child(button(p, "today-refresh", false).child("刷新").on_click(
                cx.listener(move |app, _, window, cx| {
                    if app.current == index {
                        app.sessions[index].today.message = None;
                        app.request_today(None, None, window, cx);
                    }
                }),
            ));
        }
        let mut body = body.child(
            header.child(
                button(p, "today-close", false)
                    .child("关闭")
                    .on_click(cx.listener(move |app, _, _, cx| {
                        let today = &mut app.sessions[index].today;
                        today.open = false;
                        today.expanded = false;
                        today.editor = None;
                        if !today.writing {
                            today.pending = None;
                        }
                        cx.notify();
                    })),
            ),
        );
        if let Some(message) = today.message {
            body = body.child(div().text_color(rgb(p.accent)).child(message));
        }
        let Some(brief) = &today.brief else {
            return body.child(match today.error {
                Some(Failure::Unsupported) => "当前 Core 不支持今日简报",
                Some(Failure::Denied) => "无权读取今日简报",
                Some(Failure::Conflict) => "设置已变化，请刷新后重新调整",
                Some(Failure::Invalid) => "请检查时段设置或刷新重试",
                Some(Failure::Unavailable) => "暂时无法读取今日简报，请刷新确认状态",
                None => "正在读取今日简报…",
            });
        };
        if !today.writing
            && let Some(editor) = &today.editor
        {
            return body.child(
                div()
                    .id("today-settings")
                    .max_h(px(320.))
                    .overflow_y_scroll()
                    .child(self.today_editor(editor, cx)),
            );
        }
        let s = &brief.settings;
        let schedule = if s.enabled {
            "定时简报已开启"
        } else {
            "定时简报已关闭"
        };
        let follow = match s.proactive {
            Some(true) if s.updates == Some(false) => " · 仅跟进重要变化",
            Some(true) => " · 跟进新结论",
            Some(false) => " · 主动跟进已停用",
            None => "",
        };
        let quiet = if s.is_active() && is_quiet(s, brief.now_ms) {
            " · 静默中"
        } else {
            ""
        };
        let status = format!("{schedule}{follow}{quiet}");
        let checked = brief
            .checked_at_ms
            .map(|ms| {
                format!(
                    "上次检查 {}{}",
                    local_time(ms, s.utc_offset),
                    if brief.now_ms.saturating_sub(ms) > 90_000 {
                        " · 距今过久"
                    } else {
                        ""
                    }
                )
            })
            .unwrap_or_else(|| "尚未检查".into());
        let day = ["一", "二", "三", "四", "五", "六", "日"][s.weekly_day as usize - 1];
        let offset = s.utc_offset.unsigned_abs();
        let zone = format!(
            "UTC{}{:02}:{:02}",
            if s.utc_offset < 0 { '-' } else { '+' },
            offset / 60,
            offset % 60
        );
        let mut controls = row().flex_wrap().gap(px(4.)).child(status);
        if !today.writing {
            let mut settings = s.clone();
            settings.enabled = !s.enabled;
            let revision = brief.revision;
            controls =
                controls
                    .child(
                        button(p, "today-toggle", false)
                            .child(if s.enabled { "停用" } else { "开启" })
                            .on_click(cx.listener(move |app, _, window, cx| {
                                if app.current == index {
                                    app.request_today(
                                        Some(Change::Configure {
                                            revision,
                                            settings: settings.clone(),
                                        }),
                                        None,
                                        window,
                                        cx,
                                    );
                                }
                            })),
                    )
                    .child(button(p, "today-edit", false).child("时段与通知").on_click(
                        cx.listener(move |app, _, window, cx| {
                            let today = &mut app.sessions[index].today;
                            if let Some(brief) = &today.brief {
                                today.pending = None;
                                today.message = None;
                                today.editor = Some(Editor::new(brief, window, cx));
                                cx.notify();
                            }
                        }),
                    ));
        }
        body = body
            .child(controls)
            .child(
                div()
                    .text_size(px(14.))
                    .text_color(rgb(p.muted))
                    .child(format!(
                        "早 {} · 晚 {} · 周{} · 静默 {}–{}\n{zone} · {checked}",
                        s.morning, s.evening, day, s.quiet_start, s.quiet_end
                    )),
            );
        let mut list = div().id("today-list").max_h(px(184.)).overflow_y_scroll();
        if !brief.notices.is_empty() {
            let through = brief.latest();
            let mut unread = row()
                .flex_wrap()
                .gap(px(8.))
                .child(format!("{} 条未读", brief.unread()));
            if brief.unread() > 0 && !today.writing {
                unread = unread.child(
                    button(p, "today-read", true)
                        .child("全部标为已读")
                        .on_click(cx.listener(move |app, _, window, cx| {
                            if app.current == index {
                                app.request_today(Some(Change::Read { through }), None, window, cx);
                            }
                        })),
                );
            }
            let count = brief.notices.len();
            if count > 2 {
                let label = if today.expanded {
                    "收起通知".into()
                } else {
                    format!("查看最近 {count} 条")
                };
                unread = unread.child(button(p, "today-notices", false).child(label).on_click(
                    cx.listener(move |app, _, _, cx| {
                        let today = &mut app.sessions[index].today;
                        today.expanded = !today.expanded;
                        cx.notify();
                    }),
                ));
            }
            list = list.child(unread);
            for notice in brief
                .notices
                .iter()
                .take(if today.expanded { count } else { 2 })
            {
                list = list.child(
                    div()
                        .mt(px(12.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(if notice.id > brief.through {
                            p.accent
                        } else {
                            p.muted
                        }))
                        .child(format!(
                            "{} · {}  {}",
                            if notice.id > brief.through {
                                "未读"
                            } else {
                                "已读"
                            },
                            local_time(notice.created_at_ms, s.utc_offset),
                            notice.title
                        )),
                );
                if let Some(summary) = &notice.summary {
                    list = list.child(div().py(px(4.)).child(summary.clone()));
                    let id = notice.id;
                    let mut actions = row().flex_wrap().gap(px(8.));
                    if !today.writing {
                        let grouped = notice.kind.as_deref() == Some("update")
                            && notice.source_indices.len() > 1;
                        if let Some((n, item)) = notice
                            .source_index
                            .and_then(|i| Some((i, brief.items.get(i)?.clone())))
                        {
                            if item.kind == "study"
                                && let (Some(task), Some(revision)) = (item.task_ref, item.revision)
                                && self
                                    .overview_source(item.session_ref)
                                    .is_some_and(|i| !self.is_session_archived(i))
                            {
                                let session = item.session_ref;
                                actions = actions.child(
                                    button(p, format!("study-today-notice-{id}"), true)
                                        .child("追加 / 查看分析")
                                        .on_click(cx.listener(move |app, _, window, cx| {
                                            app.open_personal_analysis(
                                                index,
                                                studies::PersonalStudy::Today {
                                                    session,
                                                    task,
                                                    revision,
                                                },
                                                window,
                                                cx,
                                            );
                                        })),
                                );
                            }
                            actions = actions.child(
                                button(p, format!("today-check-{id}"), true)
                                    .child(if grouped && item.watch_ref.is_some() {
                                        format!("核对来源 {}", n + 1)
                                    } else {
                                        "核对来源".into()
                                    })
                                    .on_click(cx.listener(move |app, _, window, cx| {
                                        if app.current == index {
                                            app.request_today(None, Some(item.clone()), window, cx);
                                        }
                                    })),
                            );
                        }
                        if grouped {
                            for &n in &notice.source_indices {
                                if notice.source_index == Some(n) {
                                    continue;
                                }
                                let Some(item) = brief
                                    .items
                                    .get(n)
                                    .filter(|item| item.watch_ref.is_some())
                                    .cloned()
                                else {
                                    continue;
                                };
                                actions = actions.child(
                                    button(p, format!("today-check-{id}-{n}"), true)
                                        .child(format!("核对来源 {}", n + 1))
                                        .on_click(cx.listener(move |app, _, window, cx| {
                                            if app.current == index {
                                                app.request_today(
                                                    None,
                                                    Some(item.clone()),
                                                    window,
                                                    cx,
                                                );
                                            }
                                        })),
                                );
                            }
                        }
                        for (feedback, label) in [("useful", "有用"), ("irrelevant", "不相关")]
                            .into_iter()
                            .filter(|_| notice.feedback_available != Some(false))
                        {
                            let chosen = notice.feedback.as_deref() == Some(feedback);
                            actions = actions.child(
                                button(p, format!("today-{feedback}-{id}"), chosen)
                                    .child(if chosen {
                                        format!("✓ {label}")
                                    } else {
                                        label.into()
                                    })
                                    .on_click(cx.listener(move |app, _, window, cx| {
                                        if app.current == index {
                                            app.request_today(
                                                Some(Change::Feedback { id, feedback }),
                                                None,
                                                window,
                                                cx,
                                            );
                                        }
                                    })),
                            );
                        }
                        if let (Some(feedback), Some(feedback_revision)) =
                            (&notice.feedback, notice.feedback_revision)
                        {
                            if notice.feedback_available == Some(false) {
                                let label = if feedback == "useful" {
                                    "已反馈有用"
                                } else {
                                    "已反馈不相关"
                                };
                                actions = actions.child(label);
                            }
                            actions = actions.child(
                                button(p, format!("today-undo-feedback-{id}"), false)
                                    .child("撤销反馈")
                                    .on_click(cx.listener(move |app, _, window, cx| {
                                        if app.current == index {
                                            app.request_today(
                                                Some(Change::UndoFeedback {
                                                    id,
                                                    feedback_revision,
                                                }),
                                                None,
                                                window,
                                                cx,
                                            );
                                        }
                                    })),
                            );
                        }
                    }
                    list = list.child(actions);
                }
            }
        }
        list = list.child(
            div()
                .mt(px(16.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_size(px(18.))
                .line_height(px(24.))
                .child("当前来源"),
        );
        if brief.items.is_empty() {
            list = list.child("今天暂无简报内容");
        }
        for (n, item) in brief.items.iter().enumerate() {
            let mut title = row().flex_wrap().gap(px(4.)).child(
                div()
                    .flex_1()
                    .min_w(px(144.))
                    .font_weight(FontWeight::MEDIUM)
                    .child(match &item.watch_purpose {
                        Some(purpose) => format!("{} · {} · {purpose}", n + 1, item.title),
                        None => format!("{} · {}", n + 1, item.title),
                    }),
            );
            if !today.writing
                && self
                    .overview_source(item.session_ref)
                    .is_some_and(|i| !self.is_session_archived(i))
            {
                if item.kind == "study"
                    && let (Some(task), Some(revision)) = (item.task_ref, item.revision)
                {
                    let session = item.session_ref;
                    title = title.child(
                        button(p, format!("study-today-{n}"), false)
                            .child("追加 / 查看分析")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                app.open_personal_analysis(
                                    index,
                                    studies::PersonalStudy::Today {
                                        session,
                                        task,
                                        revision,
                                    },
                                    window,
                                    cx,
                                );
                            })),
                    );
                }
                let source = item.clone();
                title = title.child(
                    button(p, format!("today-source-{n}"), false)
                        .child("回到来源")
                        .on_click(cx.listener(move |app, _, window, cx| {
                            if app.current == index {
                                app.request_today(None, Some(source.clone()), window, cx);
                            }
                        })),
                );
            }
            let detail = if item.kind == "account" {
                format!("历史观察 · {}", item.detail)
            } else {
                item.detail.clone()
            };
            list = list.child(
                div()
                    .py(px(4.))
                    .child(title)
                    .child(div().text_color(rgb(p.muted)).child(detail)),
            );
        }
        body.child(list.when(brief.more, |list| {
            list.child("仅展示部分内容，请在来源会话查看其余动态")
        }))
    }

    fn today_editor(&self, editor: &Editor, cx: &Context<Self>) -> Div {
        let p = Palette::get(cx);
        let index = self.current;
        let mut fields = div().flex().flex_col().gap(px(8.));
        for (i, labels) in [
            ["早报", "晚报"],
            ["静默开始", "静默结束"],
            ["周报日 1–7", "UTC 分钟"],
        ]
        .iter()
        .enumerate()
        {
            let mut pair = row().gap(px(8.)).flex_wrap();
            for (j, label) in labels.iter().enumerate() {
                pair = pair.child(
                    row()
                        .gap(px(4.))
                        .child(div().w(px(76.)).child(*label))
                        .child(
                            window_button_probe!(div(), format!("today-field-{}", i * 2 + j))
                                .w(px(84.))
                                .rounded(px(8.))
                                .border_1()
                                .border_color(rgb(p.border))
                                .px(px(8.))
                                .py(px(4.))
                                .child(editor.fields[i * 2 + j].clone()),
                        ),
                );
            }
            fields = fields.child(pair);
        }
        let mut preferences = row().gap(px(8.)).flex_wrap();
        type Toggle = fn(&mut Editor) -> &mut Option<bool>;
        let toggles: [(_, _, _, Toggle); 4] = [
            (
                "proactive",
                "跟进新结论",
                editor.proactive.unwrap_or(false),
                |e| &mut e.proactive,
            ),
            (
                "updates",
                if editor.proactive == Some(true) {
                    "普通进展"
                } else {
                    "进展提醒"
                },
                editor.updates.unwrap_or(true),
                |e| &mut e.updates,
            ),
            (
                "system",
                "系统通知",
                editor.system.unwrap_or(false),
                |e| &mut e.system,
            ),
            (
                "quiet-important",
                "静默时显示重要变化",
                editor.quiet_important.unwrap_or(false),
                |e| &mut e.quiet_important,
            ),
        ];
        for (key, label, on, field) in toggles {
            if (key == "proactive" && !editor.proactive_supported)
                || (key == "updates" && editor.proactive == Some(false))
            {
                continue;
            }
            preferences = preferences.child(
                button(p, format!("today-{key}"), on)
                    .child(format!("{label} · {}", if on { "开" } else { "关" }))
                    .on_click(cx.listener(move |app, _, _, cx| {
                        if let Some(editor) = &mut app.sessions[index].today.editor {
                            *field(editor) = Some(!on);
                            cx.notify();
                        }
                    })),
            );
        }
        fields
            .child(preferences)
            .when(editor.proactive == Some(true), |fields| {
                fields.child(
                    div()
                        .text_size(px(14.))
                        .text_color(rgb(p.muted))
                        .child("普通进展可单独关停或降频。审批和执行按重要变化提醒。"),
                )
            })
            .child(
                row()
                    .gap(px(8.))
                    .child(
                        button(p, "today-save", true)
                            .child("保存")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                if app.current != index {
                                    return;
                                }
                                let today = &mut app.sessions[index].today;
                                let Some(editor) = &today.editor else { return };
                                let revision = editor.revision;
                                match editor.settings(cx) {
                                    Ok(settings) => app.request_today(
                                        Some(Change::Configure { revision, settings }),
                                        None,
                                        window,
                                        cx,
                                    ),
                                    Err(message) => {
                                        today.message = Some(message);
                                        cx.notify();
                                    }
                                }
                            })),
                    )
                    .child(
                        button(p, "today-cancel", false)
                            .child("取消")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                let today = &mut app.sessions[index].today;
                                today.editor = None;
                                today.message = None;
                                today.brief = None;
                                app.request_today(None, None, window, cx);
                                cx.notify();
                            })),
                    )
                    .child("周一为 1 · HH:mm"),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{Brief, Settings, Today, Uuid, is_quiet, should_notify};

    #[test]
    fn withdrawn_study_removes_only_matching_notices_and_rebases_siblings() {
        let session = Uuid::new_v4();
        let task = Uuid::new_v4();
        let item = |revision| {
            serde_json::json!({"kind":"study", "session_ref":session,
            "task_ref":task, "revision":revision, "title":"研究", "detail":"来源"})
        };
        let notice = |id, source_index: Option<usize>| {
            serde_json::json!({"id":id,
            "title":"研究完成", "source_index":source_index, "created_at_ms":1})
        };
        for writing in [false, true] {
            let pending = Some(Uuid::new_v4());
            let mut today = Today { writing, pending, brief: Some(serde_json::from_value(serde_json::json!({
                "schema_version":1, "revision":1, "now_ms":1, "through":0, "more":false,
                "settings":{"enabled":true,"morning":"08:30","evening":"20:30","weekly_day":7,
                    "quiet_start":"23:00","quiet_end":"07:00","utc_offset":0},
                "items":[item(8),item(9)], "notices":[notice(3,Some(0)),notice(2,Some(1)),notice(1,None)]
            })).unwrap()), ..Today::default() };
            today.forget_study(Uuid::new_v4(), task, 8);
            assert_eq!(today.pending, pending);
            today.forget_study(session, task, 8);
            assert_eq!(today.refresh_after_write, writing);
            assert_eq!(today.pending.is_some(), writing);
            let brief = today.brief.unwrap();
            assert_eq!(brief.items.len(), 1);
            assert!(brief.contains_study(session, task, 9));
            assert_eq!(
                brief
                    .notices
                    .iter()
                    .map(|n| (n.id, n.source_index))
                    .collect::<Vec<_>>(),
                [(2, Some(0)), (1, None)]
            );
        }
    }

    #[test]
    fn today_system_requires_opt_in_new_unread_and_available_source() {
        let snapshot = |now: i64| -> Brief {
            serde_json::from_value(serde_json::json!({
                "schema_version":1, "revision":1, "now_ms":now, "through":0, "more":false,
                "settings":{"enabled":true,"morning":"08:30","evening":"20:30","weekly_day":7,
                    "quiet_start":"23:00","quiet_end":"07:00","utc_offset":0},
                "notices":[], "items":[{"kind":"approval","title":"test","detail":"test",
                    "session_ref":"00000000-0000-0000-0000-000000000001"}]
            }))
            .unwrap()
        };
        let mut old = snapshot(30_000_000);
        let mut next = snapshot(30_001_000);
        next.notices.push(
            serde_json::from_value(serde_json::json!({
                "id":1,"title":"test","created_at_ms":30_000_001,"source_index":0
            }))
            .unwrap(),
        );
        assert!(!should_notify(Some(&old), &next));
        next.settings.system = Some(true);
        assert!(!should_notify(Some(&old), &next));
        old.settings.system = Some(true);
        assert!(!should_notify(None, &next));
        assert!(should_notify(Some(&old), &next));
        assert!(!should_notify(Some(&next), &next));
        next.through = 1;
        assert!(!should_notify(Some(&old), &next));
        next.through = 0;
        next.settings.quiet_start = "08:00".into();
        next.settings.quiet_end = "09:00".into();
        assert!(!should_notify(Some(&old), &next));
        next.settings = old.settings.clone();
        next.items.clear();
        assert!(!should_notify(Some(&old), &next));
    }

    #[test]
    fn today_quiet_hours_use_the_server_offset_and_exclude_the_end() {
        let mut settings = Settings {
            enabled: true,
            proactive: None,
            updates: None,
            system: None,
            quiet_important: None,
            morning: "08:30".into(),
            evening: "20:30".into(),
            weekly_day: 7,
            quiet_start: "23:00".into(),
            quiet_end: "07:00".into(),
            utc_offset: -210,
        };
        assert!(!is_quiet(&settings, 150 * 60_000 - 1));
        assert!(is_quiet(&settings, 150 * 60_000));
        assert!(is_quiet(&settings, 630 * 60_000 - 1));
        assert!(!is_quiet(&settings, 630 * 60_000));
        settings.quiet_start = settings.quiet_end.clone();
        assert!(!is_quiet(&settings, 630 * 60_000));
        settings.quiet_end = "09:00".into();
        assert!(is_quiet(&settings, 630 * 60_000));
    }
}
