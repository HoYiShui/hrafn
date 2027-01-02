use super::*;
use std::time::Instant;

// GPUI rounds the line box to a whole logical pixel. Use the same unit for sizing.
pub(super) const LINE: f32 = 17.;
// Five visible lines plus the vertical insets approximate Alma’s six-line border-box cap.
const COMPACT: (usize, usize) = (2, 5);

#[derive(Default)]
pub(in crate::desktop) struct ComposerSize {
    pub(in crate::desktop) expanded: bool,
    transition: Option<(Instant, f32)>,
    manual: Option<(u64, f32)>,
    drag: Option<f32>,
}

impl ComposerSize {
    pub(in crate::desktop) fn reset(&mut self) {
        *self = Self::default();
    }

    fn rows(&mut self, height: f32, edit: u64, reduce_motion: bool) -> (usize, usize) {
        let available = (height / LINE).floor().max(2.) as usize;
        if self.manual.is_some_and(|(version, _)| version != edit) {
            self.manual = None;
        }
        let target = if self.expanded {
            available
        } else if let Some((_, value)) = self.manual {
            ((value / LINE).round() as usize)
                .clamp(3, 15)
                .min(available)
        } else {
            COMPACT.0
        };
        if let Some((start, from)) = self.transition {
            let t = start.elapsed().as_secs_f32() / 0.2;
            if !reduce_motion && t < 1. {
                let rows =
                    (from + (target as f32 - from) * (1. - (1. - t).powi(3))).round() as usize;
                let rows = rows.clamp(2, available);
                return (
                    rows,
                    if self.expanded {
                        rows
                    } else {
                        rows.max(COMPACT.1.min(available))
                    },
                );
            }
            self.transition = None;
        }
        if self.expanded || self.manual.is_some() {
            (target, target)
        } else {
            (COMPACT.0, COMPACT.1.min(available))
        }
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
        let mut height = ((room * 0.75).min(room - 96.) - 20. + LINE / 2.).min(room - 20.);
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
        let rows = s
            .composer_size
            .rows(height, field.edits().0, cx.reduce_motion());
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
        let from = input
            .bounds()
            .map_or(2., |b| f32::from(b.size.height) / LINE);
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
            .h(px(5.))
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
                    s.composer_size.drag = Some(f32::from(event.position.y) + height);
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
                                        let height =
                                            (origin - f32::from(event.position.y)).clamp(64., 280.);
                                        s.composer_size.manual =
                                            Some((s.field.read(cx).edits().0, height));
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
    use super::{COMPACT, ComposerSize, Instant};

    #[test]
    fn editor_respects_space_and_returns_to_autogrow_on_edit() {
        let mut size = ComposerSize::default();
        assert_eq!(size.rows(480., 0, false), COMPACT);
        size.manual = Some((0, 280.));
        assert_eq!(size.rows(480., 0, false), (15, 15));
        assert_eq!(size.rows(140., 0, false), (8, 8));
        assert_eq!(size.rows(480., 1, false), COMPACT);
        size.expanded = true;
        size.transition = Some((Instant::now(), 2.));
        assert_eq!(size.rows(480., 2, true), (28, 28));
        assert!(size.transition.is_none());
        assert_eq!(size.rows(-2., 2, true), (2, 2));
    }
}
