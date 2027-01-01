use crate::{
    annotation::{Annotation, Direction, HOUR, Price},
    api::Discussion,
    desktop::Desktop,
    input,
};
use gpui::*;
use std::{
    cell::{Cell, RefCell},
    future::{Future, poll_fn},
    path::Path,
    pin::pin,
    rc::Rc,
    task::{Poll, Waker},
    time::{Duration, Instant},
};

pub(super) const MARK: Annotation = Annotation::Position(crate::annotation::Position {
    direction: Direction::Long,
    start_ms: 1_735_689_600_000 - 22 * HOUR,
    end_ms: 1_735_689_600_000 - 14 * HOUR,
    entry: Price::from_dollars(96_680),
    take_profit: Price::from_dollars(97_050),
    stop_loss: Price::from_dollars(96_495),
});

#[derive(Clone, Copy, Debug)]
struct PlotFrame {
    painted_at: Instant,
    bounds: Bounds<Pixels>,
    mark: Option<Annotation>,
    line: Option<Price>,
}

thread_local! {
    static PLOT: Cell<Option<PlotFrame>> = const { Cell::new(None) };
    static FRAME_WAKER: RefCell<Option<Waker>> = const { RefCell::new(None) };
    static CHAT_ANCHOR: Cell<Option<(usize, Pixels)>> = const { Cell::new(None) };
    static NAVIGATION_TITLE: RefCell<Option<String>> = const { RefCell::new(None) };
    static DRAFT_DISCUSSION: RefCell<Option<Discussion>> = const { RefCell::new(None) };
}

thread_local! {
    static BUTTONS: RefCell<std::collections::BTreeMap<String, Point<Pixels>>> = RefCell::new(Default::default());
}

pub(super) fn record_button(id: &str, children: &[Bounds<Pixels>], window: &Window) {
    if let Some(child) = children.first() {
        let center = child.center();
        if window.content_mask().bounds.contains(&center) {
            BUTTONS.with_borrow_mut(|map| map.insert(id.to_owned(), center));
        }
    }
}

pub(super) fn record_navigation_title_for_tests(title: &str) {
    NAVIGATION_TITLE.replace(Some(title.to_owned()));
}

pub(super) fn assert_navigation_title_for_tests(expected: &str) {
    NAVIGATION_TITLE.with_borrow(|title| {
        assert_eq!(
            title.as_deref(),
            Some(expected),
            "rendered navigation title"
        );
    });
}

pub(super) fn visible_controls(prefix: &str) -> Vec<String> {
    BUTTONS.with_borrow(|map| {
        map.keys()
            .filter(|id| id.starts_with(prefix))
            .cloned()
            .collect()
    })
}

pub(super) fn assert_button_absent_for_tests(id: &str) {
    BUTTONS.with_borrow(|map| assert!(!map.contains_key(id), "Unexpected visible button {id}"));
}

pub(super) fn control_center(id: &str) -> Point<Pixels> {
    BUTTONS.with_borrow(|map| {
        *map.get(id)
            .unwrap_or_else(|| panic!("No visible button {id}. Painted controls: {:?}", map.keys()))
    })
}

pub(super) fn click_button(id: &str, count: usize, window: &mut Window, cx: &mut App) {
    let point = control_center(id);
    let command = format!("click,{},{}", f32::from(point.x), f32::from(point.y));
    for _ in 0..count {
        input(&command, window, cx);
    }
}

pub(super) fn assert_plot_bounds(left: Pixels, right: Pixels) {
    let frame = PLOT.get().expect("chart has painted");
    assert!(frame.mark.is_none(), "expected the current chart");
    assert_eq!(frame.bounds.left(), left, "painted plot left edge");
    assert_eq!(frame.bounds.right(), right, "painted plot right edge");
}

pub(super) fn assert_painted_snapshot(mark: Annotation) {
    assert_eq!(
        PLOT.get().and_then(|frame| frame.mark),
        Some(mark),
        "painted historical annotation"
    );
}

pub(super) fn assert_draft_discussion(discussion: Discussion, expected: &str) {
    let levels: Vec<_> = discussion
        .annotations
        .iter()
        .map(|mark| match *mark {
            Annotation::Horizontal { price, .. } => format!("horizontal:{price}"),
            Annotation::Position(p) => {
                let direction = match p.direction {
                    Direction::Long => "long",
                    Direction::Short => "short",
                };
                format!("{direction}:{}:{}:{}", p.entry, p.take_profit, p.stop_loss)
            }
            _ => panic!("unexpected drawing in draft: {mark:?}"),
        })
        .collect();
    assert_eq!(
        levels.join("/"),
        expected,
        "draft annotation types, prices, and order"
    );
    assert_eq!(
        discussion,
        Discussion::btc(1_735_689_600_000, discussion.annotations.clone())
    );
    DRAFT_DISCUSSION.replace(Some(discussion));
}

