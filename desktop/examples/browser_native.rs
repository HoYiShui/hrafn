#[cfg(target_os = "macos")]
#[path = "../src/desktop/browser/mac.rs"]
mod mac;

#[cfg(target_os = "macos")]
mod smoke {
    use std::{
        cell::RefCell,
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        rc::Rc,
        time::{Duration, Instant},
    };

    use block2::RcBlock;
    use gpui::{prelude::FluentBuilder, *};
    use objc2::{MainThreadOnly, rc::Retained, runtime::AnyObject};
    use objc2_app_kit::NSView;
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::{WKContentWorld, WKWebView};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    use super::mac::{NativeTab, Profile, Surface};

    struct Harness {
        tabs: [Rc<NativeTab>; 3],
        active: Option<usize>,
        popup: bool,
        offset: Pixels,
        focus: FocusHandle,
    }

    impl Render for Harness {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let focus = self.focus.clone();
            div()
                .size_full()
                .relative()
                .flex()
                .flex_col()
                .bg(rgb(0x183059))
                .child(
                    div()
                        .h(px(50.))
                        .track_focus(&self.focus)
                        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                            window.focus(&focus, cx);
                        })
                        .child("GPUI host"),
                )
                .child(div().relative().flex_1().min_h_0().overflow_hidden().child(
                    div().absolute().size_full().left(self.offset).children(
                        self.active.filter(|_| !self.popup).map(|index| Surface {
                            id: ("native-smoke-page", index).into(),
                            tab: self.tabs[index].clone(),
                        }),
                    ),
                ))
                .when(self.popup, |root| {
                    root.child(deferred(
                        div()
                            .absolute()
                            .inset_0()
                            .occlude()
                            .bg(rgb(0x00aa55))
                            .child("GPUI modal above the page"),
                    ))
                })
        }
    }

    pub fn run() {
        std::panic::set_hook(Box::new(|info| {
            eprintln!("{info}");
            std::process::exit(1);
        }));
        let base = start_server();
        gpui_platform::application().run(move |cx| {
            let window = cx
                .open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                            None,
                            size(px(680.), px(520.)),
                            cx,
                        ))),
                        titlebar: Some(TitlebarOptions {
                            title: Some("Hrafn · browser native smoke".into()),
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                    |window, cx| {
                        cx.new(|cx| {
                            let session = Profile::new();
                            let other_session = Profile::new();
                            Harness {
                                tabs: [
                                    NativeTab::new(window, &session).unwrap(),
                                    NativeTab::new(window, &session).unwrap(),
                                    NativeTab::new(window, &other_session).unwrap(),
                                ],
                                active: Some(0),
                                popup: false,
                                offset: px(0.),
                                focus: cx.focus_handle(),
                            }
                        })
                    },
                )
                .unwrap();
            cx.activate(true);
            cx.spawn(async move |cx| {
                check(window, &base, cx).await;
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
    }

    async fn check(handle: WindowHandle<Harness>, base: &str, cx: &mut AsyncApp) {
        let mut views = Vec::new();
        let (tabs, parent) = handle
            .update(cx, |harness, window, _| {
                let RawWindowHandle::AppKit(raw) =
                    HasWindowHandle::window_handle(window).unwrap().as_raw()
                else {
                    unreachable!()
                };
                let parent =
                    unsafe { Retained::<NSView>::retain(raw.ns_view.as_ptr().cast()) }.unwrap();
                for view in parent.subviews().iter() {
                    if let Ok(view) = view.downcast::<WKWebView>() {
                        views.push(view);
                    }
                }
                (harness.tabs.clone(), parent)
            })
            .unwrap();
        assert_eq!(views.len(), tabs.len());
        tabs[0].load(&format!("{base}/a")).unwrap();
        wait(cx, || {
            tabs[0].page().title == "Page A" && !tabs[0].page().loading
        })
        .await;
        wait(cx, || !views[0].isHidden()).await;
        assert!(views[0].frame().size.height > 300.);
        assert_eq!(
            eval(&views[0], "document.body.innerText.split('\\n')[0]", cx).await,
            "Quoted words from page A"
        );
        cx.background_executor()
            .timer(Duration::from_millis(250))
            .await;
        print_capture(&parent, "fixture A", [204, 0, 34]);
        println!("PASS real WebKit HTTP page, DOM and GPUI mount bounds");

        let native_window = parent.window().unwrap();
        assert!(native_window.makeFirstResponder(Some(&views[0])));
        assert!(page_has_focus(&views[0]));
        handle
            .update(cx, |harness, window, cx| {
                window.dispatch_event(
                    PlatformInput::MouseDown(MouseDownEvent {
                        button: MouseButton::Left,
                        position: point(px(30.), px(20.)),
                        modifiers: Modifiers::default(),
                        click_count: 1,
                        first_mouse: false,
                    }),
                    cx,
                );
                assert!(harness.focus.is_focused(window));
            })
            .unwrap();
        assert!(!page_has_focus(&views[0]));
        println!("PASS GPUI host click returns the WebKit responder and focuses the host");

        let show = |cx: &mut AsyncApp, active, popup, offset| {
            handle
                .update(cx, |harness, _, cx| {
                    harness.active = active;
                    harness.popup = popup;
                    harness.offset = px(offset);
                    cx.notify();
                })
                .unwrap();
            // Draw through the untyped handle so the root entity is free to render.
            gpui::AnyWindowHandle::from(handle)
                .update(cx, |_, window, cx| {
                    window.refresh();
                    window.draw(cx).clear(cx);
                })
                .unwrap()
        };
        let move_page = |cx: &mut AsyncApp, offset| show(cx, Some(0), false, offset);
        let full = views[0].frame();
        move_page(cx, 90.);
        wait(cx, || {
            (views[0].frame().size.width - full.size.width + 90.).abs() < 1.
        })
        .await;
        assert!((views[0].frame().origin.x - full.origin.x - 90.).abs() < 1.);
        assert!(native_window.makeFirstResponder(Some(&views[0])));
        assert!(page_has_focus(&views[0]));
        move_page(cx, full.size.width as f32 + 1.);
        wait(cx, || views[0].isHidden()).await;
        assert!(!page_has_focus(&views[0]));
        move_page(cx, 0.);
        wait(cx, || !views[0].isHidden() && views[0].frame() == full).await;
        assert!(!page_has_focus(&views[0]));
        assert_eq!(tabs[0].page().title, "Page A");
        println!("PASS partial clip, full clip releases focus, reveal preserves the page");

        eval(&views[0], "document.querySelector('input').value='retained'; window.scrollTo(0, 500); localStorage.setItem('browser-smoke', 'session-a'); 'ok'", cx).await;
        let toggle = |cx: &mut AsyncApp, active, popup| show(cx, active, popup, 0.);
        let width = eval(&views[0], "String(innerWidth)", cx)
            .await
            .parse::<f64>()
            .unwrap();
        let frame = views[0].frame();
        assert_eq!(tabs[0].page_zoom_percent(), 100);
        tabs[0].set_page_zoom_percent(125);
        let zoomed = eval(&views[0], "String(innerWidth)", cx)
            .await
            .parse::<f64>()
            .unwrap();
        assert!(
            (zoomed * 1.25 - width).abs() <= 2.,
            "viewport {width} to {zoomed}"
        );
        assert_eq!(views[0].frame(), frame);
        toggle(cx, Some(1), false);
        tabs[1].load(&format!("{base}/b")).unwrap();
        wait(cx, || {
            views[0].isHidden() && !views[1].isHidden() && tabs[1].page().title == "Page B"
        })
        .await;
        assert_eq!(
            eval(&views[1], "localStorage.getItem('browser-smoke')", cx).await,
            "session-a"
        );
        cx.background_executor()
            .timer(Duration::from_millis(250))
            .await;
        print_capture(&parent, "fixture B", [42, 66, 221]);
        assert_eq!(tabs[1].page_zoom_percent(), 100);
        tabs[1].set_page_zoom_percent(10);
        assert_eq!(tabs[1].page_zoom_percent(), 50);
        tabs[1].set_page_zoom_percent(400);
        assert_eq!(tabs[1].page_zoom_percent(), 200);
        tabs[1].set_page_zoom_percent(100);
        toggle(cx, None, false);
        wait(cx, || views.iter().all(|view| view.isHidden())).await;
        toggle(cx, Some(0), false);
        wait(cx, || !views[0].isHidden() && views[1].isHidden()).await;
        assert_eq!(tabs[0].page_zoom_percent(), 125);
        tabs[0].set_page_zoom_percent(100);
        assert_eq!(
            eval(&views[0], "String(innerWidth)", cx).await,
            width.to_string()
        );
        println!(
            "PASS WebKit tab zoom 100% → 125% → 100%, CSS viewport {width} → {zoomed} → {width}, fixed frame, independent tabs and limits"
        );
        assert_eq!(
            eval(
                &views[0],
                "document.querySelector('input').value + ':' + window.scrollY",
                cx
            )
            .await,
            "retained:500"
        );
        toggle(cx, Some(2), false);
        tabs[2].load(&format!("{base}/a")).unwrap();
        wait(cx, || {
            views[0].isHidden() && !views[2].isHidden() && tabs[2].page().title == "Page A"
        })
        .await;
        assert_eq!(
            eval(
                &views[2],
                "localStorage.getItem('browser-smoke') ?? 'isolated'",
                cx
            )
            .await,
            "isolated"
        );
        println!(
            "PASS tab switch, workspace exit, preserved input/scroll and separate Session storage"
        );

        toggle(cx, Some(0), false);
        wait(cx, || !views[0].isHidden() && views[2].isHidden()).await;
        assert!(native_window.makeFirstResponder(Some(&views[0])));
        toggle(cx, Some(0), true);
        wait(cx, || views[0].isHidden()).await;
        assert!(!page_has_focus(&views[0]));
        cx.background_executor()
            .timer(Duration::from_millis(250))
            .await;
        print_capture(&parent, "GPUI modal", [0, 170, 85]);
        toggle(cx, Some(0), false);
        wait(cx, || !views[0].isHidden()).await;
        assert!(!page_has_focus(&views[0]));
        assert_eq!(
            eval(&views[0], "document.querySelector('input').value", cx).await,
            "retained"
        );
        println!("PASS modal hides WebKit, releases native focus, then restores the same page");

        eval(&views[0], "const range = document.createRange(); range.selectNodeContents(document.querySelector('p')); window.getSelection().removeAllRanges(); window.getSelection().addRange(range); 'selected'", cx).await;
        let selected = Rc::new(RefCell::new(None));
        let result = selected.clone();
        tabs[0].read_selection(move |value| *result.borrow_mut() = Some(value));
        wait(cx, || selected.borrow().is_some()).await;
        assert_eq!(
            selected.borrow_mut().take().unwrap().unwrap(),
            (format!("{base}/a"), "Quoted words from page A".into())
        );
        assert_eq!(
            eval(
                &views[0],
                "typeof window.webkit?.messageHandlers?.hrafn",
                cx
            )
            .await,
            "undefined"
        );
        println!("PASS host selection read with source URL, no page-to-host message handler");

        eval(
            &views[0],
            "setTimeout(() => document.querySelector('a').click(), 50); 'clicked'",
            cx,
        )
        .await;
        wait(cx, || {
            tabs[0].page().location.as_deref() == Some(&format!("{base}/b"))
                && !tabs[0].page().loading
        })
        .await;
        assert!(tabs[0].page().back);
        tabs[0].go_back();
        wait(cx, || {
            tabs[0].page().title == "Page A" && !tabs[0].page().loading && tabs[0].page().forward
        })
        .await;
        tabs[0].go_forward();
        wait(cx, || {
            tabs[0].page().title == "Page B" && !tabs[0].page().loading
        })
        .await;
        eval(
            &views[0],
            "document.querySelector('input').value = 'before reload'; 'ok'",
            cx,
        )
        .await;
        tabs[0].reload();
        wait(cx, || !tabs[0].page().loading).await;
        assert_eq!(
            eval(&views[0], "document.querySelector('input').value", cx).await,
            ""
        );
        println!("PASS page link, history and reload");
        eprintln!("Testing WebKit cancellation of an unsupported URL scheme");
        eval(
            &views[0],
            "setTimeout(() => { location.href = 'hrafn://blocked'; document.title = 'Attempted'; }, 50); 'blocked'",
            cx,
        )
        .await;
        cx.background_executor()
            .timer(Duration::from_millis(200))
            .await;
        assert_eq!(eval(&views[0], "document.title", cx).await, "Attempted");
        assert_eq!(
            eval(&views[0], "location.href", cx).await,
            format!("{base}/b")
        );
        assert_eq!(tabs[0].page().location, Some(format!("{base}/b")));
        eprintln!("PASS unsupported navigation attempted, DOM and host stayed on Page B");
        assert!(tabs[0].load("file:///etc/hosts").is_err());
        tabs[0].load(&format!("{base}/fail")).unwrap();
        wait(cx, || tabs[0].page().error.is_some()).await;
        tabs[0].load(&format!("{base}/redirect")).unwrap();
        wait(cx, || {
            tabs[0].page().location == Some(format!("{base}/a"))
                && tabs[0].page().error.is_none()
                && !tabs[0].page().loading
        })
        .await;
        println!(
            "PASS page link, history, reload, blocked host schemes, network failure and redirect recovery"
        );
    }

    fn page_has_focus(view: &WKWebView) -> bool {
        view.window()
            .and_then(|window| window.firstResponder())
            .and_then(|responder| responder.downcast::<NSView>().ok())
            .is_some_and(|responder| responder.isDescendantOf(view))
    }

    async fn eval(view: &WKWebView, script: &str, cx: &AsyncApp) -> String {
        let result = Rc::new(RefCell::new(None));
        let callback_result = result.clone();
        let callback = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
            let value =
                unsafe { value.as_ref() }.and_then(|value| value.downcast_ref::<NSString>());
            assert!(
                error.is_null() && value.is_some(),
                "WebKit JavaScript result: {:?}",
                unsafe { error.as_ref() }
            );
            *callback_result.borrow_mut() = value.map(|value| value.to_string());
        });
        unsafe {
            view.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(script),
                None,
                &WKContentWorld::defaultClientWorld(view.mtm()),
                Some(&callback),
            );
        }
        wait(cx, || result.borrow().is_some()).await;
        result.borrow_mut().take().unwrap()
    }

    #[track_caller]
    fn wait(cx: &AsyncApp, mut done: impl FnMut() -> bool) -> impl Future<Output = ()> {
        let caller = std::panic::Location::caller();
        async move {
            let deadline = Instant::now() + Duration::from_secs(12);
            while !done() {
                assert!(
                    Instant::now() < deadline,
                    "native smoke timed out at {caller}"
                );
                cx.background_executor()
                    .timer(Duration::from_millis(35))
                    .await;
            }
        }
    }

    fn print_capture(parent: &NSView, name: &str, expected_rgb: [u8; 3]) {
        if std::env::var_os("HRAFN_BROWSER_CAPTURE").is_none() {
            return;
        }
        let dir = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let path = dir.path().join("window.png");
        let id = parent.window().unwrap().windowNumber().to_string();
        let output = std::process::Command::new("/usr/sbin/screencapture")
            .args(["-x", "-o", "-l", &id])
            .arg(&path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "screencapture {name}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let image = image::open(path).unwrap().to_rgb8();
        let pixel = image.get_pixel(image.width() / 2, image.height() / 2).0;
        assert!(
            pixel
                .into_iter()
                .zip(expected_rgb)
                .all(|(actual, expected)| actual.abs_diff(expected) < 30),
            "{name} visible pixel: expected {expected_rgb:?}, got {pixel:?}"
        );
        println!("PASS {name} window center pixel {pixel:?}");
    }

    fn start_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut request = String::new();
                let _ = BufReader::new(&stream).read_line(&mut request);
                match request.split_whitespace().nth(1) {
                    Some("/redirect") => {
                        let _ = stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: /a\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                    Some("/a" | "/b") => {
                        let a = request.split_whitespace().nth(1) == Some("/a");
                        let (page, color) = if a {
                            ("A", "#cc0022")
                        } else {
                            ("B", "#2a42dd")
                        };
                        let body = format!(
                            "<!doctype html><title>Page {page}</title><body style='background:{color};color:#fff;min-height:2000px'><p>Quoted words from page {page}</p><input><a href='/b'>Page B</a></body>"
                        );
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                    }
                    // Closing without a response triggers a provisional WebKit load failure.
                    _ => {}
                }
            }
        });
        base
    }
}

fn main() {
    #[cfg(target_os = "macos")]
    smoke::run();
    #[cfg(not(target_os = "macos"))]
    eprintln!("The native browser smoke example requires macOS.");
}
