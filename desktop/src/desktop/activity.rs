use super::{
    layout::{button, glyph, row},
    progress::ToolActivityStatus,
    *,
};
use crate::api::{MessageState, ProgressEvent, ProgressEventKind, ToolProgress};
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use ely_core::{
    motion::{Spinner, SpinnerStyle},
    theme::IconSize,
};
use gpui::{Transformation, prelude::FluentBuilder};

progress_replay!({
    use super::replay::{PaintedKind, paint_probe};
});

struct ActivityCall<'a> {
    tool: &'a ToolProgress,
    label: &'a str,
    status: ToolActivityStatus,
}

struct ActivitySummary {
    title: String,
    status: String,
    counts: String,
    tone: ToolActivityStatus,
    waiting: bool,
}

fn list_activity_calls(message: &Message) -> Vec<ActivityCall<'_>> {
    let live = message.state.is_pending() || message.progress.events_pending;
    let sources = message.web_sources();
    // A steered reply has no final answer or source panel. Its authorized
    // search events still belong to this reply, even after the last tool ends.
    let mut calls = message
        .progress
        .tools
        .iter()
        .filter(|tool| {
            !tool.is_web_source()
                || live
                || sources
                    .iter()
                    .any(|source| source.tool.tool_call_ref == tool.tool_call_ref)
                || message
                    .progress
                    .events
                    .iter()
                    .any(|event| event.tool_call_ref == Some(tool.tool_call_ref))
        })
        .chain(sources.iter().map(|source| &source.tool).filter(|source| {
            !message
                .progress
                .tools
                .iter()
                .any(|tool| tool.tool_call_ref == source.tool_call_ref)
        }))
        .filter_map(|tool| {
            Some(ActivityCall {
                tool,
                label: tool.label()?,
                status: ToolActivityStatus::from_tool_progress(
                    tool,
                    &message.progress.events,
                    live,
                ),
            })
        })
        .collect::<Vec<_>>();
    calls.sort_by_key(|call| (call.tool.started_at_ms, call.tool.tool_call_ref));
    calls
}

