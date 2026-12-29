use super::*;
use crate::desktop::motion::{CSS_EASE, PRESS_EASE, ScalarMotion, is_motion_reduced};
use ely_core::primitives::IconName;
use std::time::{Duration, Instant};

const BUTTON_SIZE: Pixels = px(29.3);
const CORNER_RADIUS: Pixels = px(7.);
const ICON_SIZE: Pixels = px(15.);
const HOVER_DURATION: Duration = Duration::from_millis(120);
const PRESS_DURATION: Duration = Duration::from_millis(160);
const PRESSED_SCALE: f32 = 0.92;

pub(in crate::desktop) fn ghost_icon_button(
    cx: &App,
    id: &'static str,
    icon: IconName,
    enabled: bool,
) -> Stateful<Div> {
    let palette = Palette::get(cx);
    let button = if enabled {
        focusable_button(palette, id)
    } else {
        base_button(id)
            .role(Role::Button)
            .cursor_default()
            .a11y_synthetic_children(|nodes| nodes.parent_node().set_disabled())
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
    };
    button
        .size(BUTTON_SIZE)
        .rounded(CORNER_RADIUS)
        .px_0()
        .child(GhostIconFace {
            icon,
            enabled,
            foreground: rgb(palette.muted).into(),
            hover_fill: rgb(Palette::muted_fill(cx)).into(),
        })
}

#[derive(IntoElement)]
struct GhostIconFace {
    icon: IconName,
    enabled: bool,
    foreground: Hsla,
    hover_fill: Hsla,
}

struct GhostIconFeedback {
    hovered: bool,
    held: bool,
    hover: ScalarMotion,
    scale: ScalarMotion,
}

impl Default for GhostIconFeedback {
    fn default() -> Self {
        Self {
            hovered: false,
            held: false,
            hover: ScalarMotion::new(0.),
            scale: ScalarMotion::new(1.),
        }
    }
}

impl GhostIconFeedback {
    fn sample(&mut self, hovered: bool, now: Instant, reduced: bool) -> (f32, f32) {
        self.hover.retarget(f32::from(hovered));
        self.scale.retarget(if hovered && self.held {
            PRESSED_SCALE
        } else {
            1.
        });
        (
            self.hover.sample(now, HOVER_DURATION, CSS_EASE, reduced),
            self.scale.sample(now, PRESS_DURATION, PRESS_EASE, reduced),
        )
    }

    fn set_held(&mut self, held: bool, cx: &mut Context<Self>) {
        if self.held != held {
            self.held = held;
            cx.notify();
        }
    }
}

impl RenderOnce for GhostIconFace {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let feedback = window.use_state(cx, |window, cx: &mut Context<GhostIconFeedback>| {
            cx.observe_window_activation(window, |state, window, cx| {
                if !window.is_window_active() {
                    state.hovered = false;
                    state.held = false;
                    cx.notify();
                }
            })
            .detach();
            GhostIconFeedback::default()
        });
        // Only the painted face shrinks. GPUI continues to own the button's
        // hit area, focus, keyboard activation, and accessibility action.
        canvas(
            |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
            move |bounds, hitbox, window, cx| {
                // Escape hides the tip without moving the pointer. The new hitbox
                // can only be checked for occlusion once this frame is committed.
                let keep_hover = self.enabled
                    && feedback.read(cx).hovered
                    && window.last_input_was_keyboard()
                    && window.is_window_active()
                    && window.is_window_hovered()
                    && !cx.has_active_drag()
                    && bounds.contains(&window.mouse_position());
                if keep_hover {
                    let face = feedback.clone();
                    let target = hitbox.clone();
                    window.defer(cx, move |window, cx| {
                        if !target.is_hovered_at(window.mouse_position(), window) {
                            face.update(cx, |state, cx| {
                                state.hovered = false;
                                cx.notify();
                            });
                        }
                    });
                }
                let hovered = keep_hover || (self.enabled && is_ghost_hovered(&hitbox, window, cx));
                let now = cx.background_executor().now();
                let reduced = is_motion_reduced(cx);
                let (opacity, scale) = feedback.update(cx, |state, _| {
                    state.hovered = hovered;
                    state.held &= self.enabled;
                    state.sample(hovered, now, reduced)
                });
                let state = feedback.read(cx);
                if state.hover.is_animating() || state.scale.is_animating() {
                    window.request_animation_frame();
                }

                if opacity > 0. {
                    let face = bounds.inset(bounds.size.width * (1. - scale) / 2.);
                    window.paint_quad(
                        fill(face, self.hover_fill.opacity(opacity))
                            .corner_radii(CORNER_RADIUS * scale),
                    );
                }
                let icon = bounds.inset((bounds.size.width - ICON_SIZE * scale) / 2.);
                let _ = window.paint_svg(
                    icon,
                    self.icon.name().into(),
                    Some(self.icon.svg()),
                    TransformationMatrix::default(),
                    self.foreground,
                    cx,
                );

                if self.enabled {
                    track_ghost_icon_pointer(hitbox, hovered, feedback, window);
                }
            },
        )
        .absolute()
        .inset_0()
    }
}

