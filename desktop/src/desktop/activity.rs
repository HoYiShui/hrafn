use super::{
    layout::{ACCENT, LIGHT, LINE, MUTED, NEGATIVE, POSITIVE, button, row},
    *,
};
use crate::api::ToolStatus;

#[cfg(feature = "progress-replay")]
use super::replay::{PaintedKind, paint_probe};

pub(super) fn tool_activity(
    index: usize,
    message: &Message,
    desktop: &Entity<Desktop>,
) -> Option<Div> {
    let event = message.identity.as_ref()?.event_ref;
    let tools = &message.progress.tools;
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
        NEGATIVE
    } else if running > 0 {
        ACCENT
    } else {
        POSITIVE
    };
    let desktop = desktop.clone();
    let activity = button(format!("activity-{event}"), false)
        .relative()
        .max_w_full()
        .min_w_0()
        .role(Role::Button)
        .aria_expanded(expanded)
        .aria_label(summary.clone())
        .h(px(28.))
        .bg(rgb(LIGHT))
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
            desktop.update(cx, |app, cx| {
                if app.current == index && app.sessions[index].conversation.toggle_activity(event) {
                    app.invalidate_timeline(index, cx);
                }
            });
        });
    #[cfg(feature = "progress-replay")]
    let activity = activity.child(paint_probe(PaintedKind::Tool, summary));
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
                .border_color(rgb(LINE))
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
                        .text_color(rgb(MUTED))
                        .child(label.clone());
                    #[cfg(feature = "progress-replay")]
                    let detail = detail.child(paint_probe(PaintedKind::Detail, label));
                    detail
                })),
        );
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
