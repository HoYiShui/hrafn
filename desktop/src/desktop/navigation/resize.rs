use super::*;
use crate::desktop::workspace::{SIDEBAR, SIDEBAR_EDGE};

impl Desktop {
    pub(in crate::desktop) fn restore_sidebar_width(&mut self) {
        if let Some(width) = self.navigation.data.sidebar_width {
            self.workspace
                .set_sidebar_width(px(f32::from(width)) + SIDEBAR_EDGE);
        }
    }

    fn save_sidebar_width(&mut self) {
        self.navigation.resize_origin = None;
        let width = f32::from(self.workspace.sidebar_width() - SIDEBAR_EDGE).round() as u16;
        if self.navigation.data.sidebar_width != Some(width) {
            self.navigation
                .update(|data| data.sidebar_width = Some(width));
        }
    }

    pub(super) fn sidebar_divider(&self, cx: &Context<Self>) -> impl IntoElement {
        let p = Palette::get(cx);
        let desktop = cx.weak_entity();
        div()
            .id("sidebar-divider")
            .absolute()
            .top_0()
            .bottom_0()
            .right_0()
            .w(px(3.25))
            .cursor(CursorStyle::ResizeLeftRight)
            .tab_index(0)
            .role(Role::Splitter)
            .aria_label("调整侧边栏宽度")
            .aria_keyshortcuts("ArrowLeft ArrowRight")
            .hover(|s| s.bg(rgb(p.accent_hover)))
            .focus_visible(|s| s.bg(rgb(p.accent_hover)))
            .on_key_down(cx.listener(|app, event: &KeyDownEvent, _, cx| {
                let width = app.workspace.sidebar_width();
                let next = match event.keystroke.key.as_str() {
                    "left" => width - px(16.),
                    "right" => width + px(16.),
                    "home" => SIDEBAR,
                    _ => return,
                };
                app.workspace.set_sidebar_width(next);
                app.save_sidebar_width();
                cx.stop_propagation();
                cx.notify();
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|app, event: &MouseDownEvent, window, cx| {
                    window.prevent_default();
                    cx.stop_propagation();
                    app.workspace.end_resize();
                    if event.click_count == 2 {
                        app.workspace.set_sidebar_width(SIDEBAR);
                        app.save_sidebar_width();
                    } else {
                        app.navigation.resize_origin =
                            Some(app.workspace.sidebar_width() - event.position.x);
                    }
                    cx.notify();
                }),
            )
            .child(
                canvas(
                    |_, _, _| {},
                    move |_, _, window, _| {
                        let moving = desktop.clone();
                        window.on_mouse_event(move |e: &MouseMoveEvent, phase, _, cx| {
                            if phase.capture() {
                                let _ = moving.update(cx, |app, cx| {
                                    let Some(offset) = app.navigation.resize_origin else {
                                        return;
                                    };
                                    if e.pressed_button == Some(MouseButton::Left) {
                                        app.workspace.set_sidebar_width(e.position.x + offset);
                                        cx.stop_propagation();
                                    } else {
                                        app.save_sidebar_width();
                                    }
                                    cx.notify();
                                });
                            }
                        });
                        window.on_mouse_event(move |e: &MouseUpEvent, phase, _, cx| {
                            if phase.capture() && e.button == MouseButton::Left {
                                let _ = desktop.update(cx, |app, cx| {
                                    let Some(offset) = app.navigation.resize_origin else {
                                        return;
                                    };
                                    app.workspace.set_sidebar_width(e.position.x + offset);
                                    app.save_sidebar_width();
                                    cx.stop_propagation();
                                    cx.notify();
                                });
                            }
                        });
                    },
                )
                .absolute()
                .size_full(),
            )
    }
}