fn is_ghost_hovered(hitbox: &Hitbox, window: &Window, cx: &App) -> bool {
    window.is_window_active() && hitbox.is_hovered(window) && !cx.has_active_drag()
}

fn track_ghost_icon_pointer(
    hitbox: Hitbox,
    hovered: bool,
    feedback: Entity<GhostIconFeedback>,
    window: &mut Window,
) {
    let press = feedback.clone();
    let press_hitbox = hitbox.clone();
    window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
        if phase.bubble()
            && event.button == MouseButton::Left
            && !window.default_prevented()
            && is_ghost_hovered(&press_hitbox, window, cx)
        {
            press.update(cx, |state, cx| state.set_held(true, cx));
        }
    });

    let release = feedback.clone();
    window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
        if phase == DispatchPhase::Capture && event.button == MouseButton::Left {
            release.update(cx, |state, cx| state.set_held(false, cx));
        }
    });

    let motion = feedback.clone();
    window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
        if phase == DispatchPhase::Capture {
            let inside = is_ghost_hovered(&hitbox, window, cx);
            motion.update(cx, |state, cx| {
                if event.pressed_button != Some(MouseButton::Left) {
                    state.set_held(false, cx);
                }
                if hovered != inside {
                    cx.notify();
                }
            });
        }
    });

    window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx| {
        if phase == DispatchPhase::Capture {
            feedback.update(cx, |state, cx| {
                state.set_held(false, cx);
                if hovered {
                    cx.notify();
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{GhostIconFeedback, HOVER_DURATION, PRESS_DURATION, PRESSED_SCALE};
    use std::time::{Duration, Instant};

    #[test]
    fn ghost_icon_reverses_hover_and_press_from_the_last_drawn_frame() {
        let mut feedback = GhostIconFeedback::default();
        let start = Instant::now();
        feedback.held = true;
        assert_eq!(feedback.sample(true, start, false), (0., 1.));

        let midway = start + Duration::from_millis(60);
        let (hover, scale) = feedback.sample(true, midway, false);
        assert!(hover > 0.5 && hover < 1.);
        assert!(scale > PRESSED_SCALE && scale < 1.);
        assert_eq!(feedback.sample(false, midway, false), (hover, scale));
        assert_eq!(
            feedback.sample(false, midway + PRESS_DURATION, false),
            (0., 1.)
        );
    }

    #[test]
    fn ghost_icon_uses_shared_eases_and_snaps_with_reduced_motion() {
        let mut feedback = GhostIconFeedback::default();
        let start = Instant::now();
        feedback.held = true;
        feedback.sample(true, start, false);
        let (hover, scale) = feedback.sample(true, start + HOVER_DURATION, false);
        assert_eq!(hover, 1.);
        assert!(scale > PRESSED_SCALE);
        assert_eq!(
            feedback.sample(true, start + PRESS_DURATION, false),
            (1., PRESSED_SCALE)
        );
        feedback.held = false;
        assert_eq!(
            feedback.sample(false, start + PRESS_DURATION, true),
            (0., 1.)
        );
    }
}
