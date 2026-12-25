use crate::{annotation::Annotation, api::Client, chart::Chart};
use ely_core::forms::{InputEvent, TextInput};
use gpui::*;
use serde_json::json;
use std::time::Duration;
use uuid::Uuid;

mod layout;
mod workspace;

use workspace::{Layout, Pane, Workspace};

const ROWS_PER_MESSAGE: usize = 3;
const ATTACHMENT_ROW: usize = 1;

struct Message {
    text: String,
    marks: Vec<Annotation>,
    status: Status,
}
enum Status {
    Local,
    Waiting,
    Reply(String),
    Error(Uuid, String),
}

struct Session {
    name: String,
    remote: Option<(Client, Uuid)>,
    field: Entity<TextInput>,
    chart: Option<Entity<Chart>>,
    messages: Vec<Message>,
    scroll: ListState,
    resume_composer_focus: bool,
    ready: bool,
    loading: bool,
    market_error: Option<String>,
    sending: bool,
    error: Option<String>,
    retry: Option<(String, Uuid)>,
}

pub struct Desktop {
    sessions: Vec<Session>,
    current: usize,
    focus: FocusHandle,
    workspace: Workspace,
}

fn build_request(text: &str, marks: &[Annotation], as_of_ms: i64) -> Result<String, String> {
    if text.encode_utf16().count() > 4096 || text.contains('\0') {
        return Err("消息不能超过 4096 个 UTF-16 单元或含空字符".into());
    }
    if marks.len() > 8 {
        return Err("每条消息最多附加 8 个标注".into());
    }
    let mut value = json!({"text":text});
    if !marks.is_empty() {
        value["discussion"] = json!({
            "venue": "hyperliquid", "network": "MAINNET",
            "instrument": "BTC", "instrument_type": "perpetual",
            "interval": "1h", "as_of_ms": as_of_ms, "annotations": marks
        });
    }
    Ok(value.to_string())
}

