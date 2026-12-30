use super::*;
use std::time::Instant;

// GPUI rounds the 17.5 pt line box to 18 pt. Size the viewport in the same units.
pub(super) const LINE: f32 = 18.;
pub(in crate::desktop) const COMPACT: (usize, usize) = (2, 6);
pub(super) const GRIP_HEIGHT: f32 = 5.;
const TEXT_AREA_INSETS: f32 = 2. * 9.75;

#[derive(Default)]
pub(in crate::desktop) struct ComposerSize {
    pub(in crate::desktop) expanded: bool,
    transition: Option<(Instant, f32)>,
    manual: Option<f32>,
    drag: Option<f32>,
    pub(super) trailing_space: f32,
}

impl ComposerSize {
    pub(in crate::desktop) fn reset(&mut self) {
        *self = Self::default();
    }

    fn fit_rows(&mut self, height: f32, reduce_motion: bool) -> (usize, usize) {
        let minimum = COMPACT.0 as f32 * LINE;
        let available = height.max(minimum);
        let target = if self.expanded {
            available
        } else if let Some(value) = self.manual {
            value.clamp(minimum, available)
        } else {
            minimum
        };
        let mut height = target;
        if let Some((start, from)) = self.transition {
            let t = start.elapsed().as_secs_f32() / 0.2;
            if !reduce_motion && t < 1. {
                height =
                    (from + (target - from) * (1. - (1. - t).powi(3))).clamp(minimum, available);
            } else {
                self.transition = None;
            }
        }
        let rows = (height / LINE).floor() as usize;
        let max = if self.expanded || self.manual.is_some() {
            rows
        } else {
            rows.max(COMPACT.1.min((available / LINE).floor() as usize))
        };
        // Ely sizes auto-growing rows from the actual text. Adding the animated
        // fraction there would repeatedly grow a full draft as it collapses.
        self.trailing_space = if rows == max {
            height - rows as f32 * LINE
        } else {
            0.
        };
        (rows, max)
    }
}

