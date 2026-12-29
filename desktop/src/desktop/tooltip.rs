//! Shared trigger-relative tooltips. Keep hover state in the trigger's element path so
//! exiting content can outlive hover without keeping the originating view alive.
use super::chrome::ToolbarButtonBounds;
use crate::palette::Palette;
use ely_core::theme::{ActiveTheme, Mode};
use gpui::{prelude::FluentBuilder, *};
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

mod shortcut;
use shortcut::{ShortcutColors, ShortcutPanel};

// Normal prepaint walks triggers in draw order. Deferred panels consult the
// last active trigger before painting, without intercepting clicks or scroll.
#[derive(Default)]
struct HoverOwner(Option<EntityId>);
impl Global for HoverOwner {}

type LabelBuilder = Box<dyn Fn(&mut Window, &mut App) -> String>;

enum Label {
    Fixed(SharedString),
    Dynamic(LabelBuilder),
}

enum Suffix {
    Keys(SharedString),
    Detail(SharedString),
}

#[derive(IntoElement)]
pub(crate) struct Tooltip {
    label: Label,
    suffix: Option<Suffix>,
    below: bool,
    delay: Duration,
    hover_mode: HoverListenerMode,
    toolbar_bounds: Option<ToolbarButtonBounds>,
}

impl Tooltip {
    pub(crate) fn text(label: impl Into<SharedString>) -> Self {
        Self {
            label: Label::Fixed(label.into()),
            suffix: None,
            below: false,
            delay: Duration::ZERO,
            hover_mode: HoverListenerMode::default(),
            toolbar_bounds: None,
        }
    }

    pub(crate) fn with_meta(label: impl Into<SharedString>, keys: impl Into<SharedString>) -> Self {
        Self {
            suffix: Some(Suffix::Keys(keys.into())),
            ..Self::text(label)
        }
    }

    pub(crate) fn detail(label: impl Into<SharedString>, detail: impl Into<SharedString>) -> Self {
        Self {
            suffix: Some(Suffix::Detail(detail.into())),
            ..Self::text(label)
        }
    }

    pub(crate) fn dynamic(build: impl Fn(&mut Window, &mut App) -> String + 'static) -> Self {
        Self {
            label: Label::Dynamic(Box::new(build)),
            suffix: None,
            below: false,
            delay: Duration::ZERO,
            hover_mode: HoverListenerMode::default(),
            toolbar_bounds: None,
        }
    }

    pub(crate) fn with_delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }

    pub(crate) fn with_hover_mode(mut self, mode: HoverListenerMode) -> Self {
        self.hover_mode = mode;
        self
    }

    pub(super) fn with_toolbar_bounds(mut self, bounds: ToolbarButtonBounds) -> Self {
        self.toolbar_bounds = Some(bounds);
        self
    }

    pub(crate) fn below(mut self) -> Self {
        self.below = true;
        self
    }
}

pub(crate) trait TooltipExt: Sized {
    fn desktop_tip(self, tip: Tooltip) -> Self;
}

impl TooltipExt for Stateful<Div> {
    fn desktop_tip(self, tip: Tooltip) -> Self {
        self.child(tip)
    }
}

#[derive(Default)]
struct Transition {
    bounds: Cell<Bounds<Pixels>>,
    start: Cell<Option<Instant>>,
    last_progress: Cell<f32>,
    from: f32,
    visible: bool,
    pressed: bool,
    pending: Option<Task<()>>,
}

// CSS ease uses the time coordinate of the Bezier, not its curve parameter.
fn ease(time: f32) -> f32 {
    if time <= 0. || time >= 1. {
        return time.clamp(0., 1.);
    }
    let (mut lo, mut hi) = (0., 1.);
    for _ in 0..18 {
        let t = (lo + hi) / 2.;
        let x = 0.75 * t * (1. - t) + t * t * t;
        if x < time {
            lo = t;
        } else {
            hi = t;
        }
    }
    let t = (lo + hi) / 2.;
    0.3 * t * (1. - t).powi(2) + 3. * t * t * (1. - t) + t * t * t
}