impl Desktop {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut app = Self {
            sessions: vec![],
            current: 0,
            focus: cx.focus_handle(),
            workspace: Workspace::default(),
        };
        let mut config_error = None;
        match Client::from_env() {
            Ok(Some((client, sessions))) => {
                for id in sessions {
                    let index = app.sessions.len();
                    app.add_session(
                        format!("Session {}", &id.to_string()[..8]),
                        Some((client.clone(), id)),
                        window,
                        cx,
                    );
                    app.load(index, cx);
                }
            }
            Ok(None) => (),
            Err(e) => config_error = Some(e),
        }
        app.add_session("BTC 复盘".into(), None, window, cx);
        app.add_session("趋势讨论".into(), None, window, cx);
        app.sessions[0].error = config_error;
        app
    }
    fn add_session(
        &mut self,
        name: String,
        remote: Option<(Client, Uuid)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let field = cx.new(|cx| {
            TextInput::new(window, cx)
                .multi_line(2, 5)
                .placeholder(if remote.is_some() {
                    "输入消息"
                } else {
                    "写下讨论内容"
                })
        });
        cx.subscribe(&field, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();
        let local = remote.is_none();
        let chart = local.then(|| Self::create_chart(Chart::example(), cx));
        self.sessions.push(Session {
            name,
            remote,
            field,
            chart,
            messages: vec![],
            scroll: ListState::new(0, ListAlignment::Top, px(240.)),
            resume_composer_focus: false,
            ready: local,
            loading: false,
            market_error: None,
            sending: false,
            error: None,
            retry: None,
        });
    }
    fn create_chart(chart: Chart, cx: &mut Context<Self>) -> Entity<Chart> {
        let entity = cx.new(|_| chart);
        cx.observe(&entity, |_, _, cx| cx.notify()).detach();
        entity
    }
    fn load(&mut self, index: usize, cx: &mut Context<Self>) {
        let s = &mut self.sessions[index];
        let Some((client, id)) = s.remote.clone() else {
            return;
        };
        if s.loading {
            return;
        }
        s.loading = true;
        let task =
            cx.background_spawn(
                async move { client.name(id).map(|name| (name, client.candles(None))) },
            );
        cx.spawn(async move |this, cx| {
            let response = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.loading = false;
                match response {
                    Ok((name, market)) => {
                        s.ready = true;
                        s.name = name;
                        s.error = None;
                        match market {
                            Ok((bars, cutoff)) => {
                                s.chart = Some(Self::create_chart(Chart::new(bars, cutoff), cx));
                                s.market_error = None;
                            }
                            Err(e) => s.market_error = Some(e),
                        }
                    }
                    Err(e) => s.error = Some(e),
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn cancel_chart_interaction(&self, cx: &mut Context<Self>) {
        if let Some(chart) = &self.sessions[self.current].chart {
            chart.update(cx, |c, cx| {
                c.cancel();
                cx.notify();
            });
        }
    }

    fn select_session(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if index == self.current {
            return;
        }
        self.cancel_chart_interaction(cx);
        let previous = &mut self.sessions[self.current];
        previous.resume_composer_focus = previous.field.read(cx).focus().is_focused(window);
        self.current = index;
        let session = &self.sessions[index];
        let focus = if session.resume_composer_focus {
            session.field.read(cx).focus()
        } else {
            &self.focus
        };
        window.focus(&focus.clone(), cx);
        cx.notify();
    }

    fn select_pane(&mut self, pane: Pane, cx: &mut Context<Self>) {
        self.cancel_chart_interaction(cx);
        self.workspace.select_pane(pane);
        cx.notify();
    }

    fn toggle_chart(&mut self, cx: &mut Context<Self>) {
        self.cancel_chart_interaction(cx);
        self.workspace.toggle_chart();
        cx.notify();
    }

    fn open_snapshot(
        &mut self,
        row: usize,
        attachment: usize,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let session = &self.sessions[self.current];
        let Some(chart) = &session.chart else {
            return;
        };
        let mark = session.messages[row].marks[attachment];
        chart.update(cx, |chart, cx| {
            chart.locate(mark);
            cx.notify();
        });
        let width = window.viewport_size().width;
        let opens_split =
            Workspace::is_wide(width) && self.workspace.layout(width) == Layout::Single(Pane::Chat);
        self.workspace.show_history(width);
        if opens_split {
            let index = self.current;
            let item = row * ROWS_PER_MESSAGE + ATTACHMENT_ROW;
            let y = session
                .scroll
                .bounds_for_item(item)
                .map(|bounds| bounds.top());
            window.on_next_frame({
                let desktop = cx.entity().downgrade();
                move |window, _| {
                    window.on_next_frame(move |window, cx| {
                        let _ = desktop.update(cx, |app, cx| {
                            if app.current == index
                                && matches!(
                                    app.workspace.layout(window.viewport_size().width),
                                    Layout::Split { .. }
                                )
                            {
                                let scroll = &app.sessions[index].scroll;
                                if let (Some(y), Some(bounds)) = (y, scroll.bounds_for_item(item)) {
                                    scroll.scroll_by(bounds.top() - y);
                                } else {
                                    scroll.scroll_to(ListOffset {
                                        item_ix: item,
                                        offset_in_item: px(0.),
                                    });
                                }
                                cx.notify();
                            }
                        });
                    })
                }
            });
        }
        cx.notify();
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        let index = self.current;
        let s = &mut self.sessions[index];
        if s.sending || !s.ready || s.field.read(cx).edits().1 {
            return;
        }
        let (marks, cutoff) = s
            .chart
            .as_ref()
            .map(|chart| {
                let c = chart.read(cx);
                (c.drawings.snapshot(), c.as_of_ms)
            })
            .unwrap_or_default();
        let mut text = s.field.read(cx).committed().trim().to_owned();
        if text.is_empty() {
            if marks.is_empty() {
                return;
            }
            text = "请分析图中标注，仅供讨论。".into();
        }
        let body = match build_request(&text, &marks, cutoff) {
            Ok(b) => b,
            Err(e) => {
                s.error = Some(e);
                cx.notify();
                return;
            }
        };
        let Some((client, id)) = s.remote.clone() else {
            s.record_message(
                Message {
                    text,
                    marks,
                    status: Status::Local,
                },
                cx,
            );
            self.workspace.select_pane(Pane::Chat);
            cx.notify();
            return;
        };
        let request = s
            .retry
            .as_ref()
            .filter(|(b, _)| *b == body)
            .map(|(_, r)| *r)
            .unwrap_or_else(Uuid::new_v4);
        s.retry = Some((body.clone(), request));
        s.sending = true;
        s.error = None;
        s.field.update(cx, |f, cx| f.set_disabled(true, cx));
        cx.notify();
        let sender = client;
        let task = cx.background_spawn(async move { sender.send(id, request, &body) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.sending = false;
                s.field.update(cx, |f, cx| f.set_disabled(false, cx));
                cx.notify();
                if let Err(e) = result {
                    s.error = Some(e);
                    return;
                }
                s.retry = None;
                let row = s.messages.len();
                s.record_message(
                    Message {
                        text,
                        marks,
                        status: Status::Waiting,
                    },
                    cx,
                );
                if app.current == index {
                    app.workspace.select_pane(Pane::Chat);
                }
                app.poll_reply(index, row, request, cx);
            });
        })
        .detach();
    }

    fn poll_reply(&mut self, index: usize, row: usize, request: Uuid, cx: &mut Context<Self>) {
        let session = &mut self.sessions[index];
        let Some((client, id)) = session.remote.clone() else {
            return;
        };
        session.messages[row].status = Status::Waiting;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let mut status = Status::Error(request, format!("仍未取得回复 · 请求 {request}"));
            for _ in 0..90 {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let api = client.clone();
                match cx
                    .background_spawn(async move { api.result(id, request) })
                    .await
                {
                    Ok(None) => continue,
                    Ok(Some(reply)) => status = Status::Reply(reply),
                    Err(e) => status = Status::Error(request, e),
                }
                break;
            }
            let _ = this.update(cx, |app, cx| {
                let s = &mut app.sessions[index];
                s.messages[row].status = status;
                cx.notify();
            });
        })
        .detach();
    }
}

