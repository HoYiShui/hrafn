use hrafn_client::annotation::Annotation;
use hrafn_client::chart::{Chart, Command, Input, Layout};
use serde_json::json;
use std::{fs, mem::size_of_val, path::Path, time::Instant};
use tiny_skia::Pixmap;

const HOUR: i64 = 3_600_000;
const START: i64 = 480_000 * HOUR;
const ANCHOR: i64 = START + 44 * HOUR;
const LIGHT: u32 = 0xfafbfaff;
const DARK: u32 = 0x151922ff;

fn candles() -> Input {
    // Twenty warm-up slots, one missing hour in the visible window.
    let bars: Vec<_> = (-20_i64..80)
        .filter(|&i| i != 36)
        .map(|i| {
            let price = |k: i64| 3470 + (k.rem_euclid(24) - 12).abs() * 3 - 18 + k.rem_euclid(5);
            let (open, close) = (price(i), price(i + 1));
            json!({
                "open_time_ms": START + i * HOUR, "close_time_ms": START + (i + 1) * HOUR,
                "open": open.to_string(), "close": close.to_string(), "volume": "12",
                "high": (open.max(close) + 3).to_string(), "low": (open.min(close) - 3).to_string()
            })
        })
        .collect();
    Input::Candles {
        page: serde_json::from_value(json!({
            "kind":"candles", "instrument":"ETH", "venue":"hyperliquid", "network":"MAINNET",
            "basis":"perpetual_trade_ohlcv", "instrument_type":"perpetual", "interval":"1h",
            "as_of_ms":START + 80 * HOUR, "status":"current", "forming_excluded":false,
            "missing_count":1, "candles":bars
        }))
        .unwrap(),
        width: 800.,
        height: 400.,
        scale: Some(1.),
        generation: 1,
    }
}

#[path = "../examples/support/render.rs"]
mod renderer;
fn replay(layout: Layout, commands: &[Command], background: u32) -> Pixmap {
    renderer::render(layout, commands, background, 1.)
}

fn assert_geometry(chart: &Chart, anchor_x: f32, y: f32) {
    let l = chart.layout.unwrap();
    let commands = &chart.commands;
    assert!(commands.windows(2).all(|w| w[0].layer <= w[1].layer));
    for c in commands {
        for (x, y) in [(c.x1, c.y1), (c.x2, c.y2)] {
            assert!(
                (0.0..=l.width).contains(&x) && (0.0..=l.height).contains(&y),
                "{c:?}"
            );
        }
    }
    let gap_x = l.x(START + 36 * HOUR);
    assert!(commands.iter().any(|c| c.layer == 0
        && c.kind == 2
        && c.y1 == 0.
        && c.y2 == l.height
        && c.x1 < gap_x
        && gap_x < c.x2));
    assert!(
        commands
            .iter()
            .any(|c| c.layer == 0 && c.y2 < l.height && c.y2 > c.y1)
    );
    assert!(commands.iter().any(|c| c.layer == 1));
    assert!(
        commands
            .iter()
            .filter(|c| c.layer == 1)
            .all(|c| c.x2 < gap_x || c.x1 > gap_x)
    );
    let mut overlay = commands.iter().filter(|c| c.layer >= 2);
    let line = overlay.next().unwrap();
    assert_eq!(
        (line.kind, line.layer),
        (1, if chart.is_dragging() { 3 } else { 2 })
    );
    assert_eq!((line.x1, line.x2), (0., l.width));
    assert!((line.y1 - y).abs() < 0.001 && (line.y2 - y).abs() < 0.001);
    assert!(line.width > 0. && line.hit((80., y + 2.), 3.) && !line.hit((80., y + 5.), 3.));
    if chart.selection().is_some() {
        let grip = overlay.next().unwrap();
        assert_eq!((grip.kind, grip.layer), (2, 3));
        assert!(((grip.x1 + grip.x2) / 2. - anchor_x).abs() < 0.001);
        assert!(((grip.y1 + grip.y2) / 2. - y).abs() < 0.001);
    }
    assert!(overlay.next().is_none());
}

struct Evidence {
    dir: std::path::PathBuf,
    rows: String,
}

impl Evidence {
    fn record_frame(
        &mut self,
        chart: &Chart,
        name: &str,
        background: u32,
        update_ns: u128,
        save: bool,
    ) -> Pixmap {
        let layout = chart.layout.unwrap();
        let commands = chart.commands.as_slice();
        let start = Instant::now();
        let image = replay(layout, commands, background);
        let replay_ns = start.elapsed().as_nanos();
        let png_bytes = if save {
            let png = image.encode_png().unwrap();
            fs::write(self.dir.join(format!("{name}.png")), &png).unwrap();
            png.len().to_string()
        } else {
            String::new()
        };
        self.rows.push_str(&format!(
            "{name},{},{},{},{},{},{},{update_ns},{replay_ns},{png_bytes}\n",
            chart.version,
            image.width(),
            image.height(),
            commands.len(),
            size_of_val(commands),
            image.data().len()
        ));
        image
    }
}

fn update(chart: &mut Chart, input: Input) -> u128 {
    let start = Instant::now();
    let edit = chart.update(input).unwrap();
    let ns = start.elapsed().as_nanos();
    assert!(edit.is_none());
    ns
}

