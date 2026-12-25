use crate::api::watch::{FollowUp, Watch, WatchReadError, WatchSnapshot};
use gpui::prelude::FluentBuilder;
use gpui::*;
use jiff::Timestamp;

use super::{
    Desktop,
    layout::{INK, MUTED, button, row},
};

pub(super) struct WatchPanel {
    pub(super) open: bool,
    read: ReadState,
    last: Option<(Timestamp, WatchSnapshot)>,
    scroll: ListState,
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
        }
    }
}

impl WatchPanel {
    pub(super) fn revoke_access(&mut self) {
        self.last = None;
        self.scroll.reset(0);
        self.read = ReadState::Failed(WatchReadError::Inaccessible("访问权限已变更".into()));
    }

    fn apply_read(&mut self, result: Result<WatchSnapshot, WatchReadError>, at: Timestamp) {
        self.read = match result {
            Ok(snapshot) => {
                self.scroll
                    .reset(snapshot.follow_ups.len() + snapshot.watches.len());
                self.last = Some((at, snapshot));
                ReadState::Idle
            }
            Err(error) => {
                if matches!(error, WatchReadError::Inaccessible(_)) {
                    self.last = None;
                    self.scroll.reset(0);
                }
                ReadState::Failed(error)
            }
        };
    }
}

impl Desktop {
    pub(super) fn watch_button(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
        button("toggle-watch", self.sessions[self.current].watch.open)
            .role(Role::Button)
            .aria_label("跟进")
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
                    || !session.remote.as_ref().is_some_and(|(_, id)| *id == session_ref)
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
        let mut head = row().flex_shrink_0().gap(px(8.)).child(
            div()
                .flex_1()
                .text_size(px(18.))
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
        let status = if session.remote.is_none() {
            Some("离线示例".to_owned())
        } else {
            match &panel.read {
                ReadState::Failed(WatchReadError::Inaccessible(error)) => {
                    Some(format!("会话不可访问 · {error}"))
                }
                ReadState::Failed(WatchReadError::Failed(error)) => Some(match &panel.last {
                    Some((at, _)) => format!("刷新失败 · 上次同步 {}", format_time(*at)),
                    None => format!("读取失败 · {error}"),
                }),
                ReadState::Loading if panel.last.is_none() => Some("正在读取跟进…".to_owned()),
                _ => None,
            }
        };
        let mut body = div()
            .id("watch-panel")
            .absolute()
            .right(px(24.))
            .top(px(60.))
            .w(px(424.))
            .p(px(16.))
            .flex()
            .flex_col()
            .gap(px(8.))
            .occlude()
            .border_1()
            .border_color(rgb(0xe5e5e5))
            .rounded(px(12.))
            .bg(rgb(0xffffff))
            .text_color(rgb(INK))
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .child(head)
            .when_some(status, |panel, status| panel.child(metadata(status)));
        if let Some((_, snapshot)) = &panel.last {
            if snapshot.follow_ups.is_empty() && snapshot.watches.is_empty() {
                body = body.child(metadata("暂无跟进记录".into()));
            } else {
                let desktop = cx.entity();
                body = body.h(px(408.)).child(
                    list(panel.scroll.clone(), move |row, _, cx| {
                        let (_, snapshot) = desktop.read(cx).sessions[index]
                            .watch
                            .last
                            .as_ref()
                            .unwrap();
                        if let Some(item) = snapshot.follow_ups.get(row) {
                            render_follow_up(item, snapshot).into_any_element()
                        } else {
                            render_watch(&snapshot.watches[row - snapshot.follow_ups.len()])
                                .into_any_element()
                        }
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

fn metadata(text: String) -> Div {
    div().text_size(px(12.)).text_color(rgb(MUTED)).child(text)
}

fn watch_source(watch: &Watch) -> String {
    if let Some(exchange) = &watch.exchange {
        return format!(
            "{exchange} {}",
            watch.network.as_deref().unwrap_or_default()
        );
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
    let observed = event.observed_at_ms.or(event.acquired_at_ms).or_else(|| {
        event
            .checks
            .iter()
            .filter(|check| check.sample.status == "current")
            .filter_map(|check| check.sample.observed_at_ms)
            .max()
    });
    let (time_label, time) = if let Some(at) = observed {
        ("观察", at)
    } else if let Some(at) = event.slot_ms.or(event.due_at_ms) {
        ("计划", at)
    } else {
        ("记录", item.received_at_ms)
    };
    let delivery = match item.delivery.as_str() {
        "sent" => "已发布",
        "cancelled" => "已取消投递",
        "queued" => "待投递",
        "sending" => "投递中",
        "response_lost" => "投递结果未知",
        "dead_letter" => "投递失败",
        raw => raw,
    };
    let semantic = match item.semantic_status.as_str() {
        "pending" => "待处理",
        "processed" => "已处理",
        "ignored" => "已忽略",
        raw => raw,
    };
    let identity = if let Some(id) = event.watch_ref {
        format!("Watch {id} · 提醒 {}", item.message_ref)
    } else {
        let refs = event
            .checks
            .iter()
            .map(|check| check.watch_ref.to_string())
            .collect::<Vec<_>>();
        if refs.is_empty() {
            format!("提醒 {} · 输入 {}", item.message_ref, item.input_ref)
        } else {
            format!("提醒 {} · Watch {}", item.message_ref, refs.join(", "))
        }
    };
    div()
        .w_full()
        .py(px(12.))
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(metadata(format!(
            "{source} · {time_label} {}",
            format_ms(time)
        )))
        .child(metadata(format!("{semantic} · {delivery}")))
        .child(div().child(item.text.clone()))
        .child(metadata(identity))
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
    let due = watch
        .due_at_ms
        .map(|at| format!(" · 下次 {}", format_ms(at)))
        .unwrap_or_default();
    let capability = match watch.capability_status.as_deref() {
        Some("degraded") => " · 行情能力受限",
        Some("unavailable") => " · 数据不可用",
        _ => "",
    };
    div()
        .w_full()
        .py(px(12.))
        .flex()
        .flex_col()
        .gap(px(4.))
        .child(metadata(format!("{source} · {status}{capability}{due}")))
        .when_some(watch.purpose.clone(), |row, purpose| row.child(purpose))
        .when_some(watch.detail.clone(), |row, detail| {
            row.child(metadata(detail))
        })
        .child(metadata(format!("Watch {}", watch.watch_ref)))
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
    use super::{Timestamp, WatchPanel, WatchReadError, WatchSnapshot};

    #[test]
    fn keeps_last_sync_during_outage_and_clears_when_access_is_lost() {
        let mut a = WatchPanel::default();
        let b = WatchPanel::default();
        let synced = Timestamp::from_second(100).unwrap();
        let later = Timestamp::from_second(200).unwrap();
        a.apply_read(Ok(WatchSnapshot::default()), synced);
        a.apply_read(Err(WatchReadError::Failed("unreachable".into())), later);
        assert_eq!(a.last.as_ref().unwrap().0, synced);
        assert!(b.last.is_none());
        a.apply_read(Err(WatchReadError::Inaccessible("HTTP 403".into())), later);
        assert!(a.last.is_none());
    }
}
