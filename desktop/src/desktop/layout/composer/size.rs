use super::*;
use std::{cell::Cell, rc::Rc, time::Instant};

pub(super) const REFERENCE_LINE: f32 = 17.5;
pub(super) const GRIP_HEIGHT: f32 = 4.875;
pub(super) const TEXT_INSET: f32 = 9.75;
// GPUI rounds the line height to whole points. Move the excess leading
// below the text without changing the scrollport's total padding.
const EXTRA_LEADING: f32 = REFERENCE_LINE.round() - REFERENCE_LINE;
pub(in crate::desktop) const COMPACT: (usize, usize) = (2, usize::MAX);
const AUTO_MAX_HEIGHT: f32 = 6. * REFERENCE_LINE;
const GRIP_START_HEIGHT: f32 = 44.;
const GRIP_MIN_HEIGHT: f32 = 64.;
const GRIP_MAX_HEIGHT: f32 = 280.;

#[derive(Clone, Copy, PartialEq)]
struct CaretLayout {
    relative: Point<Pixels>,
    viewport: Size<Pixels>,
    edits: (u64, bool),
    cursor: usize,
}

impl CaretLayout {
    fn has_same_text_position(self, next: Self) -> bool {
        self.viewport.width == next.viewport.width
            && self.relative == next.relative
            && self.edits == next.edits
            && self.cursor == next.cursor
    }
}

#[derive(Default)]
pub(in crate::desktop) struct ComposerSize {
    pub(in crate::desktop) expanded: bool,
    transition: Option<(Instant, f32)>,
    manual: Option<f32>,
    drag: Option<(Pixels, f32)>,
    limits: (f32, f32),
    scroll: ScrollHandle,
    caret_layout: Rc<Cell<Option<CaretLayout>>>,
}

impl ComposerSize {
    pub(in crate::desktop) fn reset(&mut self) {
        *self = Self::default();
    }

    pub(in crate::desktop) fn viewport(&self) -> Bounds<Pixels> {
        self.scroll.bounds()
    }

    fn fit_viewport(&mut self, height: f32, reduce_motion: bool) {
        let minimum = COMPACT.0 as f32 * REFERENCE_LINE + 2. * TEXT_INSET;
        let available = height.max(minimum);
        let fixed = if self.expanded {
            Some(available)
        } else {
            self.manual.map(|height| height.min(available))
        };
        let target = fixed.unwrap_or(minimum);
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
        self.limits = (
            height,
            fixed.map_or(available.min(AUTO_MAX_HEIGHT).max(height), |_| height),
        );
    }

