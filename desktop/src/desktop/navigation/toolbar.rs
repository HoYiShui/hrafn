use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use crate::desktop::{
    chrome::{SidebarToolbarLayout, ToolbarButtonBounds},
    layout::{focusable_button, glyph, row},
    motion::is_motion_reduced,
};
use ely_core::{
    primitives::{FocusNext, FocusPrev},
    theme::ActiveTheme,
};
use gpui::prelude::FluentBuilder;
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

mod feedback;
mod icons;

pub(super) use feedback::ToolbarFeedback;
use feedback::{ToolbarControl, ToolbarCoverage, track_toolbar_button};

const BUTTON_RADIUS: Pixels = px(12.);
const ICON_SIZE: Pixels = px(15.);

actions!(sidebar, [ToggleSidebar, GoBack, GoForward, NewSession]);

pub(super) fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("cmd-b", ToggleSidebar, Some("HrafnDesktop")),
        KeyBinding::new("cmd-[", GoBack, Some("HrafnDesktop")),
        KeyBinding::new("cmd-]", GoForward, Some("HrafnDesktop")),
        KeyBinding::new("cmd-n", NewSession, Some("HrafnDesktop")),
    ]);
}

#[derive(Clone, Copy)]
pub(super) enum Direction {
    Back,
    Forward,
}

#[derive(Default)]
pub(super) struct History {
    back: VecDeque<usize>,
    forward: VecDeque<usize>,
}

impl History {
    pub(super) fn visit(&mut self, previous: usize) {
        if self.back.len() == 100 {
            self.back.pop_front();
        }
        self.back.push_back(previous);
        self.forward.clear();
    }

    pub(super) fn remove(&mut self, index: usize) {
        self.back.retain(|&i| i != index);
        self.forward.retain(|&i| i != index);
    }

    fn target(
        &self,
        direction: Direction,
        current: usize,
        allowed: impl Fn(usize) -> bool,
    ) -> Option<usize> {
        let stack = match direction {
            Direction::Back => &self.back,
            Direction::Forward => &self.forward,
        };
        stack
            .iter()
            .rev()
            .copied()
            .find(|&i| i != current && allowed(i))
    }

    pub(super) fn traverse(&mut self, direction: Direction, current: usize, target: usize) {
        let (from, to) = match direction {
            Direction::Back => (&mut self.back, &mut self.forward),
            Direction::Forward => (&mut self.forward, &mut self.back),
        };
        if let Some(pos) = from.iter().rposition(|&i| i == target) {
            from.truncate(pos);
            to.push_back(current);
        }
    }
}

impl Desktop {
    fn history_target(&self, direction: Direction) -> Option<usize> {
        self.navigation
            .history
            .target(direction, self.current, |i| {
                !self.is_navigation_revoked(i)
                    && !self.is_session_archived(i)
                    && (!self.sessions[i].is_personal() || self.personal == Some(i))
            })
    }

    fn navigate_history(
        &mut self,
        direction: Direction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.can_navigate_sessions(cx)
            && !self.is_settings_open()
            && let Some(index) = self.history_target(direction)
        {
            self.navigate_to_session(index, Some(direction), window, cx);
        }
    }

