mod annotation;
mod api;
mod chart;
mod desktop;
mod launch;

use core_graphics::{geometry::CGRect, window};
use gpui::*;
use objc2::{msg_send, runtime::AnyObject};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{path::Path, time::Duration};

fn capture(win: &Window, path: &Path) {
    let RawWindowHandle::AppKit(view) = HasWindowHandle::window_handle(win).unwrap().as_raw()
    else {
        panic!("expected AppKit")
    };
    // SAFETY: The borrowed GPUI window owns this live NSView on the main thread.
    let number: isize = unsafe {
        let view = &*view.ns_view.as_ptr().cast::<AnyObject>();
        let window: *mut AnyObject = msg_send![view, window];
        msg_send![window, windowNumber]
    };
    let image = window::create_image(
        CGRect::new(&Default::default(), &Default::default()),
        window::kCGWindowListOptionIncludingWindow,
        number.try_into().unwrap(),
        window::kCGWindowImageBoundsIgnoreFraming | window::kCGWindowImageBestResolution,
    )
    .expect("own window capture");
    assert_eq!(image.bits_per_pixel(), 32);
    let data = image.data();
    let mut pixels = Vec::new();
    for row in data.bytes().chunks_exact(image.bytes_per_row()) {
        for p in row[..image.width() * 4].as_chunks::<4>().0 {
            pixels.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
        }
    }
    image::save_buffer(
        path,
        &pixels,
        image.width() as u32,
        image.height() as u32,
        image::ColorType::Rgba8,
    )
    .unwrap();
}

fn input(cmd: &str, window: &mut Window, cx: &mut App) {
    let mut args = cmd.split(',');
    let action = args.next().unwrap();
    if action == "key" {
        assert!(window.dispatch_keystroke(
            match args.next().unwrap() {
                "enter" => Keystroke::parse("enter").unwrap(),
                text => Keystroke {
                    key: "a".into(),
                    key_char: Some(text.into()),
                    modifiers: Modifiers::default()
                },
            },
            cx
        ));
        return;
    }
    let mut value = || args.next().unwrap().parse::<f32>().unwrap();
    let position = point(px(value()), px(value()));
    let button = MouseButton::Left;
    if action == "resize" {
        window.resize(size(position.x, position.y));
        return;
    }
    if matches!(action, "scroll" | "hscroll" | "wheel") {
        let delta = value();
        let delta = match action {
            "hscroll" => ScrollDelta::Pixels(point(px(delta), px(0.))),
            "wheel" => ScrollDelta::Lines(point(0., delta)),
            _ => ScrollDelta::Pixels(point(px(0.), px(delta))),
        };
        window.dispatch_event(
            PlatformInput::Scroll(ScrollEvent {
                position,
                delta,
                ..Default::default()
            }),
            cx,
        );
        return;
    }
    if action == "pinch" {
        window.dispatch_event(
            PlatformInput::Pinch(PinchEvent {
                position,
                delta: value(),
                ..Default::default()
            }),
            cx,
        );
        return;
    }
    window.dispatch_event(
        PlatformInput::MouseMove(MouseMoveEvent {
            position,
            pressed_button: matches!(action, "drag" | "up").then_some(button),
            ..Default::default()
        }),
        cx,
    );
    let click_count = if action == "double" { 2 } else { 1 };
    if matches!(action, "down" | "click" | "double") {
        window.dispatch_event(
            PlatformInput::MouseDown(MouseDownEvent {
                button,
                position,
                click_count,
                ..Default::default()
            }),
            cx,
        );
    }
    if matches!(action, "up" | "click" | "double") {
        window.dispatch_event(
            PlatformInput::MouseUp(MouseUpEvent {
                button,
                position,
                click_count,
                ..Default::default()
            }),
            cx,
        );
    }
}

fn main() {
    assert!(
        std::env::var_os("HRAFN_DESKTOP_SESSIONS").is_none(),
        "window example is offline only"
    );
    let mut args = std::env::args().skip(1);
    let output = std::path::PathBuf::from(args.next().expect("new screenshot directory"));
    std::fs::create_dir(&output).unwrap();
    launch::run(move |h, cx| {
        let handle: AnyWindowHandle = h.into();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(850)).await;
            for command in args {
                cx.background_executor().timer(Duration::from_millis(160)).await;
                if let Some((action,text))=command.split_once(',').filter(|(a,_)|matches!(*a,"mark"|"commit")) {
                    use objc2_foundation::{NSRange,NSString,NSNotFound};
                    let view=handle.update(cx,|_,w,_| {
                        let RawWindowHandle::AppKit(h)=HasWindowHandle::window_handle(w).unwrap().as_raw() else {unreachable!()};
                        // SAFETY: Retain GPUI's NSView until the following synchronous IME callback returns.
                        unsafe {objc2::rc::Retained::<AnyObject>::retain(h.ns_view.as_ptr().cast()).unwrap()}
                    }).unwrap();
                    let replacement=NSRange::new(NSNotFound as usize,0);
                    let selected=NSRange::new(text.encode_utf16().count(),0);
                    let value=NSString::from_str(text);
                    // SAFETY: GPUI's AppKit view implements NSTextInputClient. Call outside the GPUI update.
                    unsafe {
                        if action=="mark" { let _:()=msg_send![&*view,setMarkedText:&*value,selectedRange:selected,replacementRange:replacement]; }
                        else { let _:()=msg_send![&*view,insertText:&*value,replacementRange:replacement]; }
                    }
                    continue;
                }
                handle.update(cx,|_,w,cx| {
                    if let Some(name)=command.strip_prefix("shot,") {capture(w,&output.join(format!("{name}.png")));}
                    else {input(&command,w,cx);}
                }).unwrap();
            }
            cx.update(|cx|cx.quit());
        }).detach();
    });
}