impl Transition {
    fn progress(&self, now: Instant, reduced: bool) -> f32 {
        let target = if self.visible { 1. } else { 0. };
        // Start at the first rendered frame. Retarget from the last frame's
        // progress so a delayed input callback cannot skip part of the fade.
        if self.from == target || self.last_progress.get() == target || reduced {
            self.last_progress.set(target);
            return target;
        }
        let start = self.start.get().unwrap_or_else(|| {
            self.start.set(Some(now));
            now
        });
        let time = now.saturating_duration_since(start).as_secs_f32() / 0.15;
        let value = if time >= 1. {
            target
        } else {
            self.from + (target - self.from) * ease(time)
        };
        self.last_progress.set(value);
        value
    }

    fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        self.pending = None;
        if self.visible == visible {
            return;
        }
        self.retarget(visible);
        cx.notify();
    }

    fn retarget(&mut self, visible: bool) {
        self.from = self.last_progress.get();
        self.start.set(None);
        self.visible = visible;
    }
}

fn position_panel(
    control: Bounds<Pixels>,
    panel: Size<Pixels>,
    viewport: Size<Pixels>,
    gap: Pixels,
    below: bool,
) -> Point<Pixels> {
    let margin = px(4.);
    let max_x = (viewport.width - margin - panel.width).max(margin);
    let max_y = (viewport.height - margin - panel.height).max(margin);
    let x = control.center().x - panel.width / 2.;
    let top = control.top() - panel.height - gap;
    let bottom = control.bottom() + gap;
    let (primary, alternate) = if below { (bottom, top) } else { (top, bottom) };
    let overflow = |y: Pixels| (y - y.clamp(margin, max_y)).abs();
    let y = if overflow(alternate) < overflow(primary) {
        alternate
    } else {
        primary
    };
    point(x.clamp(margin, max_x), y.clamp(margin, max_y))
}

impl RenderOnce for Tooltip {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let state = window.use_state(cx, |window, cx: &mut Context<Transition>| {
            cx.observe_window_activation(window, |tip, window, cx| {
                if !window.is_window_active() {
                    tip.pressed = false;
                    tip.set_visible(false, cx);
                }
            })
            .detach();
            Transition::default()
        });
        let transition = state.read(cx);
        let delay = self.delay;
        let toolbar_bounds = self.toolbar_bounds;
        let hit_area = move |trigger: Stateful<Div>| match toolbar_bounds {
            Some(button) => button.wrap(trigger).into_any_element(),
            None => trigger.into_any_element(),
        };
        let entering = transition.visible;
        let progress = transition.progress(
            Instant::now(),
            cx.reduce_motion() || cx.theme().reduced_motion,
        );
        if (entering && progress < 1.) || (!entering && progress > 0.) {
            window.request_animation_frame();
        }
        let layout = state.clone();
        let hover = state.clone();
        let press = state.clone();
        // The hit area is a child, leaving the trigger's own hover, focus and click handlers intact.
        let trigger = div()
            .id("desktop-tooltip")
            .absolute()
            .inset_0()
            .hover_listener_mode(self.hover_mode)
            .on_hover(move |inside, window, cx| {
                hover.update(cx, |tip, cx| {
                    if !*inside || !window.is_window_active() || tip.pressed {
                        tip.set_visible(false, cx);
                    } else if delay.is_zero() {
                        tip.set_visible(true, cx);
                    } else {
                        tip.pending = Some(cx.spawn(async move |state, cx| {
                            cx.background_executor().timer(delay).await;
                            let _ = state.update(cx, |tip, cx| tip.set_visible(true, cx));
                        }));
                    }
                });
            })
            .on_any_mouse_down(move |_, _, cx| {
                press.update(cx, |tip, cx| {
                    tip.pressed = true;
                    tip.set_visible(false, cx);
                    cx.notify();
                })
            })
            .child(
                canvas(
                    move |bounds, _, cx| {
                        let tip = layout.read(cx);
                        if tip.visible {
                            tip.bounds.set(
                                toolbar_bounds.map_or(bounds, |button| button.resolve(bounds)),
                            );
                            cx.default_global::<HoverOwner>().0 = Some(layout.entity_id());
                        }
                        layout
                    },
                    |_, layout, window, _| {
                        // A quick click can finish before the next frame is painted.
                        window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                            if phase == DispatchPhase::Capture && layout.read(cx).pressed {
                                layout.update(cx, |tip, _| tip.pressed = false);
                            }
                        });
                    },
                )
                .absolute()
                .inset_0(),
            );
        if progress <= 0. {
            return hit_area(trigger);
        }
        let below = self.below;
        let gap = px(if entering { 6. * progress } else { 6. });
        let mut panel = self.build_panel(window, cx, progress);
        // Draw in the deferred layer so the tooltip remains outside its
        // trigger's layout and input regions.
        let layer = canvas(
            move |_, window, cx| {
                if entering
                    && cx.try_global::<HoverOwner>().and_then(|owner| owner.0)
                        != Some(state.entity_id())
                {
                    return None;
                }
                let bounds = state.read(cx).bounds.get();
                if let Panel::Element(element) = &mut panel {
                    let extent = element.layout_as_root(
                        size(AvailableSpace::MaxContent, AvailableSpace::MaxContent),
                        window,
                        cx,
                    );
                    let origin = position_panel(bounds, extent, window.viewport_size(), gap, below);
                    element.prepaint_at(origin, window, cx);
                }
                Some((panel, bounds))
            },
            move |_, panel, window, cx| match panel {
                Some((Panel::Element(mut element), _)) => element.paint(window, cx),
                Some((Panel::Shortcut(panel), bounds)) => {
                    panel.paint(bounds, gap, below, window, cx)
                }
                None => {}
            },
        )
        .absolute()
        .inset_0();
        hit_area(trigger.child(deferred(layer).with_priority(5)))
    }
}

