use std::collections::HashSet;

use crate::api::watch::{FollowUp, Watch, WatchReadError, WatchSnapshot};
use gpui::prelude::FluentBuilder;
use gpui::*;
use jiff::Timestamp;
use uuid::Uuid;

use super::{
    Desktop,
    layout::{ACCENT, INK, LINE as DIVIDER, MUTED, WHITE, button, row},
};

const SUBTLE: u32 = 0xf5f6fa;
const WARNING: u32 = 0x8f402a;
const WARNING_BG: u32 = 0xfbf2ee;
const BELL: &[u8] = include_bytes!("../../assets/watch-bell.svg");

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum RecordId {
    Reminder(Uuid),
    Watch(Uuid),
}

pub(super) struct WatchPanel {
    pub(super) open: bool,
    read: ReadState,
    last: Option<(Timestamp, WatchSnapshot)>,
    scroll: ListState,
    expanded: HashSet<RecordId>,
}

#[derive(Default)]
enum ReadState {
    #[default]
    Idle,
    Loading,
    Failed(WatchReadError),
}

impl Default for WatchPanel {
    fn default() -> Self {
        Self {
            open: false,
            read: ReadState::Idle,
            last: None,
            scroll: ListState::new(0, ListAlignment::Top, px(160.)),
            expanded: HashSet::new(),
        }
    }
}

impl WatchPanel {
    pub(super) fn revoke_access(&mut self) {
        self.clear_snapshot();
        self.read = ReadState::Failed(WatchReadError::Inaccessible("访问权限已变更".into()));
    }

    fn clear_snapshot(&mut self) {
        self.last = None;
        self.scroll.reset(0);
        self.expanded.clear();
    }

    fn apply_read(&mut self, result: Result<WatchSnapshot, WatchReadError>, at: Timestamp) {
        self.read = match result {
            Ok(snapshot) => {
                self.scroll
                    .reset(snapshot.follow_ups.len() + snapshot.watches.len());
                if !self.expanded.is_empty() {
                    self.expanded = snapshot
                        .follow_ups
                        .iter()
                        .map(|row| RecordId::Reminder(row.message_ref))
                        .chain(
                            snapshot
                                .watches
                                .iter()
                                .map(|row| RecordId::Watch(row.watch_ref)),
                        )
                        .filter(|key| self.expanded.contains(key))
                        .collect();
                }
                self.last = Some((at, snapshot));
                ReadState::Idle
            }
            Err(error) => {
                if matches!(error, WatchReadError::Inaccessible(_)) {
                    self.clear_snapshot();
                }
                ReadState::Failed(error)
            }
        };
    }

    fn read_notice(&self, online: bool) -> Option<(String, bool)> {
        if !online {
            return Some(("离线示例".into(), false));
        }
        let last_sync = self
            .last
            .as_ref()
            .map(|(at, _)| format!("上次同步 {}", format_time(*at)));
        match &self.read {
            ReadState::Idle => None,
            ReadState::Loading => Some((
                last_sync.map_or_else(
                    || "正在读取跟进…".into(),
                    |last_sync| format!("正在刷新 · {last_sync}"),
                ),
                false,
            )),
            ReadState::Failed(WatchReadError::Inaccessible(error)) => {
                Some((format!("会话不可访问 · {error}"), true))
            }
            ReadState::Failed(WatchReadError::Failed(error)) => Some((
                last_sync.map_or_else(
                    || format!("读取失败 · {error}"),
                    |last_sync| format!("刷新失败 · {last_sync}\n{error}"),
                ),
                true,
            )),
        }
    }

    fn toggle_record_details(&mut self, id: RecordId, row: usize) {
        if !self.expanded.remove(&id) {
            self.expanded.insert(id);
        }
        self.scroll.remeasure_items(row..row + 1);
    }
}

impl Desktop {
    pub(super) fn watch_button(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
        let open = self.sessions[self.current].watch.open;
        button("toggle-watch", open)
            .role(Role::Button)
            .aria_label("跟进")
            .aria_expanded(open)
            .when(open, |b| b.bg(rgb(0xeff1fc)).text_color(rgb(ACCENT)))
            .child(bell(if open { ACCENT } else { MUTED }))
            .child("跟进")
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_click(cx.listener(|app, _, _, cx| {
                let panel = &mut app.sessions[app.current].watch;
                panel.open = !panel.open;
                if panel.open {
                    app.refresh_watch(cx);
                }
                cx.notify();
            }))
    }

