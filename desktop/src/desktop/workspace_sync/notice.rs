use super::*;
use hrafn_client::workspace::Action;

fn describe(value: Option<&Value>) -> String {
    let Some(v) = value else {
        return "删除".into();
    };
    let (low, high) = v.annotation.price_range();
    let range = if low == high {
        low.to_string()
    } else {
        format!("{low}–{high}")
    };
    format!("{} {} {range}", v.instrument.label(), v.interval)
}

fn watch_notice(watch: &hrafn_client::workspace::Watch) -> String {
    let direction = match watch.direction.as_str() {
        "down" | "below" => "跌破",
        "up" | "above" => "突破",
        _ => "阈值",
    };
    let status = match watch.status.as_str() {
        "active" => "生效中",
        "paused" => "已暂停",
        "interrupted" => "已中断",
        "ended" | "cancelled" | "expired" | "completed" => "已结束",
        _ => "状态待核对",
    };
    format!(
        "关联观察「{}」条件 v{} · {direction} {} · {status} · 改线不改变观察条件",
        watch.name, watch.revision, watch.price
    )
}

fn drawing_notice(value: Option<&Value>, revision: u64) -> String {
    let current = match value.map(|v| v.annotation) {
        Some(Annotation::Horizontal { price, .. }) => format!("当前线价 {price}"),
        Some(_) => describe(value),
        None => "标注已删除".into(),
    };
    format!("{current} · 工作区已提交 v{revision}")
}