pub(super) fn assert_sent_discussion(discussion: &Discussion) {
    DRAFT_DISCUSSION.with_borrow(|draft| {
        assert_eq!(
            Some(discussion),
            draft.as_ref(),
            "sent discussion must match the draft snapshot"
        );
    });
}

pub(super) trait ReplayScroll {
    fn replay_anchor(&self) -> (usize, Pixels);
}

impl ReplayScroll for ScrollHandle {
    fn replay_anchor(&self) -> (usize, Pixels) {
        let (item, offset) = self.logical_scroll_top();
        (item, -offset)
    }
}

impl ReplayScroll for ListState {
    fn replay_anchor(&self) -> (usize, Pixels) {
        let offset = self.logical_scroll_top();
        (offset.item_ix, offset.offset_in_item)
    }
}

pub(super) fn assert_chat_anchor(scroll: &impl ReplayScroll, expected: &str) {
    let anchor = scroll.replay_anchor();
    match expected {
        "save" => {
            assert!(anchor.0 > 0, "the replay must scroll off the first row");
            CHAT_ANCHOR.set(Some(anchor));
        }
        "same" => {
            let saved = CHAT_ANCHOR.get().unwrap();
            assert_eq!(anchor.0, saved.0, "top conversation row");
            assert!(
                (anchor.1 - saved.1).abs() <= px(1.),
                "scroll offset {anchor:?}, expected {saved:?}"
            );
        }
        _ => panic!("expected save or same"),
    }
}

fn wake_frame_waiter() {
    if let Some(waker) = FRAME_WAKER.take() {
        waker.wake();
    }
}

