//! Shared trigger-relative tooltips. Keep hover state in the trigger's element path so
//! exiting content can outlive hover without keeping the originating view alive.
use super::{
    chrome::ToolbarButtonBounds,
    motion::{CSS_EASE, ScalarMotion, is_motion_reduced},
};
use crate::palette::{OverlayElevation, Palette};
use ely_core::theme::ActiveTheme;
use gpui::{prelude::FluentBuilder, *};
use std::{
    cell::{Cell, RefCell},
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
    hover_mode: HoverListenerMode,
    toolbar_bounds: Option<ToolbarButtonBounds>,
    visibility: Option<bool>,
    keyboard_focused: bool,
}

impl Tooltip {
    pub(crate) fn text(label: impl Into<SharedString>) -> Self {
        Self {
            label: Label::Fixed(label.into()),
            suffix: None,
            below: false,
            hover_mode: HoverListenerMode::default(),
            toolbar_bounds: None,
            visibility: None,
            keyboard_focused: false,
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
            ..Self::text("")
        }
    }

    pub(crate) fn with_hover_mode(mut self, mode: HoverListenerMode) -> Self {
        self.hover_mode = mode;
        self
    }

    pub(super) fn with_toolbar_bounds(mut self, bounds: ToolbarButtonBounds) -> Self {
        self.toolbar_bounds = Some(bounds);
        self
    }

    pub(super) fn with_visibility(mut self, visible: bool) -> Self {
        self.visibility = Some(visible);
        self
    }

