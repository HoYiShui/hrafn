use super::*;

const FADE: Duration = Duration::from_millis(200);
const PRESS: Duration = Duration::from_millis(160);
const PRESSED_SCALE: f32 = 0.9;
const HOVER_EASE: [f32; 4] = [0.4, 0., 0.2, 1.];
const PRESS_EASE: [f32; 4] = [0.2, 0.8, 0.2, 1.];
const COLOR_EASE: [f32; 4] = [0.25, 0.1, 0.25, 1.];

#[derive(Clone, Copy)]
struct Transition {
    start: Instant,
    from: f32,
    to: f32,
}

impl Transition {
    fn value(self, now: Instant, duration: Duration, ease: [f32; 4], reduced: bool) -> f32 {
        let elapsed = now.saturating_duration_since(self.start);
        if reduced || elapsed >= duration {
            return self.to;
        }
        if elapsed.is_zero() {
            return self.from;
        }
        let time = elapsed.as_secs_f32() / duration.as_secs_f32();
        self.from + (self.to - self.from) * cubic_bezier(time, ease)
    }

    fn is_moving(self, now: Instant, duration: Duration) -> bool {
        self.from != self.to && now.saturating_duration_since(self.start) < duration
    }
}

fn cubic_bezier(time: f32, [x1, y1, x2, y2]: [f32; 4]) -> f32 {
    let curve = |t: f32, a, b| {
        let u = 1. - t;
        3. * u * u * t * a + 3. * u * t * t * b + t * t * t
    };
    let (mut lo, mut hi) = (0., 1.);
    for _ in 0..16 {
        let t = (lo + hi) / 2.;
        if curve(t, x1, x2) < time {
            lo = t;
        } else {
            hi = t;
        }
    }
    curve((lo + hi) / 2., y1, y2)
}

#[derive(Default)]
pub(in crate::desktop::navigation) struct ToolbarFeedback {
    pub(super) current: Option<&'static str>,
    pub(super) suspended: bool,
    pressed: Option<&'static str>,
    fades: HashMap<&'static str, (Transition, Transition)>,
    scales: HashMap<&'static str, Transition>,
}

impl ToolbarFeedback {
    pub(in crate::desktop::navigation) fn suspend(&mut self) {
        *self = Self {
            suspended: true,
            ..Self::default()
        };
    }

    pub(super) fn allows_tooltip(&self, id: &'static str) -> bool {
        self.pressed.is_none() || self.pressed == Some(id)
    }

    fn update_hover(&mut self, id: &'static str, inside: bool, now: Instant) -> bool {
        if self.suspended || (self.current == Some(id)) == inside {
            return false;
        }
        if let Some(old) = self.current {
            self.fade_hover(old, false, now);
        }
        if inside {
            self.fade_hover(id, true, now);
        }
        self.current = inside.then_some(id);
        true
    }

    fn fade_hover(&mut self, id: &'static str, inside: bool, now: Instant) {
        self.fades.insert(
            id,
            (
                Transition {
                    start: now,
                    from: self.opacity(id, now, false),
                    to: if inside { 1. } else { 0.6 },
                },
                Transition {
                    start: now,
                    from: self.history_fill(id, now, false),
                    to: f32::from(inside),
                },
            ),
        );
    }

    pub(super) fn opacity(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        self.fades
            .get(id)
            .map_or(0.6, |(fade, _)| fade.value(now, FADE, HOVER_EASE, reduced))
    }

    pub(super) fn history_fill(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        self.fades
            .get(id)
            .map_or(0., |(_, fill)| fill.value(now, FADE, COLOR_EASE, reduced))
    }

    pub(super) fn scale(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        self.scales
            .get(id)
            .map_or(1., |scale| scale.value(now, PRESS, PRESS_EASE, reduced))
    }

    pub(super) fn is_animating(&self, now: Instant) -> bool {
        self.fades
            .values()
            .any(|(fade, _)| fade.is_moving(now, FADE))
            || self
                .scales
                .values()
                .any(|scale| scale.is_moving(now, PRESS))
    }

    fn retarget_scale(&mut self, id: &'static str, inside: bool, now: Instant) -> bool {
        let to = if inside { PRESSED_SCALE } else { 1. };
        if self.scales.get(id).is_some_and(|scale| scale.to == to) {
            return false;
        }
        self.scales.insert(
            id,
            Transition {
                start: now,
                from: self.scale(id, now, false),
                to,
            },
        );
        true
    }

    fn start_press(&mut self, id: &'static str, now: Instant) {
        if let Some(previous) = self.pressed.replace(id)
            && previous != id
        {
            self.retarget_scale(previous, false, now);
        }
        self.update_hover(id, true, now);
        self.retarget_scale(id, true, now);
    }

    fn update_press(&mut self, id: &'static str, inside: bool, held: bool, now: Instant) -> bool {
        if self.pressed != Some(id) {
            return false;
        }
        if held {
            return self.retarget_scale(id, inside, now);
        }
        self.pressed = None;
        self.retarget_scale(id, false, now);
        self.update_hover(id, inside, now);
        true
    }
}

