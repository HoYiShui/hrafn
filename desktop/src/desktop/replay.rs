use super::*;
#[cfg(feature = "replay-gpu")]
mod reading;
#[cfg(feature = "replay-gpu")]
pub(crate) use reading::{run_discussion, run_reading};

pub(super) fn copy_text(cx: &mut App, text: String) {
    if cx.has_global::<ReplayClipboard>() {
        cx.global_mut::<ReplayClipboard>().0 = text;
    } else {
        cx.write_to_clipboard(ClipboardItem::new_string(text));
    }
}

#[derive(Default)]
pub(crate) struct ReplayClipboard(pub(crate) String);
impl Global for ReplayClipboard {}
use ely_core::{
    Assets,
    theme::{Mode, Theme},
};
use serde_json::Value;
use std::{
    borrow::Cow,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const SESSION: Uuid = Uuid::from_u128(1000);
const SAMPLES: usize = 30;
const PARTIAL: &str = "约 **712 美元**，先核对公开 BTC K 线。";
const FINAL: &str = "约 **712 美元**，已核对公开 BTC K 线。`**保留星号**`";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PaintedKind {
    Tool,
    Detail,
    TableCell,
    Reply,
    Selection,
    Follow,
    Reconnecting,
    ChatControl,
    Composer,
}

#[derive(Clone)]
struct Painted {
    kind: PaintedKind,
    text: SharedString,
    bounds: Bounds<Pixels>,
}

#[derive(Default)]
struct Frame(Vec<Painted>);
impl Global for Frame {}

pub(super) fn paint_probe(kind: PaintedKind, text: impl Into<SharedString>) -> impl IntoElement {
    let text = text.into();
    canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            if bounds.intersects(&window.content_mask().bounds) && cx.has_global::<Frame>() {
                cx.global_mut::<Frame>()
                    .0
                    .push(Painted { kind, text, bounds });
            }
        },
    )
    .absolute()
    .size_full()
    .top_0()
    .left_0()
}

struct Fixture {
    input: u128,
    result: Value,
    disconnect: bool,
    legacy: bool,
    first_read: Option<String>,
}