enum Panel {
    Element(AnyElement),
    Shortcut(Box<ShortcutPanel>),
}

impl Tooltip {
    fn build_panel(self, window: &mut Window, cx: &mut App, progress: f32) -> Panel {
        let label = match self.label {
            Label::Fixed(text) => text,
            Label::Dynamic(resolve) => resolve(window, cx).into(),
        };
        let p = Palette::get(cx);
        let dark = matches!(cx.theme().mode(), Mode::Dark);
        let (fill, border, text, key_fill, key_text) = if dark {
            let sidebar = Palette::sidebar(cx);
            (
                0x1e2030,
                sidebar.border_strong,
                sidebar.text,
                Palette::muted_fill(cx),
                sidebar.muted,
            )
        } else {
            (p.overlay, p.border, p.text, p.subtle, p.muted)
        };
        let max_width = px(320.).min(window.viewport_size().width - px(8.));
        if !matches!(self.suffix, Some(Suffix::Detail(_))) {
            let keys = match &self.suffix {
                Some(Suffix::Keys(keys)) => Some(keys),
                _ => None,
            };
            let label_font = if cfg!(target_os = "macos") {
                font(".SystemUIFont")
            } else {
                font(cx.theme().font_family.clone())
            };
            let colors = ShortcutColors {
                fill: rgb(fill).into(),
                border: rgb(border).into(),
                text: rgb(text).into(),
                key_fill: rgb(key_fill).into(),
                key_text: rgb(key_text).into(),
                dark,
            };
            if let Some(panel) = ShortcutPanel::new(
                &label, keys, label_font, colors, max_width, progress, window,
            ) {
                return Panel::Shortcut(Box::new(panel));
            }
        }
        let scale = 0.95 + 0.05 * progress;
        let unit = |value| px(value * scale);
        let shortcut = matches!(self.suffix, Some(Suffix::Keys(_)));
        // Snap the two edges independently. GPUI rounds a half-pixel at each
        // edge, so distributing identical fractional insets can lose a pixel.
        let density = window.scale_factor();
        let pad = 4.875 * scale * density;
        let leading = px(pad.round() / density);
        let trailing = px(((2. * pad).floor() - pad.round()) / density);
        let element = div()
            .flex()
            .items_center()
            .gap(unit(6.5))
            .whitespace_normal()
            .max_w(max_width)
            .opacity(progress)
            .font_family(cx.theme().font_family.clone())
            .text_size(unit(11.))
            .line_height(unit(15.5))
            .text_color(rgb(text))
            .px(unit(9.75))
            .pt(leading)
            .pb(trailing)
            .rounded(unit(7.))
            .bg(rgb(fill))
            .border_1()
            .border_color(rgb(border))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    unit(2.),
                    rgba(if dark { 0x00000040 } else { 0x14161e1f }).into(),
                )
                .blur_radius(unit(6.))
                .spread_radius(unit(-1.)),
                BoxShadow::new(
                    px(0.),
                    unit(1.),
                    rgba(if dark { 0x0000002e } else { 0x14161e0f }).into(),
                )
                .blur_radius(unit(2.)),
            ])
            .child(
                div()
                    .min_w_0()
                    .when(shortcut, |label| {
                        label.whitespace_nowrap().relative().top(unit(0.75))
                    })
                    .child(label),
            )
            .when_some(self.suffix, |panel, suffix| match suffix {
                Suffix::Keys(keys) => panel.child(
                    div()
                        .flex_shrink_0()
                        .whitespace_nowrap()
                        .rounded(unit(4.))
                        .pl(leading)
                        .pr(trailing)
                        .py(unit(1.625))
                        .bg(rgb(key_fill).opacity(0.5))
                        .text_color(rgb(key_text))
                        .font_family("Ioskeley Mono")
                        .text_size(unit(13. * 2. / 3.))
                        .line_height(unit(13. * 2. / 3. * 1.3))
                        .child(div().relative().bottom(unit(1.)).child(keys)),
                ),
                Suffix::Detail(detail) => {
                    panel.child(div().text_color(rgb(key_text)).child(detail))
                }
            });
        Panel::Element(element.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::{Transition, position_panel};
    use gpui::{Bounds, point, px, size};
    use std::time::{Duration, Instant};

    #[test]
    fn placement_preserves_fractional_centers_and_flips_only_on_main_axis() {
        let panel = size(px(97.), px(27.));
        let viewport = size(px(450.), px(260.));
        let place = |x, y, below| {
            position_panel(
                Bounds::new(point(px(x), px(y)), size(px(26.), px(26.))),
                panel,
                viewport,
                px(6.),
                below,
            )
        };
        assert_eq!(place(194.5, 9.75, true), point(px(159.), px(41.75)));
        assert_eq!(place(0., 0., false), point(px(4.), px(32.)));
        assert_eq!(place(420., 220., true), point(px(349.), px(187.)));
        assert_eq!(place(120., 90., false), point(px(84.5), px(57.)));
    }

    #[test]
    fn interrupted_fade_resumes_from_current_opacity() {
        let now = Instant::now();
        let mut state = Transition::default();
        state.retarget(true);
        assert_eq!(state.progress(now, false), 0.);
        let mid = now + Duration::from_millis(75);
        let at_exit = state.progress(mid, false);
        assert!(at_exit > 0.5 && at_exit < 1.);
        state.retarget(false);
        let next_frame = mid + Duration::from_millis(38);
        assert_eq!(state.progress(next_frame, false), at_exit);
        let interrupted = state.progress(next_frame + Duration::from_millis(50), false);
        assert!(interrupted > 0. && interrupted < at_exit);
        state.retarget(true);
        let restart = next_frame + Duration::from_millis(65);
        assert_eq!(state.progress(restart, false), interrupted);
        assert_eq!(
            state.progress(restart + Duration::from_millis(150), false),
            1.
        );
        state.retarget(false);
        assert_eq!(
            state.progress(restart + Duration::from_millis(165), true),
            0.
        );
        assert_eq!(
            state.progress(restart + Duration::from_millis(181), false),
            0.
        );
    }
}