pub(super) fn track_toolbar_button<V: 'static>(
    control: Stateful<Div>,
    bounds: ToolbarButtonBounds,
    id: &'static str,
    enabled: bool,
    feedback: fn(&mut V) -> &mut ToolbarFeedback,
    cx: &Context<V>,
) -> Stateful<Div> {
    let view = cx.weak_entity();
    control
        .when(enabled, |control| {
            control
                .hover_listener_mode(HoverListenerMode::InputModalityIndependent)
                .on_hover(cx.listener(move |view, inside, window, cx| {
                    let state = feedback(view);
                    if window.is_window_active() && state.pressed.is_none() {
                        state.update_hover(id, *inside, cx.background_executor().now());
                        cx.notify();
                    }
                }))
        })
        .on_mouse_move(
            cx.listener(move |view, event: &MouseMoveEvent, window, cx| {
                let state = feedback(view);
                if state.suspended && window.is_window_active() && event.pressed_button.is_none() {
                    state.suspended = false;
                    state.update_hover(id, enabled, cx.background_executor().now());
                    cx.notify();
                }
            }),
        )
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |view, _, window, cx| {
                window.prevent_default();
                if enabled && window.is_window_active() {
                    feedback(view).start_press(id, cx.background_executor().now());
                    cx.notify();
                }
            }),
        )
        .child(
            canvas(
                move |layout, window, _| {
                    window.insert_hitbox(bounds.resolve(layout), HitboxBehavior::Normal)
                },
                move |_, hitbox, window, _| {
                    let release_view = view.clone();
                    let update = move |inside, held, cx: &mut App| {
                        let _ = view.update(cx, |view, cx| {
                            if feedback(view).update_press(
                                id,
                                inside,
                                held,
                                cx.background_executor().now(),
                            ) {
                                cx.notify();
                            }
                        });
                    };
                    // GPUI's on_hover skips the control with a pending click.
                    // Capture movement over the same, unscaled bounds while it is held.
                    let move_press = update.clone();
                    let move_hitbox = hitbox.clone();
                    window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                        if phase == DispatchPhase::Capture {
                            move_press(
                                move_hitbox.is_hovered_at(event.position, window),
                                event.pressed_button == Some(MouseButton::Left),
                                cx,
                            );
                        }
                    });
                    let exit_press = update.clone();
                    window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx| {
                        if phase == DispatchPhase::Capture {
                            exit_press(false, true, cx);
                        }
                    });
                    window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
                        if phase == DispatchPhase::Capture && event.button == MouseButton::Left {
                            let inside = hitbox.is_hovered_at(event.position, window);
                            let _ = release_view.update(cx, |view, cx| {
                                let now = cx.background_executor().now();
                                let state = feedback(view);
                                let press_changed = state.update_press(id, inside, false, now);
                                // The tool under the pointer can claim hover before or
                                // after the pressed tool clears its own hover.
                                let hover_changed = enabled
                                    && inside
                                    && window.is_window_active()
                                    && state.update_hover(id, true, now);
                                if press_changed || hover_changed {
                                    cx.notify();
                                }
                            });
                        }
                    });
                },
            )
            .absolute()
            .inset_0(),
        )
}

#[cfg(test)]
mod tests {
    use super::{FADE, Instant, PRESS, ToolbarFeedback};

    #[test]
    fn toolbar_fade_reverses_and_resets_on_deactivation() {
        let start = Instant::now();
        let mut hover = ToolbarFeedback::default();
        hover.update_hover("search", true, start);
        assert_eq!(hover.opacity("search", start, false), 0.6);
        assert_eq!(hover.opacity("search", start, true), 1.);
        let mid = start + FADE / 2;
        let value = hover.opacity("search", mid, false);
        assert!(value > 0.9 && value < 1.);
        hover.update_hover("toggle", true, mid);
        hover.update_hover("search", false, mid);
        assert_eq!(hover.opacity("search", mid, false), value);
        assert_eq!(hover.opacity("search", mid + FADE, false), 0.6);
        assert_eq!(hover.opacity("toggle", mid + FADE, false), 1.);
        hover.suspend();
        hover.update_hover("toggle", true, mid + FADE);
        assert_eq!(hover.current, None);
        assert_eq!(hover.opacity("toggle", mid + FADE, false), 0.6);
    }

    #[test]
    fn press_reverses_from_its_current_scale() {
        let start = Instant::now();
        let mut feedback = ToolbarFeedback::default();
        feedback.start_press("search", start);
        assert_eq!(feedback.scale("search", start, false), 1.);
        assert_eq!(feedback.scale("search", start, true), 0.9);
        let mid = start + PRESS / 2;
        let scale = feedback.scale("search", mid, false);
        // Native cubic-bezier(.2, .8, .2, 1) has reached about 94.6% at 80 ms.
        assert!((scale - 0.905392).abs() < 0.00001);
        feedback.update_press("search", false, true, mid);
        assert_eq!(feedback.scale("search", mid, false), scale);
        assert_eq!(feedback.scale("search", mid, true), 1.);
        assert_eq!(feedback.scale("search", mid + PRESS, false), 1.);
        feedback.update_press("search", true, true, mid + PRESS);
        assert_eq!(feedback.scale("search", mid + PRESS * 2, false), 0.9);
        feedback.suspend();
        assert_eq!(feedback.scale("search", mid + PRESS * 2, false), 1.);
        assert!(!feedback.is_animating(mid + PRESS * 2));
    }
}