fn serve_fixture(listener: TcpListener, fixture: Arc<Mutex<Fixture>>) {
    for connection in listener.incoming() {
        let Ok(mut connection) = connection else {
            break;
        };
        connection
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let mut lines = BufReader::new(&mut connection).lines();
        let Some(Ok(request)) = lines.next() else {
            continue;
        };
        let mut authorized = false;
        for line in lines
            .map_while(Result::ok)
            .take_while(|line| !line.is_empty())
        {
            authorized |= line.eq_ignore_ascii_case("authorization: Bearer synthetic-replay");
        }
        assert!(authorized);
        if request.starts_with(&format!(
            "GET /v1/sessions/{SESSION}/chart-fills?instrument=BTC&from_ms="
        )) {
            assert!(request.contains("&through_ms="));
            let body = json!({"fills":[],"truncated":false}).to_string();
            write!(
                connection,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            continue;
        }
        let mut fixture = fixture.lock().unwrap();
        fixture.first_read.get_or_insert_with(|| request.clone());
        if let Some(old) = request
            .strip_prefix("GET /v1/results/replay-")
            .and_then(|rest| rest.split_once('?'))
            .and_then(|(id, query)| {
                query
                    .starts_with(&format!("scope=session:{SESSION}"))
                    .then(|| id.parse::<u128>().ok())
                    .flatten()
            })
            .filter(|id| (1..50).contains(id))
        {
            let body = json!({"schema_version":1,"kind":"result","event_ref":Uuid::from_u128(old),"state":"no_reply"}).to_string();
            if fixture.legacy && request.contains("&progress=1") {
                let body = json!({"schema_version":1,"error":{"code":"INVALID_SCOPE"}}).to_string();
                write!(connection, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
            } else {
                let body = if !fixture.legacy && request.contains("&progress=1") {
                    json!({"schema_version":1,"kind":"result","event_ref":Uuid::from_u128(old),"state":"no_reply","progress":{"stage":"completed","tools":[]}}).to_string()
                } else {
                    body
                };
                write!(
                    connection,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
            continue;
        }
        let plain = format!(
            "GET /v1/results/replay-{}?scope=session:{SESSION} HTTP/1.1",
            fixture.input
        );
        let progress = format!(
            "GET /v1/results/replay-{}?scope=session:{SESSION}&progress=1 HTTP/1.1",
            fixture.input
        );
        if request != plain && request != progress {
            // A timed-out read for the previous case may still be arriving.
            assert!(
                request.starts_with("GET /v1/results/replay-")
                    && request.contains(&format!("scope=session:{SESSION}")),
                "{request}"
            );
            write!(
                connection,
                "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            )
            .unwrap();
            continue;
        }
        if fixture.disconnect {
            continue;
        }
        let mut body = fixture.result.clone();
        let status = if fixture.legacy && request == progress {
            body = json!({"schema_version":1,"error":{"code":"INVALID_SCOPE"}});
            "400 Bad Request"
        } else {
            if fixture.legacy {
                body.as_object_mut().unwrap().remove("progress");
            }
            "200 OK"
        };
        drop(fixture);
        let body = body.to_string();
        write!(
            connection,
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    }
}

fn publish(
    fixture: &Mutex<Fixture>,
    state: Value,
    stage: &str,
    tools: Value,
    preview: Value,
) -> Instant {
    let mut fixture = fixture.lock().unwrap();
    let mut result = state;
    result["schema_version"] = json!(1);
    result["kind"] = json!("result");
    result["event_ref"] = json!(Uuid::from_u128(fixture.input));
    result["progress"] = json!({"stage":stage,"tools":tools,"preview":preview});
    fixture.result = result;
    Instant::now()
}

fn tools(status: &str) -> Value {
    let end = (status != "running").then_some(1_798_192_800_105_i64);
    json!([{"tool_call_ref":Uuid::from_u128(1100),"tool_name":"get_candles","label":"查询 K 线",
        "status":status,"started_at_ms":1_798_192_800_000_i64,"finished_at_ms":end}])
}

fn preview(revision: u64, text: &str) -> Value {
    json!({"attempt":Uuid::from_u128(1101),"revision":revision,"text":text})
}

fn history_message(input: u128, result: Value) -> Message {
    Message::from_history(serde_json::from_value(json!({
        "session_ref":SESSION,"event_ref":Uuid::from_u128(input),"seq":input as i64,
        "request_id":format!("replay-{input}"),"text":format!("读取已授权的旧对话第 {input} 条"),"result":result,
    })).unwrap(), 1)
}

fn draw(handle: AnyWindowHandle, cx: &mut AsyncApp) -> Vec<Painted> {
    handle
        .update(cx, |_, window, cx| {
            cx.global_mut::<Frame>().0.clear();
            window.draw(cx).clear(cx);
            std::mem::take(&mut cx.global_mut::<Frame>().0)
        })
        .unwrap()
}

fn save_frame(handle: AnyWindowHandle, cx: &mut AsyncApp, path: &std::path::Path) {
    #[cfg(feature = "replay-gpu")]
    {
        draw(handle, cx);
        handle
            .update(cx, |_, window, _| {
                window
                    .render_to_image()
                    .expect("Metal capture")
                    .save(path)
                    .unwrap();
            })
            .unwrap();
    }
    #[cfg(not(feature = "replay-gpu"))]
    {
        let _ = (handle, cx, path);
        panic!("Frame capture requires --features replay-gpu");
    }
}

async fn wait_for_paint(
    handle: AnyWindowHandle,
    cx: &mut AsyncApp,
    kind: PaintedKind,
    text: &str,
) -> Painted {
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let frame = draw(handle, cx);
        if let Some(found) = frame
            .into_iter()
            .find(|paint| paint.kind == kind && paint.text.contains(text))
        {
            return found;
        }
        assert!(
            Instant::now() < deadline,
            "no visible frame for {kind:?} {text:?}"
        );
        cx.background_executor()
            .timer(Duration::from_millis(8))
            .await;
    }
}

fn click(handle: AnyWindowHandle, cx: &mut AsyncApp, position: Point<Pixels>) {
    handle
        .update(cx, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::MouseMove(MouseMoveEvent {
                    position,
                    ..Default::default()
                }),
                cx,
            );
            window.dispatch_event(
                PlatformInput::MouseDown(MouseDownEvent {
                    position,
                    button: MouseButton::Left,
                    click_count: 1,
                    ..Default::default()
                }),
                cx,
            );
            window.dispatch_event(
                PlatformInput::MouseUp(MouseUpEvent {
                    position,
                    button: MouseButton::Left,
                    click_count: 1,
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
}

fn select_text(handle: AnyWindowHandle, cx: &mut AsyncApp, bounds: Bounds<Pixels>) {
    let start = bounds.origin + point(px(2.), px(12.));
    let end = start + point(px(90.), px(0.));
    handle
        .update(cx, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::MouseMove(MouseMoveEvent {
                    position: start,
                    ..Default::default()
                }),
                cx,
            );
            window.dispatch_event(
                PlatformInput::MouseDown(MouseDownEvent {
                    position: start,
                    button: MouseButton::Left,
                    click_count: 1,
                    ..Default::default()
                }),
                cx,
            );
            window.dispatch_event(
                PlatformInput::MouseMove(MouseMoveEvent {
                    position: end,
                    pressed_button: Some(MouseButton::Left),
                    ..Default::default()
                }),
                cx,
            );
            window.dispatch_event(
                PlatformInput::MouseUp(MouseUpEvent {
                    position: end,
                    button: MouseButton::Left,
                    click_count: 1,
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
}

fn read_scroll(handle: WindowHandle<Desktop>, cx: &mut AsyncApp) -> ListState {
    handle
        .update(cx, |desktop, _, _| {
            desktop.sessions[0].conversation.scroll.clone()
        })
        .unwrap()
}

fn start_sample(
    handle: WindowHandle<Desktop>,
    cx: &mut AsyncApp,
    fixture: &Mutex<Fixture>,
    input: u128,
) {
    {
        let mut fixture = fixture.lock().unwrap();
        fixture.input = input;
        fixture.disconnect = false;
    }
    publish(
        fixture,
        json!({"state":"pending"}),
        "received",
        json!([]),
        Value::Null,
    );
    handle
        .update(cx, |app, _, cx| {
            let conversation = &mut app.sessions[0].conversation;
            // Only the live input changes between repetitions. Leave the authorized history in place.
            if conversation.messages.len() == 50 {
                conversation.messages.pop();
                conversation.scroll.splice(49..50, 0);
            }
            conversation.merge(history_message(input, json!({"state":"received"})));
            conversation.scroll.set_follow_mode(FollowMode::Tail);
            app.invalidate_timeline(0, cx);
            app.poll_results(0, cx);
            cx.notify();
        })
        .unwrap();
}

async fn replay(
    handle: WindowHandle<Desktop>,
    cx: &mut AsyncApp,
    fixture: &Mutex<Fixture>,
    legacy: bool,
    capture: Option<&std::path::Path>,
) {
    let window = handle.into();
    let scroll = read_scroll(handle, cx);
    let mut samples = [Vec::new(), Vec::new()];
    for round in 0..=SAMPLES {
        start_sample(handle, cx, fixture, 60 + round as u128);
        draw(window, cx);
        // Fixed phase offsets cover different points within the polling period.
        let interval = if legacy { 2_000 } else { 90 };
        cx.background_executor()
            .timer(Duration::from_millis((round as u64 * 67) % interval))
            .await;
        if !legacy {
            let published = publish(
                fixture,
                json!({"state":"pending"}),
                "processing",
                tools("running"),
                Value::Null,
            );
            let tool = wait_for_paint(window, cx, PaintedKind::Tool, "查询 K 线 · 运行中").await;
            if round != 0 {
                samples[0].push(published.elapsed().as_secs_f64() * 1000.);
            }
            click(window, cx, tool.bounds.center());
            wait_for_paint(window, cx, PaintedKind::Detail, "UTC").await;
            let expanded =
                wait_for_paint(window, cx, PaintedKind::Tool, "查询 K 线 · 运行中").await;
            click(window, cx, expanded.bounds.center());
            assert!(
                !draw(window, cx)
                    .iter()
                    .any(|item| item.kind == PaintedKind::Detail)
            );
            let published = publish(
                fixture,
                json!({"state":"pending"}),
                "processing",
                tools("succeeded"),
                preview(1, PARTIAL),
            );
            let body = wait_for_paint(window, cx, PaintedKind::Reply, "约 712 美元，先核对").await;
            assert!(!body.text.contains("**712 美元**"));
            if round != 0 {
                samples[1].push(published.elapsed().as_secs_f64() * 1000.);
            }
            select_text(window, cx, body.bounds);
            let selected = wait_for_paint(window, cx, PaintedKind::Selection, "712").await;
            assert!(
                !scroll.is_following_tail(),
                "selecting text should pause tail follow"
            );
            let selection_anchor = scroll.logical_scroll_top();
            publish(
                fixture,
                json!({"state":"pending"}),
                "processing",
                tools("succeeded"),
                preview(2, &format!("{PARTIAL}\n继续核对公开数据。")),
            );
            wait_for_paint(window, cx, PaintedKind::Reply, "继续核对公开数据").await;
            wait_for_paint(window, cx, PaintedKind::Selection, &selected.text).await;
            assert_eq!(scroll.logical_scroll_top(), selection_anchor);
            if round == 0
                && let Some(output) = capture
            {
                save_frame(window, cx, &output.join("stream-selection.png"));
            }
            // Give the virtual list a frame between wheel events to measure older rows.
            for _ in 0..8 {
                if scroll.logical_scroll_top().item_ix < 45 {
                    break;
                }
                handle
                    .update(cx, |_, window, cx| {
                        let position = scroll.viewport_bounds().center();
                        window.dispatch_event(
                            PlatformInput::Scroll(ScrollEvent {
                                position,
                                delta: ScrollDelta::Pixels(point(px(0.), px(460.))),
                                ..Default::default()
                            }),
                            cx,
                        );
                    })
                    .unwrap();
                draw(window, cx);
            }
            let old_anchor = scroll.logical_scroll_top();
            assert!(
                old_anchor.item_ix < 45,
                "must be reading the authorized history at {old_anchor:?}"
            );
            publish(
                fixture,
                json!({"state":"pending"}),
                "processing",
                tools("succeeded"),
                preview(3, &format!("{PARTIAL}\n{}", "更长的正文。\n".repeat(20))),
            );
            let deadline = Instant::now() + Duration::from_secs(6);
            loop {
                let received = handle
                    .update(cx, |app, _, _| {
                        app.sessions[0]
                            .conversation
                            .messages
                            .last()
                            .and_then(|message| message.progress.preview())
                            .is_some_and(|text| text.contains("更长的正文"))
                    })
                    .unwrap();
                if received {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "offscreen preview was not applied"
                );
                cx.background_executor()
                    .timer(Duration::from_millis(8))
                    .await;
            }
            let follow = wait_for_paint(window, cx, PaintedKind::Follow, "有新内容").await;
            assert_eq!(scroll.logical_scroll_top(), old_anchor);
            fixture.lock().unwrap().disconnect = true;
            wait_for_paint(window, cx, PaintedKind::Reconnecting, "正在重连").await;
            assert_eq!(scroll.logical_scroll_top(), old_anchor);
            click(window, cx, follow.bounds.center());
            draw(window, cx);
            assert!(scroll.is_following_tail());
        }
        let published = publish(
            fixture,
            json!({"state":"reply","text":FINAL}),
            "completed",
            tools("succeeded"),
            Value::Null,
        );
        fixture.lock().unwrap().disconnect = false;
        let final_reply =
            wait_for_paint(window, cx, PaintedKind::Reply, "约 712 美元，已核对").await;
        assert!(final_reply.text.ends_with("**保留星号**"));
        assert!(
            fixture
                .lock()
                .unwrap()
                .first_read
                .as_ref()
                .unwrap()
                .starts_with("GET /v1/results/replay-60?"),
            "pending input must precede the 49 unchecked history rows on reopen"
        );
        assert_eq!(
            draw(window, cx)
                .iter()
                .filter(|paint| paint.kind == PaintedKind::Reply
                    && paint.text.contains("约 712 美元，已核对"))
                .count(),
            1
        );
        assert!(scroll.is_following_tail());
        if legacy && round != 0 {
            samples[0].push(published.elapsed().as_secs_f64() * 1000.);
        }
    }
    let labels = if legacy {
        ["legacy_final", ""]
    } else {
        ["tool", "preview"]
    };
    for (label, times) in labels
        .into_iter()
        .zip(samples)
        .filter(|(label, _)| !label.is_empty())
    {
        assert_eq!(times.len(), SAMPLES);
        let mut ordered = times.clone();
        ordered.sort_by(f64::total_cmp);
        println!(
            "{label} n={} p95_ms={:.3} raw_ms={}",
            times.len(),
            ordered[28],
            times
                .iter()
                .map(|sample| format!("{sample:.3}"))
                .collect::<Vec<_>>()
                .join(",")
        );
    }
    if legacy {
        println!("verified ordinary scoped final results and display-only bold");
    } else {
        println!(
            "verified tool expansion and collapse, drag selection through growth, old-message anchor, disconnect, jump to tail, and one authoritative final body"
        );
    }
}

pub(crate) fn run() {
    let args = std::env::args().collect::<Vec<_>>();
    let capture = args
        .iter()
        .find_map(|arg| arg.strip_prefix("--capture="))
        .map(std::path::PathBuf::from);
    #[cfg(not(feature = "replay-gpu"))]
    assert!(
        capture.is_none(),
        "--capture requires --features replay-gpu"
    );
    #[cfg(feature = "replay-gpu")]
    if let Some(output) = &capture {
        std::fs::create_dir(output).expect("new screenshot directory");
    }
    let legacy = args.iter().any(|arg| arg == "--legacy");
    let narrow = args.iter().any(|arg| arg == "--narrow");
    let (width, height) = if narrow { (912., 624.) } else { (1184., 784.) };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = Client::local_replay_client(listener.local_addr().unwrap().port());
    let fixture = Arc::new(Mutex::new(Fixture {
        input: 60,
        result: Value::Null,
        disconnect: false,
        legacy,
        first_read: None,
    }));
    let server_fixture = fixture.clone();
    std::thread::spawn(move || serve_fixture(listener, server_fixture));
    Application::with_platform(gpui_platform::current_platform(true))
        .with_assets(Assets)
        .run(move |cx| {
            ely_core::init(cx).unwrap();
            cx.text_system()
                .add_fonts(vec![Cow::Borrowed(include_bytes!(
                    "../../assets/Geist.ttf"
                ))])
                .unwrap();
            Theme::set_mode_now(Mode::Light, cx);
            Theme::update(cx, |theme| theme.font_family = "Geist".into());
            cx.set_global(Frame::default());
            let handle = cx
                .open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                            point(px(0.), px(0.)),
                            size(px(width), px(height)),
                        ))),
                        show: false,
                        focus: false,
                        ..Default::default()
                    },
                    |window, cx| {
                        cx.new(|cx| {
                            let mut app = Desktop::empty(window, cx);
                            app.add_session(
                                "固定 Session 回放".into(),
                                super::SessionOrigin::Online(client, SESSION),
                                window,
                                cx,
                            );
                            let session = &mut app.sessions[0];
                            session.chart = Some(Desktop::create_chart(Chart::example(), None, cx));
                            session.ready = true;
                            for input in 1..50 {
                                session
                                    .conversation
                                    .merge(history_message(input, json!({"state":"no_reply"})));
                            }
                            app.start_result_refresh(cx);
                            app
                        })
                    },
                )
                .unwrap();
            cx.spawn(async move |cx| {
                replay(handle, cx, &fixture, legacy, capture.as_deref()).await;
                // Stop the headless loop without starting the AppKit desktop run loop.
                std::process::exit(0);
            })
            .detach();
        });
}