    pub(super) fn editor_viewport(
        &self,
        field: &Entity<ely_core::forms::TextInput>,
    ) -> impl IntoElement {
        let scroll = self.scroll.clone();
        let scroll_view = scroll.clone();
        let caret_layout = self.caret_layout.clone();
        let resizing = self.manual.is_some() && !self.expanded && self.transition.is_none();
        let input = field.clone();
        // Keep the scrollport in border-box units. Ely lays out the complete
        // draft and the GPUI scrollport clips it, including through the padding.
        div()
            .on_children_prepainted(move |_, window, cx| {
                let scroll = &scroll_view;
                let input = input.read(cx);
                let (Some(caret), Some(text)) = (input.caret_bounds(), input.bounds()) else {
                    return;
                };
                let viewport = scroll.bounds();
                let focused = input.focus().is_focused(window);
                let layout = CaretLayout {
                    relative: caret.origin - text.origin,
                    viewport: viewport.size,
                    edits: input.edits(),
                    cursor: input.cursor(),
                };
                let previous = caret_layout.replace(Some(layout));
                // Keep the first visible text fixed while dragging. The scrollport
                // clamps its own offset when more of the document fits.
                if previous.is_some_and(|old| {
                    old == layout || (resizing && old.has_same_text_position(layout))
                }) {
                    return;
                }
                let inset = text.top() - viewport.top() - scroll.offset().y;
                let editing = previous
                    .is_some_and(|old| old.cursor != layout.cursor || old.edits != layout.edits);
                // A wheel gesture may leave a visible row inside the padding.
                // Don't restore that padding on each edit or IME update.
                if previous.is_some_and(|old| {
                    old.edits != layout.edits && old.relative.y == layout.relative.y
                }) && caret.top() >= viewport.top()
                    && caret.bottom() <= viewport.bottom()
                {
                    return;
                }
                let reveal_bottom = if focused && editing {
                    caret.bottom() + inset
                } else {
                    // Keep the same leading correction at the draft's end.
                    caret.center().y + px(EXTRA_LEADING)
                };
                let offset = scroll.offset();
                let rewrapped_end = previous
                    .is_some_and(|old| old.viewport.width != viewport.size.width && !editing)
                    && input.cursor() == input.committed().len()
                    && offset.y < px(0.);
                let dy = if rewrapped_end {
                    viewport.bottom() - reveal_bottom
                } else {
                    (viewport.top() + inset - caret.top()).max(px(0.))
                        - (reveal_bottom - viewport.bottom()).max(px(0.))
                };
                let y = (offset.y + dy).clamp(-scroll.max_offset().y, px(0.));
                if y != offset.y {
                    scroll.set_offset(point(offset.x, y));
                    window.request_animation_frame();
                }
            })
            .id("composer-viewport")
            .min_h(px(self.limits.0))
            .max_h(px(self.limits.1))
            .overflow_y_scroll()
            .track_scroll(&scroll)
            .pt(px(TEXT_INSET - EXTRA_LEADING))
            .pb(px(TEXT_INSET + EXTRA_LEADING))
            .child(field.clone())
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
        // Keep at least 96 pt for the conversation and account for the toolbar and insets.
        let room = (viewport_height - 96. - stash_height).max(0.);
        let mut height = (room * 0.75).min(room - 96.) - EDITOR_FRAME;
        if s.draft_discussion(cx).is_some() {
            height -= 176.;
        }
        if !matches!(
            s.attachment,
            attachment::Attachment::Empty | attachment::Attachment::Picking
        ) {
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
        s.composer_size
            .fit_viewport(height, crate::desktop::motion::is_motion_reduced(cx));
        if s.composer_size.transition.is_some() {
            window.request_animation_frame();
        }
    }

    pub(super) fn toggle_composer_size(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let s = &mut self.sessions[self.current];
        let size = &mut s.composer_size;
        size.expanded = !size.expanded;
        size.drag = None;
        let from = f32::from(size.viewport().size.height);
        size.transition = Some((Instant::now(), from));
        window.focus(&s.field.read(cx).focus().clone(), cx);
        cx.notify();
    }

    pub(super) fn composer_grip(
        &self,
        p: &'static Palette,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let index = self.current;
        let view = cx.weak_entity();
        window_button_probe!(div(), "composer-grip")
            .id("composer-grip")
            .w_full()
            .h(px(GRIP_HEIGHT))
            .flex_shrink_0()
            .cursor(CursorStyle::ResizeUpDown)
            .rounded_full()
            .hover(move |d| d.bg(rgb(p.hover)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |app, event: &MouseDownEvent, window, _| {
                    window.prevent_default();
                    let size = &mut app.sessions[index].composer_size;
                    size.drag = Some((event.position.y, size.manual.unwrap_or(GRIP_START_HEIGHT)));
                }),
            )
            .child(
                canvas(
                    |_, _, _| {},
                    move |_, _, window, _| {
                        let moving = view.clone();
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                            if !phase.capture() {
                                return;
                            }
                            let _ = moving.update(cx, |app, cx| {
                                let size = &mut app.sessions[index].composer_size;
                                let Some((start_y, start_height)) = size.drag else {
                                    return;
                                };
                                if event.pressed_button == Some(MouseButton::Left)
                                    && app.current == index
                                {
                                    let delta = f32::from(start_y - event.position.y);
                                    size.manual = Some(
                                        (start_height + delta)
                                            .clamp(GRIP_MIN_HEIGHT, GRIP_MAX_HEIGHT),
                                    );
                                    size.transition = None;
                                    cx.stop_propagation();
                                } else {
                                    size.drag = None;
                                }
                                cx.notify();
                            });
                        });
                        window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                            if phase.capture() && event.button == MouseButton::Left {
                                let _ = view.update(cx, |app, _| {
                                    app.sessions[index].composer_size.drag = None;
                                });
                            }
                        });
                    },
                )
                .size_full(),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{ComposerSize, Instant};

    #[test]
    fn editor_respects_space_and_returns_to_autogrow_on_reset() {
        let mut size = ComposerSize::default();
        size.fit_viewport(480., false);
        assert_eq!(size.limits, (54.5, 105.));
        size.manual = Some(280.);
        size.fit_viewport(480., false);
        assert_eq!(size.limits, (280., 280.));
        size.fit_viewport(140., false);
        assert_eq!(size.limits, (140., 140.));
        size.fit_viewport(480., false);
        assert_eq!(size.limits, (280., 280.));
        size.expanded = true;
        size.transition = Some((Instant::now(), 280.));
        size.fit_viewport(480., true);
        assert_eq!(size.limits, (480., 480.));
        assert!(size.transition.is_none());
        size.fit_viewport(-2., true);
        assert_eq!(size.limits, (54.5, 54.5));
        size.reset();
        size.fit_viewport(480., false);
        assert_eq!(size.limits, (54.5, 105.));
    }

    #[cfg(all(feature = "replay-gpu", target_os = "macos"))]
    #[test]
    fn long_draft_grip_uses_the_gesture_origin_in_both_directions() {
        use super::GRIP_HEIGHT;
        use crate::desktop::{Desktop, SessionOrigin};
        use gpui::{Modifiers, MouseButton, MouseMoveEvent, NoopTextSystem, TestApp, point, px};
        use std::sync::Arc;

        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| ely_core::theme::Theme::init(cx));
        let mut window = app.open_window(|window, cx| {
            let mut desktop = Desktop::empty(window, cx);
            desktop.add_session(
                "Composer grip test".into(),
                SessionOrigin::Offline("composer-grip-test"),
                window,
                cx,
            );
            desktop.workspace.close_dock();
            desktop.sessions[0].field.update(cx, |input, cx| {
                input.set_text("一\n二\n三\n四\n五\n六\n七\n八\n九\n十\n十一\n十二", cx);
            });
            desktop
        });
        window.draw();
        let viewport = |window: &mut gpui::TestAppWindow<Desktop>| {
            window.read(|desktop, _| desktop.sessions[0].composer_size.viewport())
        };
        let initial = viewport(&mut window);
        assert_eq!(initial.size.height, px(105.));
        window.update(|desktop, window, cx| {
            use crate::desktop::workspace::chat_gutters;
            use ely_core::theme::ActiveTheme;

            let pane = desktop
                .workspace
                .content_width(window.viewport_size().width);
            let (left, right) = chat_gutters(pane);
            let card = pane - left - right;
            let caret = window.pixel_snap(cx.theme().caret_width().to_pixels(window.rem_size()));
            // Deduct the card edges, left inset and button once. Ely reserves
            // the caret inside the viewport before shaping the line.
            let expected = card - px(2. * (1. + 6.) + 3.8 + 21.);
            let wrap = initial.size.width - caret;
            assert!(
                (wrap - expected).abs() <= px(1.),
                "{wrap:?} vs {expected:?}"
            );
        });
        window.draw();
        window.read(|desktop, cx| {
            let input = desktop.sessions[0].field.read(cx);
            let caret = input.caret_bounds().unwrap();
            // The visible part of the final row loses one rounding increment
            // if we anchor using only GPUI's rounded line center.
            assert_eq!(
                initial.bottom() - caret.center().y,
                caret.size.height - px(super::REFERENCE_LINE)
            );
        });
        let mut sweep = |start, steps: &[(f32, f32)]| {
            let grip = point(initial.center().x, start - px(GRIP_HEIGHT / 2.));
            window.simulate_mouse_move(grip);
            let mut previous_height = f32::from(viewport(&mut window).size.height);
            let mut previous_offset =
                window.read(|desktop, _| desktop.sessions[0].composer_size.scroll.offset().y);
            window.simulate_mouse_down(grip, MouseButton::Left);
            for &(up, height) in steps {
                window.simulate_event(MouseMoveEvent {
                    position: point(grip.x, grip.y - px(up)),
                    modifiers: Modifiers::default(),
                    pressed_button: Some(MouseButton::Left),
                });
                window.draw();
                let bounds = viewport(&mut window);
                let offset =
                    window.read(|desktop, _| desktop.sessions[0].composer_size.scroll.offset().y);
                if start < initial.top() {
                    assert_eq!(offset, px(0.), "second sweep must stay at the draft head");
                }
                if height < previous_height {
                    assert_eq!(
                        offset, previous_offset,
                        "reading position when shrinking to {height}"
                    );
                }
                previous_height = height;
                previous_offset = offset;
                assert_eq!(bounds.size.height, px(height), "up by {up}");
                assert_eq!(
                    bounds.top() - initial.top(),
                    px(105. - height),
                    "up by {up}"
                );
            }
            let (up, _) = steps.last().unwrap();
            window.simulate_mouse_up(point(grip.x, grip.y - px(*up)), MouseButton::Left);
        };
        sweep(
            initial.top(),
            &[
                (4., 64.),
                (10., 64.),
                (20., 64.),
                (30., 74.),
                (60., 104.),
                (90., 134.),
                (150., 194.),
                (210., 254.),
                (236., 280.),
                (270., 280.),
                (310., 280.),
                (290., 280.),
                (236., 280.),
                (150., 194.),
                (60., 104.),
                (12., 64.),
                (-12., 64.),
                (30., 74.),
                (150., 194.),
                (310., 280.),
            ],
        );
        sweep(
            initial.top() - px(175.),
            &[
                (-5., 275.),
                (-30., 250.),
                (-60., 220.),
                (-150., 130.),
                (-216., 64.),
                (-248., 64.),
                (-220., 64.),
                (-150., 130.),
                (-60., 220.),
                (0., 280.),
                (30., 280.),
            ],
        );
        window.update(|desktop, window, cx| desktop.toggle_composer_size(window, cx));
        window.draw();
        window.update(|desktop, window, cx| desktop.toggle_composer_size(window, cx));
        window.read(|desktop, _| {
            let size = &desktop.sessions[0].composer_size;
            assert!(!size.expanded);
            assert_eq!(size.manual, Some(280.));
        });
    }

    #[cfg(all(feature = "replay-gpu", target_os = "macos"))]
    #[test]
    fn mixed_draft_keeps_its_caret_and_focus_when_the_composer_changes_size() {
        use crate::desktop::{Desktop, SessionOrigin, navigation};
        use gpui::{EntityInputHandler, NoopTextSystem, TestApp, point, px};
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
            assert_eq!(
                desktop.sessions[0].composer_size.viewport().size.height,
                px(105.)
            );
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
            size.manual = Some(280.);
        });
        window.draw();
        window.simulate_input("7");
        window.draw();
        window.read(|desktop, cx| {
            let input = field.read(cx);
            assert_eq!(input.committed(), format!("{draft}7"));
            let viewport = desktop.sessions[0].composer_size.viewport();
            assert_eq!(
                viewport.size.height,
                px(280.),
                "typing after a manual resize"
            );
            let caret = input.caret_bounds().unwrap();
            assert!(caret.top() >= viewport.top() && caret.bottom() <= viewport.bottom());
        });
        window.simulate_keystroke("backspace");
        window.draw();
        window.read(|desktop, cx| {
            assert_eq!(field.read(cx).committed(), draft);
            assert_eq!(
                desktop.sessions[0].composer_size.viewport().size.height,
                px(280.),
                "deleting after a manual resize"
            );
        });

        window.update(|desktop, _, _| desktop.sessions[0].composer_size.manual = Some(64.));
        window.draw();
        window.simulate_keystroke("cmd-up");
        window.draw();
        let scroll = window.read(|desktop, _| desktop.sessions[0].composer_size.scroll.clone());
        assert_eq!(scroll.offset().y, px(0.));
        // Scroll partway through the padding, leaving the first row fully visible.
        window.simulate_scroll(scroll.bounds().center(), point(px(0.), px(-5.)));
        window.draw();
        let reading = scroll.offset();
        assert_eq!(reading.y, px(-5.));
        window.update(|_, window, cx| {
            field.update(cx, |input, cx| {
                input.replace_and_mark_text_in_range(None, "pin", None, window, cx);
                assert!(input.edits().1);
                assert_eq!(input.committed(), draft);
            });
        });
        window.draw();
        assert_eq!(scroll.offset(), reading, "marked text moved a visible row");
        window.update(|_, window, cx| {
            field.update(cx, |input, cx| {
                input.replace_text_in_range(None, "拼", window, cx);
                assert!(!input.edits().1);
                assert_eq!(input.committed(), format!("拼{draft}"));
            });
        });
        window.draw();
        assert_eq!(scroll.offset(), reading);
        window.simulate_keystroke("backspace");
        window.draw();
        assert_eq!(scroll.offset(), reading);
        window.simulate_keystroke("cmd-down");
        window.draw();
        window.read(|_, cx| {
            let input = field.read(cx);
            assert_eq!(input.committed(), draft);
            assert_eq!(input.cursor(), draft.len());
            assert!(input.caret_bounds().unwrap().bottom() <= scroll.bounds().bottom());
        });
    }
}