    fn toggle_sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some()
            || self.is_settings_open()
            || self.navigation.resize_origin.is_some()
            || self.navigation.query.read(cx).edits().1
        {
            return;
        }
        self.close_session_search(window, cx);
        self.workspace
            .toggle_sidebar_with_motion(std::time::Instant::now(), is_motion_reduced(cx));
        self.clear_pair_pointer(cx);
        if let Some(chart) = self.sessions[self.current].visible_chart() {
            chart.update(cx, |chart, cx| {
                chart.clear_pointer();
                cx.notify();
            });
        }
        cx.notify();
    }

    pub(super) fn start_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_navigate_sessions(cx) && !self.is_settings_open() && self.can_create_session() {
            self.create_session(window, cx);
        }
    }

    pub(super) fn toolbar_actions(&self, root: Div, cx: &Context<Self>) -> Div {
        root.capture_action(cx.listener(|app, _: &FocusNext, _, cx| {
            app.navigation.toolbar_feedback.clear_pointer_focus();
            cx.notify();
        }))
        .capture_action(cx.listener(|app, _: &FocusPrev, _, cx| {
            app.navigation.toolbar_feedback.clear_pointer_focus();
            cx.notify();
        }))
        .on_mouse_down(
            MouseButton::Navigate(NavigationDirection::Back),
            cx.listener(|app, _, window, cx| app.navigate_history(Direction::Back, window, cx)),
        )
        .on_mouse_down(
            MouseButton::Navigate(NavigationDirection::Forward),
            cx.listener(|app, _, window, cx| app.navigate_history(Direction::Forward, window, cx)),
        )
        .on_action(cx.listener(|app, _: &ToggleSidebar, window, cx| app.toggle_sidebar(window, cx)))
        .on_action(cx.listener(|app, _: &GoBack, window, cx| {
            app.navigate_history(Direction::Back, window, cx)
        }))
        .on_action(cx.listener(|app, _: &GoForward, window, cx| {
            app.navigate_history(Direction::Forward, window, cx)
        }))
        .on_action(cx.listener(|app, _: &NewSession, window, cx| app.start_session(window, cx)))
    }

    pub(in crate::desktop) fn sidebar_toolbar(
        &self,
        layout: SidebarToolbarLayout,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let now = cx.background_executor().now();
        // The toolbar row changes identity when the sidebar switches sides of the transition.
        let handles = window.use_keyed_state("sidebar-toolbar-focus", cx, |_, cx| {
            std::array::from_fn::<_, 5, _>(|_| cx.focus_handle().tab_stop(true))
        });
        let feedback = &self.navigation.toolbar_feedback;
        let reduced = is_motion_reduced(cx);
        let covered = self.navigation.has_overlay() || self.is_settings_open();
        let coverage = match (covered, feedback.covered) {
            (true, _) => ToolbarCoverage::Covered,
            (false, true) => ToolbarCoverage::Restoring,
            (false, false) => ToolbarCoverage::Exposed,
        };
        if covered != feedback.covered {
            let view = cx.weak_entity();
            window.defer(cx, move |_, cx| {
                let _ = view.update(cx, |app, cx| {
                    app.navigation.toolbar_feedback.set_covered(covered);
                    cx.notify();
                });
            });
        }
        let active = window.is_window_active();
        let handles = handles.read(cx);
        let keyboard = feedback.keyboard_focus(handles, window);
        // A reactivated window can receive Tab before the pointer moves.
        let tracking = active
            && coverage == ToolbarCoverage::Exposed
            && (!feedback.suspended || keyboard.is_some());
        let p = if self.workspace.sidebar_visible() {
            Palette::sidebar(cx)
        } else {
            Palette::get(cx)
        };
        let visible = self.workspace.sidebar_visible();
        let searching = self.navigation.searching;
        let rotation = std::f32::consts::PI * (1. - self.workspace.sidebar_reveal());
        let unread = !visible
            && self.sessions.iter().enumerate().any(|(index, _)| {
                !self.is_navigation_revoked(index)
                    && !self.is_session_archived(index)
                    && self.get_navigation_unread_count(index) > 0
            });
        let creation = self.session_creation_status();
        let pointer_moved = !window.last_input_was_keyboard();
        let dark = cx.theme().mode() == ely_core::theme::Mode::Dark;
        let tool = |index: usize,
                    id: &'static str,
                    label: String,
                    keys: &'static str,
                    svg: &'static [u8],
                    enabled: bool| {
            let history = matches!(id, "session-back" | "session-forward");
            let hovered = enabled && tracking && feedback.current == Some(id);
            let hover_opacity = feedback.opacity(id, now, reduced);
            let press_scale = feedback.scale(id, now, reduced);
            let opacity = if !enabled {
                // History uses 20% icon opacity with a further 50% disabled dim.
                if history { 0.1 } else { 0.35 }
            } else if tracking {
                hover_opacity
            } else {
                0.6
            };
            let fill = if history && enabled && tracking {
                let alpha = if dark { 0.09 } else { 0.06 };
                rgb(p.text).opacity(alpha * feedback.history_fill(id, now, reduced))
            } else if hovered {
                rgb(Palette::muted_fill(cx))
            } else if id == "search-sessions" && searching {
                rgb(p.accent_fill)
            } else {
                transparent_black().into()
            };
            let scale = if enabled && active { press_scale } else { 1. };
            let control = if enabled {
                let focus_color = if dark {
                    0xc6c8ce
                } else if hovered {
                    0x45474e
                } else {
                    0x8b8c91
                };
                toolbar_button(p, id, tracking && keyboard == Some(index), focus_color)
                    .track_focus(&handles[index])
            } else {
                window_button_probe!(row(), id)
                    .id(id)
                    .role(Role::Button)
                    .justify_center()
                    .cursor_default()
                    .tab_stop(false)
            };
            let bounds = layout.button_bounds(index);
            position_toolbar_button(control, bounds.layout)
                .px_0()
                .rounded(BUTTON_RADIUS)
                .aria_label(format!("{label} {keys}"))
                .when(
                    tracking
                        && (enabled
                            || id == "new-session"
                                && keyboard.is_none()
                                && feedback.allows_tooltip(id)),
                    |b| {
                        let tip = Tooltip::with_meta(label, keys)
                            .below()
                            .with_toolbar_bounds(bounds)
                            .with_hover_mode(HoverListenerMode::InputModalityIndependent);
                        b.desktop_tip(if enabled {
                            tip.with_visibility(feedback.shows_button_tip(
                                id,
                                index,
                                keyboard,
                                pointer_moved,
                            ))
                            .with_keyboard_focus(keyboard == Some(index))
                        } else {
                            tip
                        })
                    },
                )
                .child(
                    toolbar_face(bounds.layout.size, scale, fill, opacity)
                        .child(glyph(svg, f32::from(ICON_SIZE * scale), p.text).when(
                            id == "toggle-sidebar" && rotation != 0.,
                            |icon| {
                                icon.with_transformation(Transformation::rotate(radians(rotation)))
                            },
                        ))
                        .when(id == "toggle-sidebar" && unread, |face| {
                            face.child(
                                div()
                                    .absolute()
                                    .size(px(8.) * scale)
                                    .top(px(-1.625) * scale)
                                    .right(px(-1.625) * scale)
                                    .border(px(2.) * scale)
                                    .border_color(rgb(p.background))
                                    .rounded_full()
                                    .bg(rgb(p.focus)),
                            )
                        }),
                )
        };
        let wrap = |index, target: ToolbarControl<Self>, control, enabled: bool| {
            // Pointer hits follow the face through the release rebound too.
            let scale = if enabled && active {
                feedback.scale(target.id(), now, reduced)
            } else {
                1.
            };
            track_toolbar_button(
                control,
                layout.button_bounds(index),
                target,
                enabled.then_some(scale),
                coverage,
                |app| &mut app.navigation.toolbar_feedback,
                cx,
            )
        };
        let history = |index, id, direction, caption: &str, keys, svg| {
            let next = self.history_target(direction);
            let label = next.map_or_else(
                || caption.to_owned(),
                |index| {
                    let title = self.navigation_title(index);
                    let short = if title.chars().count() > 22 {
                        format!("{}…", title.chars().take(21).collect::<String>())
                    } else {
                        title.to_owned()
                    };
                    format!("{caption}到“{short}”")
                },
            );
            let enabled = next.is_some();
            let control = tool(index, id, label, keys, svg, enabled).when(enabled, |b| {
                b.on_click(cx.listener(move |app, event, window, cx| {
                    if app.navigation.toolbar_feedback.accepts_click(event) {
                        app.navigate_history(direction, window, cx);
                    }
                }))
            });
            wrap(index, ToolbarControl::Standard(id), control, enabled)
        };
        let tools = toolbar_row(layout)
            .id(if visible {
                "sidebar-open-tools"
            } else {
                "sidebar-closed-tools"
            })
            .child(wrap(
                0,
                ToolbarControl::Standard("toggle-sidebar"),
                tool(
                    0,
                    "toggle-sidebar",
                    if visible {
                        "收起侧边栏"
                    } else {
                        "展开侧边栏"
                    }
                    .into(),
                    "⌘B",
                    icons::TOGGLE,
                    true,
                )
                .aria_expanded(visible)
                .on_click(cx.listener(|app, event, window, cx| {
                    if app.navigation.toolbar_feedback.accepts_click(event) {
                        app.navigation.toolbar_feedback.sidebar_tip_dismissed = true;
                        app.toggle_sidebar(window, cx);
                    }
                })),
                true,
            ))
            .child(history(
                1,
                "session-back",
                Direction::Back,
                "后退",
                "⌘[",
                icons::BACK,
            ))
            .child(history(
                2,
                "session-forward",
                Direction::Forward,
                "前进",
                "⌘]",
                icons::FORWARD,
            ))
            .child(wrap(
                3,
                ToolbarControl::Search {
                    sidebar_visible: visible,
                    activate: |app, window, cx| {
                        if !app.navigation.has_overlay() && !app.is_settings_open() {
                            app.open_session_search(window, cx);
                        }
                    },
                },
                tool(
                    3,
                    "search-sessions",
                    if searching {
                        "关闭搜索"
                    } else {
                        "搜索会话"
                    }
                    .into(),
                    if searching { "Esc" } else { "⌘K" },
                    icons::SEARCH,
                    true,
                )
                .aria_expanded(searching)
                .on_click(cx.listener(|app, event, window, cx| {
                    if !app.navigation.toolbar_feedback.accepts_click(event) {
                        return;
                    }
                    if app.navigation.searching {
                        app.close_session_search(window, cx);
                    } else {
                        app.open_session_search(window, cx);
                    }
                })),
                true,
            ))
            .child(wrap(
                4,
                ToolbarControl::Standard("new-session"),
                tool(
                    4,
                    "new-session",
                    creation.unwrap_or("新建会话").into(),
                    "⌘N",
                    icons::NEW,
                    self.can_create_session(),
                )
                .when(self.can_create_session(), |b| {
                    b.on_click(cx.listener(|app, event, window, cx| {
                        if app.navigation.toolbar_feedback.accepts_click(event) {
                            app.start_session(window, cx);
                        }
                    }))
                }),
                self.can_create_session(),
            ));
        if active && !reduced && feedback.is_animating() {
            window.request_animation_frame();
        }
        tools
    }
}

