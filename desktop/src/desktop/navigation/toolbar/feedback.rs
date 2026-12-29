use super::*;
use crate::desktop::motion::{CSS_EASE, HOVER_EASE, PRESS_EASE, ScalarMotion};

const FADE: Duration = ely_core::motion::BASE;
const PRESS: Duration = Duration::from_millis(160);
const PRESSED_SCALE: f32 = 0.9;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ToolbarCoverage {
    Exposed,
    Covered,
    Restoring,
}

#[derive(Default)]
pub(in crate::desktop::navigation) struct ToolbarFeedback {
    pub(super) current: Option<&'static str>,
    pub(super) suspended: bool,
    pub(super) covered: bool,
    pressed: Option<&'static str>,
    fades: HashMap<&'static str, (ScalarMotion, ScalarMotion)>,
    scales: HashMap<&'static str, ScalarMotion>,
}

impl ToolbarFeedback {
    pub(in crate::desktop::navigation) fn suspend(&mut self) {
        *self = Self {
            suspended: true,
            covered: self.covered,
            ..Self::default()
        };
    }

    pub(super) fn set_covered(&mut self, covered: bool) {
        if self.covered != covered {
            *self = Self {
                covered,
                suspended: self.suspended,
                ..Self::default()
            };
        }
    }

    pub(super) fn is_pressed(&self, id: &'static str) -> bool {
        self.pressed == Some(id)
    }

    pub(super) fn allows_tooltip(&self, id: &'static str) -> bool {
        self.pressed.is_none() || self.pressed == Some(id)
    }

    pub(super) fn shows_tooltip(&self, id: &'static str) -> bool {
        self.pressed.is_none() && self.current == Some(id)
    }

    fn update_hover(&mut self, id: &'static str, inside: bool) -> bool {
        if self.covered || self.suspended || (self.current == Some(id)) == inside {
            return false;
        }
        if let Some(old) = self.current {
            self.fade_hover(old, false);
        }
        if inside {
            self.fade_hover(id, true);
        }
        self.current = inside.then_some(id);
        true
    }

    fn fade_hover(&mut self, id: &'static str, inside: bool) {
        let (opacity, fill) = self
            .fades
            .entry(id)
            .or_insert_with(|| (ScalarMotion::new(0.6), ScalarMotion::new(0.)));
        opacity.retarget(if inside { 1. } else { 0.6 });
        fill.retarget(f32::from(inside));
    }

    pub(super) fn opacity(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        self.fades
            .get(id)
            .map_or(0.6, |(fade, _)| fade.sample(now, FADE, HOVER_EASE, reduced))
    }

    pub(super) fn history_fill(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        self.fades
            .get(id)
            .map_or(0., |(_, fill)| fill.sample(now, FADE, CSS_EASE, reduced))
    }

    pub(super) fn scale(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        self.scales
            .get(id)
            .map_or(1., |scale| scale.sample(now, PRESS, PRESS_EASE, reduced))
    }

    pub(super) fn is_animating(&self) -> bool {
        self.fades.values().any(|(fade, _)| fade.is_animating())
            || self.scales.values().any(ScalarMotion::is_animating)
    }

    fn retarget_scale(&mut self, id: &'static str, inside: bool) -> bool {
        self.scales
            .entry(id)
            .or_insert_with(|| ScalarMotion::new(1.))
            .retarget(if inside { PRESSED_SCALE } else { 1. })
    }

    fn start_press(&mut self, id: &'static str) {
        if let Some(previous) = self.pressed.replace(id)
            && previous != id
        {
            self.retarget_scale(previous, false);
        }
        self.update_hover(id, true);
        self.retarget_scale(id, true);
    }

    fn update_press(&mut self, id: &'static str, inside: bool, held: bool) -> bool {
        if self.pressed != Some(id) {
            return false;
        }
        if held {
            return self.retarget_scale(id, inside);
        }
        self.pressed = None;
        self.retarget_scale(id, false);
        self.update_hover(id, inside);
        true
    }
}

