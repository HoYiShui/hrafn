use super::*;
use crate::desktop::tooltip::{Tooltip, TooltipExt};
use crate::desktop::{
    chrome::{SIDEBAR_TOOL_GAP, SIDEBAR_TOOL_SIZE},
    layout::{focusable_button, glyph, row},
};
use ely_core::{primitives::FocusRing, theme::ActiveTheme};
use gpui::prelude::FluentBuilder;
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

const FADE: Duration = Duration::from_millis(200);

#[derive(Default)]
pub(super) struct ToolbarHover {
    current: Option<&'static str>,
    suspended: bool,
    fades: HashMap<&'static str, (Instant, f32)>,
}

impl ToolbarHover {
    pub(super) fn suspend(&mut self) {
        self.current = None;
        self.suspended = true;
        self.fades.clear();
    }

    fn update_hover(&mut self, id: &'static str, inside: bool, now: Instant) {
        if self.suspended || (self.current == Some(id)) == inside {
            return;
        }
        if let Some(old) = self.current {
            self.fades.insert(old, (now, self.opacity(old, now, false)));
        }
        if inside {
            self.fades.insert(id, (now, self.opacity(id, now, false)));
        }
        self.current = inside.then_some(id);
    }

    fn opacity(&self, id: &'static str, now: Instant, reduced: bool) -> f32 {
        let target = if self.current == Some(id) { 1. } else { 0.6 };
        let Some(&(start, from)) = self.fades.get(id) else {
            return target;
        };
        let elapsed = now.saturating_duration_since(start);
        if reduced || elapsed >= FADE {
            return target;
        }
        // Solve the time coordinate of cubic-bezier(.4, 0, .2, 1).
        let time = elapsed.as_secs_f32() / FADE.as_secs_f32();
        let (mut lo, mut hi) = (0., 1.);
        for _ in 0..16 {
            let t = (lo + hi) / 2.;
            if t * (1.2 + t * (-1.8 + t * 1.6)) < time {
                lo = t;
            } else {
                hi = t;
            }
        }
        from + (target - from) * lo * lo * (3. - 2. * lo)
    }
}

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
            && !self.appearance_open
            && let Some(index) = self.history_target(direction)
        {
            self.navigate_to_session(index, Some(direction), window, cx);
        }
    }

    fn toggle_sidebar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.renaming.is_some()
            || self.appearance_open
            || self.navigation.resize_origin.is_some()
            || self.navigation.query.read(cx).edits().1
        {
            return;
        }
        self.close_session_search(window, cx);
        self.workspace
            .toggle_sidebar_with_motion(std::time::Instant::now(), cx.reduce_motion());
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
        if self.can_navigate_sessions(cx) && !self.appearance_open && self.can_create_session() {
            self.create_session(window, cx);
        }
    }

    pub(super) fn toolbar_actions(&self, root: Div, cx: &Context<Self>) -> Div {
        root.on_mouse_down(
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
        window: &mut Window,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let now = Instant::now();
        let hover = &self.navigation.toolbar_hover;
        let reduced = cx.reduce_motion() || cx.theme().reduced_motion;
        if !reduced
            && hover
                .fades
                .values()
                .any(|(start, _)| now.duration_since(*start) < FADE)
        {
            window.request_animation_frame();
        }
        let tracking = window.is_window_active() && !hover.suspended;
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
        let tool = |id: &'static str,
                    label: String,
                    keys: &'static str,
                    svg: &'static [u8],
                    enabled: bool| {
            let hovered = enabled && tracking && hover.current == Some(id);
            let opacity = if enabled && tracking {
                hover.opacity(id, now, reduced)
            } else {
                0.6
            };
            let fill = rgb(Palette::muted_fill(cx));
            let animate_press = enabled && !reduced;
            let mode = HoverListenerMode::InputModalityIndependent;
            let control = if enabled {
                // GPUI's style-only hover is suppressed by keyboard input even when
                // the tooltip's hitbox remains under the pointer after Escape.
                focusable_button(p, id)
                    .hover_listener_mode(mode)
                    .on_hover(cx.listener(move |app, inside, _, cx| {
                        app.navigation
                            .toolbar_hover
                            .update_hover(id, *inside, Instant::now());
                        cx.notify();
                    }))
            } else {
                window_button_probe!(row(), id)
                    .id(id)
                    .role(Role::Button)
                    .justify_center()
                    .flex_shrink_0()
            };
            control
                .size(SIDEBAR_TOOL_SIZE)
                .px_0()
                .rounded(px(12.))
                .aria_label(format!("{label} {keys}"))
                .when(!tracking, |b| {
                    b.on_mouse_move(cx.listener(move |app, _, window, cx| {
                        if window.is_window_active() {
                            let hover = &mut app.navigation.toolbar_hover;
                            hover.suspended = false;
                            hover.update_hover(id, enabled, Instant::now());
                            cx.notify();
                        }
                    }))
                })
                .when(
                    tracking && !searching && (enabled || id == "new-session"),
                    |b| {
                        b.desktop_tip(
                            Tooltip::with_meta(label, keys)
                                .below()
                                .with_hover_mode(mode),
                        )
                    },
                )
                .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                .when(!enabled, |b| {
                    b.opacity(0.32).cursor_default().tab_stop(false)
                })
                .focus_ring(cx)
                .group(id)
                .relative()
                .child(
                    toolbar_face(
                        id,
                        fill,
                        opacity,
                        enabled && tracking,
                        hovered,
                        animate_press,
                    )
                    .child(
                        glyph(svg, 15., p.text)
                            .size(relative(px(15.) / SIDEBAR_TOOL_SIZE))
                            .when(id == "toggle-sidebar" && rotation != 0., |icon| {
                                icon.with_transformation(Transformation::rotate(radians(rotation)))
                            }),
                    ),
                )
        };
        let history = |id, direction, caption: &str, keys, svg| {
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
            tool(id, label, keys, svg, next.is_some()).when(next.is_some(), |b| {
                b.on_click(cx.listener(move |app, _, window, cx| {
                    app.navigate_history(direction, window, cx)
                }))
            })
        };
        row()
            .id(if visible {
                "sidebar-open-tools"
            } else {
                "sidebar-closed-tools"
            })
            .gap(SIDEBAR_TOOL_GAP)
            .flex_shrink_0()
            .occlude()
            .child(
                tool(
                    "toggle-sidebar",
                    if visible {
                        "收起侧边栏"
                    } else {
                        "展开侧边栏"
                    }
                    .into(),
                    "⌘B",
                    include_bytes!("../../../assets/sidebar.svg"),
                    true,
                )
                .when(unread, |b| {
                    b.child(
                        div()
                            .absolute()
                            .size(px(8.))
                            .top(px(-1.625))
                            .right(px(-1.625))
                            .border_2()
                            .border_color(rgb(p.background))
                            .rounded_full()
                            .bg(rgb(p.focus)),
                    )
                })
                .aria_expanded(visible)
                .on_click(cx.listener(|app, _, window, cx| app.toggle_sidebar(window, cx))),
            )
            .child(history(
                "session-back",
                Direction::Back,
                "后退",
                "⌘[",
                include_bytes!("../../../assets/session-back.svg"),
            ))
            .child(history(
                "session-forward",
                Direction::Forward,
                "前进",
                "⌘]",
                include_bytes!("../../../assets/session-forward.svg"),
            ))
            .child(
                tool(
                    "search-sessions",
                    if searching {
                        "关闭搜索"
                    } else {
                        "搜索会话"
                    }
                    .into(),
                    if searching { "Esc" } else { "⌘K" },
                    include_bytes!("../../../assets/session-search.svg"),
                    true,
                )
                .aria_expanded(searching)
                .when(searching, |b| b.bg(rgb(p.accent_fill)))
                .on_click(cx.listener(|app, _, window, cx| {
                    if app.navigation.searching {
                        app.close_session_search(window, cx);
                    } else {
                        app.open_session_search(window, cx);
                    }
                })),
            )
            .child(
                tool(
                    "new-session",
                    creation.unwrap_or("新建会话").into(),
                    "⌘N",
                    include_bytes!("../../../assets/session-new.svg"),
                    self.can_create_session(),
                )
                .when(self.can_create_session(), |b| {
                    b.on_click(cx.listener(|app, _, window, cx| app.start_session(window, cx)))
                }),
            )
    }
}