fn toolbar_button(
    p: &'static Palette,
    id: &'static str,
    focused: bool,
    focus_color: u32,
) -> Stateful<Div> {
    focusable_button(p, id)
        .focus_visible(|style| style)
        .when(focused, |button| {
            // MyGo draws a 2 px ring outside a 1 px gap. Paint only, so the
            // expanded outline never participates in transformed pointer hits.
            button.child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, window, _| {
                        window.paint_quad(quad(
                            bounds.dilate(px(3.)),
                            BUTTON_RADIUS + px(3.),
                            transparent_black(),
                            px(2.),
                            // Light is the rendered reference ring converted to sRGB.
                            rgb(focus_color),
                            BorderStyle::Solid,
                        ));
                    },
                )
                .absolute()
                .inset_0(),
            )
        })
}

fn toolbar_row(layout: SidebarToolbarLayout) -> Div {
    row()
        .relative()
        .mt(layout.top())
        .w(layout.right() - layout.left())
        .h(layout.button_bounds(0).layout.size.height)
        .flex_shrink_0()
        .occlude()
}

fn position_toolbar_button(control: Stateful<Div>, bounds: Bounds<Pixels>) -> Stateful<Div> {
    control
        .absolute()
        .left(bounds.origin.x)
        .top_0()
        .w(bounds.size.width)
        .h(bounds.size.height)
}