impl Desktop {
    pub(in crate::desktop::layout) fn fit_composer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let viewport_height = f32::from(window.viewport_size().height);
        let stash_height = self.stash_bar_height(viewport_height);
        let s = &mut self.sessions[self.current];
        let field = s.field.read(cx);
        // Keep at least 96 pt for the conversation and account for the toolbar and insets.
        let room = (viewport_height - 96. - stash_height).max(0.);
        let mut height = (room * 0.75).min(room - 96.) - EDITOR_FRAME;
        if s.draft_discussion(cx).is_some() {
            height -= 176.;
        }
        if !matches!(s.attachment, attachment::Attachment::Empty) {
            height -= 156.;
        }
        if s.continuity
            .online()
            .is_some_and(|store| !store.data.pending.is_empty())
        {
            height -= 100.;
        }
        if s.message_actions.draft_field().is_some() {
            height -= 160.;
        }
        let rows = s.composer_size.fit_rows(height, cx.reduce_motion());
        if s.composer_size.transition.is_some() {
            window.request_animation_frame();
        }
        if field.rows() != Some(rows) {
            s.field
                .update(cx, |input, cx| input.set_rows(rows.0, rows.1, cx));
        }
    }

    pub(super) fn toggle_composer_size(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let s = &mut self.sessions[self.current];
        let size = &mut s.composer_size;
        size.expanded = !size.expanded;
        size.manual = None;
        size.drag = None;
        let input = s.field.read(cx);
        let from = input.bounds().map_or(COMPACT.0 as f32 * LINE, |bounds| {
            f32::from(bounds.size.height) + size.trailing_space
        });
        size.transition = Some((Instant::now(), from));
        window.focus(&input.focus().clone(), cx);
        cx.notify();
    }

    pub(super) fn composer_grip(
        &self,
        p: &'static Palette,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let index = self.current;
        let view = cx.weak_entity();
        div()
            .id("composer-grip")
            .w_full()
            .h(px(GRIP_HEIGHT))
            .flex_shrink_0()
            .cursor(CursorStyle::ResizeUpDown)
            .rounded_full()
            .hover(move |d| d.bg(rgb(p.hover)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |app, event: &MouseDownEvent, window, cx| {
                    window.prevent_default();
                    let s = &mut app.sessions[index];
                    s.composer_size.transition = None;
                    let height = s
                        .field
                        .read(cx)
                        .bounds()
                        .map_or(LINE * 2., |r| f32::from(r.size.height));
                    s.composer_size.drag =
                        Some(f32::from(event.position.y) + height + s.composer_size.trailing_space);
                    cx.notify();
                }),
            )
            .when(self.sessions[index].composer_size.drag.is_some(), |grip| {
                grip.child(
                    canvas(
                        |_, _, _| {},
                        move |_, _, window, _| {
                            let moving = view.clone();
                            window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                                if !phase.capture() {
                                    return;
                                }
                                let _ = moving.update(cx, |app, cx| {
                                    let s = &mut app.sessions[index];
                                    let Some(origin) = s.composer_size.drag else {
                                        return;
                                    };
                                    if event.pressed_button == Some(MouseButton::Left)
                                        && app.current == index
                                    {
                                        let height = (origin - f32::from(event.position.y))
                                            .clamp(64. - TEXT_AREA_INSETS, 280. - TEXT_AREA_INSETS);
                                        s.composer_size.manual = Some(height);
                                        cx.stop_propagation();
                                    } else {
                                        s.composer_size.drag = None;
                                    }
                                    cx.notify();
                                });
                            });
                            window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                                if phase.capture() && event.button == MouseButton::Left {
                                    let _ = view.update(cx, |app, cx| {
                                        app.sessions[index].composer_size.drag = None;
                                        cx.notify();
                                    });
                                }
                            });
                        },
                    )
                    .size_full(),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::{ComposerSize, Instant, LINE, TEXT_AREA_INSETS};

    #[test]
    fn editor_respects_space_and_returns_to_autogrow_on_reset() {
        let mut size = ComposerSize::default();
        assert_eq!(size.fit_rows(480., false), (2, 6));
        size.manual = Some(280. - TEXT_AREA_INSETS);
        assert_eq!(size.fit_rows(480., false), (14, 14));
        assert_eq!(14. * LINE + size.trailing_space + TEXT_AREA_INSETS, 280.);
        assert_eq!(size.fit_rows(140., false), (7, 7));
        assert_eq!(7. * LINE + size.trailing_space, 140.);
        assert_eq!(size.fit_rows(480., false), (14, 14));
        assert_eq!(14. * LINE + size.trailing_space + TEXT_AREA_INSETS, 280.);
        size.reset();
        assert_eq!(size.fit_rows(480., false), (2, 6));
        assert_eq!(size.trailing_space, 0.);
        size.expanded = true;
        size.transition = Some((Instant::now(), 2. * LINE));
        assert_eq!(size.fit_rows(480., true), (26, 26));
        assert_eq!(26. * LINE + size.trailing_space, 480.);
        assert!(size.transition.is_none());
        assert_eq!(size.fit_rows(-2., true), (2, 2));
    }

    #[cfg(all(feature = "replay-gpu", target_os = "macos"))]
    #[test]
    fn mixed_draft_keeps_its_caret_and_focus_when_the_composer_changes_size() {
        use crate::desktop::{Desktop, SessionOrigin, navigation};
        use gpui::{NoopTextSystem, TestApp, px};
        use std::sync::Arc;

        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| {
            ely_core::theme::Theme::init(cx);
            ely_core::forms::bind_keys(cx);
            navigation::bind_navigation_keys(cx);
        });
        let mut window = app.open_window(|window, cx| {
            let mut desktop = Desktop::empty(window, cx);
            desktop.add_session(
                "Composer test".into(),
                SessionOrigin::Offline("composer-mixed-draft-test"),
                window,
                cx,
            );
            desktop.workspace.close_dock();
            window.focus(&desktop.focus, cx);
            desktop
        });
        let draft =
            "复盘 BTC 🐦\nentry=42.25\n- 保留标注\nRisk/Reward 1:2\n第五行\nSixth line\n末行 Draft";
        let field = window.update(|desktop, _, cx| {
            let field = desktop.sessions[0].field.clone();
            field.update(cx, |input, cx| input.set_text(draft, cx));
            field
        });
        window.draw();
        window.simulate_keystroke("cmd-l");
        window.update(|desktop, window, cx| {
            let input = field.read(cx);
            assert!(input.focus().is_focused(window));
            assert_eq!(input.bounds().unwrap().size.height, px(6. * LINE));
            desktop.toggle_composer_size(window, cx);
        });
        window.draw();
        window.simulate_keystroke("cmd-up");
        window.read(|desktop, cx| {
            assert!(desktop.sessions[0].composer_size.expanded);
            assert_eq!(field.read(cx).cursor(), 0);
        });
        window.simulate_keystroke("cmd-down");
        window.read(|_, cx| assert_eq!(field.read(cx).cursor(), draft.len()));
        window.simulate_keystrokes("enter shift-enter");
        window.read(|desktop, cx| {
            assert_eq!(field.read(cx).committed(), format!("{draft}\n\n"));
            assert!(desktop.sessions[0].conversation.messages.is_empty());
        });
        window.simulate_keystrokes("backspace backspace escape");
        window.draw();
        window.update(|desktop, window, cx| {
            let input = field.read(cx);
            assert!(input.focus().is_focused(window));
            assert_eq!(input.cursor(), draft.len());
            assert!(!desktop.sessions[0].composer_size.expanded);
        });
        window.simulate_keystroke("cmd-enter");
        window.read(|desktop, cx| {
            assert_eq!(field.read(cx).committed(), draft);
            assert!(desktop.sessions[0].conversation.messages.is_empty());
        });

        window.update(|desktop, _, _| {
            let size = &mut desktop.sessions[0].composer_size;
            size.transition = None;
            size.manual = Some(280. - TEXT_AREA_INSETS);
        });
        window.draw();
        window.read(|_, cx| assert_eq!(field.read(cx).rows(), Some((14, 14))));
        window.simulate_input("7");
        window.draw();
        window.read(|_, cx| {
            let input = field.read(cx);
            assert_eq!(input.committed(), format!("{draft}7"));
            assert_eq!(input.rows(), Some((14, 14)), "typing after a manual resize");
        });
        window.simulate_keystroke("backspace");
        window.draw();
        window.read(|_, cx| {
            let input = field.read(cx);
            assert_eq!(input.committed(), draft);
            assert_eq!(
                input.rows(),
                Some((14, 14)),
                "deleting after a manual resize"
            );
        });
    }
}