impl Desktop {
    pub(in crate::desktop) fn workspace_notice(
        &self,
        index: usize,
        cx: &Context<Self>,
    ) -> Option<Div> {
        let session = &self.sessions[index];
        let sync = &session.workspace_sync;
        if !session.ready || self.is_navigation_revoked(index) {
            return None;
        }
        let p = Palette::get(cx);
        let row = div()
            .flex()
            .flex_wrap()
            .w_full()
            .min_w_0()
            .gap(px(8.))
            .text_size(px(12.))
            .text_color(rgb(p.muted));
        let generation = session.result_poll.access_generation;
        let button = |label: &'static str, event: Event| {
            let id = match &event {
                Event::Control { watch_ref, .. } => format!("workspace-{label}-{watch_ref}"),
                _ => format!("workspace-{label}"),
            };
            window_button_probe!(div(), id)
                .id(id)
                .cursor_pointer()
                .text_color(rgb(p.accent))
                .child(label)
                .on_click(cx.listener(move |app, _, _, cx| {
                    let s = &app.sessions[index];
                    if app.current != index
                        || !s.ready
                        || s.result_poll.access_generation != generation
                    {
                        return;
                    }
                    app.dispatch_workspace(index, event.clone(), cx);
                    app.project_workspace(index, cx);
                }))
        };
        let Some(view) = &sync.view else {
            return sync.error.map(|e| row.child(e));
        };
        if view.access == Access::Denied {
            return Some(row.child("工作区不可访问"));
        }
        let mut row = row;
        let mut show = false;
        if let Some(error) = sync.error {
            row = row.child(error).child(button("重试保存", Event::RetrySave));
            show = true;
        }
        if let Some(edit) = view
            .pending
            .iter()
            .find(|e| matches!(e.status, Status::Conflict | Status::Rejected))
        {
            let annotation_ref = edit.annotation_ref;
            let local = describe(view.visible.get(&annotation_ref));
            let remote = describe(
                view.remote
                    .get(&annotation_ref)
                    .and_then(|item| item.value.as_ref()),
            );
            let reason = if edit.status == Status::Rejected {
                "提交被拒绝"
            } else {
                "版本冲突"
            };
            row = row
                .child(format!("{reason} · 本地 {local} · 远端 {remote}"))
                .child(button("采纳远端", Event::AcceptRemote { annotation_ref }))
                .child(button(
                    "保留本地",
                    Event::KeepLocal {
                        annotation_ref,
                        op_id: Uuid::new_v4(),
                    },
                ));
            show = true;
        } else if !view.pending.is_empty() {
            let status = if view.pending.iter().any(|e| e.status == Status::Unsaved) {
                "未保存"
            } else if view.pending.iter().any(|e| e.status == Status::Checking) {
                "核对中"
            } else {
                "本地已保存，待同步"
            };
            row = row.child(format!("工作区 · {status} ({})", view.pending.len()));
            show = true;
        }
        if view.connection == Connection::Retry {
            row = row
                .child("工作区连接失败，等待重连")
                .child(button("重连", Event::Refresh));
            show = true;
        } else if !view.caught_up && (view.cursor.is_none() || !view.pending.is_empty()) {
            row = row.child("正在同步工作区");
            show = true;
        }
        if view.can_undo
            && session.history_chart.is_none()
            && session
                .chart
                .as_ref()
                .is_some_and(|c| !c.read(cx).can_undo())
        {
            row = row.child(button(
                "撤销工作区修改",
                Event::Undo {
                    op_id: Uuid::new_v4(),
                },
            ));
            show = true;
        }
        let selected = session.chart.as_ref().and_then(|chart| {
            let d = &chart.read(cx).drawings;
            d.drawing_id(d.selected?)
        });
        let linked = session.chart.as_ref().and_then(|chart| {
            let d = &chart.read(cx).drawings;
            let mut ids = view
                .watches
                .iter()
                .filter(|(id, watches)| !watches.is_empty() && d.drawing_index(**id).is_some())
                .map(|(&id, _)| id);
            let id = ids.next()?;
            ids.next().is_none().then_some(id)
        });
        let focused = sync.focus.filter(|id| {
            let Some(value) = view.visible.get(id) else {
                // Deletion has no selected mark. Keep the confirmed condition visible.
                return view.watches.contains_key(id);
            };
            session.chart.as_ref().is_some_and(|chart| {
                chart.read(cx).market_key().is_some_and(|key| {
                    key.instrument == value.instrument && key.interval.label() == value.interval
                })
            })
        });
        let target = selected.or(focused).or(linked);
        if let Some(id) = target
            && let Some(item) = view.remote.get(&id)
            && (selected.is_some() || view.watches.get(&id).is_some_and(|w| !w.is_empty()))
        {
            row = row.child(drawing_notice(view.visible.get(&id), item.revision));
            show = true;
        }
        if let Some(id) = target
            && let Some(watches) = view.watches.get(&id)
        {
            for watch in watches {
                row = row.child(
                    div()
                        .w_full()
                        .min_w_0()
                        .whitespace_normal()
                        .child(watch_notice(watch)),
                );
                let action = match watch.status.as_str() {
                    "active" => Some(("暂停观察", Action::Pause)),
                    "paused" | "interrupted" => Some(("恢复观察", Action::Resume)),
                    _ => None,
                };
                if view.control.is_none()
                    && view.connection == Connection::Online
                    && let Some((label, action)) = action
                {
                    row = row.child(button(
                        label,
                        Event::Control {
                            request_id: Uuid::new_v4(),
                            watch_ref: watch.watch_ref,
                            expected_revision: watch.revision,
                            action,
                        },
                    ));
                }
                show = true;
            }
        }
        if let Some(control) = &view.control {
            show = true;
            if view.can_retry_control {
                let label = match control.action {
                    Action::Pause => "重试暂停观察",
                    Action::Resume => "重试恢复观察",
                };
                row = row.child("观察操作结果未知").child(button(
                    label,
                    Event::Control {
                        request_id: control.request_id,
                        watch_ref: control.watch_ref,
                        expected_revision: control.expected_revision,
                        action: control.action,
                    },
                ));
            } else {
                row = row.child("观察操作核对中");
            }
        }
        show.then_some(row)
    }
}

#[cfg(test)]
#[::core::prelude::v1::test]
fn notice_separates_current_line_from_the_confirmed_watch_version() {
    let line = Value {
        instrument: Instrument::Eth,
        interval: "1h".into(),
        as_of_ms: 1_798_192_800_000,
        annotation: Annotation::Horizontal {
            start_ms: 1_798_185_600_000,
            price: "3450.5".parse().unwrap(),
        },
        source: None,
        submitted: None,
    };
    assert_eq!(
        drawing_notice(Some(&line), 8),
        "当前线价 3450.5 · 工作区已提交 v8"
    );
    for (direction, label) in [("down", "跌破"), ("up", "突破")] {
        let watch = hrafn_client::workspace::Watch {
            watch_ref: Uuid::new_v4(),
            revision: 2,
            status: "active".into(),
            name: "ETH".into(),
            price: "3470.5".parse().unwrap(),
            direction: direction.into(),
        };
        assert_eq!(
            watch_notice(&watch),
            format!("关联观察「ETH」条件 v2 · {label} 3470.5 · 生效中 · 改线不改变观察条件")
        );
    }
}