fn toolbar_face(button: Size<Pixels>, scale: f32, fill: Rgba, opacity: f32) -> Div {
    row()
        .relative()
        .flex_shrink_0()
        .w(button.width * scale)
        .h(button.height * scale)
        .justify_center()
        .rounded(BUTTON_RADIUS * scale)
        .bg(fill)
        .opacity(opacity)
}

#[cfg(test)]
mod tests {
    use super::{
        Direction::{Back, Forward},
        History,
    };

    #[cfg(feature = "replay-gpu")]
    #[gpui::test]
    fn pressing_an_already_hovered_tool_scales_the_click_target(cx: &mut gpui::TestAppContext) {
        use gpui::*;
        use std::{cell::Cell, rc::Rc};

        struct Tool {
            face: Rc<Cell<Bounds<Pixels>>>,
            feedback: super::ToolbarFeedback,
            clicks: usize,
            toggle_clicks: usize,
            sidebar_visible: bool,
            occluded: bool,
        }
        impl Render for Tool {
            fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                let now = cx.background_executor().now();
                let reduced = cx.reduce_motion();
                let layout = super::SidebarToolbarLayout::new(px(266.), 1., window.scale_factor());
                let bounds = layout.button_bounds(3);
                let scale = self.feedback.scale("search-sessions", now, reduced);
                if self.feedback.is_animating() && !reduced {
                    window.request_animation_frame();
                }
                let face = self.face.clone();
                let button = super::position_toolbar_button(
                    super::row()
                        .justify_center()
                        .on_children_prepainted(move |bounds, _, _| face.set(bounds[0]))
                        .id("search-sessions")
                        .role(Role::Button)
                        .tab_index(0),
                    bounds.layout,
                )
                .on_click(cx.listener(|view, event, _, _| {
                    if view.feedback.accepts_click(event) {
                        view.clicks += 1;
                    }
                }))
                .child(super::toolbar_face(
                    bounds.layout.size,
                    scale,
                    rgb(0x303344),
                    self.feedback.opacity("search-sessions", now, reduced),
                ));
                let button = super::track_toolbar_button(
                    button,
                    bounds,
                    super::ToolbarControl::Search {
                        sidebar_visible: self.sidebar_visible,
                        activate: |view: &mut Tool, _, _| view.clicks += 1,
                    },
                    Some(scale),
                    super::ToolbarCoverage::Exposed,
                    |view| &mut view.feedback,
                    cx,
                );
                let toggle_bounds = layout.button_bounds(0);
                let palette = super::Palette::sidebar(cx);
                let opacity = self.feedback.opacity("toggle-sidebar", now, reduced);
                let toggle = super::position_toolbar_button(
                    super::toolbar_button(palette, "toggle-sidebar", false, 0x8b8c91)
                        .px_0()
                        .opacity(opacity),
                    toggle_bounds.layout,
                )
                .on_click(cx.listener(|view, event, _, _| {
                    if view.feedback.accepts_click(event) {
                        view.toggle_clicks += 1;
                    }
                }));
                let toggle = super::track_toolbar_button(
                    toggle,
                    toggle_bounds,
                    super::ToolbarControl::Standard("toggle-sidebar"),
                    Some(1.),
                    super::ToolbarCoverage::Exposed,
                    |view| &mut view.feedback,
                    cx,
                );
                super::row()
                    .items_start()
                    .child(div().w(layout.left()))
                    .child(
                        super::toolbar_row(layout)
                            .child(toggle)
                            .child(button)
                            .children(
                                self.occluded
                                    .then(|| div().absolute().size_full().occlude()),
                            ),
                    )
            }
        }

