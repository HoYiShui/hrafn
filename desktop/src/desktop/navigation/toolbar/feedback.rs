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

pub(super) enum ToolbarControl<V> {
    Standard(&'static str),
    Search {
        sidebar_visible: bool,
        activate: fn(&mut V, &mut Window, &mut Context<V>),
    },
}

impl<V> ToolbarControl<V> {
    pub(super) fn id(&self) -> &'static str {
        match self {
            Self::Standard(id) => id,
            Self::Search { .. } => "search-sessions",
        }
    }
}

struct PressMotion {
    held: bool,
    motion: std::cell::RefCell<ScalarMotion>,
}

impl PressMotion {
    fn sample(&self, now: Instant, reduced: bool) -> f32 {
        let mut motion = self.motion.borrow_mut();
        // mygo advances the old curve to this frame before reversing it.
        let value = motion.sample(now, PRESS, PRESS_EASE, reduced);
        if motion.retarget(if self.held { PRESSED_SCALE } else { 1. }) {
            motion.sample(now, PRESS, PRESS_EASE, reduced)
        } else {
            value
        }
    }
}

#[derive(Default)]
pub(in crate::desktop::navigation) struct ToolbarFeedback {
    pointer_focus: Option<&'static str>,
    pub(super) sidebar_tip_dismissed: bool,
    pub(super) current: Option<&'static str>,
    pub(super) suspended: bool,
    pub(super) covered: bool,
    pressed: Option<&'static str>,
    search_press_sidebar: Option<bool>,
    fades: HashMap<&'static str, (ScalarMotion, ScalarMotion)>,
    scales: HashMap<&'static str, PressMotion>,
}

impl ToolbarFeedback {
    pub(in crate::desktop::navigation) fn suspend(&mut self) {
        *self = Self {
            pointer_focus: self.pointer_focus,
            suspended: true,
            covered: self.covered,
            ..Self::default()
        };
    }

    pub(super) fn set_covered(&mut self, covered: bool) {
        if self.covered != covered {
            self.covered = covered;
            self.current = None;
            self.fades.clear();
            self.search_press_sidebar = None;
            if let Some(id) = self.pressed.take() {
                self.retarget_scale(id, false);
            }
        }
    }

    pub(super) fn keyboard_focus(&self, handles: &[FocusHandle], window: &Window) -> Option<usize> {
        // Esc can restore pointer focus while GPUI is in keyboard modality.
        // Pointer movement alone does not transfer focus away from the keyboard.
        if self.pointer_focus.is_some() || self.pressed.is_some() {
            return None;
        }
        handles.iter().position(|handle| handle.is_focused(window))
    }

    pub(super) fn clear_pointer_focus(&mut self) {
        self.pointer_focus = None;
        self.sidebar_tip_dismissed = false;
    }

    pub(super) fn accepts_click(&mut self, event: &gpui::ClickEvent) -> bool {
        if matches!(event, gpui::ClickEvent::Keyboard(_)) {
            self.clear_pointer_focus();
        }
        // GPUI retains a pending click across deactivation. A fresh press can
        // start a new gesture even without an intervening pointer move.
        !matches!(event, gpui::ClickEvent::Mouse(_)) || !self.suspended
    }

    pub(super) fn allows_tooltip(&self, id: &'static str) -> bool {
        self.pressed.is_none() || self.pressed == Some(id)
    }

    pub(super) fn shows_button_tip(
        &self,
        id: &'static str,
        index: usize,
        keyboard: Option<usize>,
        pointer_moved: bool,
    ) -> bool {
        if self.sidebar_tip_dismissed && id == "toggle-sidebar" {
            return false;
        }
        if pointer_moved && self.current.is_some() {
            return self.shows_tooltip(id);
        }
        keyboard.map_or_else(|| self.shows_tooltip(id), |focused| focused == index)
    }

    pub(super) fn shows_tooltip(&self, id: &'static str) -> bool {
        self.pressed.is_none() && self.current == Some(id)
    }