pub(super) fn plot_probe(
    measured: Bounds<Pixels>,
    mark: Option<Annotation>,
    located: bool,
    line: Option<Price>,
) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |bounds, _, _, _| {
            if located && bounds == measured {
                PLOT.set(Some(PlotFrame {
                    painted_at: Instant::now(),
                    bounds,
                    mark,
                    line,
                }));
                wake_frame_waiter();
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

async fn wait_for<T>(cx: &AsyncApp, stage: &str, mut read: impl FnMut() -> Option<T>) -> T {
    let mut timeout = pin!(cx.background_executor().timer(Duration::from_secs(5)));
    poll_fn(|task| {
        if let Some(value) = read() {
            return Poll::Ready(value);
        }
        assert!(
            timeout.as_mut().poll(task).is_pending(),
            "{stage}: replay timed out, last drawn plot: {:?}",
            PLOT.get()
        );
        FRAME_WAKER.replace(Some(task.waker().clone()));
        Poll::Pending
    })
    .await
}

pub(super) async fn wait_for_frame(handle: AnyWindowHandle, cx: &mut AsyncApp) {
    let arrived = Rc::new(Cell::new(false));
    let callback = arrived.clone();
    handle
        .update(cx, |_, window, _| {
            window.on_next_frame(move |_, _| {
                callback.set(true);
                wake_frame_waiter();
            });
        })
        .unwrap();
    wait_for(cx, "next window frame", || arrived.get().then_some(())).await;
}

pub(super) async fn prepare_frame(handle: AnyWindowHandle, cx: &mut AsyncApp, gpu: bool) {
    if gpu {
        // Let AppKit deliver resize and input callbacks before forcing the next scene.
        cx.background_executor()
            .timer(Duration::from_millis(16))
            .await;
        handle
            .update(cx, |_, window, cx| {
                BUTTONS.with_borrow_mut(|map| map.clear());
                NAVIGATION_TITLE.replace(None);
                window.refresh();
                window.draw(cx).clear(cx);
            })
            .unwrap();
    } else {
        // Rebuild hit targets for this frame, including controls removed by a reveal.
        handle
            .update(cx, |_, window, _| {
                BUTTONS.with_borrow_mut(|map| map.clear());
                NAVIGATION_TITLE.replace(None);
                window.refresh();
            })
            .unwrap();
        wait_for_frame(handle, cx).await;
    }
}

#[cfg(feature = "replay-gpu")]
pub(super) async fn save_gpu_frame(
    handle: AnyWindowHandle,
    cx: &mut AsyncApp,
    path: std::path::PathBuf,
) {
    let frame = handle
        .update(cx, |_, window, _| {
            window.render_to_image().expect("GPUI GPU frame")
        })
        .unwrap();
    // PNG encoding is CPU work. Let AppKit and the Core polling tasks keep
    // running while the captured frame is written, then acknowledge the shot.
    cx.background_executor()
        .spawn(async move {
            use image::{
                ExtendedColorType, ImageEncoder,
                codecs::png::{CompressionType, FilterType, PngEncoder},
            };
            use std::{
                fs::File,
                io::{BufWriter, Write},
            };

            let (width, height) = frame.dimensions();
            let mut file = BufWriter::new(File::create(path)?);
            PngEncoder::new_with_quality(&mut file, CompressionType::Fast, FilterType::Sub)
                .write_image(frame.as_raw(), width, height, ExtendedColorType::Rgba8)?;
            file.flush().map_err(image::ImageError::from)
        })
        .await
        .expect("save GPUI GPU frame");
}

async fn wait_for_plot(
    cx: &AsyncApp,
    since: Instant,
    mark: Option<Annotation>,
    split: bool,
) -> PlotFrame {
    let stage = if mark.is_some() {
        "open snapshot"
    } else {
        "restore current chart"
    };
    wait_for(cx, stage, || {
        PLOT.get().filter(|frame| {
            frame.painted_at >= since
                && frame.mark == mark
                && (frame.bounds.left() > px(600.)) == split
        })
    })
    .await
}

fn click(handle: AnyWindowHandle, cx: &mut AsyncApp, x: f32, y: f32) -> Instant {
    handle
        .update(cx, |_, window, cx| {
            input(&format!("click,{x},{y}"), window, cx).unwrap()
        })
        .unwrap()
}

/// Visible GPUI window only. Every sample must paint the next preview before
/// the driver dispatches another move. No forced draw or PNG in the timed path.
pub(super) async fn measure_line_drag_for_tests(
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
    output: &Path,
    x: f32,
    y: f32,
) {
    let start = PLOT.get().expect("chart must be painted");
    let initial = start.line.expect("select a horizontal drawing first");
    let mut rows = Vec::with_capacity(36);
    let mut previous = None;
    for i in 0..=35 {
        let command = format!(
            "{},{x},{}",
            if i == 0 { "down" } else { "drag" },
            y + 3. * i as f32
        );
        let sent = window
            .update(cx, |_, w, cx| {
                let sent = Instant::now();
                input(&command, w, cx);
                sent
            })
            .unwrap();
        let frame = wait_for(cx, "horizontal drag paint", || {
            PLOT.get()
                .filter(|p| p.painted_at >= sent && p.bounds == start.bounds && p.line.is_some())
        })
        .await;
        if let Some(last) = previous {
            rows.push((
                i,
                frame.line.unwrap(),
                (frame.painted_at - sent).as_nanos(),
                frame.painted_at.duration_since(last).as_nanos(),
            ));
        }
        previous = Some(frame.painted_at);
    }
    let end = rows.last().unwrap().1;
    assert_ne!(initial, end, "gesture did not move the selected line");
    window
        .update(cx, |_, w, cx| {
            input(&format!("up,{x},{}", y + 105.), w, cx);
        })
        .unwrap();
    let mut csv = String::from("move,price,dispatch_to_paint_ns,paint_interval_ns\n");
    for (i, price, elapsed, interval) in rows {
        csv.push_str(&format!("{i},{price},{elapsed},{interval}\n"));
    }
    std::fs::write(output.join("drag.csv"), csv).unwrap();
    println!("DRAG {initial} {end}");
}

pub(super) async fn benchmark(
    handle: WindowHandle<Desktop>,
    cx: &mut AsyncApp,
    mode: &str,
    output: &Path,
) {
    let split = match mode {
        "split" => true,
        "baseline" => false,
        _ => panic!("bench expects split or baseline"),
    };
    let window: AnyWindowHandle = handle.into();
    handle
        .update(cx, |app, window, cx| {
            assert_eq!(window.viewport_size(), size(px(1184.), px(784.)));
            app.seed_snapshot_for_replay(cx);
        })
        .unwrap();
    wait_for_frame(window, cx).await;
    wait_for_frame(window, cx).await;
    window
        .update(cx, |_, window, _| {
            crate::capture(window, &output.join("ready.png"))
        })
        .unwrap();

    let mut samples = Vec::with_capacity(30);
    for repetition in 0..35 {
        let (attachment_x, attachment_y) = if split { (360., 146.) } else { (382., 156.) };
        let start = click(window, cx, attachment_x, attachment_y);
        let frame = wait_for_plot(cx, start, Some(MARK), split).await;
        if repetition >= 5 {
            samples.push((frame.painted_at - start).as_secs_f64() * 1000.);
        }

        let (restore_x, restore_y) = if split { (836., 110.) } else { (1087., 94.) };
        let restore = click(window, cx, restore_x, restore_y);
        wait_for_plot(cx, restore, None, split).await;
        if !split {
            click(window, cx, 1050., 32.);
            wait_for_frame(window, cx).await;
            wait_for_frame(window, cx).await;
        }
    }
    let mut sorted = samples.clone();
    sorted.sort_by(f64::total_cmp);
    let p95 = sorted[(sorted.len() * 95).div_ceil(100) - 1];
    let csv: String = samples
        .iter()
        .enumerate()
        .map(|(i, ms)| format!("{},{ms:.3}\n", i + 1))
        .collect();
    std::fs::write(
        output.join("click-to-paint.csv"),
        format!("click,milliseconds\n{csv}"),
    )
    .unwrap();
    println!(
        "{mode} 1184x784, 5 warmups, 30 successful clicks, p95 {p95:.3} ms, range {:.3}–{:.3} ms",
        sorted[0], sorted[29]
    );
}