        let face = Rc::new(Cell::new(Bounds::default()));
        let (view, cx) = cx.add_window_view(|window, cx| {
            cx.observe_window_activation(window, |view: &mut Tool, window, cx| {
                if !window.is_window_active() {
                    view.feedback.suspend();
                    cx.notify();
                }
            })
            .detach();
            Tool {
                face: face.clone(),
                feedback: Default::default(),
                clicks: 0,
                toggle_clicks: 0,
                sidebar_visible: true,
                occluded: false,
            }
        });
        let frame_after = |cx: &mut VisualTestContext, ms| {
            cx.executor()
                .advance_clock(super::Duration::from_millis(ms));
            cx.update(|window, app| {
                window.simulate_next_frame(app);
            });
            cx.run_until_parked();
        };
        cx.update(|window, _| window.activate_window());
        cx.run_until_parked();
        assert!(cx.update(|window, _| window.is_window_active()));
        cx.simulate_scale_factor_change(2.);
        frame_after(cx, 0);
        let bounds = Bounds::new(point(px(194.5), px(10.)), size(px(26.), px(26.)));
        let center = bounds.center();
        let edge = point(bounds.origin.x + px(0.5), px(9.75));
        let outside = point(bounds.origin.x - px(0.5), center.y);
        let left = MouseButton::Left;
        let modifiers = Modifiers::default();
        cx.simulate_mouse_move(center, None, modifiers);
        frame_after(cx, 200);
        assert_eq!(face.get(), bounds);
        let previous = cx.update(|window, app| {
            let focus = app.focus_handle();
            window.focus(&focus, app);
            focus
        });
        cx.simulate_mouse_down(center, left, modifiers);
        assert!(
            cx.update(|window, app| { window.focused(app).is_some_and(|focus| focus != previous) })
        );
        assert_eq!(face.get(), bounds);
        frame_after(cx, 16);
        assert!(face.get().size.width < px(26.) && face.get().size.width > px(23.5));
        frame_after(cx, 144);
        let pressed = face.get().size.width;
        assert_eq!(pressed, (px(26.) * 0.9 * 2.).round() / 2.);

        cx.simulate_mouse_move(outside, left, modifiers);
        frame_after(cx, 160);
        assert_eq!(face.get(), bounds);
        assert_eq!(
            cx.read(|app| view.read(app).feedback.current),
            Some("search-sessions")
        );
        cx.simulate_mouse_move(edge, left, modifiers);
        frame_after(cx, 160);
        assert_eq!(face.get().size.width, pressed);
        cx.simulate_mouse_up(edge, left, modifiers);
        frame_after(cx, 160);
        assert_eq!(face.get(), bounds);
        assert_eq!(cx.read(|app| view.read(app).clicks), 0);

        // Release against the last rendered face, including its fractional origin.
        for (offset, clicks) in [(0.5, 0), (2., 1)] {
            cx.simulate_mouse_move(center, None, modifiers);
            cx.simulate_mouse_down(center, left, modifiers);
            frame_after(cx, 160);
            cx.simulate_mouse_up(point(bounds.left() + px(offset), center.y), left, modifiers);
            frame_after(cx, 160);
            assert_eq!(cx.read(|app| view.read(app).clicks), clicks);
        }

        cx.simulate_mouse_down(center, left, modifiers);
        cx.simulate_mouse_move(outside, left, modifiers);
        cx.simulate_mouse_up(outside, left, modifiers);
        frame_after(cx, 160);
        assert_eq!(face.get(), bounds);
        assert_eq!(cx.read(|app| view.read(app).clicks), 1);

        let toggle_left_edge = point(px(106.75), px(22.75));
        let toggle_outside = point(px(106.625), px(22.75));
        assert_eq!(cx.read(|app| view.read(app).toggle_clicks), 0);
        for (position, clicks) in [(toggle_outside, 0), (toggle_left_edge, 1)] {
            cx.simulate_mouse_move(position, None, modifiers);
            cx.simulate_mouse_down(position, left, modifiers);
            cx.simulate_mouse_up(position, left, modifiers);
            assert_eq!(cx.read(|app| view.read(app).toggle_clicks), clicks);
        }

        cx.simulate_mouse_move(center, None, modifiers);
        cx.simulate_mouse_down(center, left, modifiers);
        cx.simulate_mouse_move(toggle_left_edge, left, modifiers);
        frame_after(cx, 160);
        cx.read(|app| {
            let feedback = &view.read(app).feedback;
            assert_eq!(feedback.current, Some("search-sessions"));
            assert!(feedback.allows_tooltip("search-sessions"));
            assert!(!feedback.allows_tooltip("toggle-sidebar"));
            assert!(!feedback.shows_tooltip("search-sessions"));
            assert!(!feedback.shows_tooltip("toggle-sidebar"));
        });
        cx.simulate_mouse_up(toggle_left_edge, left, modifiers);
        frame_after(cx, 200);
        cx.read(|app| {
            let tool = view.read(app);
            assert_eq!(tool.feedback.current, Some("toggle-sidebar"));
            assert!(tool.feedback.shows_tooltip("toggle-sidebar"));
            assert_eq!(tool.clicks, 1);
            assert_eq!(tool.toggle_clicks, 1);
        });