pub(super) fn track_toolbar_button<V: 'static>(
    control: Stateful<Div>,
    bounds: ToolbarButtonBounds,
    id: &'static str,
    enabled_scale: Option<f32>,
    coverage: ToolbarCoverage,
    feedback: fn(&mut V) -> &mut ToolbarFeedback,
    cx: &Context<V>,
) -> Stateful<Div> {
    let enabled = enabled_scale.is_some();
    let scale = enabled_scale.unwrap_or(1.);
    let view = cx.weak_entity();
    control
        .when(enabled, |control| {
            control
                .hover_listener_mode(HoverListenerMode::InputModalityIndependent)
                .on_hover(cx.listener(move |view, inside, window, cx| {
                    let state = feedback(view);
                    if coverage == ToolbarCoverage::Exposed
                        && window.is_window_active()
                        && state.pressed.is_none()
                        && state.update_hover(id, *inside)
                    {
                        cx.notify();
                    }
                }))
        })
        .on_mouse_move(
            cx.listener(move |view, event: &MouseMoveEvent, window, cx| {
                let state = feedback(view);
                if state.suspended
                    && coverage == ToolbarCoverage::Exposed
                    && window.is_window_active()
                    && event.pressed_button.is_none()
                {
                    state.suspended = false;
                    state.update_hover(id, enabled);
                    cx.notify();
                }
            }),
        )
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |view, _, window, cx| {
                window.prevent_default();
                if enabled && coverage == ToolbarCoverage::Exposed && window.is_window_active() {
                    feedback(view).start_press(id);
                    cx.notify();
                }
            }),
        )
        .child(
            canvas(
                move |layout, window, _| {
                    window.insert_hitbox(bounds.resolve(layout), HitboxBehavior::Normal)
                },
                move |_, hitbox, window, cx| {
                    if coverage == ToolbarCoverage::Restoring && enabled {
                        // The just-painted frame is the first one with the modal gone.
                        // Hit-test that frame before granting either feedback or a tip.
                        window.defer(cx, move |window, cx| {
                            if window.is_window_active()
                                && window.is_window_hovered()
                                && !cx.has_active_drag()
                                && hitbox.is_hovered_at(window.mouse_position(), window)
                            {
                                let _ = view.update(cx, |view, cx| {
                                    if feedback(view).update_hover(id, true) {
                                        cx.notify();
                                    }
                                });
                            }
                        });
                    } else if coverage == ToolbarCoverage::Exposed {
                        let release_view = view.clone();
                        let update = move |inside, held, cx: &mut App| {
                            let _ = view.update(cx, |view, cx| {
                                if feedback(view).update_press(id, inside, held) {
                                    cx.notify();
                                }
                            });
                        };
                        // A moving edge can cross a stationary pointer during a press.
                        // Keep the full hitbox for hover hand-off on release.
                        let face = ToolbarButtonBounds::scaled(hitbox.bounds, scale);
                        if scale < 1. && !is_motion_reduced(cx) {
                            let check_press = update.clone();
                            let pressed_hitbox = hitbox.clone();
                            window.defer(cx, move |window, cx| {
                                let point = window.mouse_position();
                                check_press(
                                    face.contains(&point)
                                        && pressed_hitbox.is_hovered_at(point, window),
                                    true,
                                    cx,
                                );
                            });
                        }
                        let move_press = update.clone();
                        let move_hitbox = hitbox.clone();
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                            if phase == DispatchPhase::Capture {
                                move_press(
                                    face.contains(&event.position)
                                        && move_hitbox.is_hovered_at(event.position, window),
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
                            if phase == DispatchPhase::Capture && event.button == MouseButton::Left
                            {
                                let inside = hitbox.is_hovered_at(event.position, window);
                                let _ = release_view.update(cx, |view, cx| {
                                    let state = feedback(view);
                                    let press_changed = state.update_press(id, inside, false);
                                    // The tool under the pointer can claim hover before or
                                    // after the pressed tool clears its own hover.
                                    let hover_changed = enabled
                                        && inside
                                        && window.is_window_active()
                                        && state.update_hover(id, true);
                                    if press_changed || hover_changed {
                                        cx.notify();
                                    }
                                });
                            }
                        });
                    }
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
        hover.update_hover("search", true);
        assert_eq!(hover.opacity("search", start, false), 0.6);
        let mid = start + FADE / 2;
        let value = hover.opacity("search", mid, false);
        assert!(value > 0.9 && value < 1.);
        hover.update_hover("toggle", true);
        hover.update_hover("search", false);
        assert_eq!(hover.opacity("search", mid, false), value);
        assert_eq!(hover.opacity("toggle", mid, false), 0.6);
        assert_eq!(hover.opacity("search", mid + FADE, false), 0.6);
        assert_eq!(hover.opacity("toggle", mid + FADE, false), 1.);
        hover.suspend();
        assert!(!hover.update_hover("toggle", true));
        assert_eq!(hover.current, None);
        assert_eq!(hover.opacity("toggle", mid + FADE, false), 0.6);
    }

    #[test]
    fn restoring_toolbar_requires_a_fresh_hover() {
        let now = Instant::now();
        let mut feedback = ToolbarFeedback::default();
        feedback.update_hover("search", true);
        assert!(feedback.shows_tooltip("search"));
        assert_eq!(feedback.opacity("search", now, true), 1.);
        feedback.start_press("search");
        feedback.set_covered(true);
        assert!(!feedback.update_hover("search", true));
        feedback.set_covered(false);
        assert_eq!(feedback.current, None);
        assert_eq!(feedback.opacity("search", now, false), 0.6);
        assert_eq!(feedback.scale("search", now, false), 1.);
        assert!(!feedback.shows_tooltip("search"));
        assert!(feedback.update_hover("search", true));
        assert!(feedback.shows_tooltip("search"));
        assert_eq!(feedback.opacity("search", now, false), 0.6);
        assert_eq!(feedback.opacity("search", now, true), 1.);
    }

    #[test]
    fn press_reverses_from_its_current_scale() {
        let start = Instant::now();
        let mut feedback = ToolbarFeedback::default();
        feedback.start_press("search");
        assert_eq!(feedback.scale("search", start, false), 1.);
        let mid = start + PRESS / 2;
        let scale = feedback.scale("search", mid, false);
        // Native cubic-bezier(.2, .8, .2, 1) has reached about 94.6% at 80 ms.
        assert!((scale - 0.905392).abs() < 0.00001);
        feedback.update_press("search", false, true);
        assert_eq!(feedback.scale("search", mid, false), scale);
        assert_eq!(feedback.scale("search", mid + PRESS, false), 1.);
        feedback.update_press("search", true, true);
        assert_eq!(feedback.scale("search", mid + PRESS, true), 0.9);
        feedback.update_press("search", false, true);
        assert_eq!(feedback.scale("search", mid + PRESS, true), 1.);
        feedback.suspend();
        assert_eq!(feedback.scale("search", mid + PRESS * 2, false), 1.);
        assert!(!feedback.is_animating());
    }
}
