use ely_core::{motion::lerp, theme::Theme};
use gpui::App;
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