fn toolbar_face(
    id: &'static str,
    fill: Rgba,
    opacity: f32,
    tracking: bool,
    hovered: bool,
    animate_press: bool,
) -> Stateful<Div> {
    row()
        .id("toolbar-face")
        .size(SIDEBAR_TOOL_SIZE)
        .justify_center()
        .rounded(px(12.))
        .opacity(opacity)
        .when(hovered, |face| face.bg(fill))
        // GPUI only registers the face's group press listener if it has a
        // hitbox. Keep group hover attached even after on_hover has fired.
        // While dragging, the parent still tracks re-entry without on_hover.
        .when(tracking, |face| {
            face.group_hover(id, |s| {
                s.bg(fill).opacity(if hovered { opacity } else { 1. })
            })
        })
        .when(animate_press, |face| {
            face.group_active(id, |s| s.size(SIDEBAR_TOOL_SIZE * 0.9))
        })
}

#[cfg(test)]
mod tests {
    use super::{
        Direction::{Back, Forward},
        FADE, History, Instant, ToolbarHover,
    };

    #[cfg(feature = "replay-gpu")]
    #[gpui::test]
    fn pressing_an_already_hovered_tool_shrinks_only_the_face(cx: &mut gpui::TestAppContext) {
        use gpui::*;
        use std::{cell::Cell, rc::Rc};

        struct Tool(Rc<Cell<Pixels>>);
        impl Render for Tool {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                let width = self.0.clone();
                super::row()
                    .size(super::SIDEBAR_TOOL_SIZE)
                    .justify_center()
                    .on_children_prepainted(move |bounds, _, _| width.set(bounds[0].size.width))
                    .id("search")
                    .group("search")
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .child(super::toolbar_face(
                        "search",
                        rgb(0x303344),
                        1.,
                        true,
                        true,
                        true,
                    ))
            }
        }
        let width = Rc::new(Cell::new(px(0.)));
        let (_, cx) = cx.add_window_view(|_, _| Tool(width.clone()));
        cx.simulate_scale_factor_change(2.);
        let center = point(px(13.), px(13.));
        let edge = point(px(0.5), px(13.));
        let left = MouseButton::Left;
        cx.simulate_mouse_move(center, None, Modifiers::default());
        assert_eq!(width.get(), super::SIDEBAR_TOOL_SIZE);
        cx.simulate_mouse_down(center, left, Modifiers::default());
        let pressed = width.get();
        // The 0.9 scale is quantized to the test display's device pixel grid.
        assert_eq!(pressed, (super::SIDEBAR_TOOL_SIZE * 0.9 * 2.).round() / 2.);
        cx.simulate_mouse_move(point(px(50.), px(13.)), left, Modifiers::default());
        cx.simulate_mouse_move(edge, left, Modifiers::default());
        assert_eq!(width.get(), pressed);
        cx.simulate_mouse_up(edge, left, Modifiers::default());
        assert_eq!(width.get(), super::SIDEBAR_TOOL_SIZE);
    }

    #[test]
    fn toolbar_fade_reverses_and_resets_on_deactivation() {
        let start = Instant::now();
        let mut hover = ToolbarHover::default();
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