#[test]
fn replay_chart_frames_offscreen() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join(".local/evidence/offscreen");
    fs::create_dir_all(&dir).unwrap();
    let mut evidence = Evidence {
        dir,
        rows: "scenario,version,width,height,commands,command_bytes,rgba_bytes,update_ns,replay_ns,png_bytes\n".into(),
    };
    let mut chart = Chart::default();
    update(&mut chart, candles());
    let layout = Layout {
        width: 800.,
        height: 400.,
        low: "3420.5".parse().unwrap(),
        high: "3520.5".parse().unwrap(),
        start_ms: START,
        end_ms: START + 80 * HOUR,
    };
    update(&mut chart, Input::Layout(layout));
    update(
        &mut chart,
        Input::Line {
            id: "support".into(),
            revision: 1,
            price: "3470.5".parse().unwrap(),
            start_ms: ANCHOR,
        },
    );
    let frame = chart.version;
    let ns = update(
        &mut chart,
        Input::Select {
            frame,
            x: 80.,
            y: 205.,
            tolerance: 3.,
        },
    );
    assert!(chart.selection().is_none());
    assert_geometry(&chart, 440., 200.);
    let light = evidence.record_frame(&chart, "light", LIGHT, ns, true);
    let dark = evidence.record_frame(&chart, "dark", DARK, ns, true);
    assert_ne!(light.pixel(1, 1), dark.pixel(1, 1));
    assert_ne!(light.pixel(360, 1), light.pixel(1, 1));
    assert_ne!(dark.pixel(1, 200), dark.pixel(1, 1));
    let old_frame = chart.version;
    let ns = update(
        &mut chart,
        Input::Layout(Layout {
            width: 320.,
            ..layout
        }),
    );
    assert_geometry(&chart, 176., 200.);
    evidence.record_frame(&chart, "narrow", DARK, ns, true);
    let ns = update(
        &mut chart,
        Input::Pinch {
            x: 160.,
            y: 200.,
            scale: 2.,
            axis: None,
        },
    );
    let zoom = chart.layout.unwrap();
    assert_eq!(
        (zoom.start_ms, zoom.end_ms),
        (START + 20 * HOUR, START + 60 * HOUR)
    );
    assert_eq!((zoom.low.as_f64(), zoom.high.as_f64()), (3445.5, 3495.5));
    assert_geometry(&chart, 192., 200.);
    let zoomed = evidence.record_frame(&chart, "zoom", DARK, ns, true);
    let begin = |frame| Input::BeginDrag {
        frame,
        x: 80.,
        y: 200.,
        tolerance: 3.,
    };
    let frame = chart.version;
    let before = chart.commands.clone();
    assert_eq!(chart.update(begin(old_frame)).unwrap_err(), "stale_frame");
    assert_eq!(chart.version, frame);
    assert_eq!(chart.commands, before);
    assert!(!chart.is_dragging() && chart.selection().is_none());
    let ns = update(
        &mut chart,
        Input::Select {
            frame,
            x: 80.,
            y: 202.,
            tolerance: 3.,
        },
    );
    assert_eq!(chart.selected_id(), Some("support"));
    assert_geometry(&chart, 192., 200.);
    let selected = evidence.record_frame(&chart, "selected", DARK, ns, true);
    assert_ne!(selected.pixel(192, 198), zoomed.pixel(192, 198));
    let original = chart.items.clone();
    let frame = chart.version;
    update(&mut chart, begin(frame));
    for i in 1..=30 {
        let y = 200. + 4. * i as f32;
        let ns = update(&mut chart, Input::Drag { x: 80., y });
        assert!(chart.is_dragging());
        assert_eq!(chart.items, original);
        assert_geometry(&chart, 192., y);
        let image = evidence.record_frame(&chart, &format!("preview-{i:02}"), DARK, ns, i == 30);
        assert_eq!(image.pixel(192, y as u32), selected.pixel(192, 200));
    }
    let ns = update(&mut chart, Input::Cancel);
    assert!(!chart.is_dragging());
    assert_eq!(chart.items, original);
    let cancelled = evidence.record_frame(&chart, "cancel", DARK, ns, true);
    assert_eq!(selected.data(), cancelled.data());
    let mut current_y = 200.;
    for i in 1..=30 {
        let before = chart.items[0].clone();
        let frame = chart.version;
        let y = if i % 2 == 1 { 208. } else { 200. };
        update(
            &mut chart,
            Input::BeginDrag {
                frame,
                x: 80.,
                y: current_y,
                tolerance: 3.,
            },
        );
        update(&mut chart, Input::Drag { x: 80., y });
        current_y = y;
        let op_id = format!("drag-{i:02}");
        let input = Input::EndDrag {
            op_id: op_id.clone(),
        };
        let start = Instant::now();
        let edit = chart.update(input).unwrap().unwrap();
        let ns = start.elapsed().as_nanos();
        assert_eq!(edit.op_id, op_id);
        assert_eq!(edit.before, before);
        let price = if i % 2 == 1 { "3469.5" } else { "3470.5" };
        assert_eq!(
            edit.annotation,
            Annotation::Horizontal {
                start_ms: ANCHOR,
                price: price.parse().unwrap()
            }
        );
        assert_eq!(chart.items[0].annotation, edit.annotation);
        assert!(!chart.is_dragging());
        assert_geometry(&chart, 192., y);
        evidence.record_frame(&chart, &op_id, DARK, ns, i == 30);
    }
    fs::write(evidence.dir.join("frames.csv"), evidence.rows).unwrap();
}