    fn update_hover(&mut self, id: &'static str, inside: bool) -> bool {
        if self.covered || self.suspended || (self.current == Some(id)) == inside {
            return false;
        }
        if let Some(old) = self.current {
            if old == "toggle-sidebar" {
                self.sidebar_tip_dismissed = false;
            }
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
            .map_or(1., |scale| scale.sample(now, reduced))
    }

    pub(super) fn is_animating(&self) -> bool {
        self.fades.values().any(|(fade, _)| fade.is_animating())
            || self
                .scales
                .values()
                .any(|scale| scale.motion.borrow().is_animating())
    }

    fn retarget_scale(&mut self, id: &'static str, inside: bool) -> bool {
        let scale = self.scales.entry(id).or_insert_with(|| PressMotion {
            held: false,
            motion: std::cell::RefCell::new(ScalarMotion::new(1.)),
        });
        std::mem::replace(&mut scale.held, inside) != inside
    }

    fn start_press(&mut self, id: &'static str) {
        if let Some(previous) = self.pressed.replace(id)
            && previous != id
        {
            self.retarget_scale(previous, false);
        }
        self.search_press_sidebar = None;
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
        self.search_press_sidebar = None;
        self.retarget_scale(id, false);
        self.update_hover(id, inside);
        true
    }
}

pub(super) fn track_toolbar_button<V: 'static>(
    control: Stateful<Div>,
    bounds: ToolbarButtonBounds,
    target: ToolbarControl<V>,
    enabled_scale: Option<f32>,
    coverage: ToolbarCoverage,
    feedback: fn(&mut V) -> &mut ToolbarFeedback,
    cx: &Context<V>,
) -> impl IntoElement {
    let id = target.id();
    let search = match target {
        ToolbarControl::Standard(_) => None,
        ToolbarControl::Search {
            sidebar_visible,
            activate,
        } => Some((sidebar_visible, activate)),
    };
    let enabled = enabled_scale.is_some();
    let scale = enabled_scale.unwrap_or(1.);
    let view = cx.weak_entity();
    let control = control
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
                let exposed =
                    enabled && coverage == ToolbarCoverage::Exposed && window.is_window_active();
                // The search and sidebar buttons keep focus after their action.
                if !exposed || (search.is_none() && id != "toggle-sidebar") {
                    window.prevent_default();
                }
                if exposed {
                    let state = feedback(view);
                    state.suspended = false;
                    if search.is_some() || id == "toggle-sidebar" {
                        state.pointer_focus = Some(id);
                    }
                    state.start_press(id);
                    state.search_press_sidebar = search.map(|(sidebar_visible, _)| sidebar_visible);
                    cx.notify();
                }
            }),
        );
    bounds.wrap_button(
        control,
        enabled,
        scale,
        move |resting, hitbox, window, cx| {
            if coverage == ToolbarCoverage::Restoring && enabled {
                // The just-painted frame is the first one with the modal gone.
                let hitbox = hitbox.clone();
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
                let reduced = is_motion_reduced(cx);
                if scale < 1. && !reduced {
                    let update = update.clone();
                    let hitbox = hitbox.clone();
                    window.defer(cx, move |window, cx| {
                        // Sample the moving edge after GPUI commits the frame.
                        update(
                            hitbox.is_hovered_at(window.mouse_position(), window),
                            true,
                            cx,
                        );
                    });
                }
                let move_press = update.clone();
                let move_hitbox = hitbox.clone();
                window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                    if phase == DispatchPhase::Capture {
                        let held = event.pressed_button == Some(MouseButton::Left);
                        let inside = move_hitbox.is_hovered(window);
                        // Like mygo's pressMove, a miss against only the pressed
                        // transform does not wake a settled hold. A frame that
                        // does draw will still sample the actual hit.
                        if !held || reduced || inside || !resting.contains(&event.position) {
                            move_press(inside, held, cx);
                        }
                    }
                });
                window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        update(false, true, cx);
                    }
                });
                let hitbox = hitbox.clone();
                let mut search_release = None;
                window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
                    if phase == DispatchPhase::Capture {
                        search_release = None;
                        if event.button != MouseButton::Left {
                            return;
                        }
                        let inside = hitbox.is_hovered_at(event.position, window);
                        let can_restore_click = enabled
                            && inside
                            && window.is_window_active()
                            && window.last_input_was_keyboard()
                            && window.captured_hitbox().is_none()
                            && !cx.has_active_drag();
                        let _ = release_view.update(cx, |view, cx| {
                            let state = feedback(view);
                            // Cancel the stale click first. Only restore hover after the
                            // complete release has passed through GPUI's click handler.
                            if state.suspended && enabled && inside && window.is_window_active() {
                                let view = release_view.clone();
                                let hitbox = hitbox.clone();
                                window.defer(cx, move |window, cx| {
                                    if window.is_window_active()
                                        && hitbox.is_hovered_at(window.mouse_position(), window)
                                        && !cx.has_active_drag()
                                    {
                                        let _ = view.update(cx, |view, cx| {
                                            let state = feedback(view);
                                            if state.suspended && !state.covered {
                                                state.suspended = false;
                                                state.update_hover(id, true);
                                                cx.notify();
                                            }
                                        });
                                    }
                                });
                            }
                            // GPUI discards its pending click in keyboard modality.
                            // Keep only a release on the same exposed search control.
                            if can_restore_click
                                && !state.covered
                                && state.pressed == Some(id)
                                && let Some((sidebar_visible, activate)) = search
                                && state.search_press_sidebar == Some(sidebar_visible)
                            {
                                search_release = Some(activate);
                            }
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
                    } else if let Some(activate) = search_release.take() {
                        let _ = release_view.update(cx, |view, cx| activate(view, window, cx));
                    }
                });
            }
        },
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
    fn rebound_advances_at_reversal_and_survives_search_coverage() {
        let start = Instant::now();
        for id in ["search-sessions", "toggle-sidebar"] {
            let mut feedback = ToolbarFeedback::default();
            feedback.start_press(id);
            assert_eq!(feedback.scale(id, start, false), 1.);
            let release = start + PRESS / 2;
            feedback.update_press(id, true, false);
            feedback.set_covered(true);
            let scale = feedback.scale(id, release, false);
            assert!((scale - 0.905392).abs() < 0.00001);
            assert!(feedback.is_animating());
            feedback.set_covered(false);
            feedback.start_press(id);
            let reentry = release + PRESS / 2;
            assert!((feedback.scale(id, reentry, false) - 0.994899).abs() < 0.00001);
            assert_eq!(feedback.scale(id, reentry + PRESS, false), 0.9);
            feedback.set_covered(true);
            assert_eq!(feedback.scale(id, reentry + PRESS, true), 1.);
            assert!(!feedback.is_animating());
        }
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
