use super::{
    layout::{button, row},
    *,
};
use crate::api::ToolStatus;
use gpui::prelude::FluentBuilder;

progress_replay!({
    use super::replay::{PaintedKind, paint_probe};
});

pub(super) fn tool_activity(
    index: usize,
    message: &Message,
    desktop: &Entity<Desktop>,
    p: &'static Palette,
) -> Option<Div> {
    let event = message.identity.as_ref()?.event_ref;
    let mut tools = message
        .progress
        .tools
        .iter()
        .filter(|tool| !tool.is_web_source() || message.state.is_pending())
        .chain(message.web_sources().iter().map(|source| &source.tool))
        .collect::<Vec<_>>();
    tools.sort_by_key(|tool| tool.started_at_ms);
    let latest = tools
        .iter()
        .rfind(|tool| tool.status == ToolStatus::Running)
        .or_else(|| tools.last())?;
    let expanded = message.progress.expanded;
    let running = tools
        .iter()
        .filter(|tool| tool.status == ToolStatus::Running)
        .count();
    let failed = tools
        .iter()
        .filter(|tool| matches!(tool.status, ToolStatus::Failed | ToolStatus::ResponseLost))
        .count();
    let mut summary = if tools.len() == 1 {
        format!(
            "{} · {}",
            latest.label().unwrap_or_default(),
            tool_status(latest.status)
        )
    } else {
        format!(
            "{} 次工具调用 · {} 完成",
            tools.len(),
            tools.len() - running - failed
        )
    };
    if tools.len() > 1 && running > 0 {
        summary.push_str(&format!(" · {running} 进行中"));
    }
    if tools.len() > 1 && failed > 0 {
        summary.push_str(&format!(" · {failed} 异常"));
    }
    let tone = if failed > 0 {
        p.negative
    } else if running > 0 {
        p.accent
    } else {
        p.positive
    };
    let activity_target = desktop.clone();
    let activity = button(p, format!("activity-{event}"), false)
        .relative()
        .max_w_full()
        .min_w_0()
        .role(Role::Button)
        .aria_expanded(expanded)
        .aria_label(summary.clone())
        .h(px(28.))
        .bg(rgb(p.subtle))
        .gap(px(7.))
        .child(if expanded { "▾" } else { "▸" })
        .child(
            div()
                .size(px(6.))
                .flex_shrink_0()
                .rounded_full()
                .bg(rgb(tone)),
        )
        .child(div().min_w_0().truncate().child(summary.clone()))
        .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
        .on_click(move |_, _, cx| {
            activity_target.update(cx, |app, cx| {
                if app.current == index && app.sessions[index].conversation.toggle_activity(event) {
                    app.invalidate_timeline(index, cx);
                }
            });
        });
    progress_replay!({
        let activity = activity.child(paint_probe(PaintedKind::Tool, summary));
    });
    let mut group = div()
        .w_full()
        .min_w_0()
        .child(row().min_w_0().child(activity));
    if expanded {
        group = group.child(
            div()
                .ml(px(11.))
                .pl(px(12.))
                .mt(px(5.))
                .border_l_1()
                .border_color(rgb(p.border))
                .flex()
                .flex_col()
                .gap(px(4.))
                .children(tools.iter().map(|tool| {
                    let started = jiff::Timestamp::from_millisecond(tool.started_at_ms)
                        .map(|time| format!("{} UTC", time.strftime("%H:%M:%S")))
                        .unwrap_or_default();
                    let duration = tool
                        .finished_at_ms
                        .map(|end| {
                            format!(" · {} ms", end.saturating_sub(tool.started_at_ms).max(0))
                        })
                        .unwrap_or_default();
                    let label = format!(
                        "{} · {} · {started}{duration}",
                        tool.label().unwrap_or_default(),
                        tool_status(tool.status)
                    );
                    let detail = div()
                        .relative()
                        .min_w_0()
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .text_color(rgb(p.muted))
                        .child(label.clone());
                    progress_replay!({
                        let detail = detail.child(paint_probe(PaintedKind::Detail, label));
                    });
                    let selected = tool.tool_call_ref;
                    let has_source = message
                        .web_sources()
                        .iter()
                        .any(|source| source.tool.tool_call_ref == selected);
                    row().min_w_0().flex_wrap().gap(px(5.)).child(detail).when(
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
                })),
        );
    }
    // A restored multiline draft may leave only the header in view. Use measured
    // bounds once, so later streaming updates don't drag the reader back here.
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
                    let Some(row) = chat.messages.iter_mut().find(|row| {
                        row.identity
                            .as_ref()
                            .is_some_and(|id| id.event_ref == event)
                    }) else {
                        return;
                    };
                    if !std::mem::take(&mut row.progress.reveal_on_expand) || !row.progress.expanded
                    {
                        return;
                    }
                    let view = chat.scroll.viewport_bounds();
                    let delta = (bottom - view.bottom() + px(8.))
                        .max(px(0.))
                        .min(top - view.top());
                    if delta != px(0.) {
                        chat.scroll.scroll_by(delta);
                        app.invalidate_timeline(index, cx);
                    }
                });
            });
        });
    }
    Some(group)
}

fn tool_status(status: ToolStatus) -> &'static str {
    match status {
        ToolStatus::Running => "运行中",
        ToolStatus::Succeeded => "已完成",
        ToolStatus::Failed => "失败",
        ToolStatus::ResponseLost => "结果未收到",
    }
}