pub(super) fn tool_activity(
    index: usize,
    message: &Message,
    desktop: &Entity<Desktop>,
    p: &'static Palette,
) -> Option<Div> {
    let event = message.identity.as_ref()?.event_ref;
    if matches!(
        message.state,
        MessageState::Withdrawn | MessageState::Unavailable
    ) {
        return None;
    }
    let calls = list_activity_calls(message);
    let waiting =
        matches!(message.state, MessageState::Pending) && message.progress.preview().is_none();
    let events = &message.progress.events;
    let expanded = message.progress.expanded;
    let summary = if calls.iter().any(|call| {
        matches!(
            call.status,
            ToolActivityStatus::Running
                | ToolActivityStatus::SourceUnavailable
                | ToolActivityStatus::Failed
                | ToolActivityStatus::ResponseLost
        )
    }) {
        build_activity_summary(&calls, waiting)
    } else {
        events
            .iter()
            .rev()
            .find_map(|item| build_event_summary(item, &calls, waiting))
            .or_else(|| build_activity_summary(&calls, waiting))
    }?;
    let action = match (expanded, events.is_empty()) {
        (true, true) => "收起工具调用",
        (false, true) => "展开工具调用",
        (true, false) => "收起执行过程",
        (false, false) => "展开执行过程",
    };
    let title = summary.text();
    let hint = if summary.counts == title {
        title.clone()
    } else {
        format!("{title}（{}）", summary.counts)
    };
    let activity_target = desktop.clone();
    let activity = button(p, format!("activity-{event}"), false)
        .relative()
        .w_full()
        .min_w_0()
        .justify_start()
        .h(px(26.))
        .px(px(4.))
        .gap(px(6.))
        .rounded(px(5.))
        .text_size(px(12.5))
        .line_height(px(18.))
        .text_color(rgb(
            if expanded || summary.tone == ToolActivityStatus::Running {
                p.text
            } else {
                p.muted
            },
        ))
        .aria_expanded(expanded)
        .aria_label(format!("{action}，{hint}"))
        .desktop_tip(Tooltip::detail(hint, action))
        .child(glyph(
            include_bytes!("../../assets/activity-tool.svg"),
            13.,
            p.muted,
        ))
        .when(
            summary.tone == ToolActivityStatus::Running || summary.waiting,
            |header| {
                header.child(
                    div().flex_shrink_0().size(px(12.)).child(
                        Spinner::new(format!("activity-busy-{event}"))
                            .style(if summary.waiting {
                                SpinnerStyle::Dots
                            } else {
                                SpinnerStyle::Pulse
                            })
                            .size(IconSize::Xs)
                            .color(rgb(p.warning).into()),
                    ),
                )
            },
        )
        .child(div().min_w_0().truncate().child(summary.title))
        .when(!summary.status.is_empty(), |header| {
            header.child(
                div()
                    .min_w_0()
                    .truncate()
                    .font_weight(FontWeight::NORMAL)
                    .text_color(rgb(activity_status_color(summary.tone, p)))
                    .child(format!("· {}", summary.status)),
            )
        })
        .child(
            glyph(
                include_bytes!("../../assets/activity-chevron.svg"),
                11.,
                p.muted,
            )
            .with_transformation(Transformation::rotate(gpui::radians(if expanded {
                std::f32::consts::PI
            } else {
                0.
            }))),
        )
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(move |_, _, cx| {
            activity_target.update(cx, |app, cx| {
                if app.current == index && app.sessions[index].conversation.toggle_activity(event) {
                    app.invalidate_timeline(index, cx);
                }
            });
        });
    progress_replay!({
        let activity = activity.child(paint_probe(PaintedKind::Tool, title));
    });
    let mut group = div().w_full().min_w_0().child(activity);
    if expanded {
        group = group.child(
            div()
                .ml(px(10.))
                .pl(px(12.))
                .py(px(4.))
                .min_w_0()
                .border_l_1()
                .border_color(rgb(p.border))
                .flex()
                .flex_col()
                .gap(px(4.))
                .children(events.iter().filter_map(|item| {
                    let summary = build_event_summary(item, &calls, false)?;
                    let time = jiff::Timestamp::from_millisecond(item.at_ms)
                        .ok()
                        .map(|time| format!("{} UTC", time.strftime("%H:%M:%S%.3f")));
                    let selected = item.tool_call_ref.filter(|id| {
                        item.kind == ProgressEventKind::ToolFinished
                            && message
                                .web_sources()
                                .iter()
                                .any(|source| source.tool.tool_call_ref == *id)
                    });
                    Some(
                        row()
                            .min_w_0()
                            .flex_wrap()
                            .gap_x(px(7.))
                            .text_size(px(12.))
                            .line_height(px(20.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_color(rgb(p.text))
                                    .child(summary.title),
                            )
                            .child(
                                div()
                                    .text_color(rgb(activity_status_color(summary.tone, p)))
                                    .child(summary.status),
                            )
                            .when_some(time, |entry, time| {
                                entry.child(div().text_color(rgb(p.muted)).child(time))
                            })
                            .when_some(selected, |entry, id| {
                                entry.child(super::evidence::web_source_button(
                                    (index, event),
                                    super::evidence::SourceControl::Toggle(id),
                                    format!("tool-source-{id}"),
                                    "来源".into(),
                                    message.web_source_open == Some(id),
                                    desktop.clone(),
                                    p,
                                ))
                            }),
                    )
                }))
                .children(
                    calls
                        .iter()
                        .filter(|call| {
                            !events.iter().any(|item| {
                                item.tool_call_ref == Some(call.tool.tool_call_ref)
                                    && (item.kind == ProgressEventKind::ToolFinished
                                        || (item.kind == ProgressEventKind::ToolStarted
                                            && call.status == ToolActivityStatus::Running))
                            })
                        })
                        .map(|call| {
                            let detail = render_activity_call(call, p);
                            let selected = call.tool.tool_call_ref;
                            let has_source = message
                                .web_sources()
                                .iter()
                                .any(|source| source.tool.tool_call_ref == selected);
                            row().min_w_0().flex_wrap().gap(px(4.)).child(detail).when(
                                has_source,
                                |entry| {
                                    entry.child(super::evidence::web_source_button(
                                        (index, event),
                                        super::evidence::SourceControl::Toggle(selected),
                                        format!("tool-source-{selected}"),
                                        "来源".into(),
                                        message.web_source_open == Some(selected),
                                        desktop.clone(),
                                        p,
                                    ))
                                },
                            )
                        }),
                ),
        );
    }
    // Reveal the rail once, keeping its header in view even when the rail is taller than the viewport.
    if expanded && message.progress.reveal_on_expand {
        let target = desktop.downgrade();
        group = group.on_children_prepainted(move |children, _, cx| {
            let [header, panel] = children.as_slice() else {
                return;
            };
            let (top, bottom) = (header.top(), panel.bottom());
            let target = target.clone();
            cx.defer(move |cx| {
                let _ = target.update(cx, |app, cx| {
                    if app.current != index {
                        return;
                    }
                    let chat = &mut app.sessions[index].conversation;
                    let Some(row) = chat.messages.iter_mut().find(|row| row.id() == event) else {
                        return;
                    };
                    if !std::mem::take(&mut row.progress.reveal_on_expand) || !row.progress.expanded
                    {
                        return;
                    }
                    let view = chat.scroll.viewport_bounds();
                    let delta = (bottom - view.bottom() + px(8.))
                        .clamp(px(0.), (top - view.top()).max(px(0.)));
                    if delta > px(0.) {
                        chat.scroll.scroll_by(delta);
                        app.invalidate_timeline(index, cx);
                    }
                });
            });
        });
    }
    Some(group)
}

impl ActivitySummary {
    fn text(&self) -> String {
        if self.status.is_empty() {
            self.title.clone()
        } else {
            format!("{} · {}", self.title, self.status)
        }
    }
}

fn build_event_summary(
    item: &ProgressEvent,
    calls: &[ActivityCall<'_>],
    waiting: bool,
) -> Option<ActivitySummary> {
    use ProgressEventKind::*;
    use ToolActivityStatus::*;
    let (title, status, tone) = match item.kind {
        ToolStarted | ToolFinished => {
            let call = calls
                .iter()
                .find(|call| Some(call.tool.tool_call_ref) == item.tool_call_ref)?;
            if item.kind == ToolStarted {
                (
                    call.label,
                    "开始执行",
                    if call.status == Running {
                        Running
                    } else {
                        EndUnconfirmed
                    },
                )
            } else {
                (call.label, activity_status_label(call.status), call.status)
            }
        }
        AutoContinue => ("自动接续", "继续当前回答", Succeeded),
        Retry => ("重新尝试", "", EndUnconfirmed),
        Steered if item.next_reply_ref.is_some() => ("已切换到插话", "", Succeeded),
        ToolSkipped if item.tool_call_ref.is_some() => {
            (item.skipped_tool_label()?, "已跳过", EndUnconfirmed)
        }
        _ => return None,
    };
    Some(ActivitySummary {
        title: title.into(),
        status: status.into(),
        tone,
        waiting: waiting && tone != Running,
        counts: format!("{} 次工具调用", calls.len()),
    })
}

fn build_activity_summary(calls: &[ActivityCall<'_>], waiting: bool) -> Option<ActivitySummary> {
    use ToolActivityStatus::*;

    let last = calls.last()?;
    let mut active = None;
    let mut unavailable = 0;
    let (mut running, mut succeeded, mut failed, mut lost, mut unconfirmed) = (0, 0, 0, 0, 0);
    for call in calls {
        match call.status {
            Running => {
                active = Some(call);
                running += 1;
            }
            Succeeded => succeeded += 1,
            SourceUnavailable => unavailable += 1,
            Failed => failed += 1,
            ResponseLost => lost += 1,
            EndUnconfirmed => unconfirmed += 1,
        }
    }
    let call_count = format!("{} 次工具调用", calls.len());
    let total = format!("{call_count} · {succeeded} 完成");
    let anomalies = failed + lost + unavailable;
    let mut counts = total.clone();
    if running > 0 {
        counts.push_str(&format!(" · {running} 进行中"));
    }
    if anomalies > 0 {
        counts.push_str(&format!(" · {anomalies} 异常"));
    }
    if unconfirmed > 0 {
        counts.push_str(&format!(" · {unconfirmed} 结束待确认"));
    }
    if calls.len() == 1 {
        counts = format!("{} · {}", last.label, activity_status_label(last.status));
    }
    let anomaly_tone = if failed > 0 {
        Failed
    } else if lost > 0 {
        ResponseLost
    } else {
        SourceUnavailable
    };
    let waiting = waiting && active.is_none();
    let (title, status, tone) = if let Some(active) = active {
        let status = if running == 1 {
            "运行中".into()
        } else {
            format!("{running} 项运行中")
        };
        (active.label.into(), status, Running)
    } else if anomalies == 1 && matches!(anomaly_tone, SourceUnavailable | Failed) {
        let issue = calls.iter().find(|call| call.status == anomaly_tone)?;
        (
            issue.label.into(),
            activity_status_label(anomaly_tone).into(),
            anomaly_tone,
        )
    } else if waiting {
        let (status, tone) = if anomalies > 0 {
            (format!("{anomalies} 异常"), anomaly_tone)
        } else {
            (call_count, Succeeded)
        };
        ("等待后续处理".into(), status, tone)
    } else if calls.len() == 1 {
        (
            last.label.into(),
            activity_status_label(last.status).into(),
            last.status,
        )
    } else if anomalies > 0 {
        (total, format!("{anomalies} 异常"), anomaly_tone)
    } else if unconfirmed > 0 {
        (total, format!("{unconfirmed} 结束待确认"), EndUnconfirmed)
    } else {
        (total, String::new(), Succeeded)
    };
    Some(ActivitySummary {
        title,
        status,
        counts,
        tone,
        waiting,
    })
}

fn render_activity_call(call: &ActivityCall<'_>, p: &'static Palette) -> Stateful<Div> {
    let tool = call.tool;
    let status = activity_status_label(call.status);
    let start = jiff::Timestamp::from_millisecond(tool.started_at_ms)
        .ok()
        .map(|time| format!("{} UTC", time.strftime("%H:%M:%S")));
    let duration = tool
        .finished_at_ms
        .and_then(|end| end.checked_sub(tool.started_at_ms))
        .filter(|&ms| ms >= 0)
        .map(|ms| format!("{ms} ms"));
    let timing = [start, duration]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
    let label = format!("{} · {status}", call.label);
    let detail = if timing.is_empty() {
        label
    } else {
        format!("{label} · {timing}")
    };
    let hint = match call.status {
        ToolActivityStatus::ResponseLost => format!("{detail}。工具执行结果未确认。"),
        ToolActivityStatus::EndUnconfirmed => format!("{detail}。会话已结束，工具未报告结束状态。"),
        _ => detail.clone(),
    };
    let tone = activity_status_color(call.status, p);
    let entry = row()
        .id(format!("activity-call-{}", tool.tool_call_ref))
        .relative()
        .min_w_0()
        .max_w_full()
        .flex_wrap()
        .gap_x(px(7.))
        .text_size(px(12.))
        .line_height(px(20.))
        .aria_label(hint.clone())
        .desktop_tip(Tooltip::text(hint))
        .child(
            row()
                .min_w_0()
                .max_w_full()
                .gap(px(5.))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_color(rgb(p.text))
                        .child(call.label.to_owned()),
                )
                .child(div().flex_shrink_0().text_color(rgb(tone)).child(status)),
        )
        .when(!timing.is_empty(), |entry| {
            entry.child(
                div()
                    .min_w_0()
                    .max_w_full()
                    .text_color(rgb(p.muted))
                    .child(timing),
            )
        });
    progress_replay!({
        let entry = entry.child(paint_probe(PaintedKind::Detail, detail));
    });
    entry
}

fn activity_status_label(status: ToolActivityStatus) -> &'static str {
    match status {
        ToolActivityStatus::Running => "运行中",
        ToolActivityStatus::Succeeded => "已完成",
        ToolActivityStatus::SourceUnavailable => "数据源不可用",
        ToolActivityStatus::Failed => "执行失败",
        ToolActivityStatus::ResponseLost => "结果未收到",
        ToolActivityStatus::EndUnconfirmed => "结束待确认",
    }
}

fn activity_status_color(status: ToolActivityStatus, p: &Palette) -> u32 {
    match status {
        ToolActivityStatus::Running
        | ToolActivityStatus::SourceUnavailable
        | ToolActivityStatus::ResponseLost
        | ToolActivityStatus::EndUnconfirmed => p.warning,
        ToolActivityStatus::Failed => p.negative,
        ToolActivityStatus::Succeeded => p.muted,
    }
}

#[cfg(test)]
mod tests {
    use super::{ActivityCall, ToolActivityStatus, activity_status_label, build_activity_summary};
    use crate::api::ToolProgress;
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn tool_outcomes_use_only_matching_public_result_codes() {
        let id = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);
        let code = Some("source_unavailable");
        for (status, tool_code, event_code, event_id, expected) in [
            ("succeeded", None, None, id, "已完成"),
            ("succeeded", Some("unknown"), code, other, "已完成"),
            ("succeeded", code, None, id, "数据源不可用"),
            ("succeeded", None, code, id, "数据源不可用"),
            ("succeeded", code, code, id, "数据源不可用"),
            ("failed", None, None, id, "执行失败"),
            ("failed", code, code, id, "执行失败"),
        ] {
            let progress: crate::api::SessionProgress = serde_json::from_value(json!({
                "stage":"completed", "tools":[
                    {"tool_call_ref":id,"tool_name":"get_candles","label":"查询 K 线",
                     "status":status,"started_at_ms":1,"result_code":tool_code,"items":[]},
                    {"tool_call_ref":other,"tool_name":"list_watches","label":"列出观察",
                     "status":"succeeded","started_at_ms":3,"items":[]}
                ],"events":[
                    {"seq":1,"at_ms":1,"kind":"tool_started","tool_call_ref":id,"result_code":code},
                    {"seq":2,"at_ms":2,"kind":"tool_finished","tool_call_ref":event_id,"result_code":event_code}
                ]
            })).unwrap();
            let calls = progress
                .tools
                .iter()
                .map(|tool| ActivityCall {
                    tool,
                    label: tool.label().unwrap(),
                    status: ToolActivityStatus::from_tool_progress(tool, &progress.events, false),
                })
                .collect::<Vec<_>>();
            assert_eq!(activity_status_label(calls[0].status), expected);
            assert_eq!(
                super::build_event_summary(&progress.events[0], &calls, false)
                    .unwrap()
                    .status,
                "开始执行"
            );
            if event_id == id {
                assert_eq!(
                    super::build_event_summary(&progress.events[1], &calls, false)
                        .unwrap()
                        .status,
                    expected
                );
                if expected != "已完成" {
                    assert_eq!(
                        build_activity_summary(&calls, false).unwrap().text(),
                        format!("查询 K 线 · {expected}")
                    );
                }
            }
        }
    }

    #[test]
    fn activity_summary_reflects_live_and_terminal_observations() {
        let tools = [
            ("get_market_snapshot", "查询市场快照", "response_lost", None),
            ("get_candles", "查询 K 线", "running", None),
            ("get_health_status", "检查服务状态", "succeeded", Some(50)),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (tool_name, label, status, finished_at_ms))| {
            serde_json::from_value::<ToolProgress>(json!({
                "tool_call_ref": Uuid::from_u128(i as u128 + 1),
                "tool_name": tool_name,
                "label": label,
                "status": status,
                "started_at_ms": i,
                "finished_at_ms": finished_at_ms,
            }))
            .unwrap()
        })
        .collect::<Vec<_>>();
        let calls = |pending| {
            tools
                .iter()
                .map(|tool| ActivityCall {
                    tool,
                    label: tool.label().unwrap(),
                    status: ToolActivityStatus::from_tool_progress(tool, &[], pending),
                })
                .collect::<Vec<_>>()
        };
        let live = calls(true);
        let summary = build_activity_summary(&live, true).unwrap();
        assert_eq!(summary.text(), "查询 K 线 · 运行中");
        assert_eq!(summary.counts, "3 次工具调用 · 1 完成 · 1 进行中 · 1 异常");
        assert!(!summary.waiting);
        assert_eq!(
            build_activity_summary(&live[2..], true).unwrap().text(),
            "等待后续处理 · 1 次工具调用"
        );
        assert_eq!(
            build_activity_summary(&live[2..], false).unwrap().text(),
            "检查服务状态 · 已完成"
        );

        let terminal = calls(false);
        let summary = build_activity_summary(&terminal, false).unwrap();
        assert_eq!(
            summary.counts,
            "3 次工具调用 · 1 完成 · 1 异常 · 1 结束待确认"
        );
        assert_eq!(summary.tone, ToolActivityStatus::ResponseLost);
        assert_eq!(activity_status_label(terminal[1].status), "结束待确认");
    }
}