        for position in [
            point(center.x, px(9.625)),
            point(center.x, px(35.75)),
            point(bounds.right(), center.y),
        ] {
            cx.simulate_mouse_move(position, None, modifiers);
            cx.simulate_mouse_down(position, left, modifiers);
            cx.simulate_mouse_up(position, left, modifiers);
            assert_eq!(cx.read(|app| view.read(app).clicks), 1);
        }

        let right_inner = point(bounds.right() - px(0.5), center.y);
        cx.simulate_mouse_move(center, None, modifiers);
        cx.simulate_mouse_down(center, left, modifiers);
        frame_after(cx, 160);
        cx.simulate_mouse_up(right_inner, left, modifiers);
        assert!(!face.get().contains(&right_inner));
        assert_eq!(cx.read(|app| view.read(app).clicks), 1);

        // A new press at the same point must still miss while the face rebounds.
        cx.simulate_mouse_down(right_inner, left, modifiers);
        cx.simulate_mouse_up(right_inner, left, modifiers);
        cx.read(|app| {
            let tool = view.read(app);
            assert_eq!(tool.clicks, 1);
            assert!(!tool.feedback.shows_tooltip("search-sessions"));
        });
        // Dragging back to the center cannot recover a press that missed.
        cx.simulate_mouse_down(right_inner, left, modifiers);
        cx.simulate_mouse_move(center, left, modifiers);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), 1);
        cx.simulate_mouse_move(right_inner, None, modifiers);

        frame_after(cx, 160);
        assert!(face.get().contains(&right_inner));
        assert!(cx.read(|app| view.read(app).feedback.shows_tooltip("search-sessions")));
        cx.simulate_mouse_down(right_inner, left, modifiers);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), 2);
        frame_after(cx, 200);

        // Crossing only the transformed edge of a settled, held button does
        // not itself start a rebound. The display can tick without a new frame.
        cx.simulate_mouse_down(center, left, modifiers);
        frame_after(cx, 160);
        frame_after(cx, 0);
        assert!(!cx.read(|app| view.read(app).feedback.is_animating()));
        let settled_face = face.get();
        let fringe = point(
            settled_face.right() + (bounds.right() - settled_face.right()) / 2.,
            center.y,
        );
        assert!(bounds.contains(&fringe) && !settled_face.contains(&fringe));
        cx.simulate_mouse_move(fringe, left, modifiers);
        for elapsed in [0, 40, 40, 80] {
            frame_after(cx, elapsed);
            assert_eq!(face.get(), settled_face);
        }
        cx.simulate_mouse_up(fringe, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), 2);
        frame_after(cx, 160);

        // If the window redraws during the held gesture, its committed
        // transform can bring the same point back into the click target.
        cx.simulate_mouse_down(center, left, modifiers);
        frame_after(cx, 160);
        frame_after(cx, 0);
        cx.simulate_mouse_move(fringe, left, modifiers);
        cx.update(|window, _| window.refresh());
        frame_after(cx, 0);
        frame_after(cx, 80);
        assert!(face.get().contains(&fringe));
        cx.simulate_mouse_up(fringe, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), 3);
        frame_after(cx, 160);

        cx.update(|_, app| app.set_reduce_motion(true));
        cx.simulate_mouse_down(center, left, modifiers);
        assert_eq!(face.get().size.width, pressed);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(face.get(), bounds);

        cx.deactivate_window();
        cx.update(|window, _| window.activate_window());
        cx.run_until_parked();
        assert_eq!(cx.read(|app| view.read(app).feedback.current), None);
        cx.simulate_mouse_move(point(center.x + px(0.5), center.y), None, modifiers);
        assert_eq!(
            cx.read(|app| view.read(app).feedback.current),
            Some("search-sessions")
        );

        cx.update(|_, app| app.set_reduce_motion(false));
        cx.simulate_mouse_move(center, None, modifiers);
        frame_after(cx, 200);
        let clicks = cx.read(|app| view.read(app).clicks);
        cx.simulate_mouse_down(center, left, modifiers);
        frame_after(cx, 96);
        cx.simulate_keystrokes("left");
        frame_after(cx, 240);
        assert!(cx.update(|window, _| window.last_input_was_keyboard()));
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(
            cx.read(|app| view.read(app).clicks),
            clicks + 1,
            "releasing over the same search button after Left must click exactly once",
        );
        frame_after(cx, 160);

        // A keyboard-interrupted release still needs both the original press
        // and a hit in the rendered frame.
        for (down, up) in [
            (center, outside),
            (center, fringe),
            (outside, center),
            (toggle_left_edge, center),
        ] {
            cx.simulate_mouse_down(down, left, modifiers);
            frame_after(cx, 96);
            cx.simulate_keystrokes("left");
            frame_after(cx, 240);
            cx.simulate_mouse_up(up, left, modifiers);
            assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 1);
            frame_after(cx, 160);
        }

        for (occluded, sidebar_visible) in [(true, true), (false, false)] {
            cx.simulate_mouse_down(center, left, modifiers);
            cx.update(|_, app| {
                view.update(app, |tool, cx| {
                    tool.occluded = occluded;
                    tool.sidebar_visible = sidebar_visible;
                    cx.notify();
                });
            });
            cx.simulate_keystrokes("left");
            frame_after(cx, 240);
            cx.simulate_mouse_up(center, left, modifiers);
            assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 1);
            cx.update(|_, app| {
                view.update(app, |tool, cx| {
                    tool.occluded = false;
                    tool.sidebar_visible = true;
                    cx.notify();
                });
            });
            frame_after(cx, 160);
        }

        cx.simulate_mouse_down(center, left, modifiers);
        cx.deactivate_window();
        cx.simulate_mouse_up(center, left, modifiers);
        cx.update(|window, _| window.activate_window());
        frame_after(cx, 240);
        assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 1);

        cx.simulate_mouse_down(center, left, modifiers);
        cx.simulate_keystrokes("left");
        cx.deactivate_window();
        cx.update(|window, _| window.activate_window());
        frame_after(cx, 240);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 1);
        frame_after(cx, 240);
        assert!(cx.read(|app| view.read(app).feedback.shows_tooltip("search-sessions")));

        cx.simulate_mouse_down(center, left, modifiers);
        cx.simulate_keystrokes("left");
        cx.simulate_mouse_move(point(center.x + px(0.5), center.y), left, modifiers);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 2);
        cx.simulate_mouse_down(center, left, modifiers);
        cx.deactivate_window();
        cx.update(|window, _| window.activate_window());
        frame_after(cx, 200);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 2);
        cx.simulate_mouse_down(center, left, modifiers);
        cx.simulate_mouse_up(center, left, modifiers);
        assert_eq!(cx.read(|app| view.read(app).clicks), clicks + 3);

        for (id, position, key) in [
            ("search-sessions", center, "enter"),
            ("toggle-sidebar", toggle_left_edge, "space"),
        ] {
            cx.simulate_mouse_move(position, None, modifiers);
            cx.simulate_mouse_down(position, left, modifiers);
            cx.simulate_mouse_up(position, left, modifiers);
            let target = cx.update(|window, app| window.focused(app).unwrap());
            let check_ring = |cx: &mut VisualTestContext, expected| {
                cx.draw(bounds.origin, bounds.size, |window, app| {
                    let palette = super::Palette::sidebar(app);
                    let feedback = &view.read(app).feedback;
                    let focused = feedback.keyboard_focus(std::slice::from_ref(&target), window);
                    assert_eq!(focused.is_some(), expected, "{id}");
                    let mut button =
                        super::toolbar_button(palette, id, expected, 0x8b8c91).track_focus(&target);
                    let style = button
                        .interactivity()
                        .compute_style(None, None, window, app);
                    assert!(
                        style.box_shadow.is_empty() && style.background.is_none(),
                        "{id}"
                    );
                    div()
                });
            };
            cx.update(|window, app| window.focus(&previous, app));
            cx.simulate_keystrokes("escape");
            cx.update(|window, app| window.focus(&target, app));
            check_ring(cx, false);
            let count = |app: &App| {
                let tool = view.read(app);
                if id == "search-sessions" {
                    tool.clicks
                } else {
                    tool.toggle_clicks
                }
            };
            let before = cx.read(count);
            cx.update(|window, app| {
                let keystroke = Keystroke::parse_with_os(key, OperatingSystem::Mac).unwrap();
                window.dispatch_keystroke(keystroke.clone(), app);
                window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), app);
            });
            assert_eq!(cx.read(count), before + 1);
            check_ring(cx, true);
            cx.simulate_mouse_move(outside, None, modifiers);
            check_ring(cx, true);
            cx.update(|window, app| window.focus(&previous, app));
            check_ring(cx, false);
            cx.simulate_keystrokes("escape");
            cx.update(|window, app| window.focus(&target, app));
            check_ring(cx, true);
        }
    }

    #[cfg(feature = "replay-gpu")]
    #[test]
    fn keyboard_tip_follows_tab_and_escape_keeps_focus() {
        use super::{Tooltip, TooltipExt};
        use gpui::*;
        use std::sync::Arc;

        struct Tools {
            handles: [FocusHandle; 3],
            feedback: super::ToolbarFeedback,
            escapes: usize,
        }
        impl Render for Tools {
            fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
                let keyboard = self.feedback.keyboard_focus(&self.handles[..2], window);
                let mut row = super::row().on_key_down(cx.listener(
                    |view, event: &KeyDownEvent, window, cx| match event.keystroke.key.as_str() {
                        "tab" => {
                            view.feedback.clear_pointer_focus();
                            if event.keystroke.modifiers.shift {
                                window.focus_prev(cx);
                            } else {
                                window.focus_next(cx);
                            }
                            cx.notify();
                        }
                        "escape" => view.escapes += 1,
                        _ => {}
                    },
                ));
                for (index, id) in ["search-sessions", "new-session"].into_iter().enumerate() {
                    let visible = self.feedback.shows_button_tip(
                        id,
                        index,
                        keyboard,
                        !window.last_input_was_keyboard(),
                    );
                    row = row.child(
                        super::toolbar_button(
                            super::Palette::sidebar(cx),
                            id,
                            keyboard == Some(index),
                            0x8b8c91,
                        )
                        .track_focus(&self.handles[index])
                        .size(px(26.))
                        .desktop_tip(
                            Tooltip::with_meta(id, "⌘K")
                                .below()
                                .with_visibility(visible)
                                .with_keyboard_focus(keyboard == Some(index)),
                        ),
                    );
                }
                row.child(
                    div()
                        .id("outside")
                        .track_focus(&self.handles[2])
                        .size(px(26.)),
                )
            }
        }
        let mut app = TestApp::with_text_system_and_assets(
            Arc::new(NoopTextSystem::new()),
            Arc::new(ely_core::Assets),
        );
        app.update(|cx| ely_core::theme::Theme::init(cx));
        let mut window = app.open_window(|_, cx| Tools {
            handles: std::array::from_fn(|_| cx.focus_handle().tab_stop(true)),
            feedback: Default::default(),
            escapes: 0,
        });
        window.update(|view, window, cx| window.focus(&view.handles[0], cx));
        window.draw();
        for (keys, focused, escapes) in [
            ("tab", 1, 0),
            ("shift-tab", 0, 0),
            ("escape", 0, 0),
            ("escape", 0, 1),
            ("tab", 1, 1),
            ("tab", 2, 1),
            ("escape", 2, 2),
            ("shift-tab", 1, 2),
            ("escape", 1, 2),
        ] {
            window.simulate_keystrokes(keys);
            window.draw();
            window.update(|view, window, _| {
                assert!(view.handles[focused].is_focused(window), "{keys}");
                assert_eq!(view.escapes, escapes, "{keys}");
            });
        }
    }

    #[test]
    fn disabled_toolbar_button_exposes_disabled_accesskit_semantics() {
        use gpui::*;

        let bounds = super::SidebarToolbarLayout::new(px(266.), 1., 2.).button_bounds(1);
        for enabled in [false, true] {
            let control = div().id("history").role(Role::Button).aria_label("Back");
            let control = if enabled {
                control.on_click(|_, _, _| {})
            } else {
                control
            };
            let element = bounds
                .wrap_button(control, enabled, 1., |_, _, _, _| {})
                .into_element();
            let mut node = accesskit::Node::new(element.a11y_role().unwrap());
            element.write_a11y_info(&mut node);
            assert_eq!(node.role(), Role::Button);
            assert_eq!(node.label(), Some("Back"));
            assert_eq!(node.is_disabled(), !enabled);
            assert_eq!(node.supports_action(AccessibleAction::Click), enabled);
        }
    }

    #[test]
    fn toolbar_snaps_absolute_edges_at_each_scale() {
        use super::{SidebarToolbarLayout, px, size};
        for (scale, expected_x, expected_y) in [
            (1., [107., 136., 165., 195., 224.], 10.),
            (2., [107., 136., 165.5, 194.5, 224.], 10.),
            (4., [106.75, 136., 165.25, 194.5, 223.75], 9.75),
        ] {
            let open = SidebarToolbarLayout::new(px(266.), 1., scale);
            let resized = SidebarToolbarLayout::new(px(306.), 1., scale);
            let closed = SidebarToolbarLayout::new(px(306.), 0., scale);
            assert_eq!(open.top(), px(expected_y));
            assert_eq!(closed.left(), px((99.25_f32 * scale).round() / scale));
            for (index, x) in expected_x.into_iter().enumerate() {
                let button = open.button_bounds(index).layout;
                assert_eq!(open.left() + button.origin.x, px(x));
                assert_eq!(button.size, size(px(26.), px(26.)));
                assert_eq!(resized.button_bounds(index).layout, button);
                assert_eq!(resized.left() + button.origin.x, px(x + 40.));
            }
        }
    }

    #[test]
    fn history_keeps_repeat_visits_until_a_new_branch() {
        let mut history = History::default();
        for id in [0, 1, 0] {
            history.visit(id);
        }
        assert_eq!(history.target(Back, 2, |_| true), Some(0));
        history.traverse(Back, 2, 0);
        assert_eq!(history.target(Back, 0, |_| true), Some(1));
        history.traverse(Back, 0, 1);
        assert_eq!(history.target(Forward, 1, |_| true), Some(0));
        history.remove(0);
        assert_eq!(history.target(Forward, 1, |_| true), Some(2));
        history.visit(1);
        assert_eq!(history.target(Forward, 3, |_| true), None);
        assert_eq!(history.target(Back, 3, |i| i != 1), None);
    }
}
