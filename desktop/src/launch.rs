use crate::desktop;
use ely_core::{
    Assets,
    theme::{Mode, Theme},
};
use gpui::*;
use std::borrow::Cow;

pub fn run(ready: impl FnOnce(WindowHandle<desktop::Desktop>, &mut App) + 'static) {
    let background = std::env::var("HRAFN_DESKTOP_BACKGROUND").as_deref() == Ok("1");
    gpui_platform::application()
        .with_assets(Assets)
        .run(move |cx| {
            ely_core::init(cx).expect("Ely initialization failed");
            desktop::bind_navigation_keys(cx);
            cx.text_system()
                .add_fonts(vec![Cow::Borrowed(include_bytes!("../assets/Geist.ttf"))])
                .expect("Geist");
            Theme::set_mode_now(Mode::Light, cx);
            Theme::update(cx, |theme| theme.font_family = "Geist".into());
            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    cx.quit()
                }
            })
            .detach();
            let bounds = Bounds::centered(None, size(px(1184.), px(784.)), cx);
            let handle = cx
                .open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(bounds)),
                        window_min_size: Some(size(px(912.), px(624.))),
                        focus: !background,
                        app_owns_titlebar_drag: true,
                        show: true,
                        titlebar: Some(TitlebarOptions {
                            title: Some("Hrafn".into()),
                            appears_transparent: true,
                            traffic_light_position: Some(point(px(20.), px(24.))),
                        }),
                        ..Default::default()
                    },
                    |window, cx| cx.new(|cx| desktop::Desktop::new(window, cx)),
                )
                .expect("Hrafn window");
            if !background {
                cx.activate(true);
            }
            ready(handle, cx);
        });
}
