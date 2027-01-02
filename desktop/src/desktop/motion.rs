use ely_core::{motion::lerp, theme::Theme};
use gpui::{
    App, Context, Div, IntoElement, RenderOnce, Stateful, StatefulInteractiveElement, Window,
};
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

pub(super) const CSS_EASE: [f32; 4] = [0.25, 0.1, 0.25, 1.];
pub(super) const HOVER_EASE: [f32; 4] = [0.4, 0., 0.2, 1.];
pub(super) const PRESS_EASE: [f32; 4] = [0.2, 0.8, 0.2, 1.];

pub(super) fn is_motion_reduced(cx: &App) -> bool {
    cx.reduce_motion()
        || cx
            .try_global::<Theme>()
            .is_some_and(|theme| theme.reduced_motion)
}

// Retarget from the last drawn value and start the next segment on its first
// frame. Input and display clocks can run at different rates during a reversal.
pub(super) struct ScalarMotion {
    from: f32,
    target: f32,
    drawn: Cell<f32>,
    start: Cell<Option<Instant>>,
}

impl ScalarMotion {
    pub(super) fn new(value: f32) -> Self {
        Self {
            from: value,
            target: value,
            drawn: Cell::new(value),
            start: Cell::new(None),
        }
    }

    pub(super) fn retarget(&mut self, target: f32) -> bool {
        if self.target == target {
            return false;
        }
        self.from = self.drawn.get();
        self.target = target;
        self.start.set(None);
        true
    }

    pub(super) fn is_animating(&self) -> bool {
        self.drawn.get() != self.target
    }

    pub(super) fn sample(
        &self,
        now: Instant,
        duration: Duration,
        ease: [f32; 4],
        reduced: bool,
    ) -> f32 {
        let value = if reduced || !self.is_animating() {
            self.target
        } else {
            let start = self.start.get().unwrap_or_else(|| {
                self.start.set(Some(now));
                now
            });
            let elapsed = now.saturating_duration_since(start);
            if elapsed >= duration {
                self.target
            } else if elapsed.is_zero() {
                self.from
            } else {
                let time = elapsed.as_secs_f32() / duration.as_secs_f32();
                lerp(self.from, self.target, cubic_bezier(time, ease))
            }
        };
        self.drawn.set(value);
        value
    }
}

// Use the original control's hover listener so its hitbox, focus and actions
// stay with the button while its colors fade.
#[derive(IntoElement)]
pub(super) struct HoverFade<F: FnOnce(f32) -> Stateful<Div> + 'static> {
    pub id: &'static str,
    pub duration: Duration,
    pub build: F,
}

struct HoverFadeState {
    hovered: bool,
    active: bool,
    motion: ScalarMotion,
}

impl<F: FnOnce(f32) -> Stateful<Div> + 'static> RenderOnce for HoverFade<F> {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let state = window.use_keyed_state(self.id, cx, |window, cx| {
            cx.observe_window_activation(window, |state: &mut HoverFadeState, window, cx| {
                state.active = window.is_window_active();
                cx.notify();
            })
            .detach();
            HoverFadeState {
                hovered: false,
                active: window.is_window_active(),
                motion: ScalarMotion::new(0.),
            }
        });
        let now = cx.background_executor().now();
        let reduced = is_motion_reduced(cx);
        let progress = state.update(cx, |state, _| {
            let progress = state.sample(now, self.duration, reduced);
            if state.motion.is_animating() {
                window.request_animation_frame();
            }
            progress
        });
        (self.build)(progress).on_hover(move |hovered, _, cx| {
            state.update(cx, |state, cx| {
                state.set_hovered(*hovered, cx);
            });
        })
    }
}

impl HoverFadeState {
    fn sample(&mut self, now: Instant, duration: Duration, reduced: bool) -> f32 {
        self.motion.retarget(f32::from(self.hovered && self.active));
        self.motion.sample(now, duration, CSS_EASE, reduced)
    }

    fn set_hovered(&mut self, hovered: bool, cx: &mut Context<Self>) {
        if self.hovered != hovered {
            self.hovered = hovered;
            cx.notify();
        }
    }
}

// CSS specifies progress as the y-coordinate for the Bezier's x-coordinate.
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

#[cfg(test)]
mod tests {
    use super::{HoverFadeState, ScalarMotion};
    use std::time::{Duration, Instant};

    #[test]
    fn hover_fade_resumes_from_the_last_drawn_color() {
        for duration in [Duration::from_millis(120), Duration::from_millis(200)] {
            let start = Instant::now();
            let mut state = HoverFadeState {
                hovered: true,
                active: true,
                motion: ScalarMotion::new(0.),
            };
            assert_eq!(state.sample(start, duration, false), 0.);
            let mid = start + duration / 2;
            let entered = state.sample(mid, duration, false);
            assert!(entered > 0. && entered < 1.);
            state.hovered = false;
            let exit = mid + Duration::from_millis(16);
            assert_eq!(state.sample(exit, duration, false), entered);
            let interrupted = state.sample(exit + duration / 2, duration, false);
            assert!(interrupted > 0. && interrupted < entered);
            state.hovered = true;
            let reenter = exit + duration / 2 + Duration::from_millis(16);
            assert_eq!(state.sample(reenter, duration, false), interrupted);
            assert_eq!(state.sample(reenter + duration, duration, false), 1.);
            state.active = false;
            assert_eq!(state.sample(reenter + duration, duration, true), 0.);
            state.active = true;
            assert_eq!(state.sample(reenter + duration, duration, true), 1.);
        }
    }
}