    fn refresh_watch(&mut self, cx: &mut Context<Self>) {
        let index = self.current;
        let session = &mut self.sessions[index];
        let Some((client, session_ref)) = session.remote.clone() else {
            return;
        };
        if matches!(session.watch.read, ReadState::Loading) {
            return;
        }
        let access_generation = session.result_poll.access_generation;
        session.watch.read = ReadState::Loading;
        cx.notify();
        let task = cx.background_spawn(async move { client.get_watch_snapshot(session_ref) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let Some(session) = app.sessions.get_mut(index) else {
                    return;
                };
                if session.result_poll.access_generation != access_generation
                    || !session
                        .remote
                        .as_ref()
                        .is_some_and(|(_, id)| *id == session_ref)
                {
                    return;
                }
                if matches!(result, Err(WatchReadError::Inaccessible(_))) {
                    session.revoke_conversation_access();
                    session.history_error = Some("当前无权读取会话".into());
                    app.invalidate_timeline(index, cx);
                    cx.notify();
                    return;
                }
                session.watch.apply_read(result, Timestamp::now());
                if app.current == index && session.watch.open {
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn watch_panel(&self, cx: &Context<Self>) -> Option<Deferred> {
        let index = self.current;
        let session = &self.sessions[index];
        let panel = &session.watch;
        if !panel.open {
            return None;
        }
        let loading = matches!(panel.read, ReadState::Loading);
        let mut head = row()
            .flex_shrink_0()
            .px(px(16.))
            .py(px(8.))
            .gap(px(4.))
            .border_b_1()
            .border_color(rgb(DIVIDER))
            .child(
                div()
                    .flex_1()
                    .text_size(px(16.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("跟进"),
            );
        if session.remote.is_some() {
            head = head.child(
                button("refresh-watch", false)
                    .role(Role::Button)
                    .aria_label("刷新跟进")
                    .child(if loading { "刷新中…" } else { "刷新" })
                    .on_click(cx.listener(|app, _, _, cx| app.refresh_watch(cx))),
            );
        }
        head = head.child(
            button("close-watch", false)
                .role(Role::Button)
                .aria_label("关闭跟进")
                .child("关闭")
                .on_click(cx.listener(|app, _, _, cx| {
                    app.sessions[app.current].watch.open = false;
                    cx.notify();
                })),
        );
        let mut body = div()
            .id("watch-panel")
            .absolute()
            .right(px(24.))
            .top(px(60.))
            .w(px(424.))
            .max_w(relative(0.9))
            .max_h(relative(0.78))
            .flex()
            .flex_col()
            .occlude()
            .border_1()
            .border_color(rgb(DIVIDER))
            .rounded(px(12.))
            .overflow_hidden()
            .shadow(vec![
                BoxShadow::new(px(0.), px(6.), rgba(0x2330531a).into()).blur_radius(px(20.)),
            ])
            .bg(rgb(WHITE))
            .text_color(rgb(INK))
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .child(head)
            .when_some(
                panel.read_notice(session.remote.is_some()),
                |panel, (text, warning)| {
                    panel.child(
                        metadata(text)
                            .flex_shrink_0()
                            .mx(px(16.))
                            .mt(px(10.))
                            .mb(px(6.))
                            .px(px(10.))
                            .py(px(8.))
                            .rounded(px(6.))
                            .bg(rgb(if warning { WARNING_BG } else { SUBTLE }))
                            .when(warning, |notice| notice.text_color(rgb(WARNING))),
                    )
                },
            );
        if let Some((_, snapshot)) = &panel.last {
            if snapshot.follow_ups.is_empty() && snapshot.watches.is_empty() {
                body = body.child(
                    div()
                        .px(px(16.))
                        .py(px(22.))
                        .text_size(px(14.))
                        .text_color(rgb(MUTED))
                        .child("暂无跟进记录"),
                );
            } else {
                let desktop = cx.entity();
                body = body.h(px(464.)).child(
                    list(panel.scroll.clone(), move |row, _, cx| {
                        let panel = &desktop.read(cx).sessions[index].watch;
                        render_record(panel, row, index, &desktop).into_any_element()
                    })
                    .flex_1()
                    .min_h_0()
                    .min_w_0(),
                );
            }
        }
        Some(deferred(body))
    }
}

fn bell(color: u32) -> Svg {
    svg().data(BELL).size(px(16.)).text_color(rgb(color))
}

fn metadata(text: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(12.))
        .line_height(px(17.))
        .text_color(rgb(MUTED))
        .child(text.into())
}

fn record_text(text: String) -> Div {
    div().text_size(px(14.)).line_height(px(21.)).child(text)
}

fn render_record(
    panel: &WatchPanel,
    row_index: usize,
    session: usize,
    desktop: &Entity<Desktop>,
) -> Div {
    let (_, snapshot) = panel.last.as_ref().unwrap();
    let follow_ups = snapshot.follow_ups.len();
    let (id, content, details) = if let Some(item) = snapshot.follow_ups.get(row_index) {
        let id = RecordId::Reminder(item.message_ref);
        (
            id,
            render_follow_up(item, snapshot),
            panel
                .expanded
                .contains(&id)
                .then(|| follow_up_details(item)),
        )
    } else {
        let watch = &snapshot.watches[row_index - follow_ups];
        let id = RecordId::Watch(watch.watch_ref);
        (
            id,
            render_watch(watch),
            panel
                .expanded
                .contains(&id)
                .then(|| vec![format!("Watch {}", watch.watch_ref)]),
        )
    };
    let expanded = details.is_some();
    let desktop = desktop.clone();
    let toggle = button(("watch-details", row_index), false)
        .role(Role::Button)
        .aria_expanded(expanded)
        .h(px(24.))
        .pl(px(0.))
        .pr(px(6.))
        .text_size(px(12.))
        .child(if expanded { "▾" } else { "▸" })
        .child("技术标识")
        .on_click(move |_, _, cx| {
            desktop.update(cx, |app, cx| {
                app.sessions[session]
                    .watch
                    .toggle_record_details(id, row_index);
                cx.notify();
            });
        });
    let rail = || div().absolute().left(px(19.)).w(px(1.)).bg(rgb(DIVIDER));
    let first = row_index == 0 || row_index == follow_ups;
    let last = row_index + 1 == follow_ups || row_index + 1 == follow_ups + snapshot.watches.len();
    let entry = div()
        .relative()
        .w_full()
        .pl(px(36.))
        .pr(px(16.))
        .py(px(10.))
        .when(!first, |entry| entry.child(rail().top(px(0.)).h(px(20.))))
        .when(!last, |entry| {
            entry.child(rail().top(px(20.)).bottom(px(0.)))
        })
        .child(
            div()
                .absolute()
                .left(px(16.))
                .top(px(17.))
                .size(px(7.))
                .rounded_full()
                .bg(rgb(if row_index < follow_ups {
                    ACCENT
                } else {
                    0x9ba3b5
                })),
        )
        .child(content)
        .child(row().mt(px(3.)).child(toggle))
        .when_some(details, |entry, ids| {
            entry.child(
                div()
                    .mt(px(4.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(6.))
                    .bg(rgb(SUBTLE))
                    .children(ids.into_iter().map(metadata)),
            )
        });
    div()
        .w_full()
        .when(row_index == follow_ups, |record| {
            record.child(
                metadata("观察与复议")
                    .px(px(16.))
                    .pt(px(10.))
                    .font_weight(FontWeight::MEDIUM)
                    .when(follow_ups > 0, |heading| {
                        heading.border_t_1().border_color(rgb(DIVIDER))
                    }),
            )
        })
        .child(entry)
}

fn record_heading(source: String, status: &str, warning: bool) -> Div {
    row()
        .justify_between()
        .flex_wrap()
        .gap_x(px(8.))
        .child(
            div()
                .min_w_0()
                .text_size(px(15.))
                .line_height(px(21.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(source),
        )
        .child(
            metadata(status.to_owned())
                .px(px(6.))
                .py(px(1.))
                .rounded(px(4.))
                .bg(rgb(if warning { WARNING_BG } else { SUBTLE }))
                .text_color(rgb(if warning { WARNING } else { MUTED })),
        )
}

fn watch_source(watch: &Watch) -> String {
    if let Some(exchange) = &watch.exchange {
        return match watch.network.as_deref() {
            Some(network) if !network.is_empty() => format!("{exchange} {network}"),
            _ => exchange.clone(),
        };
    }
    match (watch.kind.as_str(), watch.trigger.as_deref()) {
        ("discussion_timer", _) => "定时复议",
        (_, Some("review")) => "计划复查",
        (_, Some("mark_replay")) => "Backpack 合成回放",
        (_, Some("candle_close" | "price_cross")) => "Hyperliquid MAINNET",
        _ => "Watch",
    }
    .into()
}

fn render_follow_up(item: &FollowUp, snapshot: &WatchSnapshot) -> Div {
    let event = &item.event;
    let watch = event
        .watch_ref
        .and_then(|id| snapshot.watches.iter().find(|watch| watch.watch_ref == id));
    let source = if let Some(watch) = watch {
        watch_source(watch)
    } else {
        match event.kind.as_str() {
            "market_observation" => "Hyperliquid MAINNET",
            "discussion_timer" => "定时复议",
            "evidence" => "证据跟进",
            _ => "Watch",
        }
        .into()
    };
    let (delivery, warning) = delivery_status(&item.delivery);
    let semantic = match item.semantic_status.as_str() {
        "pending" => "待处理",
        "processed" => "已处理",
        "ignored" => "已忽略",
        raw => raw,
    };
    let (planned, actual) = follow_up_times(item);
    div()
        .flex()
        .flex_col()
        .gap(px(3.))
        .child(record_heading(source, delivery, warning))
        .child(
            row()
                .justify_between()
                .flex_wrap()
                .gap_x(px(8.))
                .child(metadata(planned.as_deref().unwrap_or(&actual).to_owned()))
                .child(metadata(semantic.to_owned())),
        )
        .when(planned.is_some(), |entry| entry.child(metadata(actual)))
        .child(record_text(item.text.clone()).mt(px(3.)))
}

fn delivery_status(status: &str) -> (&str, bool) {
    match status {
        "sent" => ("已发布", false),
        "cancelled" => ("已取消投递", false),
        "queued" => ("待投递", false),
        "sending" => ("投递中", false),
        "response_lost" => ("投递结果未知", true),
        "dead_letter" => ("投递失败", true),
        raw => (raw, false),
    }
}

fn follow_up_times(item: &FollowUp) -> (Option<String>, String) {
    let event = &item.event;
    let planned = event.slot_ms.or(event.due_at_ms);
    let sample_time = || {
        event
            .checks
            .iter()
            .filter(|check| check.sample.status == "current")
            .filter_map(|check| check.sample.observed_at_ms)
            .max()
    };
    let (label, actual) = if let Some(at) = event.observed_at_ms {
        ("观察", at)
    } else if let Some(at) = event.acquired_at_ms {
        ("取得", at)
    } else if let Some(at) = sample_time() {
        ("观察", at)
    } else {
        ("记录", item.received_at_ms)
    };
    (
        planned.map(|at| format!("计划 {}", format_ms(at))),
        format!("{label} {}", format_ms(actual)),
    )
}

fn follow_up_details(item: &FollowUp) -> Vec<String> {
    let mut ids = vec![
        format!("提醒 {}", item.message_ref),
        format!("输入 {}", item.input_ref),
    ];
    if let Some(id) = item.event.watch_ref {
        ids.push(format!("Watch {id}"));
    }
    ids.extend(
        item.event
            .checks
            .iter()
            .filter(|check| Some(check.watch_ref) != item.event.watch_ref)
            .map(|check| format!("Watch {}", check.watch_ref)),
    );
    ids
}

fn render_watch(watch: &Watch) -> Div {
    let source = watch_source(watch);
    let status = match watch.status.as_str() {
        "active" => "监测中",
        "pending" => "等待注册",
        "interrupted" => "已中断",
        "completed" => "已完成",
        "cancelled" => "已取消",
        raw => raw,
    };
    let capability = match watch.capability_status.as_deref() {
        Some("degraded") => Some("行情能力受限"),
        Some("unavailable") => Some("数据不可用"),
        _ => None,
    };
    div()
        .flex()
        .flex_col()
        .gap(px(3.))
        .child(record_heading(
            source,
            status,
            watch.status == "interrupted",
        ))
        .when_some(watch.due_at_ms, |entry, at| {
            entry.child(metadata(format!("下次计划 {}", format_ms(at))))
        })
        .when_some(capability, |entry, capability| {
            entry.child(metadata(capability).text_color(rgb(WARNING)))
        })
        .when_some(watch.purpose.clone(), |entry, purpose| {
            entry.child(record_text(purpose))
        })
        .when_some(watch.detail.clone(), |entry, detail| {
            entry.child(metadata(detail))
        })
}

fn format_ms(at: i64) -> String {
    Timestamp::from_millisecond(at)
        .map(format_time)
        .unwrap_or_else(|_| format!("{at} ms (UTC)"))
}

fn format_time(at: Timestamp) -> String {
    at.strftime("%Y-%m-%d %H:%M:%S UTC").to_string()
}

#[cfg(test)]
mod tests {
    use super::{
        FollowUp, RecordId, Timestamp, Uuid, WatchPanel, WatchReadError, WatchSnapshot,
        delivery_status, follow_up_details, follow_up_times,
    };
    use serde_json::json;

    #[test]
    fn keeps_last_sync_during_outage_and_clears_when_access_is_lost() {
        let mut a = WatchPanel::default();
        let b = WatchPanel::default();
        let synced = Timestamp::from_second(100).unwrap();
        let later = Timestamp::from_second(200).unwrap();
        a.apply_read(Ok(WatchSnapshot::default()), synced);
        let id = RecordId::Reminder(Uuid::from_u128(1));
        a.expanded.insert(id);
        a.apply_read(Err(WatchReadError::Failed("unreachable".into())), later);
        assert_eq!(a.last.as_ref().unwrap().0, synced);
        assert!(a.expanded.contains(&id));
        assert_eq!(
            a.read_notice(true),
            Some((
                "刷新失败 · 上次同步 1970-01-01 00:01:40 UTC\nunreachable".into(),
                true
            ))
        );
        assert!(b.last.is_none());
        assert!(b.expanded.is_empty());
        a.revoke_access();
        assert!(a.last.is_none());
        assert!(a.expanded.is_empty());
        assert_eq!(
            a.read_notice(true),
            Some(("会话不可访问 · 访问权限已变更".into(), true))
        );
        a.apply_read(Ok(WatchSnapshot::default()), later);
        a.apply_read(Err(WatchReadError::Inaccessible("HTTP 403".into())), later);
        assert!(a.last.is_none());
    }

    #[test]
    fn follow_up_preserves_planned_time_actual_evidence_and_identifiers() {
        let watch = Uuid::from_u128(1);
        let other_watch = Uuid::from_u128(2);
        let message = Uuid::from_u128(3);
        let input = Uuid::from_u128(4);
        let mut item: FollowUp = serde_json::from_value(json!({
            "input_ref": input, "message_ref": message, "seq": 1,
            "received_at_ms": 3000, "queued_at_ms": 3000,
            "semantic_status": "processed", "delivery": "sent", "text": "原文\n下一行",
            "event": { "kind": "market_observation", "slot_ms": 1000, "watch_ref": watch,
                "checks": [
                    { "watch_ref": watch, "sample": { "status": "current", "observed_at_ms": 2000 } },
                    { "watch_ref": other_watch, "sample": { "status": "stale", "observed_at_ms": 4000 } },
                ],
            },
        })).unwrap();
        assert_eq!(
            follow_up_times(&item),
            (
                Some("计划 1970-01-01 00:00:01 UTC".into()),
                "观察 1970-01-01 00:00:02 UTC".into(),
            )
        );
        assert_eq!(
            follow_up_details(&item),
            [
                format!("提醒 {message}"),
                format!("输入 {input}"),
                format!("Watch {watch}"),
                format!("Watch {other_watch}"),
            ]
        );
        item.event.slot_ms = None;
        item.event.due_at_ms = Some(1000);
        item.event.checks.clear();
        assert_eq!(
            follow_up_times(&item),
            (
                Some("计划 1970-01-01 00:00:01 UTC".into()),
                "记录 1970-01-01 00:00:03 UTC".into(),
            )
        );
    }

    #[test]
    fn refresh_preserves_details_only_for_the_same_record() {
        let mut panel = WatchPanel::default();
        let id = Uuid::from_u128(6);
        let first = RecordId::Watch(id);
        let same_uuid_different_kind = RecordId::Reminder(id);
        let fresh = || WatchSnapshot {
            watches: vec![
                serde_json::from_value(json!({
                    "watch_ref":id, "revision":1, "kind":"discussion_timer", "status":"active"
                }))
                .unwrap(),
            ],
            ..WatchSnapshot::default()
        };
        let now = Timestamp::from_second(100).unwrap();
        panel.apply_read(Ok(fresh()), now);
        panel.toggle_record_details(first, 0);
        panel.expanded.insert(same_uuid_different_kind);
        panel.apply_read(Ok(fresh()), now);
        assert_eq!(panel.expanded, [first].into_iter().collect());
        panel.apply_read(Ok(WatchSnapshot::default()), now);
        assert!(panel.expanded.is_empty());
    }

    #[test]
    fn distinguishes_api_publication_from_delivery_failures() {
        assert_eq!(delivery_status("sent"), ("已发布", false));
        assert_eq!(delivery_status("response_lost"), ("投递结果未知", true));
        assert_eq!(delivery_status("dead_letter"), ("投递失败", true));
    }
}