    pub(super) fn with_keyboard_focus(mut self, focused: bool) -> Self {
        self.keyboard_focused = focused;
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

struct TooltipPose {
    opacity: f32,
    gap: f32,
}

struct TooltipMotion {
    opacity: ScalarMotion,
    slide: ScalarMotion,
    gap: f32,
}

impl Default for TooltipMotion {
    fn default() -> Self {
        Self {
            opacity: ScalarMotion::new(0.),
            slide: ScalarMotion::new(0.),
            gap: 0.,
        }
    }
}

impl TooltipMotion {
    fn sample(&mut self, visible: bool, now: Instant, reduced: bool) -> TooltipPose {
        const DURATION: Duration = Duration::from_millis(150);
        let changed = self.opacity.retarget(f32::from(visible));
        let opacity = self.opacity.sample(now, DURATION, CSS_EASE, reduced);
        if visible {
            self.slide.retarget(6.);
            self.gap = self.slide.sample(now, DURATION, CSS_EASE, reduced);
        } else if opacity == 0. {
            self.slide = ScalarMotion::new(0.);
            self.gap = 0.;
        } else if changed {
            // Fade and zoom in place during exit. Re-entry starts at this gap.
            self.slide = ScalarMotion::new(self.gap);
        }
        TooltipPose {
            opacity,
            gap: self.gap,
        }
    }
}

#[derive(Default)]
struct TooltipState {
    bounds: Cell<Bounds<Pixels>>,
    motion: RefCell<TooltipMotion>,
    visible: bool,
    pressed: bool,
    dismissed: bool,
    escape: Option<Subscription>,
}

impl TooltipState {
    fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible != visible {
            self.visible = visible;
            cx.notify();
        }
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
        let controlled = self.visibility.is_some();
        let state = window.use_state(cx, |window, cx: &mut Context<TooltipState>| {
            if !controlled {
                cx.observe_window_activation(window, |tip, window, cx| {
                    if !window.is_window_active() {
                        tip.pressed = false;
                        tip.set_visible(false, cx);
                    }
                })
                .detach();
            }
            TooltipState::default()
        });
        let transition = state.read(cx);
        let toolbar_bounds = self.toolbar_bounds;
        let hit_area = move |trigger: Stateful<Div>| match toolbar_bounds {
            Some(button) => button.wrap(trigger).into_any_element(),
            None => trigger.into_any_element(),
        };
        let requested = self.visibility.unwrap_or(transition.visible);
        let entering = requested && !transition.dismissed;
        let pose = transition.motion.borrow_mut().sample(
            entering,
            cx.background_executor().now(),
            is_motion_reduced(cx),
        );
        let progress = pose.opacity;
        // Dismiss the visible panel without removing the button's hover feedback.
        // An adjacent hover temporarily owns the panel. Keep Esc dismissal
        // until the originating button actually loses keyboard focus.
        if !requested
            && ((!self.keyboard_focused && transition.dismissed) || transition.escape.is_some())
        {
            state.update(cx, |tip, _| {
                tip.dismissed &= self.keyboard_focused;
                tip.escape = None;
            });
        } else if entering && transition.escape.is_none() {
            let owner = window.window_handle().window_id();
            let weak = state.downgrade();
            let escape = cx.intercept_keystrokes(move |event, window, cx| {
                if window.window_handle().window_id() != owner
                    || event.keystroke.key != "escape"
                    || event.keystroke.modifiers != Modifiers::default()
                    || ely_core::primitives::lent(window, cx)
                    || cx.try_global::<HoverOwner>().and_then(|tip| tip.0) != Some(weak.entity_id())
                {
                    return;
                }
                let _ = weak.update(cx, |tip, cx| {
                    tip.dismissed = true;
                    tip.escape = None;
                    cx.stop_propagation();
                    cx.notify();
                });
            });
            state.update(cx, |tip, _| tip.escape = Some(escape));
        }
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
            .when(!controlled, |trigger| {
                trigger
                    .hover_listener_mode(self.hover_mode)
                    .on_hover(move |inside, window, cx| {
                        hover.update(cx, |tip, cx| {
                            tip.set_visible(
                                *inside && window.is_window_active() && !tip.pressed,
                                cx,
                            );
                        });
                    })
                    .on_any_mouse_down(move |_, _, cx| {
                        press.update(cx, |tip, cx| {
                            tip.pressed = true;
                            tip.set_visible(false, cx);
                            cx.notify();
                        })
                    })
            })
            .child(
                canvas(
                    move |bounds, _, cx| {
                        let tip = layout.read(cx);
                        if entering {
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
        let gap = px(pose.gap);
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
        let (fill, text, key_fill, key_text) = (p.overlay, p.text, p.subtle, p.muted);
        let border = Palette::overlay_border(cx);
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
            .shadow(Palette::overlay_shadows(
                cx,
                OverlayElevation::Compact,
                scale,
                1.,
            ))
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
    use super::{TooltipMotion, position_panel};
    use gpui::{Bounds, point, px, size};
    use std::time::{Duration, Instant};

    #[cfg(feature = "replay-gpu")]
    #[test]
    fn escape_dismisses_only_the_current_tip_until_reentry() {
        use super::{Tooltip, TooltipExt};
        use gpui::*;
        use std::sync::Arc;

        struct Trigger {
            focus: FocusHandle,
            hovering: bool,
            escapes: usize,
        }
        impl Render for Trigger {
            fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                div()
                    .id("trigger")
                    .track_focus(&self.focus)
                    .size_full()
                    .on_key_down(cx.listener(|view, event: &KeyDownEvent, _, _| {
                        if event.keystroke.key == "escape" {
                            view.escapes += 1;
                        }
                    }))
                    .desktop_tip(Tooltip::text("Search").with_visibility(self.hovering))
            }
        }
        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| ely_core::theme::Theme::init(cx));
        let mut window = app.open_window(|_, cx| Trigger {
            focus: cx.focus_handle(),
            hovering: false,
            escapes: 0,
        });
        window.update(|view, window, cx| window.focus(&view.focus, cx));
        for (hovering, escapes) in [(false, 1), (true, 1), (true, 2), (false, 3), (true, 3)] {
            window.update(|view, _, cx| {
                view.hovering = hovering;
                cx.notify();
            });
            window.draw();
            window.simulate_keystrokes("escape");
            window.update(|view, _, _| assert_eq!(view.escapes, escapes));
        }
    }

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
    fn interrupted_fade_resumes_from_current_opacity_and_position() {
        let now = Instant::now();
        let mut motion = TooltipMotion::default();
        let initial = motion.sample(true, now, false);
        assert_eq!((initial.opacity, initial.gap), (0., 0.));
        let mid = now + Duration::from_millis(75);
        let entered = motion.sample(true, mid, false);
        assert!(entered.opacity > 0.5 && entered.opacity < 1.);
        assert!(entered.gap > 0. && entered.gap < 6.);
        let next_frame = mid + Duration::from_millis(38);
        let exited = motion.sample(false, next_frame, false);
        assert_eq!((exited.opacity, exited.gap), (entered.opacity, entered.gap));
        let interrupted = motion.sample(false, next_frame + Duration::from_millis(50), false);
        assert!(interrupted.opacity > 0. && interrupted.opacity < exited.opacity);
        assert_eq!(interrupted.gap, entered.gap);
        let restart = next_frame + Duration::from_millis(65);
        let resumed = motion.sample(true, restart, false);
        assert_eq!(
            (resumed.opacity, resumed.gap),
            (interrupted.opacity, interrupted.gap)
        );
        let open = motion.sample(true, restart + Duration::from_millis(150), false);
        assert_eq!((open.opacity, open.gap), (1., 6.));
        let exit_at = restart + Duration::from_millis(165);
        let leaving = motion.sample(false, exit_at, false);
        assert_eq!((leaving.opacity, leaving.gap), (1., 6.));
        let gone = motion.sample(false, exit_at + Duration::from_millis(150), false);
        assert_eq!((gone.opacity, gone.gap), (0., 0.));
        let fresh = motion.sample(true, exit_at + Duration::from_millis(165), false);
        assert_eq!((fresh.opacity, fresh.gap), (0., 0.));
        let reduced = motion.sample(true, exit_at + Duration::from_millis(181), true);
        assert_eq!((reduced.opacity, reduced.gap), (1., 6.));
        let gone = motion.sample(false, exit_at + Duration::from_millis(196), true);
        assert_eq!((gone.opacity, gone.gap), (0., 0.));
    }
}