impl Session {
    fn record_message(&mut self, message: Message, cx: &mut Context<Desktop>) {
        self.error = None;
        if let Some(chart) = &self.chart {
            chart.update(cx, |c, cx| {
                if c.drawings.snapshot() == message.marks {
                    c.drawings.attached.clear();
                }
                c.cancel();
                cx.notify();
            });
        }
        self.field.update(cx, |f, cx| f.set_text("", cx));
        let index = self.messages.len() * ROWS_PER_MESSAGE;
        self.messages.push(message);
        self.scroll.splice(index..index, ROWS_PER_MESSAGE);
        self.scroll.scroll_to_end();
    }
}

window_replay_fixture!(Desktop, Message, Status);

#[cfg(test)]
mod tests {
    use super::build_request;
    use crate::annotation::{Annotation, Direction};
    #[test]
    fn mark_is_a_structured_discussion_not_an_order() {
        let mark = Annotation {
            direction: Direction::Short,
            start_ms: 1_770_000_000_000,
            end_ms: 1_770_003_600_000,
            entry: 94500,
            take_profit: 93100,
            stop_loss: 95200,
        };
        let body = build_request("分析", &[mark], 1_770_003_600_000).unwrap();
        let msg: serde_json::Value = serde_json::from_str(&body).unwrap();
        let d = &msg["discussion"];
        assert_eq!(d["venue"], "hyperliquid");
        assert_eq!(d["instrument"], "BTC");
        assert_eq!(d["interval"], "1h");
        assert_eq!(d["annotations"][0]["direction"], "short");
        assert_eq!(d["annotations"][0]["entry"], "94500");
        assert_eq!(d["annotations"][0]["take_profit"], "93100");
        assert_eq!(d["annotations"][0]["stop_loss"], "95200");
        assert!(build_request("讨论", &[mark; 9], 1).is_err());
        assert_eq!(build_request("你好", &[], 0).unwrap(), r#"{"text":"你好"}"#);
    }
}
