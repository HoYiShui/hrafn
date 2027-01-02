use std::time::{Duration, Instant};

const DURATION: Duration = Duration::from_millis(320);

pub(super) struct SidebarTransition {
    from: f32,
    started: Instant,
    pub(super) reveal: f32,
}

impl SidebarTransition {
    pub(super) fn new(from: f32, started: Instant) -> Self {
        Self {
            from,
            started,
            reveal: from,
        }
    }

    pub(super) fn sample(&self, target: f32, now: Instant) -> Option<f32> {
        let elapsed = now.saturating_duration_since(self.started);
        if elapsed >= DURATION {
            return None;
        }
        let time = elapsed.as_secs_f32() / DURATION.as_secs_f32();
        Some(self.from + (target - self.from) * ease(time))
    }
}

// CSS ease-in-out: solve x(t) for cubic-bezier(.42, 0, .58, 1), then read y(t).
fn ease(time: f32) -> f32 {
    if time == 0. {
        return 0.;
    }
    let (mut low, mut high) = (0., 1.);
    for _ in 0..16 {
        let t = (low + high) / 2.;
        let x = t * (1.26 + t * (-0.78 + t * 0.52));
        if x < time {
            low = t;
        } else {
            high = t;
        }
    }
    let t = (low + high) / 2.;
    t * t * (3. - 2. * t)
}
